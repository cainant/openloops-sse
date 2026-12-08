import type { AgentRunResult, AgentStatus } from 'openloops/core';
import type { PublicChat, PublicSpendingQuota } from './serializers/chat';

export const SSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
});

export type SseEventName = 'activity' | 'result' | 'error' | 'done';

export interface ActivityEventData {
  activity: string;
}

export interface ErrorEventData {
  code: string;
  message: string;
  isRetryable: boolean;
}

export interface ResultEventData {
  chat?: PublicChat;
  error?: string;
  errorCode?: string;
  usageLimit?: AgentRunResult['usageLimit'];
  spendingQuota?: PublicSpendingQuota;
}

export interface DoneEventData {
  chatId?: string;
  status?: AgentStatus;
  interrupted: boolean;
}

export interface FormatSseEventOptions {
  id?: string;
  retry?: number;
}

function stripLineBreaks(value: string): string {
  return value.replace(/[\r\n]/g, '');
}

/**
 * Formats a single Server-Sent Events frame according to the WHATWG SSE specification.
 * Strips CR/LF characters from event names and IDs to prevent frame injection, and
 * splits multi-line payloads across multiple `data:` lines.
 */
export function formatSseEvent(
  event: string,
  data: unknown,
  options?: FormatSseEventOptions,
): string {
  const lines: string[] = [];
  const safeEvent = stripLineBreaks(event);

  if (safeEvent.length > 0) {
    lines.push(`event: ${safeEvent}`);
  }

  if (options?.id !== undefined) {
    lines.push(`id: ${stripLineBreaks(options.id)}`);
  }

  if (
    options?.retry !== undefined &&
    Number.isInteger(options.retry) &&
    options.retry >= 0
  ) {
    lines.push(`retry: ${options.retry}`);
  }

  const serialized =
    typeof data === 'string' ? data : (JSON.stringify(data) ?? 'null');

  for (const line of serialized.split(/\r\n|\r|\n/)) {
    lines.push(`data: ${line}`);
  }

  return `${lines.join('\n')}\n\n`;
}

/**
 * Formats an SSE comment line (used for keep-alive heartbeats).
 */
export function formatSseComment(comment = 'keep-alive'): string {
  return `: ${stripLineBreaks(comment)}\n\n`;
}
