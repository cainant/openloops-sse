import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebHandler } from './handlers/types';

export type NodeHttpHandler = (
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void>;

function buildRequestUrl(req: IncomingMessage): URL {
  const socket = req.socket as { encrypted?: boolean } | undefined;
  const protocol = socket?.encrypted ? 'https' : 'http';
  const host =
    typeof req.headers.host === 'string' && req.headers.host.length > 0
      ? req.headers.host
      : 'localhost';
  const rawUrl = req.url ?? '/';

  try {
    return new URL(rawUrl, `${protocol}://${host}`);
  } catch {
    return new URL('/', `${protocol}://${host}`);
  }
}

function toWebHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else if (typeof value === 'string') {
      headers.set(key, value);
    }
  }
  return headers;
}

/**
 * Wraps a Node `IncomingMessage` as a Web `ReadableStream<Uint8Array>` without
 * calling `req.destroy()` on `cancel()`. Instead, cancelling stops reading and
 * drains remaining request bytes via `req.resume()` so early HTTP responses
 * (such as `413` or `415`) are flushed cleanly without triggering a disconnect abort.
 */
interface WebBodyHandle {
  stream: ReadableStream<Uint8Array>;
  release: () => void;
}

function reqToWebBody(req: IncomingMessage): WebBodyHandle {
  const encoder = new TextEncoder();
  let done = false;
  let detachListeners = (): void => {};
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

  const finish = () => {
    if (done) return;
    done = true;
    detachListeners();
  };

  const release = () => {
    if (done) return;
    finish();
    try {
      streamController?.error(new Error('Request body released'));
    } catch {
      // Stream may already be closed, errored, or cancelled
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (req.readableEnded) {
        done = true;
        controller.close();
        return;
      }

      streamController = controller;

      const onData = (chunk: Buffer | string) => {
        if (done) return;
        const bytes =
          typeof chunk === 'string'
            ? encoder.encode(chunk)
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        try {
          controller.enqueue(bytes);
        } catch {
          finish();
          return;
        }
        if ((controller.desiredSize ?? 1) <= 0) {
          req.pause();
        }
      };

      const onEnd = () => {
        if (done) return;
        finish();
        try {
          controller.close();
        } catch {
          // Stream may already be closed
        }
      };

      const onError = (error: Error) => {
        if (done) return;
        finish();
        try {
          controller.error(error);
        } catch {
          // Stream may already be errored or closed
        }
      };

      const onClose = () => {
        if (done) return;
        finish();
        if (req.complete) {
          try {
            controller.close();
          } catch {
            // Stream may already be closed
          }
        } else {
          try {
            controller.error(new Error('Request aborted'));
          } catch {
            // Stream may already be errored or closed
          }
        }
      };

      detachListeners = () => {
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        req.off('close', onClose);
      };

      req.on('data', onData);
      req.once('end', onEnd);
      req.once('error', onError);
      req.once('close', onClose);
      req.pause();
    },

    pull() {
      if (!done) {
        req.resume();
      }
    },

    cancel() {
      if (done) return;
      finish();
      if (!req.complete && !req.destroyed) {
        req.resume();
      }
    },
  });

  return { stream, release };
}

function writeResponseHeaders(res: ServerResponse, response: Response): void {
  res.statusCode = response.status;

  const setCookies =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];
  if (setCookies.length > 0) {
    res.setHeader('set-cookie', setCookies);
  }

  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') return;
    res.setHeader(key, value);
  });
}

function waitForDrain(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const cleanup = () => {
      res.off('drain', onEvent);
      res.off('close', onEvent);
      res.off('error', onEvent);
    };
    const onEvent = () => {
      cleanup();
      resolve();
    };
    res.once('drain', onEvent);
    res.once('close', onEvent);
    res.once('error', onEvent);
  });
}

/**
 * Adapts a Web Standard `(request: Request) => Promise<Response>` handler to Node.js's
 * native `node:http` `(req, res)` signature without external dependencies.
 *
 * Properly aborts the Web `Request.signal` only on client disconnects (`res` `'close'` before
 * `writableEnded` or a destroyed socket), cancels `response.body` readers immediately on abort,
 * and allows early `413`/`415` rejections to flush cleanly without hanging the socket.
 */
export function toNodeHandler(handler: WebHandler): NodeHttpHandler {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const controller = new AbortController();
    let releaseReqBody: (() => void) | undefined;

    const onResClose = () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    };

    res.on('close', onResClose);

    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const hasBody = method !== 'GET' && method !== 'HEAD';
      const reqBody = hasBody ? reqToWebBody(req) : undefined;
      releaseReqBody = reqBody?.release;
      const body = reqBody ? (reqBody.stream as unknown as BodyInit) : undefined;

      const requestInit = {
        method,
        headers: toWebHeaders(req),
        signal: controller.signal,
        ...(body !== undefined ? { body, duplex: 'half' } : {}),
      } as RequestInit;

      const webRequest = new Request(buildRequestUrl(req), requestInit);
      const response = await handler(webRequest);

      if (res.destroyed || controller.signal.aborted) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }

      writeResponseHeaders(res, response);

      if (!response.body) {
        res.end();
        return;
      }

      if (typeof res.flushHeaders === 'function') {
        res.flushHeaders();
      }

      const reader = response.body.getReader();
      const onAbortRead = () => {
        void reader.cancel().catch(() => undefined);
      };
      controller.signal.addEventListener('abort', onAbortRead, { once: true });

      let streamFailed = false;
      try {
        while (true) {
          if (controller.signal.aborted || res.destroyed) {
            await reader.cancel().catch(() => undefined);
            break;
          }

          const { done, value } = await reader.read();
          if (done) break;

          if (value && value.byteLength > 0) {
            if (res.destroyed || controller.signal.aborted) {
              await reader.cancel().catch(() => undefined);
              break;
            }
            const canContinue = res.write(value);
            if (!canContinue && !res.destroyed && !controller.signal.aborted) {
              await waitForDrain(res);
            }
          }
        }
      } catch {
        streamFailed = true;
        await reader.cancel().catch(() => undefined);
      } finally {
        controller.signal.removeEventListener('abort', onAbortRead);
        reader.releaseLock();
      }

      if (streamFailed) {
        if (!res.destroyed) {
          res.destroy();
        }
        return;
      }

      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch {
      if (!res.headersSent && !res.destroyed) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({
            error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
          }),
        );
      } else if (!res.destroyed) {
        res.destroy();
      }
    } finally {
      res.off('close', onResClose);
      releaseReqBody?.();
      if (!req.complete && !req.destroyed) {
        req.resume();
      }
    }
  };
}
