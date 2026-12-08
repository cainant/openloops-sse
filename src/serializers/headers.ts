export const DEFAULT_HEADER_MASK = '********';

export interface MaskHeadersOptions {
  mask?: string;
}

/**
 * Replaces all header values with a fixed mask string while preserving header names.
 * Never reveals any characters, prefixes, or lengths of secret header values.
 */
export function maskHeaders(
  headers?: Record<string, string> | null,
  options?: MaskHeadersOptions,
): Record<string, string> {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    return {};
  }

  const mask = options?.mask ?? DEFAULT_HEADER_MASK;
  const entries = Object.keys(headers).map((key) => [key, mask] as const);

  return Object.fromEntries(entries);
}
