import type { ActorLike, RequestContext } from 'nanosaas/common';
import type { AgentStatus } from 'openloops/core';
import type { Chat, ChatSettingsProps } from 'openloops/chats';
import {
  toPublicChat,
  toPublicError,
  toPublicSpendingQuota,
  type PublicChat,
  type PublicErrorSerializer,
  type ToPublicChatOptions,
} from '../serializers/chat';
import {
  formatSseComment,
  formatSseEvent,
  SSE_HEADERS,
  type ActivityEventData,
  type DoneEventData,
  type ErrorEventData,
  type ResultEventData,
} from '../sse';
import {
  checkAllowedOrigin,
  jsonErrorResponse,
  mergeHeaders,
  readJsonBody,
} from './http';
import type {
  AgentLike,
  AuthorizeFn,
  ChatRunParams,
  HandlerErrorHook,
  InterruptExecutionFn,
  WebHandler,
} from './types';

const DEFAULT_MAX_BODY_BYTES = 1_048_576; // 1 MiB
const VALID_EXECUTION_MODES = new Set(['interactive', 'autonomous']);
const VALID_THINKING_EFFORTS = new Set(['low', 'medium', 'high']);

export type ClientChatOptionKey =
  | 'modelProvider'
  | 'modelName'
  | 'thinkingEffort'
  | 'executionMode'
  | 'notifyOnCompletion'
  | 'isPrivateSession';

export interface ChatRequestBody {
  message: string;
  chatId?: string;
  messageId?: string;
  options?: ChatSettingsProps;
}

export interface ChatHandlerContext<TActor extends ActorLike = ActorLike> {
  request: Request;
  actor: TActor;
  input: {
    message: string;
    chatId?: string;
    messageId?: string;
  };
  options?: ChatSettingsProps;
}

export type ChatHandlerRunOptions = Partial<
  Omit<ChatRunParams, 'input' | 'actor'>
>;

export interface CreateChatHandlerConfig<TActor extends ActorLike = ActorLike> {
  /** Authenticates the incoming request and returns an Openloops `Actor` (or `null` for 401). */
  authorize: AuthorizeFn<TActor>;
  /**
   * Factory called once per request to create a fresh `Agent` instance.
   * Never reuse a single `Agent` instance across concurrent requests.
   */
  createAgent: (
    context: ChatHandlerContext<TActor>,
  ) => Promise<AgentLike> | AgentLike;
  /** Optional per-request run options such as `requestContext`, `usageLimit`, `trustedMcps`, or `organizationId`. */
  buildRunOptions?: (
    context: ChatHandlerContext<TActor>,
  ) => Promise<ChatHandlerRunOptions | void> | ChatHandlerRunOptions | void;
  /**
   * Allowlist of `options` keys accepted from client request bodies.
   * Defaults to `[]` (deny-by-default) so clients cannot switch models, enable autonomous mode,
   * or mutate server settings unless explicitly opted in. `loopName` is always rejected.
   */
  allowedClientOptions?: readonly ClientChatOptionKey[];
  /**
   * Optional origin allowlist for CSRF defense when authenticating via cookies.
   * When provided, requests carrying an `Origin` header not in this list receive `403`.
   */
  allowedOrigins?: readonly string[];
  /**
   * Whether to call `interrupt(chatId, actor)` when the client disconnects mid-run.
   * Defaults to `true`. Set to `false` if you rely strictly on an explicit stop endpoint.
   */
  interruptOnDisconnect?: boolean;
  /** Override for `Agent.interruptExecution(chatId, actor)` on client disconnect. */
  interrupt?: InterruptExecutionFn<TActor>;
  /** Optional interval in milliseconds to emit `: keep-alive` SSE comments. Disabled when omitted or `<= 0`. */
  heartbeatMs?: number;
  /** Maximum JSON request body size in bytes. Defaults to 1 MiB (`1_048_576`). */
  maxBodyBytes?: number;
  /** Custom chat serializer. Defaults to `toPublicChat(chat, chatSerializerOptions)`. */
  serializeChat?: (chat: Chat) => PublicChat;
  /** Options forwarded to `toPublicChat` when using the default serializer. */
  chatSerializerOptions?: ToPublicChatOptions;
  /** Custom error mapper for `error` SSE events, `result.error`, and default `chat.state.lastError`. */
  serializeError?: PublicErrorSerializer;
  /** Optional callback for internal errors (authorize failures, run exceptions, interrupt errors). */
  onError?: HandlerErrorHook<TActor>;
  /** Optional extra headers merged into every response (JSON errors and SSE stream). */
  headers?: HeadersInit;
}

type ParsePayloadResult =
  | { ok: true; value: ChatRequestBody }
  | { ok: false; code: string; message: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function defaultInterrupt<TActor extends ActorLike>(
  chatId: string,
  actor: TActor,
): Promise<void> {
  const { Agent } = await import('openloops/core');
  await Agent.interruptExecution(chatId, actor);
}

function parseChatOptions(
  raw: unknown,
  allowedOptions: ReadonlySet<string>,
):
  | { ok: true; value: ChatSettingsProps | undefined }
  | { ok: false; code: string; message: string } {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }

  if (!isPlainObject(raw)) {
    return {
      ok: false,
      code: 'INVALID_REQUEST',
      message: 'Field "options" must be an object',
    };
  }

  for (const key of Object.keys(raw)) {
    if (key === 'loopName' || !allowedOptions.has(key)) {
      return {
        ok: false,
        code: 'DISALLOWED_OPTION',
        message: `Option "${key}" is not allowed`,
      };
    }
  }

  const sanitized: ChatSettingsProps = {};

  if (raw.modelProvider !== undefined) {
    if (typeof raw.modelProvider !== 'string' || raw.modelProvider.trim().length === 0) {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: 'Field "options.modelProvider" must be a non-empty string',
      };
    }
    sanitized.modelProvider = raw.modelProvider.trim();
  }

  if (raw.modelName !== undefined) {
    if (typeof raw.modelName !== 'string' || raw.modelName.trim().length === 0) {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: 'Field "options.modelName" must be a non-empty string',
      };
    }
    sanitized.modelName = raw.modelName.trim();
  }

  if (Boolean(sanitized.modelProvider) !== Boolean(sanitized.modelName)) {
    return {
      ok: false,
      code: 'INVALID_REQUEST',
      message: 'Fields "options.modelProvider" and "options.modelName" must be provided together',
    };
  }

  if (raw.thinkingEffort !== undefined) {
    if (
      typeof raw.thinkingEffort !== 'string' ||
      !VALID_THINKING_EFFORTS.has(raw.thinkingEffort)
    ) {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: 'Field "options.thinkingEffort" must be "low", "medium", or "high"',
      };
    }
    sanitized.thinkingEffort =
      raw.thinkingEffort as ChatSettingsProps['thinkingEffort'];
  }

  if (raw.executionMode !== undefined) {
    if (
      typeof raw.executionMode !== 'string' ||
      !VALID_EXECUTION_MODES.has(raw.executionMode)
    ) {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: 'Field "options.executionMode" must be "interactive" or "autonomous"',
      };
    }
    sanitized.executionMode =
      raw.executionMode as ChatSettingsProps['executionMode'];
  }

  if (raw.notifyOnCompletion !== undefined) {
    if (typeof raw.notifyOnCompletion !== 'boolean') {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: 'Field "options.notifyOnCompletion" must be a boolean',
      };
    }
    sanitized.notifyOnCompletion = raw.notifyOnCompletion;
  }

  if (raw.isPrivateSession !== undefined) {
    if (typeof raw.isPrivateSession !== 'boolean') {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: 'Field "options.isPrivateSession" must be a boolean',
      };
    }
    sanitized.isPrivateSession = raw.isPrivateSession;
  }

  return {
    ok: true,
    value: Object.keys(sanitized).length > 0 ? sanitized : undefined,
  };
}

function validateChatPayload(
  raw: Record<string, unknown>,
  allowedOptions: ReadonlySet<string>,
): ParsePayloadResult {
  if (typeof raw.message !== 'string' || raw.message.trim().length === 0) {
    return {
      ok: false,
      code: 'INVALID_REQUEST',
      message: 'Field "message" must be a non-empty string',
    };
  }

  let chatId: string | undefined;
  if (raw.chatId !== undefined) {
    if (typeof raw.chatId !== 'string' || raw.chatId.trim().length === 0) {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: 'Field "chatId" must be a non-empty string when provided',
      };
    }
    chatId = raw.chatId.trim();
  }

  let messageId: string | undefined;
  if (raw.messageId !== undefined) {
    if (typeof raw.messageId !== 'string' || raw.messageId.trim().length === 0) {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: 'Field "messageId" must be a non-empty string when provided',
      };
    }
    messageId = raw.messageId.trim();
  }

  const parsedOptions = parseChatOptions(raw.options, allowedOptions);
  if (!parsedOptions.ok) {
    return {
      ok: false,
      code: parsedOptions.code,
      message: parsedOptions.message,
    };
  }

  return {
    ok: true,
    value: {
      message: raw.message,
      ...(chatId !== undefined ? { chatId } : {}),
      ...(messageId !== undefined ? { messageId } : {}),
      ...(parsedOptions.value !== undefined ? { options: parsedOptions.value } : {}),
    },
  };
}

/**
 * Creates a Web Standard `(request: Request) => Promise<Response>` handler that streams
 * `agent.onActivity()` updates over Server-Sent Events and returns a sanitized `PublicChat`
 * payload upon completion.
 *
 * When the client aborts or cancels the stream, the handler immediately calls
 * `agent.stopAgent()` and (unless `interruptOnDisconnect: false`) `Agent.interruptExecution(chatId, actor)`
 * when `chatId` is present, cleaning up all listeners and heartbeat timers deterministically.
 */
export function createChatHandler<TActor extends ActorLike = ActorLike>(
  config: CreateChatHandlerConfig<TActor>,
): WebHandler {
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const allowedOptions = new Set<string>(config.allowedClientOptions ?? []);
  const interruptOnDisconnect = config.interruptOnDisconnect ?? true;
  const interruptFn: InterruptExecutionFn<TActor> =
    config.interrupt ?? defaultInterrupt;
  const serializeChat =
    config.serializeChat ??
    ((chat: Chat) =>
      toPublicChat(chat, {
        ...config.chatSerializerOptions,
        ...(config.serializeError
          ? { serializeError: config.serializeError }
          : {}),
      }));

  const safeOnError = (
    error: unknown,
    context: { request: Request; actor?: TActor; chatId?: string; phase: string },
  ): void => {
    if (!config.onError) return;
    try {
      Promise.resolve(config.onError(error, context)).catch(() => undefined);
    } catch {
      // Never allow an error reporter to throw into the handler
    }
  };

  return async (request: Request): Promise<Response> => {
    if (request.method.toUpperCase() !== 'POST') {
      const headers = mergeHeaders({ Allow: 'POST' }, config.headers);
      return jsonErrorResponse(
        405,
        'METHOD_NOT_ALLOWED',
        'Only POST requests are supported',
        headers,
      );
    }

    const originRejection = checkAllowedOrigin(
      request,
      config.allowedOrigins,
      config.headers,
    );
    if (originRejection) {
      return originRejection;
    }

    let actor: TActor | null | undefined;
    try {
      actor = await config.authorize(request);
    } catch (error) {
      safeOnError(error, { request, phase: 'authorize' });
      return jsonErrorResponse(
        500,
        'INTERNAL_ERROR',
        'Authorization failed',
        config.headers,
      );
    }

    if (!actor) {
      return jsonErrorResponse(
        401,
        'UNAUTHORIZED',
        'Authentication required',
        config.headers,
      );
    }

    const bodyResult = await readJsonBody(request, maxBodyBytes);
    if (!bodyResult.ok) {
      return jsonErrorResponse(
        bodyResult.status,
        bodyResult.code,
        bodyResult.message,
        config.headers,
      );
    }

    const parsed = validateChatPayload(bodyResult.data, allowedOptions);
    if (!parsed.ok) {
      return jsonErrorResponse(
        400,
        parsed.code,
        parsed.message,
        config.headers,
      );
    }

    const { message, chatId, messageId, options } = parsed.value;
    if (request.signal.aborted) {
      return new Response(null, { status: 499, headers: config.headers });
    }

    const context: ChatHandlerContext<TActor> = {
      request,
      actor,
      input: {
        message,
        ...(chatId !== undefined ? { chatId } : {}),
        ...(messageId !== undefined ? { messageId } : {}),
      },
      ...(options !== undefined ? { options } : {}),
    };

    let agent: AgentLike;
    let extraRunOptions: ChatHandlerRunOptions = {};
    try {
      agent = await config.createAgent(context);
      extraRunOptions = (await config.buildRunOptions?.(context)) ?? {};
    } catch (error) {
      safeOnError(error, { request, actor, chatId, phase: 'createAgent' });
      return jsonErrorResponse(
        500,
        'INTERNAL_ERROR',
        'Failed to initialize agent',
        config.headers,
      );
    }

    if (request.signal.aborted) {
      try {
        agent.stopAgent();
      } catch (error) {
        safeOnError(error, { request, actor, chatId, phase: 'stopAgent' });
      }
      return new Response(null, { status: 499, headers: config.headers });
    }

    const mergedOptions: ChatSettingsProps | undefined =
      options || extraRunOptions.options
        ? { ...(options ?? {}), ...(extraRunOptions.options ?? {}) }
        : undefined;

    const runParams: ChatRunParams = {
      ...extraRunOptions,
      input: context.input,
      ...(mergedOptions !== undefined ? { options: mergedOptions } : {}),
      actor,
      ...(extraRunOptions.requestContext !== undefined
        ? { requestContext: extraRunOptions.requestContext as RequestContext }
        : {}),
    };

    const encoder = new TextEncoder();
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
    let closed = false;
    let finished = false;
    let interrupted = false;
    let unsubscribeActivity: (() => void) | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let abortHandler: (() => void) | undefined;

    const cleanup = (): void => {
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }

      if (unsubscribeActivity) {
        try {
          unsubscribeActivity();
        } catch {
          // Ignore listener cleanup errors
        }
        unsubscribeActivity = undefined;
      }

      if (abortHandler) {
        request.signal.removeEventListener('abort', abortHandler);
        abortHandler = undefined;
      }
    };

    const closeController = (): void => {
      if (closed) return;
      closed = true;
      try {
        controllerRef?.close();
      } catch {
        // Stream may already be closed or cancelled
      }
    };

    const enqueueRaw = (chunk: string): void => {
      if (closed || !controllerRef) return;
      try {
        controllerRef.enqueue(encoder.encode(chunk));
      } catch {
        closed = true;
      }
    };

    const enqueueEvent = (event: string, data: unknown): void => {
      enqueueRaw(formatSseEvent(event, data));
    };

    const handleDisconnect = (): void => {
      if (finished || interrupted) return;
      interrupted = true;
      cleanup();
      closeController();

      try {
        agent.stopAgent();
      } catch (error) {
        safeOnError(error, { request, actor, chatId, phase: 'stopAgent' });
      }

      if (interruptOnDisconnect && chatId) {
        Promise.resolve()
          .then(() => interruptFn(chatId, actor))
          .catch((error) => {
            safeOnError(error, { request, actor, chatId, phase: 'interrupt' });
          });
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller;

        if (request.signal.aborted) {
          handleDisconnect();
          return;
        }

        abortHandler = () => {
          handleDisconnect();
        };
        request.signal.addEventListener('abort', abortHandler, { once: true });

        unsubscribeActivity = agent.onActivity((activity) => {
          if (closed) return;
          const payload: ActivityEventData = { activity };
          enqueueEvent('activity', payload);
        });

        if (
          typeof config.heartbeatMs === 'number' &&
          Number.isFinite(config.heartbeatMs) &&
          config.heartbeatMs > 0
        ) {
          heartbeatTimer = setInterval(() => {
            enqueueRaw(formatSseComment());
          }, config.heartbeatMs);
          if (
            typeof heartbeatTimer === 'object' &&
            heartbeatTimer !== null &&
            'unref' in heartbeatTimer &&
            typeof heartbeatTimer.unref === 'function'
          ) {
            heartbeatTimer.unref();
          }
        }

        void (async () => {
          try {
            const result = await agent.run(runParams);
            if (closed) return;

            const publicChat = result.data ? serializeChat(result.data) : undefined;
            const publicSpendingQuota = result.spendingQuota
              ? toPublicSpendingQuota(result.spendingQuota)
              : undefined;

            let sanitizedErrorMessage: string | undefined;
            if (result.error) {
              const chatLastError = publicChat?.state.lastError;
              const publicError =
                chatLastError &&
                (!result.errorCode || result.errorCode === chatLastError.code)
                  ? chatLastError
                  : toPublicError(
                      {
                        code:
                          result.errorCode ??
                          result.data?.state?.lastError?.code ??
                          'AGENT_RUN_FAILED',
                        message: result.error,
                        isRetryable:
                          result.data?.state?.lastError?.isRetryable ?? true,
                      },
                      config.serializeError,
                    );
              sanitizedErrorMessage = publicError.message;

              const errorPayload: ErrorEventData = {
                code: publicError.code,
                message: publicError.message,
                isRetryable: publicError.isRetryable,
              };
              enqueueEvent('error', errorPayload);
            }

            const resultPayload: ResultEventData = {
              ...(publicChat !== undefined ? { chat: publicChat } : {}),
              ...(sanitizedErrorMessage !== undefined
                ? { error: sanitizedErrorMessage }
                : {}),
              ...(result.errorCode !== undefined
                ? { errorCode: result.errorCode }
                : {}),
              ...(result.usageLimit !== undefined
                ? { usageLimit: result.usageLimit }
                : {}),
              ...(publicSpendingQuota !== undefined
                ? { spendingQuota: publicSpendingQuota }
                : {}),
            };
            enqueueEvent('result', resultPayload);

            const resolvedChatId = publicChat?.id ?? chatId;
            const status: AgentStatus | undefined = publicChat?.state.status;
            const donePayload: DoneEventData = {
              ...(resolvedChatId !== undefined ? { chatId: resolvedChatId } : {}),
              ...(status !== undefined ? { status } : {}),
              interrupted: false,
            };
            enqueueEvent('done', donePayload);
          } catch (error) {
            safeOnError(error, { request, actor, chatId, phase: 'run' });
            if (!closed) {
              const errorPayload: ErrorEventData = {
                code: 'INTERNAL_ERROR',
                message: 'Agent execution failed unexpectedly',
                isRetryable: true,
              };
              enqueueEvent('error', errorPayload);

              const donePayload: DoneEventData = {
                ...(chatId !== undefined ? { chatId } : {}),
                interrupted: false,
              };
              enqueueEvent('done', donePayload);
            }
          } finally {
            finished = true;
            cleanup();
            closeController();
          }
        })();
      },

      cancel() {
        closed = true;
        if (!finished) {
          handleDisconnect();
        } else {
          cleanup();
        }
      },
    });

    const responseHeaders = mergeHeaders(
      SSE_HEADERS as Record<string, string>,
      config.headers,
    );

    return new Response(stream, {
      status: 200,
      headers: responseHeaders,
    });
  };
}
