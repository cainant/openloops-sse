import { ObjectId } from 'mongodb';
import { Actor, HttpError } from 'nanosaas/common';
import { describe, expect, it, vi } from 'vitest';
import { createInterruptHandler } from '../src';

const actor = Actor.fromClaims({ userId: new ObjectId().toHexString() });
const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('createInterruptHandler', () => {
  it('enforces POST, Origin allowlist, Content-Type, and authentication', async () => {
    const interrupt = vi.fn(async () => undefined);
    const handler = createInterruptHandler({
      authorize: (req) => (req.headers.get('authorization') ? actor : null),
      allowedOrigins: ['https://app.example.com'],
      interrupt,
    });

    const getRes = await handler(
      new Request('https://api.example.com/chat/stop', { method: 'GET' }),
    );
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('Allow')).toBe('POST');

    const badOrigin = await handler(
      new Request('https://api.example.com/chat/stop', {
        method: 'POST',
        headers: {
          ...JSON_HEADERS,
          authorization: 'Bearer tok',
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ chatId: 'c1' }),
      }),
    );
    expect(badOrigin.status).toBe(403);

    const badContentType = await handler(
      new Request('https://api.example.com/chat/stop', {
        method: 'POST',
        headers: { authorization: 'Bearer tok', 'Content-Type': 'text/plain' },
        body: JSON.stringify({ chatId: 'c1' }),
      }),
    );
    expect(badContentType.status).toBe(415);

    const unauthRes = await handler(
      new Request('https://api.example.com/chat/stop', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ chatId: 'c1' }),
      }),
    );
    expect(unauthRes.status).toBe(401);
    expect(interrupt).not.toHaveBeenCalled();
  });

  it('validates chatId and body size', async () => {
    const handler = createInterruptHandler({
      authorize: () => actor,
      interrupt: async () => undefined,
      maxBodyBytes: 24,
    });

    const missingChatId = await handler(
      new Request('https://api.example.com/chat/stop', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ chatId: '   ' }),
      }),
    );
    expect(missingChatId.status).toBe(400);

    const tooBig = await handler(
      new Request('https://api.example.com/chat/stop', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ chatId: 'x'.repeat(50) }),
      }),
    );
    expect(tooBig.status).toBe(413);
  });

  it('calls interrupt with trimmed chatId and actor and returns 200', async () => {
    const interrupt = vi.fn(async () => undefined);
    const handler = createInterruptHandler({
      authorize: () => actor,
      interrupt,
    });

    const res = await handler(
      new Request('https://api.example.com/chat/stop', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ chatId: '  chat-123  ' }),
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, chatId: 'chat-123' });
    expect(interrupt).toHaveBeenCalledWith('chat-123', actor);
  });

  it('maps HttpError status codes cleanly and hides unexpected errors', async () => {
    const onError = vi.fn();
    const handlerFor = (err: unknown) =>
      createInterruptHandler({
        authorize: () => actor,
        onError,
        interrupt: async () => {
          throw err;
        },
      });

    const req = () =>
      new Request('https://api.example.com/chat/stop', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ chatId: 'chat-123' }),
      });

    const r404 = await handlerFor(
      new HttpError({ statusCode: 404, errorMessage: '{{resource_not_found}}' }),
    )(req());
    expect(r404.status).toBe(404);

    const r400 = await handlerFor(
      new HttpError({ statusCode: 400, errorMessage: '{{invalid_object_id}}' }),
    )(req());
    expect(r400.status).toBe(400);

    const r500 = await handlerFor(new Error('secret db string'))(req());
    expect(r500.status).toBe(500);
    expect(JSON.stringify(await r500.json())).not.toContain('secret db string');
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
