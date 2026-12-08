import { createServer } from 'node:http';
import { Actor, configure } from 'nanosaas/common';
import { Agent } from 'openloops/core';
import { AgiLoop } from 'openloops/loops';
import { listMcpServersByUser } from 'openloops/mcps';
import {
  createChatHandler,
  createInterruptHandler,
  toPublicMcpServer,
} from 'openloops-sse';
import { toNodeHandler } from 'openloops-sse/node';

configure({ appName: 'openloops' });

async function verifySession(_request: Request): Promise<Actor | null> {
  throw new Error('Replace verifySession() with your real session verification logic');
}

const handleChat = toNodeHandler(
  createChatHandler({
    authorize: verifySession,
    heartbeatMs: 15_000,
    createAgent: () => new Agent({ loop: new AgiLoop() }),
  }),
);

const handleStop = toNodeHandler(
  createInterruptHandler({ authorize: verifySession }),
);

const server = createServer(async (req, res) => {
  const path = (req.url ?? '/').split('?')[0];

  if (path === '/api/chat' && req.method === 'POST') {
    await handleChat(req, res);
    return;
  }

  if (path === '/api/chat/stop' && req.method === 'POST') {
    await handleStop(req, res);
    return;
  }

  if (path === '/api/mcps' && req.method === 'GET') {
    const actor = await verifySession(
      new Request('http://localhost/api/mcps', {
        headers: req.headers as Record<string, string>,
      }),
    );
    if (!actor) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED' } }));
      return;
    }

    const page = await listMcpServersByUser({ actor });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        items: page.items.map((item) => toPublicMcpServer(item)),
        hasMore: page.hasMore,
      }),
    );
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
});

server.listen(3000, () => {
  console.log('Listening on http://localhost:3000');
});
