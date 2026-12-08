import type {
  McpManifest,
  McpServer,
  McpServerProps,
  McpStatus,
  McpTrust,
} from 'openloops/mcps';
import { toIdString, toIsoString } from './chat';
import { DEFAULT_HEADER_MASK, maskHeaders } from './headers';

const VALID_TRUST = new Set<string>(['locked', 'approved', 'blocked']);
const VALID_STATUS = new Set<string>(['ok', 'error', 'unknown']);
const AUTH_SCHEME_PREFIX = /^[A-Za-z][\w-]*\s+/;
const MIN_SECRET_LENGTH = 4;
const MIN_PATH_SECRET_LENGTH = 16;
const MAX_TOOL_DESCRIPTION_CHARS = 200;

export interface PublicMcpToolSummary {
  name: string;
  description?: string;
}

export interface PublicMcpServer {
  id?: string;
  name?: string;
  type?: 'http';
  environment?: string;
  trust?: McpTrust;
  status?: McpStatus;
  lastError?: string | null;
  approvedHash?: string | null;
  latestManifestHash: string | null;
  headers?: Record<string, string>;
  headerNames?: string[];
  toolCount?: number;
  tools?: PublicMcpToolSummary[];
  /** Origin-only endpoint (scheme + host + port) when `includeUrl: true` is enabled. */
  url?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ToPublicMcpServerOptions {
  /**
   * Controls how configured header keys are exposed:
   * - `'masked'` (default): returns `{ [headerName]: '********' }`
   * - `'names-only'`: returns `headerNames: string[]` without values
   * - `'omit'`: omits header information completely
   */
  headerMode?: 'masked' | 'names-only' | 'omit';
  /** Custom mask string used when `headerMode` is `'masked'`. Defaults to `'********'`. */
  headerMask?: string;
  /** Include the number of tools in the latest manifest. Defaults to `true`. */
  includeToolCount?: boolean;
  /** Include sanitized `{ name, description? }` summaries of tools without schemas. Defaults to `false`. */
  includeToolSummary?: boolean;
  /** Include origin-only URL (`scheme://host[:port]`, no path, query, or credentials). Defaults to `false`. */
  includeUrl?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeUrlOrigin(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return undefined;
  }

  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function addSecretIfLongEnough(secrets: Set<string>, candidate: string): void {
  if (candidate.length >= MIN_SECRET_LENGTH) {
    secrets.add(candidate);
  }
}

function collectSecrets(
  headers: Record<string, unknown> | undefined,
  rawUrl: unknown,
): string[] {
  const secrets = new Set<string>();

  if (headers) {
    for (const value of Object.values(headers)) {
      if (typeof value !== 'string') continue;
      const trimmed = value.trim();
      if (trimmed.length < MIN_SECRET_LENGTH) continue;

      if (AUTH_SCHEME_PREFIX.test(value)) {
        const bare = value.replace(AUTH_SCHEME_PREFIX, '').trim();
        if (!bare) continue;
        addSecretIfLongEnough(secrets, bare);
      }

      secrets.add(value);
      addSecretIfLongEnough(secrets, trimmed);
    }
  }

  if (typeof rawUrl === 'string' && rawUrl.length > 0) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.password) addSecretIfLongEnough(secrets, parsed.password);
      if (parsed.username) addSecretIfLongEnough(secrets, parsed.username);
      if (parsed.search && parsed.search.length > 1) secrets.add(parsed.search);

      for (const queryValue of parsed.searchParams.values()) {
        addSecretIfLongEnough(secrets, queryValue);
      }

      for (const rawSegment of parsed.pathname.split('/')) {
        if (rawSegment.length >= MIN_PATH_SECRET_LENGTH) {
          secrets.add(rawSegment);
        }
        try {
          const decoded = decodeURIComponent(rawSegment);
          if (decoded.length >= MIN_PATH_SECRET_LENGTH) {
            secrets.add(decoded);
          }
        } catch {
          // Ignore malformed percent-encoding
        }
      }
    } catch {
      // Ignore malformed URLs during secret collection
    }
  }

  return [...secrets].sort((a, b) => b.length - a.length);
}

function scrubErrorText(
  text: string,
  headers: Record<string, unknown> | undefined,
  rawUrl: unknown,
): string {
  let scrubbed = text;
  for (const secret of collectSecrets(headers, rawUrl)) {
    scrubbed = scrubbed.split(secret).join('***');
  }
  return scrubbed;
}

/**
 * Serializes an Openloops `McpServer` or `McpServerProps` into a safe public DTO.
 *
 * Strictly guarantees:
 * - Never exposes raw `headers` secret values.
 * - Never exposes `headersCipher` or internal `mcpClient`.
 * - Never exposes the full `history` manifest array (only derives `latestManifestHash` and optional summaries).
 * - When `includeUrl: true`, returns only `parsed.origin` (no path, query, or userinfo).
 * - Scrubs residual header, auth scheme, query, and long path-segment secrets from `lastError`.
 */
export function toPublicMcpServer(
  server: McpServer | McpServerProps,
  options?: ToPublicMcpServerOptions,
): PublicMcpServer {
  const raw =
    server && typeof (server as McpServer).toJSON === 'function'
      ? (server as McpServer).toJSON()
      : server;

  if (!isRecord(raw)) {
    return { latestManifestHash: null };
  }

  const rawHeaders = isRecord(raw.headers)
    ? (raw.headers as Record<string, string>)
    : undefined;
  const headerKeys = rawHeaders ? Object.keys(rawHeaders) : [];

  const history = Array.isArray(raw.history)
    ? (raw.history as McpManifest[])
    : [];
  const latest = history.length > 0 && isRecord(history[0]) ? history[0] : undefined;
  const latestManifestHash =
    typeof latest?.hash === 'string' && latest.hash.length > 0
      ? latest.hash
      : null;

  const id = toIdString(raw._id);
  const name =
    typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : undefined;
  const type = raw.type === 'http' ? 'http' : undefined;
  const environment =
    typeof raw.environment === 'string' && raw.environment.length > 0
      ? raw.environment
      : undefined;
  const trust =
    typeof raw.trust === 'string' && VALID_TRUST.has(raw.trust)
      ? (raw.trust as McpTrust)
      : undefined;
  const status =
    typeof raw.status === 'string' && VALID_STATUS.has(raw.status)
      ? (raw.status as McpStatus)
      : undefined;

  let lastError: string | null | undefined;
  if (raw.lastError === null) {
    lastError = null;
  } else if (typeof raw.lastError === 'string') {
    lastError = scrubErrorText(raw.lastError, rawHeaders, raw.url);
  }

  let approvedHash: string | null | undefined;
  if (raw.approvedHash === null) {
    approvedHash = null;
  } else if (typeof raw.approvedHash === 'string') {
    approvedHash = raw.approvedHash;
  }

  const headerMode = options?.headerMode ?? 'masked';
  let headerFields:
    | { headers?: Record<string, string>; headerNames?: string[] }
    | undefined;
  if (headerKeys.length > 0) {
    if (headerMode === 'masked') {
      headerFields = {
        headers: maskHeaders(rawHeaders, {
          mask: options?.headerMask ?? DEFAULT_HEADER_MASK,
        }),
      };
    } else if (headerMode === 'names-only') {
      headerFields = { headerNames: headerKeys };
    }
  }

  const latestTools = Array.isArray(latest?.tools) ? latest.tools : undefined;
  const includeToolCount = options?.includeToolCount ?? true;
  const toolCount =
    includeToolCount && latestTools !== undefined ? latestTools.length : undefined;

  const tools: PublicMcpToolSummary[] | undefined =
    options?.includeToolSummary && latestTools !== undefined
      ? latestTools
          .filter(
            (tool): tool is { name: string; description?: string } =>
              isRecord(tool) && typeof tool.name === 'string',
          )
          .map((tool) => {
            const description =
              typeof tool.description === 'string' && tool.description.length > 0
                ? tool.description.slice(0, MAX_TOOL_DESCRIPTION_CHARS)
                : undefined;
            return {
              name: tool.name,
              ...(description !== undefined ? { description } : {}),
            };
          })
      : undefined;

  const url = options?.includeUrl ? sanitizeUrlOrigin(raw.url) : undefined;
  const createdAt = toIsoString(raw.createdAt);
  const updatedAt = toIsoString(raw.updatedAt);

  return {
    ...(id !== undefined ? { id } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(environment !== undefined ? { environment } : {}),
    ...(trust !== undefined ? { trust } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(lastError !== undefined ? { lastError } : {}),
    ...(approvedHash !== undefined ? { approvedHash } : {}),
    latestManifestHash,
    ...(headerFields ?? {}),
    ...(toolCount !== undefined ? { toolCount } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}
