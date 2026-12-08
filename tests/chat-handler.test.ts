import { ObjectId } from 'mongodb';
import { Actor } from 'nanosaas/common';
import { AgentStatus } from 'openloops/core';
import { Chat } from 'openloops/chats';
import type { SpendingQuotaStatus } from 'openloops/quotas';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PUBLIC_ERROR_MESSAGE,
  MAX_ITERATIONS_ERROR_MESSAGE,
  createChatHandler,
  type AgentLike,
  type ChatRunParams,
} from '../src';

interface ParsedSseEvent {
  event: string;
  data: unknown;
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

async function readSseEvents(response: Response): Promise<ParsedSseEvent[]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let raw = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    raw += decoder.decode(value, { stream: true });
  }
  raw += decoder.decode();

  const frames = raw.split(/\n\n/).filter((frame) => frame.trim().length > 0);
  const events: ParsedSseEvent[] = [];

  for (const frame of frames) {
    const lines = frame.split('\n');
    if (lines.every((line) => line.startsWith(':'))) {
      continue;
    }

    let eventName = 'message';
    const dataLines: string[] = [];

    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trimStart());
      }
    }

    const rawData = dataLines.join('\n');
    let parsed: unknown = rawData;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      // Keep raw string
    }
    events.push({ event: eventName, data: parsed });
  }

  return events;
}

async function readSseRawChunks(response: Response): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let raw = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    raw += decoder.decode(value, { stream: true });
  }
  return raw + decoder.decode();
}

function makeFakeAgent(
  impl: (
    params: ChatRunParams,
    emit: (activity: string) => void,
    controls: { stopCalled: () => boolean },
  ) => ReturnType<AgentLike['run']>,
): AgentLike & { stopAgent: ReturnType<typeof vi.fn>; listenerCount: () => number } {
  let listeners: Array<(activity: string) => void> = [];
  let stopped = false;

  const stopAgent = vi.fn(() => {
    stopped = true;
  });

  return {
    stopAgent,
    listenerCount: () => listeners.length,
    onActivity(listener) {
      listeners.push(listener);
      return () => {
        listeners = listeners.filter((candidate) => candidate !== listener);
      };
    },
    run(params) {
      return impl(
        params,
        (activity) => {
          for (const listener of listeners) listener(activity);
        },
        { stopCalled: () => stopped },
      );
    },
  };
}

const actor = Actor.fromClaims({ userId: new ObjectId().toHexString() });

describe('createChatHandler', () => {
  it('returns 405 for non-POST methods with Allow header', async () => {
    const handler = createChatHandler({
      authorize: () => actor,
      createAgent: () => makeFakeAgent(async () => ({})),
    });

    const res = await handler(new Request('https://api.example.com/chat', { method: 'GET' }));
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('POST');
  });

  it('enforces allowedOrigins when configured', async () => {
    const handler = createChatHandler({
      authorize: () => actor,
      allowedOrigins: ['https://app.example.com'],
      createAgent: () => makeFakeAgent(async () => ({})),
    });

    const rejected = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: { ...JSON_HEADERS, Origin: 'https://evil.example' },
        body: JSON.stringify({ message: 'hi' }),
      }),
    );
    expect(rejected.status).toBe(403);

    const allowed = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: { ...JSON_HEADERS, Origin: 'https://app.example.com' },
        body: JSON.stringify({ message: 'hi' }),
      }),
    );
    expect(allowed.status).toBe(200);
  });

  it('requires application/json Content-Type to prevent CSRF form POSTs', async () => {
    const handler = createChatHandler({
      authorize: () => actor,
      createAgent: () => makeFakeAgent(async () => ({})),
    });

    const missingCt = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        body: JSON.stringify({ message: 'hi' }),
      }),
    );
    expect(missingCt.status).toBe(415);

    const formCt = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ message: 'hi' }),
      }),
    );
    expect(formCt.status).toBe(415);

    const charsetCt = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ message: 'hi' }),
      }),
    );
    expect(charsetCt.status).toBe(200);
  });

  it('returns 401 when authorize returns null', async () => {
    const createAgent = vi.fn();
    const handler = createChatHandler({
      authorize: async () => null,
      createAgent,
    });

    const res = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: 'hi' }),
      }),
    );

    expect(res.status).toBe(401);
    expect(createAgent).not.toHaveBeenCalled();
  });

  it('returns 500 without leaking error details when authorize throws', async () => {
    const onError = vi.fn();
    const handler = createChatHandler({
      authorize: async () => {
        throw new Error('secret db connection string leaked');
      },
      createAgent: () => makeFakeAgent(async () => ({})),
      onError,
    });

    const res = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: 'hi' }),
      }),
    );

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain('secret db connection');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('returns 400 on invalid JSON or empty message', async () => {
    const handler = createChatHandler({
      authorize: () => actor,
      createAgent: () => makeFakeAgent(async () => ({})),
    });

    const badJson = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: '{invalid',
      }),
    );
    expect(badJson.status).toBe(400);

    const blankMsg = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: '   ' }),
      }),
    );
    expect(blankMsg.status).toBe(400);
  });

  it('denies client run options by default and enforces allowedClientOptions + server precedence', async () => {
    const strictHandler = createChatHandler({
      authorize: () => actor,
      createAgent: () => makeFakeAgent(async () => ({})),
    });

    const blocked = await strictHandler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          message: 'hello',
          options: { executionMode: 'autonomous' },
        }),
      }),
    );
    expect(blocked.status).toBe(400);
    expect(await blocked.json()).toMatchObject({
      error: { code: 'DISALLOWED_OPTION' },
    });

    let capturedParams: ChatRunParams | undefined;
    const optedInHandler = createChatHandler({
      authorize: () => actor,
      allowedClientOptions: ['thinkingEffort'],
      buildRunOptions: () => ({
        options: {
          modelProvider: 'anthropic',
          modelName: 'claude-haiku-5-5',
          thinkingEffort: 'low',
        },
      }),
      createAgent: () =>
        makeFakeAgent(async (params) => {
          capturedParams = params;
          return {};
        }),
    });

    const stillBlockedMode = await optedInHandler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          message: 'hello',
          options: { executionMode: 'autonomous' },
        }),
      }),
    );
    expect(stillBlockedMode.status).toBe(400);

    const allowedEffort = await optedInHandler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          message: 'hello',
          options: { thinkingEffort: 'high' },
        }),
      }),
    );
    expect(allowedEffort.status).toBe(200);
    await readSseEvents(allowedEffort);
    expect(capturedParams?.options).toEqual({
      modelProvider: 'anthropic',
      modelName: 'claude-haiku-5-5',
      thinkingEffort: 'low',
    });
  });

  it('returns 413 when body exceeds maxBodyBytes', async () => {
    const handler = createChatHandler({
      authorize: () => actor,
      createAgent: () => makeFakeAgent(async () => ({})),
      maxBodyBytes: 32,
    });

    const res = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: 'x'.repeat(100) }),
      }),
    );

    expect(res.status).toBe(413);
  });

  it('streams activity, sanitized result, and done events, then cleans up without interrupting', async () => {
    const chatId = new ObjectId();
    const ownerId = new ObjectId();
    const interrupt = vi.fn(async () => undefined);
    let agentRef: ReturnType<typeof makeFakeAgent> | undefined;

    const handler = createChatHandler({
      authorize: () => actor,
      interrupt,
      createAgent: () => {
        agentRef = makeFakeAgent(async (_params, emit) => {
          emit('Thinking...');
          await new Promise((r) => setTimeout(r, 10));
          emit('Searching tools...');
          const chat = Chat.fromJSON({
            _id: chatId,
            ownerId,
            title: 'Greeting',
            state: {
              status: AgentStatus.IDLE,
              activeTaskId: 'task-internal-1',
              stopRequested: false,
            },
            messages: [
              { role: 'user', content: 'hi', source: 'user' },
              { role: 'assistant', content: 'hello!', source: 'model' },
            ],
          });
          return { data: chat };
        });
        return agentRef;
      },
    });

    const res = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: 'hi' }),
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/event-stream; charset=utf-8');

    const events = await readSseEvents(res);
    expect(events.map((e) => e.event)).toEqual([
      'activity',
      'activity',
      'result',
      'done',
    ]);
    expect(events[0]?.data).toEqual({ activity: 'Thinking...' });
    expect(events[1]?.data).toEqual({ activity: 'Searching tools...' });

    const resultData = events[2]?.data as { chat: Record<string, unknown> };
    expect(resultData.chat.id).toBe(chatId.toHexString());
    expect(JSON.stringify(resultData.chat)).not.toContain(ownerId.toHexString());
    expect(JSON.stringify(resultData.chat)).not.toContain('task-internal-1');
    expect(JSON.stringify(resultData.chat)).not.toContain('stopRequested');

    expect(events[3]?.data).toEqual({
      chatId: chatId.toHexString(),
      status: AgentStatus.IDLE,
      interrupted: false,
    });

    expect(agentRef?.stopAgent).not.toHaveBeenCalled();
    expect(interrupt).not.toHaveBeenCalled();
    expect(agentRef?.listenerCount()).toBe(0);
  });

  it('sanitizes raw AGENT_RUN_FAILED and AGENT_MAX_ITERATIONS_REACHED return errors in all SSE fields', async () => {
    const chatId = new ObjectId();
    const handler = createChatHandler({
      authorize: () => actor,
      createAgent: () =>
        makeFakeAgent(async () => {
          const chat = Chat.fromJSON({
            _id: chatId,
            state: {
              status: AgentStatus.FAILED,
              lastError: {
                code: 'AGENT_RUN_FAILED',
                message: 'ECONNREFUSED 10.0.0.5:27017 mongodb://admin:secret@db',
                isRetryable: true,
                timestamp: new Date('2026-12-01T10:00:00.000Z'),
              },
            },
            messages: [{ role: 'user', content: 'hi', source: 'user' }],
          });
          return {
            data: chat,
            error: 'ECONNREFUSED 10.0.0.5:27017 mongodb://admin:secret@db',
          };
        }),
    });

    const res = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: 'hi' }),
      }),
    );
    const rawText = await readSseRawChunks(res);

    expect(rawText).not.toContain('ECONNREFUSED');
    expect(rawText).not.toContain('10.0.0.5');
    expect(rawText).not.toContain('mongodb://');
    expect(rawText).toContain(DEFAULT_PUBLIC_ERROR_MESSAGE);

    const maxIterHandler = createChatHandler({
      authorize: () => actor,
      createAgent: () =>
        makeFakeAgent(async () => ({
          data: Chat.fromJSON({
            _id: chatId,
            state: {
              status: AgentStatus.FAILED,
              lastError: {
                code: 'AGENT_MAX_ITERATIONS_REACHED',
                message: 'The agent loop "secret-internal-loop" reached the limit of 50 iterations',
                isRetryable: false,
                timestamp: new Date(),
              },
            },
          }),
          error: 'The agent loop "secret-internal-loop" reached the limit of 50 iterations',
          errorCode: 'AGENT_MAX_ITERATIONS_REACHED',
        })),
    });

    const maxRes = await maxIterHandler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: 'hi' }),
      }),
    );
    const maxRaw = await readSseRawChunks(maxRes);
    expect(maxRaw).not.toContain('secret-internal-loop');
    expect(maxRaw).toContain(MAX_ITERATIONS_ERROR_MESSAGE);

    const serializeError = vi.fn((err) => ({
      code: String(err.code),
      message: `mapped:${String(err.message)}`,
      isRetryable: false,
    }));
    const customErrHandler = createChatHandler({
      authorize: () => actor,
      serializeError,
      createAgent: () =>
        makeFakeAgent(async () => ({
          data: Chat.fromJSON({
            _id: chatId,
            state: {
              status: AgentStatus.FAILED,
              lastError: {
                code: 'AGENT_RUN_FAILED',
                message: 'raw-detail',
                isRetryable: false,
                timestamp: new Date(),
              },
            },
          }),
          error: 'raw-detail',
        })),
    });

    const customRes = await customErrHandler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: 'hi' }),
      }),
    );
    const customEvents = await readSseEvents(customRes);
    expect(serializeError).toHaveBeenCalledTimes(1);
    expect(customEvents[0]?.data).toEqual({
      code: 'AGENT_RUN_FAILED',
      message: 'mapped:raw-detail',
      isRetryable: false,
    });
    expect(customEvents[1]?.data).toMatchObject({
      error: 'mapped:raw-detail',
      chat: { state: { lastError: { message: 'mapped:raw-detail' } } },
    });
  });

  it('forwards safe LLM error messages and sanitizes spendingQuota in result events', async () => {
    const chatId = new ObjectId();
    const handler = createChatHandler({
      authorize: () => actor,
      createAgent: () =>
        makeFakeAgent(async () => {
          const chat = Chat.fromJSON({
            _id: chatId,
            state: {
              status: AgentStatus.FAILED,
              lastError: {
                code: 'LLM_RATE_LIMITED',
                message: 'Too many requests',
                isRetryable: true,
                timestamp: new Date('2026-12-01T10:00:00.000Z'),
              },
            },
            messages: [{ role: 'user', content: 'hi', source: 'user' }],
          });
          return {
            data: chat,
            error: 'Too many requests',
            errorCode: 'LLM_RATE_LIMITED',
            spendingQuota: {
              id: 'secret-quota-id',
              name: 'Secret Plan Name',
              mode: 'hard',
              target: 'organization',
              window: 'month',
              currency: 'USD',
              limit: 50,
              used: 50,
              limitUsd: 50,
              usedUsd: 50,
              percentage: 100,
              exhausted: true,
              expired: false,
              resetsAt: new Date('2027-01-01T00:00:00.000Z'),
            } as unknown as SpendingQuotaStatus,
          };
        }),
    });

    const res = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: 'hi' }),
      }),
    );
    const events = await readSseEvents(res);

    expect(events.map((e) => e.event)).toEqual(['error', 'result', 'done']);
    expect(events[0]?.data).toEqual({
      code: 'LLM_RATE_LIMITED',
      message: 'Too many requests',
      isRetryable: true,
    });
    expect(events[1]?.data).toMatchObject({
      error: 'Too many requests',
      errorCode: 'LLM_RATE_LIMITED',
      spendingQuota: {
        exhausted: true,
        expired: false,
        percentage: 100,
        window: 'month',
        currency: 'USD',
        limit: 50,
        used: 50,
        resetsAt: '2027-01-01T00:00:00.000Z',
      },
    });
    expect(JSON.stringify(events[1]?.data)).not.toContain('secret-quota-id');
    expect(JSON.stringify(events[1]?.data)).not.toContain('Secret Plan Name');
    expect(JSON.stringify(events[1]?.data)).not.toContain('limitUsd');
  });

  it('emits sanitized INTERNAL_ERROR when agent.run throws unexpectedly', async () => {
    const onError = vi.fn();
    const handler = createChatHandler({
      authorize: () => actor,
      onError,
      createAgent: () =>
        makeFakeAgent(async () => {
          throw new Error('mongodb://user:pass@internal-host failed');
        }),
    });

    const res = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: 'hi', chatId: 'chat-99' }),
      }),
    );

    const events = await readSseEvents(res);
    expect(events).toEqual([
      {
        event: 'error',
        data: {
          code: 'INTERNAL_ERROR',
          message: 'Agent execution failed unexpectedly',
          isRetryable: true,
        },
      },
      {
        event: 'done',
        data: {
          chatId: 'chat-99',
          interrupted: false,
        },
      },
    ]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('calls stopAgent and interrupt when request.signal aborts mid-run', async () => {
    const abortController = new AbortController();
    const interrupt = vi.fn(async () => undefined);
    let releaseRun!: () => void;
    const runBlocked = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    let agentRef: ReturnType<typeof makeFakeAgent> | undefined;

    const handler = createChatHandler({
      authorize: () => actor,
      interrupt,
      createAgent: () => {
        agentRef = makeFakeAgent(async (_params, emit) => {
          emit('Working...');
          await runBlocked;
          return { data: Chat.fromJSON({ _id: new ObjectId() }) };
        });
        return agentRef;
      },
    });

    const req = new Request('https://api.example.com/chat', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ message: 'long task', chatId: 'chat-abc' }),
      signal: abortController.signal,
    });

    const res = await handler(req);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);

    abortController.abort();
    await new Promise((r) => setTimeout(r, 20));

    expect(agentRef?.stopAgent).toHaveBeenCalledTimes(1);
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(interrupt).toHaveBeenCalledWith('chat-abc', actor);
    expect(agentRef?.listenerCount()).toBe(0);

    const next = await reader.read();
    expect(next.done).toBe(true);

    releaseRun();
    await new Promise((r) => setTimeout(r, 10));
    expect(agentRef?.stopAgent).toHaveBeenCalledTimes(1);
    expect(interrupt).toHaveBeenCalledTimes(1);
  });

  it('respects interruptOnDisconnect: false and clears heartbeat timers on cancel', async () => {
    const interrupt = vi.fn(async () => undefined);
    let releaseRun!: () => void;
    const runBlocked = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    let agentRef: ReturnType<typeof makeFakeAgent> | undefined;

    const handler = createChatHandler({
      authorize: () => actor,
      interrupt,
      interruptOnDisconnect: false,
      heartbeatMs: 10,
      createAgent: () => {
        agentRef = makeFakeAgent(async () => {
          await runBlocked;
          return {};
        });
        return agentRef;
      },
    });

    const res = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: 'work', chatId: 'chat-no-int' }),
      }),
    );

    const reader = res.body!.getReader();
    await reader.read(); // Wait for first heartbeat chunk
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 30));

    expect(agentRef?.stopAgent).toHaveBeenCalledTimes(1);
    expect(interrupt).not.toHaveBeenCalled();

    releaseRun();
  });

  it('calls stopAgent and interrupt on reader.cancel() without crashing when interrupt throws', async () => {
    const interrupt = vi.fn(async () => {
      throw new Error('transient interrupt failure should not crash');
    });
    const onError = vi.fn();
    let releaseRun!: () => void;
    const runBlocked = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    let agentRef: ReturnType<typeof makeFakeAgent> | undefined;

    const handler = createChatHandler({
      authorize: () => actor,
      interrupt,
      onError,
      createAgent: () => {
        agentRef = makeFakeAgent(async (_params, emit) => {
          emit('Running...');
          await runBlocked;
          return {};
        });
        return agentRef;
      },
    });

    const res = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: 'work', chatId: 'chat-cancel' }),
      }),
    );

    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 20));

    expect(agentRef?.stopAgent).toHaveBeenCalledTimes(1);
    expect(interrupt).toHaveBeenCalledWith('chat-cancel', actor);
    expect(onError).toHaveBeenCalledTimes(1);

    releaseRun();
  });

  it('does not call stopAgent or interrupt when cancel occurs after run finished', async () => {
    const interrupt = vi.fn(async () => undefined);
    let agentRef: ReturnType<typeof makeFakeAgent> | undefined;

    const handler = createChatHandler({
      authorize: () => actor,
      interrupt,
      createAgent: () => {
        agentRef = makeFakeAgent(async () => ({
          data: Chat.fromJSON({ _id: new ObjectId() }),
        }));
        return agentRef;
      },
    });

    const res = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: 'fast', chatId: 'chat-fast' }),
      }),
    );

    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();

    expect(agentRef?.stopAgent).not.toHaveBeenCalled();
    expect(interrupt).not.toHaveBeenCalled();
  });

  it('emits heartbeat keep-alive comments and clears the interval when finished', async () => {
    const chatId = new ObjectId();
    const handler = createChatHandler({
      authorize: () => actor,
      heartbeatMs: 15,
      createAgent: () =>
        makeFakeAgent(async () => {
          await new Promise((r) => setTimeout(r, 55));
          return { data: Chat.fromJSON({ _id: chatId }) };
        }),
    });

    const res = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: 'wait' }),
      }),
    );

    const raw = await readSseRawChunks(res);
    expect(raw).toContain(': keep-alive\n\n');
    expect(raw).toContain('event: result\n');
    expect(raw).toContain('event: done\n');
  });

  it('keeps concurrent requests isolated with fresh Agent instances', async () => {
    const createdAgents: Array<ReturnType<typeof makeFakeAgent>> = [];
    const chatIds = new Map<string, ObjectId>([
      ['user-a', new ObjectId()],
      ['user-b', new ObjectId()],
    ]);

    const handler = createChatHandler({
      authorize: (req) => {
        const userId = req.headers.get('x-user-id')!;
        return Actor.fromClaims({ userId });
      },
      createAgent: ({ actor: currentActor }) => {
        const agent = makeFakeAgent(async (params, emit) => {
          const userId = currentActor.userId!;
          emit(`${userId}:step-1`);
          await new Promise((r) =>
            setTimeout(r, userId === 'user-a' ? 25 : 10),
          );
          emit(`${userId}:step-2`);
          return {
            data: Chat.fromJSON({
              _id: chatIds.get(userId),
              messages: [
                { role: 'user', content: params.input.message, source: 'user' },
                { role: 'assistant', content: `reply-${userId}`, source: 'model' },
              ],
            }),
          };
        });
        createdAgents.push(agent);
        return agent;
      },
    });

    const [resA, resB] = await Promise.all([
      handler(
        new Request('https://api.example.com/chat', {
          method: 'POST',
          headers: { ...JSON_HEADERS, 'x-user-id': 'user-a' },
          body: JSON.stringify({ message: 'msg-a' }),
        }),
      ),
      handler(
        new Request('https://api.example.com/chat', {
          method: 'POST',
          headers: { ...JSON_HEADERS, 'x-user-id': 'user-b' },
          body: JSON.stringify({ message: 'msg-b' }),
        }),
      ),
    ]);

    const [eventsA, eventsB] = await Promise.all([
      readSseEvents(resA),
      readSseEvents(resB),
    ]);

    expect(createdAgents).toHaveLength(2);
    expect(createdAgents[0]).not.toBe(createdAgents[1]);
    expect(eventsA.map((e) => e.event)).toEqual([
      'activity',
      'activity',
      'result',
      'done',
    ]);
    expect(eventsB.map((e) => e.event)).toEqual([
      'activity',
      'activity',
      'result',
      'done',
    ]);
    expect(JSON.stringify(eventsA)).not.toContain('user-b');
    expect(JSON.stringify(eventsB)).not.toContain('user-a');
    expect(eventsA[2]?.data).toMatchObject({
      chat: { id: chatIds.get('user-a')!.toHexString() },
    });
    expect(eventsB[2]?.data).toMatchObject({
      chat: { id: chatIds.get('user-b')!.toHexString() },
    });
  });

  it('short-circuits with 499 when request is already aborted', async () => {
    const abortController = new AbortController();
    abortController.abort();
    const createAgent = vi.fn();

    const handler = createChatHandler({
      authorize: () => actor,
      createAgent,
    });

    const res = await handler(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: 'hi' }),
        signal: abortController.signal,
      }),
    );

    expect(res.status).toBe(499);
    expect(createAgent).not.toHaveBeenCalled();
  });
});
