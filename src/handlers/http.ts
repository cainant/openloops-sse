const JSON_MEDIA_TYPE_PATTERN = /^application\/(?:[\w.+-]+\+)?json$/;

export interface JsonErrorBody {
  error: {
    code: string;
    message: string;
  };
}

export function mergeHeaders(
  base: Record<string, string>,
  extra?: HeadersInit,
): Headers {
  const headers = new Headers(base);
  if (extra) {
    new Headers(extra).forEach((value, key) => {
      headers.set(key, value);
    });
  }
  return headers;
}

export function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: HeadersInit,
): Response {
  const headers = mergeHeaders(
    {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
    extraHeaders,
  );

  return new Response(JSON.stringify(body), { status, headers });
}

export function jsonErrorResponse(
  status: number,
  code: string,
  message: string,
  extraHeaders?: HeadersInit,
): Response {
  return jsonResponse(status, { error: { code, message } } satisfies JsonErrorBody, extraHeaders);
}

export function checkAllowedOrigin(
  request: Request,
  allowedOrigins?: readonly string[],
  extraHeaders?: HeadersInit,
): Response | null {
  if (!allowedOrigins || allowedOrigins.length === 0) {
    return null;
  }

  const origin = request.headers.get('origin');
  if (origin !== null && !allowedOrigins.includes(origin)) {
    return jsonErrorResponse(
      403,
      'FORBIDDEN',
      'Origin not allowed',
      extraHeaders,
    );
  }

  return null;
}

export type ReadJsonBodyResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: 400 | 413 | 415; code: string; message: string };

export async function readJsonBody(
  request: Request,
  maxBytes: number,
): Promise<ReadJsonBodyResult> {
  const rawContentType = request.headers.get('content-type') ?? '';
  const mediaType = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!JSON_MEDIA_TYPE_PATTERN.test(mediaType)) {
    await request.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: 'Content-Type must be application/json',
    };
  }

  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await request.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
        message: `Request body exceeds maximum size of ${maxBytes} bytes`,
      };
    }
  }

  if (!request.body) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_JSON',
      message: 'Request body must be a JSON object',
    };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          status: 413,
          code: 'PAYLOAD_TOO_LARGE',
          message: `Request body exceeds maximum size of ${maxBytes} bytes`,
        };
      }

      chunks.push(value);
    }
  } catch {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_BODY',
      message: 'Failed to read request body',
    };
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder().decode(combined);
  if (text.trim().length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_JSON',
      message: 'Request body must be a JSON object',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_JSON',
      message: 'Request body contains invalid JSON',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REQUEST',
      message: 'Request body must be a JSON object',
    };
  }

  return { ok: true, data: parsed as Record<string, unknown> };
}
