import type { ActorLike } from 'nanosaas/common';
import {
  checkAllowedOrigin,
  jsonErrorResponse,
  jsonResponse,
  mergeHeaders,
  readJsonBody,
} from './http';
import type {
  AuthorizeFn,
  HandlerErrorHook,
  InterruptExecutionFn,
  WebHandler,
} from './types';

const DEFAULT_INTERRUPT_MAX_BODY_BYTES = 16_384; // 16 KiB

export interface CreateInterruptHandlerConfig<
  TActor extends ActorLike = ActorLike,
> {
  /** Authenticates the incoming request and returns an Openloops `Actor` (or `null` for 401). */
  authorize: AuthorizeFn<TActor>;
  /**
   * Optional origin allowlist for CSRF defense when authenticating via cookies.
   * When provided, requests carrying an `Origin` header not in this list receive `403`.
   */
  allowedOrigins?: readonly string[];
  /** Override for `Agent.interruptExecution(chatId, actor)`. */
  interrupt?: InterruptExecutionFn<TActor>;
  /** Maximum JSON request body size in bytes. Defaults to 16 KiB (`16_384`). */
  maxBodyBytes?: number;
  /** Optional callback invoked when `authorize` or `interrupt` fails unexpectedly. */
  onError?: HandlerErrorHook<TActor>;
  /** Optional extra headers merged into every response. */
  headers?: HeadersInit;
}

async function defaultInterrupt<TActor extends ActorLike>(
  chatId: string,
  actor: TActor,
): Promise<void> {
  const { Agent } = await import('openloops/core');
  await Agent.interruptExecution(chatId, actor);
}

function getHttpStatusCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { statusCode?: unknown }).statusCode;
  return typeof code === 'number' && Number.isInteger(code) ? code : undefined;
}

/**
 * Creates a Web Standard `(request: Request) => Promise<Response>` handler for a "Stop" button
 * endpoint (`POST` with `{ chatId }`) that triggers `Agent.interruptExecution(chatId, actor)`.
 */
export function createInterruptHandler<TActor extends ActorLike = ActorLike>(
  config: CreateInterruptHandlerConfig<TActor>,
): WebHandler {
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_INTERRUPT_MAX_BODY_BYTES;
  const interruptFn: InterruptExecutionFn<TActor> =
    config.interrupt ?? defaultInterrupt;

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

    const rawChatId = bodyResult.data.chatId;
    if (typeof rawChatId !== 'string' || rawChatId.trim().length === 0) {
      return jsonErrorResponse(
        400,
        'INVALID_REQUEST',
        'Field "chatId" must be a non-empty string',
        config.headers,
      );
    }

    const chatId = rawChatId.trim();

    try {
      await interruptFn(chatId, actor);
      return jsonResponse(200, { ok: true, chatId }, config.headers);
    } catch (error) {
      const statusCode = getHttpStatusCode(error);
      if (statusCode === 400) {
        return jsonErrorResponse(
          400,
          'INVALID_CHAT_ID',
          'Invalid chatId',
          config.headers,
        );
      }
      if (statusCode === 401) {
        return jsonErrorResponse(
          401,
          'UNAUTHORIZED',
          'Authentication required',
          config.headers,
        );
      }
      if (statusCode === 403) {
        return jsonErrorResponse(
          403,
          'FORBIDDEN',
          'Not authorized to interrupt this chat',
          config.headers,
        );
      }
      if (statusCode === 404) {
        return jsonErrorResponse(
          404,
          'NOT_FOUND',
          'Chat not found',
          config.headers,
        );
      }

      safeOnError(error, { request, actor, chatId, phase: 'interrupt' });
      return jsonErrorResponse(
        500,
        'INTERNAL_ERROR',
        'Failed to interrupt execution',
        config.headers,
      );
    }
  };
}
