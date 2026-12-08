# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-07

### Added

- Web Standard `createChatHandler` (`(request: Request) => Promise<Response>`) streaming `agent.onActivity()` updates over Server-Sent Events (`activity`, `result`, `error`, `done`).
- CSRF protection requiring `Content-Type: application/json` (`415`) and optional `allowedOrigins` (`403`), plus deny-by-default `allowedClientOptions` (`[]`) and optional `interruptOnDisconnect`.
- Automatic disconnect cancellation listening to both `request.signal` and `ReadableStream.cancel()`, calling `agent.stopAgent()` and `Agent.interruptExecution(chatId, actor)` with deterministic timer/listener cleanup.
- Web Standard `createInterruptHandler` endpoint for explicit stop controls (`POST { chatId }`).
- Zero-dependency `toNodeHandler` adapter exported at `openloops-sse/node` for native `node:http` servers, with reader cancellation on disconnect and unread request draining.
- Strict allowlisted public serializers: `toPublicChat`, `toPublicMessage`, `toPublicError`, `toPublicSpendingQuota`, `toPublicMcpServer`, and `maskHeaders` that prevent leaks of raw internal errors, credentials, `headersCipher`, raw `history` manifests, and internal agent state.
- Pure Web Standard SSE formatting utilities (`formatSseEvent`, `formatSseComment`, `SSE_HEADERS`) with CR/LF frame injection sanitization.
