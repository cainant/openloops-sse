import { EventEmitter } from 'node:events';
import {
  Agent as HttpAgent,
  createServer,
  request as httpRequest,
  type Server,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { ObjectId } from 'mongodb';
import { Actor } from 'nanosaas/common';
import { AgentStatus } from 'openloops/core';
import { Chat } from 'openloops/chats';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatHandler, type AgentLike } from '../src';
import { toNodeHandler } from '../src/node';

const actor = Actor.fromClaims({ userId: new ObjectId().toHexString() });

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

describe('toNodeHandler', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(closeServer));
  });

  it('streams SSE events over a real node:http server', async () => {
    const interrupt = vi.fn(async () => undefined);
    const stopSpy = vi.fn();

    const chatHandler = createChatHandler({
      authorize: () => actor,
      interrupt,
      createAgent: () => {
        let listeners: Array<(activity: string) => void> = [];
        const agent: AgentLike = {
          onActivity(listener) {
            listeners.push(listener);
            return () => {
              listeners = listeners.filter((c) => c !== listener);
            };
          },
          stopAgent: stopSpy,
          async run() {
            for (const listener of listeners) listener('Node streaming...');
            await new Promise((r) => setTimeout(r, 15));
            return {
              data: Chat.fromJSON({
                _id: new ObjectId(),
                state: { status: AgentStatus.IDLE },
                messages: [{ role: 'assistant', content: 'Done!', source: 'model' }],
              }),
            };
          },
        };
        return agent;
      },
    });

    const server = createServer(toNodeHandler(chatHandler));
    servers.push(server);
    const baseUrl = await listen(server);

    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hello' }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    const text = await res.text();
    expect(text).toContain('event: activity\ndata: {"activity":"Node streaming..."}\n\n');
    expect(text).toContain('event: result\n');
    expect(text).toContain('event: done\n');
    expect(stopSpy).not.toHaveBeenCalled();
    expect(interrupt).not.toHaveBeenCalled();
  });

  it('aborts the SSE run when the HTTP client disconnects mid-stream', async () => {
    const interrupt = vi.fn(async () => undefined);
    const stopSpy = vi.fn();
    let releaseRun!: () => void;
    const runBlocked = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });

    const chatHandler = createChatHandler({
      authorize: () => actor,
      interrupt,
      createAgent: () => {
        let listeners: Array<(activity: string) => void> = [];
        return {
          onActivity(listener) {
            listeners.push(listener);
            return () => {
              listeners = listeners.filter((c) => c !== listener);
            };
          },
          stopAgent: stopSpy,
          async run() {
            for (const listener of listeners) listener('Step 1');
            await runBlocked;
            return {};
          },
        };
      },
    });

    const server = createServer(toNodeHandler(chatHandler));
    servers.push(server);
    const baseUrl = await listen(server);

    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'run', chatId: 'node-abort-chat' }),
      signal: ac.signal,
    });

    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);

    ac.abort();
    await new Promise((r) => setTimeout(r, 50));

    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(interrupt).toHaveBeenCalledWith('node-abort-chat', actor);

    releaseRun();
  });

  it('cancels response stream reader even when wrapped handler ignores request.signal', async () => {
    const streamCancelled = vi.fn();

    const customHandler = async (_req: Request): Promise<Response> => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: start\n\n'));
          // Intentionally never closes and ignores req.signal
        },
        cancel() {
          streamCancelled();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    };

    const server = createServer(toNodeHandler(customHandler));
    servers.push(server);
    const baseUrl = await listen(server);

    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/stream`, { signal: ac.signal });
    const reader = res.body!.getReader();
    await reader.read();

    ac.abort();
    await new Promise((r) => setTimeout(r, 50));

    expect(streamCancelled).toHaveBeenCalledTimes(1);
  });

  it('handles GET/HEAD requests, multi-value set-cookie headers, and handler throws', async () => {
    const multiCookieHandler = async (req: Request): Promise<Response> => {
      if (req.url.endsWith('/boom')) {
        throw new Error('unhandled boom');
      }
      const headers = new Headers();
      headers.append('set-cookie', 'a=1; Path=/');
      headers.append('set-cookie', 'b=2; Path=/');
      return new Response(req.method === 'HEAD' ? null : 'ok', {
        status: 200,
        headers,
      });
    };

    const server = createServer(toNodeHandler(multiCookieHandler));
    servers.push(server);
    const baseUrl = await listen(server);

    const getRes = await fetch(`${baseUrl}/ok`, { method: 'GET' });
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe('ok');
    expect(getRes.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);

    const headRes = await fetch(`${baseUrl}/ok`, { method: 'HEAD' });
    expect(headRes.status).toBe(200);

    const boomRes = await fetch(`${baseUrl}/boom`, { method: 'GET' });
    expect(boomRes.status).toBe(500);
    expect(await boomRes.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
  });

  it('pauses writing chunks when ServerResponse signals backpressure until drain fires', async () => {
    const writes: string[] = [];
    const req = Object.assign(new EventEmitter(), {
      method: 'GET',
      url: '/stream',
      headers: { host: 'localhost' },
      socket: { encrypted: false },
      complete: true,
      destroyed: false,
      resume: vi.fn(),
    });

    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader: vi.fn(),
      flushHeaders: vi.fn(() => {
        res.headersSent = true;
      }),
      write: vi.fn((chunk: Uint8Array) => {
        writes.push(Buffer.from(chunk).toString('utf8'));
        if (writes.length === 1) {
          setTimeout(() => res.emit('drain'), 15);
          return false;
        }
        return true;
      }),
      end: vi.fn(() => {
        res.writableEnded = true;
      }),
      destroy: vi.fn(() => {
        res.destroyed = true;
      }),
    });

    const twoChunkHandler = async (): Promise<Response> => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('chunk-1\n'));
          controller.enqueue(new TextEncoder().encode('chunk-2\n'));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const nodeHandler = toNodeHandler(twoChunkHandler);
    await nodeHandler(req as any, res as any);

    expect(writes).toEqual(['chunk-1\n', 'chunk-2\n']);
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('returns 415 and 413 (Content-Length and chunked) cleanly without hanging, and keeps serving next requests', async () => {
    const server = createServer(
      toNodeHandler(
        createChatHandler({
          authorize: () => actor,
          maxBodyBytes: 64,
          createAgent: () => ({
            onActivity: () => () => {},
            stopAgent: () => {},
            async run() {
              return {
                data: Chat.fromJSON({
                  _id: new ObjectId(),
                  state: { status: AgentStatus.IDLE },
                  messages: [{ role: 'assistant', content: 'still alive', source: 'model' }],
                }),
              };
            },
          }),
        }),
      ),
    );
    servers.push(server);
    const baseUrl = await listen(server);
    const parsed = new URL(baseUrl);

    const rawPost = (
      headers: Record<string, string>,
      chunks: string[],
    ): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: parsed.hostname,
            port: parsed.port,
            path: '/api/chat',
            method: 'POST',
            headers,
          },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              body += chunk;
            });
            res.on('end', () => {
              resolve({ status: res.statusCode ?? 0, body });
            });
          },
        );
        req.on('error', reject);
        for (const chunk of chunks) {
          req.write(chunk);
        }
        req.end();
      });

    // 1. text/plain 20 bytes -> 415
    const r415Small = await rawPost(
      { 'Content-Type': 'text/plain', 'Content-Length': '20' },
      [JSON.stringify({ message: 'hi' }).padEnd(20, ' ')],
    );
    expect(r415Small.status).toBe(415);

    // 2. text/plain ~256 KB -> 415
    const bigPlain = 'x'.repeat(256 * 1024);
    const r415Large = await rawPost(
      {
        'Content-Type': 'text/plain',
        'Content-Length': String(Buffer.byteLength(bigPlain)),
      },
      [bigPlain],
    );
    expect(r415Large.status).toBe(415);

    // 3. JSON with Content-Length > 64 -> 413
    const bigJson = JSON.stringify({ message: 'a'.repeat(200) });
    const r413Len = await rawPost(
      {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(bigJson)),
      },
      [bigJson],
    );
    expect(r413Len.status).toBe(413);

    // 4. Chunked JSON > 64 (no Content-Length) -> 413
    const r413Chunked = await rawPost(
      { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
      ['{"message":"', 'b'.repeat(40), 'c'.repeat(40), '"}'],
    );
    expect(r413Chunked.status).toBe(413);

    // 5. Next valid request on the same server succeeds cleanly
    const followUp = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hello again' }),
    });
    expect(followUp.status).toBe(200);
    const sseText = await followUp.text();
    expect(sseText).toContain('still alive');
    expect(sseText).toContain('event: done\n');
  });

  it('drains large unread bodies on early 401/405 rejections without stalling keep-alive reuse', async () => {
    const server = createServer(
      toNodeHandler(
        createChatHandler({
          authorize: (req) => (req.headers.get('authorization') === 'Bearer ok' ? actor : null),
          createAgent: () => ({
            onActivity: () => () => {},
            stopAgent: () => {},
            async run() {
              return {
                data: Chat.fromJSON({
                  _id: new ObjectId(),
                  state: { status: AgentStatus.IDLE },
                  messages: [{ role: 'assistant', content: 'reused socket ok', source: 'model' }],
                }),
              };
            },
          }),
        }),
      ),
    );
    servers.push(server);
    let connectionCount = 0;
    server.on('connection', () => {
      connectionCount += 1;
    });
    const baseUrl = await listen(server);
    const parsed = new URL(baseUrl);
    const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 });

    const sendOnAgent = (
      method: string,
      headers: Record<string, string>,
      payload: string,
    ): Promise<{ status: number; body: string; reusedSocket: boolean }> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: parsed.hostname,
            port: parsed.port,
            path: '/api/chat',
            method,
            agent,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(payload)),
              ...headers,
            },
          },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              body += chunk;
            });
            res.on('end', () => {
              resolve({ status: res.statusCode ?? 0, body, reusedSocket: req.reusedSocket });
            });
          },
        );
        req.on('error', reject);
        req.end(payload);
      });

    try {
      const largePayload = JSON.stringify({ message: 'x'.repeat(1024 * 1024) });

      // 1. 401 before body read with ~1 MiB payload must still drain socket cleanly
      const res401 = await sendOnAgent('POST', {}, largePayload);
      expect(res401.status).toBe(401);

      // 2. 405 before body read with ~1 MiB payload on same single-socket keep-alive agent
      const res405 = await sendOnAgent('PUT', { Authorization: 'Bearer ok' }, largePayload);
      expect(res405.status).toBe(405);
      expect(res405.reusedSocket).toBe(true);

      // 3. Subsequent authorized SSE request on the exact same keep-alive socket must succeed
      const res200 = await sendOnAgent(
        'POST',
        { Authorization: 'Bearer ok' },
        JSON.stringify({ message: 'hello on reused keep-alive socket' }),
      );
      expect(res200.status).toBe(200);
      expect(res200.reusedSocket).toBe(true);
      expect(res200.body).toContain('reused socket ok');
      expect(res200.body).toContain('event: done\n');
      expect(connectionCount).toBe(1);
    } finally {
      agent.destroy();
    }
  });

  it('returns 413 cleanly (no ECONNRESET) for a 4 MiB Content-Length payload and reuses keep-alive socket after completed 413', async () => {
    const server = createServer(
      toNodeHandler(
        createChatHandler({
          authorize: () => actor,
          maxBodyBytes: 64,
          createAgent: () => ({
            onActivity: () => () => {},
            stopAgent: () => {},
            async run() {
              return {
                data: Chat.fromJSON({
                  _id: new ObjectId(),
                  state: { status: AgentStatus.IDLE },
                  messages: [{ role: 'assistant', content: 'after 413 ok', source: 'model' }],
                }),
              };
            },
          }),
        }),
      ),
    );
    servers.push(server);
    let connectionCount = 0;
    server.on('connection', () => {
      connectionCount += 1;
    });
    const baseUrl = await listen(server);
    const parsed = new URL(baseUrl);
    const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 });

    const sendOnAgent = (
      headers: Record<string, string>,
      payload: string,
    ): Promise<{ status: number; body: string; reusedSocket: boolean }> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: parsed.hostname,
            port: parsed.port,
            path: '/api/chat',
            method: 'POST',
            agent,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(payload)),
              ...headers,
            },
          },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              body += chunk;
            });
            res.on('end', () => {
              resolve({ status: res.statusCode ?? 0, body, reusedSocket: req.reusedSocket });
            });
          },
        );
        req.on('error', reject);
        req.end(payload);
      });

    const fourMiBPayload = JSON.stringify({ message: 'x'.repeat(4 * 1024 * 1024) });

    try {
      // 1. Deterministic keep-alive reuse after completed 413 (payload fits in send buffer)
      const small413Payload = JSON.stringify({ message: 'x'.repeat(1024) });
      const resSmall413 = await sendOnAgent({}, small413Payload);
      expect(resSmall413.status).toBe(413);
      expect((JSON.parse(resSmall413.body) as { error: { code: string } }).error.code).toBe(
        'PAYLOAD_TOO_LARGE',
      );

      const resAfterSmall413 = await sendOnAgent(
        {},
        JSON.stringify({ message: 'hello after small 413' }),
      );
      expect(resAfterSmall413.status).toBe(200);
      expect(resAfterSmall413.reusedSocket).toBe(true);
      expect(resAfterSmall413.body).toContain('after 413 ok');
      expect(resAfterSmall413.body).toContain('event: done\n');
      expect(connectionCount).toBe(1);

      // 2. Large 4 MiB Content-Length 413 without ECONNRESET (Node client may close socket on early 413)
      const res413 = await sendOnAgent({}, fourMiBPayload);
      expect(res413.status).toBe(413);
      expect((JSON.parse(res413.body) as { error: { code: string } }).error.code).toBe(
        'PAYLOAD_TOO_LARGE',
      );

      const res200 = await sendOnAgent({}, JSON.stringify({ message: 'hello after 4MiB 413' }));
      expect(res200.status).toBe(200);
      expect(res200.body).toContain('after 413 ok');
      expect(res200.body).toContain('event: done\n');
    } finally {
      agent.destroy();
    }

    const fetchRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: fourMiBPayload,
    });
    expect(fetchRes.status).toBe(413);
    expect(((await fetchRes.json()) as { error: { code: string } }).error.code).toBe(
      'PAYLOAD_TOO_LARGE',
    );
  }, 15_000);
});
