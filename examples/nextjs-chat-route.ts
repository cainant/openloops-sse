import { Actor, configure } from 'nanosaas/common';
import { Agent } from 'openloops/core';
import { inputGuards } from 'openloops/guardrails';
import { AgiLoop } from 'openloops/loops';
import { createChatHandler } from 'openloops-sse';

configure({ appName: 'openloops' });

async function verifySession(_request: Request): Promise<Actor | null> {
  throw new Error('Replace verifySession() with your real session verification logic');
}

// app/api/chat/route.ts
export const POST = createChatHandler({
  authorize: verifySession,
  heartbeatMs: 15_000,
  allowedOrigins: ['https://app.example.com'],
  allowedClientOptions: ['thinkingEffort'],
  createAgent: () =>
    new Agent({
      loop: new AgiLoop(),
      guards: [inputGuards.blockCard],
    }),
});
