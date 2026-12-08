import { Actor, configure } from 'nanosaas/common';
import { createInterruptHandler } from 'openloops-sse';

configure({ appName: 'openloops' });

async function verifySession(_request: Request): Promise<Actor | null> {
  throw new Error('Replace verifySession() with your real session verification logic');
}

// app/api/chat/stop/route.ts
export const POST = createInterruptHandler({
  authorize: verifySession,
  allowedOrigins: ['https://app.example.com'],
});
