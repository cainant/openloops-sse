import type { AgentStatus } from 'openloops/core';
import type {
  Chat,
  ChatMessage,
  ChatMessageProps,
  ChatProps,
  ChatSettingsProps,
  ExecutionMode,
  MessageSource,
} from 'openloops/chats';
import type { SpendingQuotaStatus } from 'openloops/quotas';

const VALID_AGENT_STATUSES = new Set<string>([
  'idle',
  'failed',
  'processing',
  'awaiting_user_input',
  'awaiting_user_confirmation',
]);

const VALID_SOURCES = new Set<string>(['user', 'model', 'harness']);
const VALID_EXECUTION_MODES = new Set<string>(['interactive', 'autonomous']);
const VALID_THINKING_EFFORTS = new Set<string>(['low', 'medium', 'high']);

/**
 * Error codes produced by Openloops whose messages are explicitly crafted for end users
 * (see `LLMError` and quota/usage-limit errors). All other codes (such as `AGENT_RUN_FAILED`)
 * may carry raw internal exception strings and are replaced with a safe generic message.
 */
export const SAFE_PUBLIC_ERROR_CODES: ReadonlySet<string> = new Set<string>([
  'LLM_RATE_LIMITED',
  'LLM_QUOTA_EXCEEDED',
  'LLM_UNAVAILABLE',
  'LLM_TIMEOUT',
  'LLM_UNSUPPORTED_PARAMETER',
  'LLM_AUTH_FAILED',
  'LLM_CONTEXT_TOO_LONG',
  'LLM_CONTENT_FILTERED',
  'LLM_INCOMPLETE_RESPONSE',
  'LLM_FAILED',
  'USAGE_LIMIT_REACHED',
  'SPENDING_QUOTA_REACHED',
  'QUOTA_CHECK_FAILED',
]);

export const DEFAULT_PUBLIC_ERROR_MESSAGE =
  'An error occurred while processing your request.';

export const MAX_ITERATIONS_ERROR_MESSAGE =
  'The agent reached the maximum number of steps for this request.';

export interface PublicAgentError {
  code: string;
  message: string;
  isRetryable: boolean;
  timestamp?: string;
}

export interface PublicErrorInput {
  code?: unknown;
  message?: unknown;
  isRetryable?: unknown;
  timestamp?: unknown;
}

export type PublicErrorSerializer = (error: PublicErrorInput) => PublicAgentError;

export interface PublicChatState {
  status: AgentStatus;
  language?: string;
  lastError?: PublicAgentError;
}

export interface PublicChatMessage {
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  source?: MessageSource;
  answerId?: string;
  excludeFromContext?: boolean;
  createdAt?: string;
}

export interface PublicChatSettings {
  executionMode?: ExecutionMode;
  modelProvider?: string;
  modelName?: string;
  thinkingEffort?: ChatSettingsProps['thinkingEffort'];
  notifyOnCompletion?: boolean;
  isPrivateSession?: boolean;
}

export interface PublicChat {
  id?: string;
  title?: string;
  state: PublicChatState;
  messages: PublicChatMessage[];
  settings?: PublicChatSettings;
  createdAt?: string;
  updatedAt?: string;
}

export interface PublicSpendingQuota {
  exhausted: boolean;
  expired: boolean;
  percentage: number;
  window: SpendingQuotaStatus['window'];
  currency: string;
  limit: number;
  used: number;
  resetsAt?: string;
}

export interface ToPublicChatOptions {
  /** Whether to include messages marked `excludeFromContext: true`. Defaults to `true`. */
  includeExcluded?: boolean;
  /** Whether to include safe chat settings (excluding internal loop identifiers). Defaults to `false`. */
  includeSettings?: boolean;
  /** Optional custom error mapper overriding default safe-code error message filtering. */
  serializeError?: PublicErrorSerializer;
}

export function toIdString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  if (value && typeof value === 'object') {
    const maybeHex = (value as { toHexString?: () => unknown }).toHexString;
    if (typeof maybeHex === 'function') {
      const hex = maybeHex.call(value);
      if (typeof hex === 'string' && hex.length > 0) {
        return hex;
      }
    }

    const maybeToString = (value as { toString?: () => unknown }).toString;
    if (
      typeof maybeToString === 'function' &&
      maybeToString !== Object.prototype.toString
    ) {
      const str = maybeToString.call(value);
      if (typeof str === 'string' && str.length > 0 && str !== '[object Object]') {
        return str;
      }
    }
  }

  return undefined;
}

export function toIsoString(value: unknown): string | undefined {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : undefined;
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined;
  }

  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Sanitizes an Openloops error object so raw internal error strings (MongoDB timeouts,
 * `ECONNREFUSED`, guard/tool exception strings, or internal loop names) do not leak to clients.
 */
export function toPublicError(
  rawError: PublicErrorInput,
  customSerializer?: PublicErrorSerializer,
): PublicAgentError {
  if (customSerializer) {
    return customSerializer(rawError);
  }

  const code =
    typeof rawError.code === 'string' && rawError.code.length > 0
      ? rawError.code
      : 'AGENT_RUN_FAILED';
  const isRetryable =
    typeof rawError.isRetryable === 'boolean' ? rawError.isRetryable : true;
  const timestamp = toIsoString(rawError.timestamp);

  let message: string;
  if (
    SAFE_PUBLIC_ERROR_CODES.has(code) &&
    typeof rawError.message === 'string' &&
    rawError.message.trim().length > 0
  ) {
    message = rawError.message;
  } else if (code === 'AGENT_MAX_ITERATIONS_REACHED') {
    message = MAX_ITERATIONS_ERROR_MESSAGE;
  } else {
    message = DEFAULT_PUBLIC_ERROR_MESSAGE;
  }

  return {
    code,
    message,
    isRetryable,
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}

/**
 * Serializes a `SpendingQuotaStatus` into a strict allowlisted public view without
 * exposing internal quota record IDs, admin names, targets, modes, or USD conversion figures.
 */
export function toPublicSpendingQuota(
  quota: SpendingQuotaStatus,
): PublicSpendingQuota {
  const resetsAt = toIsoString(quota.resetsAt);

  return {
    exhausted: Boolean(quota.exhausted),
    expired: Boolean(quota.expired),
    percentage: typeof quota.percentage === 'number' ? quota.percentage : 0,
    window: quota.window,
    currency: typeof quota.currency === 'string' ? quota.currency : 'USD',
    limit: typeof quota.limit === 'number' ? quota.limit : 0,
    used: typeof quota.used === 'number' ? quota.used : 0,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

/**
 * Serializes an Openloops `ChatMessage` or `ChatMessageProps` into a strict allowlisted
 * public object suitable for frontend responses.
 */
export function toPublicMessage(
  message: ChatMessage | ChatMessageProps,
): PublicChatMessage {
  const raw =
    message &&
    typeof (message as ChatMessage).toJSON === 'function'
      ? (message as ChatMessage).toJSON()
      : message;

  if (!isRecord(raw)) {
    return { role: 'assistant', content: '' };
  }

  const id = toIdString(raw._id);
  const role: 'user' | 'assistant' =
    raw.role === 'user' || raw.role === 'assistant' ? raw.role : 'assistant';
  const content = typeof raw.content === 'string' ? raw.content : '';
  const source =
    typeof raw.source === 'string' && VALID_SOURCES.has(raw.source)
      ? (raw.source as MessageSource)
      : undefined;
  const answerId = toIdString(raw.answerId);
  const excludeFromContext = raw.excludeFromContext === true ? true : undefined;
  const createdAt = toIsoString(raw.createdAt);

  return {
    ...(id !== undefined ? { id } : {}),
    role,
    content,
    ...(source !== undefined ? { source } : {}),
    ...(answerId !== undefined ? { answerId } : {}),
    ...(excludeFromContext !== undefined ? { excludeFromContext } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

function serializePublicError(
  rawError: unknown,
  customSerializer?: PublicErrorSerializer,
): PublicAgentError | undefined {
  if (!isRecord(rawError)) {
    return undefined;
  }

  return toPublicError(rawError as PublicErrorInput, customSerializer);
}

function serializePublicSettings(
  rawSettings: unknown,
): PublicChatSettings | undefined {
  if (!isRecord(rawSettings)) {
    return undefined;
  }

  const executionMode =
    typeof rawSettings.executionMode === 'string' &&
    VALID_EXECUTION_MODES.has(rawSettings.executionMode)
      ? (rawSettings.executionMode as ExecutionMode)
      : undefined;
  const modelProvider =
    typeof rawSettings.modelProvider === 'string' &&
    rawSettings.modelProvider.length > 0
      ? rawSettings.modelProvider
      : undefined;
  const modelName =
    typeof rawSettings.modelName === 'string' && rawSettings.modelName.length > 0
      ? rawSettings.modelName
      : undefined;
  const thinkingEffort =
    typeof rawSettings.thinkingEffort === 'string' &&
    VALID_THINKING_EFFORTS.has(rawSettings.thinkingEffort)
      ? (rawSettings.thinkingEffort as ChatSettingsProps['thinkingEffort'])
      : undefined;
  const notifyOnCompletion =
    typeof rawSettings.notifyOnCompletion === 'boolean'
      ? rawSettings.notifyOnCompletion
      : undefined;
  const isPrivateSession =
    typeof rawSettings.isPrivateSession === 'boolean'
      ? rawSettings.isPrivateSession
      : undefined;

  const settings: PublicChatSettings = {
    ...(executionMode !== undefined ? { executionMode } : {}),
    ...(modelProvider !== undefined ? { modelProvider } : {}),
    ...(modelName !== undefined ? { modelName } : {}),
    ...(thinkingEffort !== undefined ? { thinkingEffort } : {}),
    ...(notifyOnCompletion !== undefined ? { notifyOnCompletion } : {}),
    ...(isPrivateSession !== undefined ? { isPrivateSession } : {}),
  };

  return Object.keys(settings).length > 0 ? settings : undefined;
}

/**
 * Serializes an Openloops `Chat` or `ChatProps` into a strict allowlisted public DTO.
 * Strips internal ownership/audit metadata, `activeTaskId`, `stopRequested`, pending traces,
 * tasks, raw internal error messages, and any non-public properties.
 */
export function toPublicChat(
  chat: Chat | ChatProps,
  options?: ToPublicChatOptions,
): PublicChat {
  const raw =
    chat && typeof (chat as Chat).toJSON === 'function'
      ? (chat as Chat).toJSON()
      : chat;

  if (!isRecord(raw)) {
    return {
      state: { status: 'idle' as AgentStatus },
      messages: [],
    };
  }

  const id = toIdString(raw._id);
  const title =
    typeof raw.title === 'string' && raw.title.length > 0
      ? raw.title
      : undefined;

  const rawState = isRecord(raw.state) ? raw.state : {};
  const status = (
    typeof rawState.status === 'string' && VALID_AGENT_STATUSES.has(rawState.status)
      ? rawState.status
      : 'idle'
  ) as AgentStatus;
  const language =
    typeof rawState.language === 'string' && rawState.language.length > 0
      ? rawState.language
      : undefined;
  const lastError = serializePublicError(
    rawState.lastError,
    options?.serializeError,
  );

  const state: PublicChatState = {
    status,
    ...(language !== undefined ? { language } : {}),
    ...(lastError !== undefined ? { lastError } : {}),
  };

  const includeExcluded = options?.includeExcluded ?? true;
  const rawMessages = Array.isArray(raw.messages) ? raw.messages : [];
  const messages = rawMessages
    .filter((msg) => {
      if (!isRecord(msg)) return false;
      return includeExcluded || msg.excludeFromContext !== true;
    })
    .map((msg) => toPublicMessage(msg as ChatMessageProps));

  const settings = options?.includeSettings
    ? serializePublicSettings(raw.settings)
    : undefined;

  const createdAt = toIsoString(raw.createdAt);
  const updatedAt = toIsoString(raw.updatedAt);

  return {
    ...(id !== undefined ? { id } : {}),
    ...(title !== undefined ? { title } : {}),
    state,
    messages,
    ...(settings !== undefined ? { settings } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}
