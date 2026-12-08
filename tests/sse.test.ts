import { describe, expect, it } from 'vitest';
import { formatSseComment, formatSseEvent, SSE_HEADERS } from '../src';

describe('SSE formatting', () => {
  it('exposes standard SSE headers', () => {
    expect(SSE_HEADERS).toEqual({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    expect(Object.isFrozen(SSE_HEADERS)).toBe(true);
  });

  it('formats JSON event frames cleanly', () => {
    const frame = formatSseEvent('activity', { activity: 'Searching orders...' });
    expect(frame).toBe(
      'event: activity\ndata: {"activity":"Searching orders..."}\n\n',
    );
  });

  it('splits multi-line string payloads into separate data lines', () => {
    const frame = formatSseEvent('activity', 'line 1\nline 2\r\nline 3\rline 4');
    expect(frame).toBe(
      'event: activity\ndata: line 1\ndata: line 2\ndata: line 3\ndata: line 4\n\n',
    );
  });

  it('strips CR/LF from event names and ids to prevent SSE frame injection', () => {
    const frame = formatSseEvent('activity\nevent: injected\r\n', 'hello', {
      id: '42\ndata: spoofed\r',
      retry: 3000,
    });
    expect(frame).toBe(
      'event: activityevent: injected\nid: 42data: spoofed\nretry: 3000\ndata: hello\n\n',
    );
  });

  it('ignores negative or non-integer retry values and handles undefined data', () => {
    expect(formatSseEvent('done', undefined, { retry: -1 })).toBe(
      'event: done\ndata: null\n\n',
    );
    expect(formatSseEvent('done', { ok: true }, { retry: 1.5 })).toBe(
      'event: done\ndata: {"ok":true}\n\n',
    );
  });

  it('formats heartbeat comments without line breaks', () => {
    expect(formatSseComment()).toBe(': keep-alive\n\n');
    expect(formatSseComment('ping\n\ndata: evil')).toBe(': pingdata: evil\n\n');
  });
});
