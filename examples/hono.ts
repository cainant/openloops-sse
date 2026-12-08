import { Hono } from 'hono';
import { Actor, configure } from 'nanosaas/common';
import { Agent } from 'openloops/core';
import { AgiLoop } from 'openloops/loops';
import { createChatHandler, createInterruptHandler } from 'openloops-sse';

configure({ appName: 'openloops' });

async function verifySession(_request: Request): Promise<Actor | null> {
  throw new Error('Replace verifySession() with your real session verification logic');
}

const chatHandler = createChatHandler({
  authorize: verifySession,
  heartbeatMs: 15_000,
  allowedOrigins: ['https://app.example.com'],
  createAgent: () => new Agent({ loop: new AgiLoop() }),
});

const interruptHandler = createInterruptHandler({
  authorize: verifySession,
  allowedOrigins: ['https://app.example.com'],
});

const app = new Hono();

app.post('/api/chat', (c) => chatHandler(c.req.raw));
app.post('/api/chat/stop', (c) => interruptHandler(c.req.raw));

export default app;
