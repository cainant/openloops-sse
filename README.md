# openloops-sse

[![CI](https://github.com/cainant/openloops-sse/actions/workflows/ci.yml/badge.svg)](https://github.com/cainant/openloops-sse/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/openloops-sse.svg)](https://www.npmjs.com/package/openloops-sse)
[![Provenance](https://img.shields.io/badge/npm-provenance-brightgreen.svg)](https://docs.npmjs.com/generating-provenance-statements)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

Zero-dependency **Web Standard Server-Sent Events (SSE) handler** and **strict allowlisted public serializers** for [`openloops`](https://github.com/jbarcosdev/openloops) AI agents.

Works natively with **Next.js App Router**, **Hono**, **Bun**, and **Node.js 22+**.

---

## Why `openloops-sse`?

`openloops` is a powerful TypeScript agent harness, and its [integration guide](https://github.com/jbarcosdev/openloops/blob/main/docs/integration-guide.md) intentionally leaves three backend integration concerns to your application:

1. **No HTTP transport layer:** `openloops` exposes use cases and the `Agent` class, while your backend owns HTTP handlers, authentication, and `Actor` resolution.
2. **No built-in SSE streaming or disconnect cleanup:** `agent.run()` resolves when the turn ends, so progress must be streamed from `agent.onActivity()` over SSE and cancelled cleanly via `agent.stopAgent()` + `Agent.interruptExecution()` when the client disconnects.
3. **No built-in frontend-safe serializers:** Sending raw `chat.toJSON()` or `McpServer` records to a client exposes internal task/trace/ownership state, raw internal error messages, clear-text `headers` credentials, `headersCipher`, and full `history` manifests.

`openloops-sse` solves all three in a small, strictly typed, zero-runtime-dependency companion package. The root entrypoint (`openloops-sse`) keeps zero eager runtime imports from `openloops` (`Agent.interruptExecution` is dynamically imported only on disconnect/interrupt), so serializers and SSE formatters never pull in MongoDB or Node runtime modules at import time.

---

## Installation

```bash
npm install openloops-sse openloops nanosaas
```

Requires **Node.js >= 22.0.0**, `openloops ^0.27.0`, and `nanosaas ^0.15.0`.

---

## Quickstarts

### Next.js App Router (`app/api/chat/route.ts` & `app/api/chat/stop/route.ts`)

```ts
import { Actor, configure } from 'nanosaas/common';
import { Agent } from 'openloops/core';
import { inputGuards } from 'openloops/guardrails';
import { AgiLoop } from 'openloops/loops';
import { createChatHandler } from 'openloops-sse';

configure({ appName: 'openloops' });

async function verifySession(_request: Request): Promise<Actor | null> {
  throw new Error('Replace verifySession() with your real session verification logic');
}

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
```

### Hono

```ts
import { Hono } from 'hono';
import { Agent } from 'openloops/core';
import { AgiLoop } from 'openloops/loops';
import { createChatHandler, createInterruptHandler } from 'openloops-sse';

const chatHandler = createChatHandler({
  authorize: verifySession,
  allowedOrigins: ['https://app.example.com'],
  createAgent: () => new Agent({ loop: new AgiLoop() }),
});

const stopHandler = createInterruptHandler({
  authorize: verifySession,
  allowedOrigins: ['https://app.example.com'],
});

const app = new Hono();
app.post('/api/chat', (c) => chatHandler(c.req.raw));
app.post('/api/chat/stop', (c) => stopHandler(c.req.raw));
```

### Node.js 22+ (`node:http`)

Use the `openloops-sse/node` subpath adapter, which handles streaming backpressure, cancels upstream stream readers immediately on client disconnect, and drains unread bodies on early rejections:

```ts
import { createServer } from 'node:http';
import { Agent } from 'openloops/core';
import { AgiLoop } from 'openloops/loops';
import { createChatHandler } from 'openloops-sse';
import { toNodeHandler } from 'openloops-sse/node';

const handler = toNodeHandler(
  createChatHandler({
    authorize: verifySession,
    createAgent: () => new Agent({ loop: new AgiLoop() }),
  }),
);

createServer(handler).listen(3000);
```

See full examples in [`examples/`](examples/).

---

## SSE Event Protocol

`createChatHandler` opens a `text/event-stream; charset=utf-8` stream and emits typed SSE events:

| Event | Payload | When emitted |
| --- | --- | --- |
| `activity` | `{ activity: string }` | Whenever `agent.onActivity()` reports a new step label. |
| `error` | `{ code: string, message: string, isRetryable: boolean }` | When `agent.run()` finishes with an error or throws unexpectedly. |
| `result` | `{ chat?: PublicChat, error?: string, errorCode?: string, usageLimit?, spendingQuota?: PublicSpendingQuota }` | Once `agent.run()` resolves with the serialized `PublicChat`. |
| `done` | `{ chatId?: string, status?: AgentStatus, interrupted: boolean }` | Final frame before the stream closes. |

Optional `: keep-alive` SSE comments are emitted every `heartbeatMs` milliseconds when configured.

---

## Safe Public Serializers

All serializers use **strict allowlisting** (never spreading raw entity properties), so unrecognized or future internal fields cannot accidentally leak.

### `toPublicChat(chat, options?)`, `toPublicMessage(message)`, `toPublicError(...)`, `toPublicSpendingQuota(...)`

| Exposed | Stripped / Redacted |
| --- | --- |
| `id`, `title`, `createdAt`, `updatedAt` | `ownerId`, `organizationId`, `createdBy`, `updatedBy`, `deletedAt`, `deletedBy`, `__v`, `sharedWith` |
| `state.status`, `state.language`, sanitized `state.lastError` | `state.activeTaskId`, `state.stopRequested`, `state.currentActivity`, `activityListener`, raw `AGENT_RUN_FAILED` / loop names |
| `messages[]` (`id`, `role`, `content`, `source`, `answerId`, `excludeFromContext`, `createdAt`) | `tasks`, `pendingTraces`, `clearedFields`, raw `_id` |
| Optional `settings` (`includeSettings: true`) | `settings.loopName` |
| `spendingQuota`: `exhausted`, `expired`, `percentage`, `window`, `currency`, `limit`, `used`, `resetsAt` | Quota DB `id`, admin `name`, `target`, `mode`, `limitUsd`, `usedUsd` |

Only `LLM_*` error codes plus `USAGE_LIMIT_REACHED`, `SPENDING_QUOTA_REACHED`, and `QUOTA_CHECK_FAILED` forward Openloops' user-facing message by default. Internal errors (`AGENT_RUN_FAILED`, `AGENT_NODE_NOT_FOUND`, `AGENT_MAX_ITERATIONS_REACHED`, thrown exceptions) are replaced with safe generic messages unless you opt in with `serializeError`.

Pass `{ includeExcluded: false }` to hide guardrail/autonomous messages marked `excludeFromContext: true`.

### `toPublicMcpServer(server, options?)` & `maskHeaders(headers, options?)`

| Exposed | Stripped / Redacted |
| --- | --- |
| `id`, `name`, `type`, `environment`, `trust`, `status`, `approvedHash` | Raw `headers` secret values (masked to `'********'`, `'names-only'`, or `'omit'`) |
| `latestManifestHash` (derived from `history[0]?.hash ?? null`) | `headersCipher`, raw `history` array, `instructions`, `inputSchema`, `annotations` |
| `lastError` (header values, auth tokens, query values, and >=16-char URL path segments scrubbed) | `ownerId`, `createdBy`, `updatedBy`, `deletedAt`, `__v`, `mcpClient` |
| Optional `toolCount` (`true` by default) and `tools` summary (`includeToolSummary: true`) | `url` by default (pass `includeUrl: true` for origin-only `scheme://host[:port]` without path, query, or userinfo) |

---

## Security & Cancellation Guarantees

- **Fresh `Agent` per request:** `createAgent(ctx)` is invoked once per authorized request, adhering to Openloops' rule never to share an `Agent` instance across concurrent runs.
- **CSRF defense:** Both handlers require `Content-Type: application/json` (`415` otherwise) and support `allowedOrigins` (`403` on cross-origin mismatches).
- **Deny-by-default client options:** `allowedClientOptions` defaults to `[]`, preventing clients from switching models or enabling `executionMode: 'autonomous'`. `loopName` is always rejected, and `buildRunOptions` always takes precedence.
- **Authorization first:** `authorize(request)` runs before parsing/executing; returning `null` yields `401` and never constructs an `Agent`.
- **Bounded request bodies:** Both `createChatHandler` (1 MiB default) and `createInterruptHandler` (16 KiB default) enforce `maxBodyBytes` on streamed chunks (not only `Content-Length`), returning `413` cleanly.
- **Disconnect cancellation:** Listens to both `request.signal` (`abort`) and `ReadableStream.cancel()`. On client disconnect during an active run, calls `agent.stopAgent()` and (when `chatId` is present and `interruptOnDisconnect !== false`) `Agent.interruptExecution(chatId, actor)`, then cleans up all listeners and heartbeat timers. Note: because `Agent.interruptExecution` writes `stopRequested: true` asynchronously on the chat record, an immediate reconnect on the same `chatId` could race with an in-flight interrupt; set `interruptOnDisconnect: false` and rely on an explicit stop endpoint if your UI auto-retries aggressively.
- **CR/LF injection protection:** `formatSseEvent` and `formatSseComment` strip `\r` and `\n` from event names, IDs, and comments.

---

## License

[Apache-2.0](LICENSE)
