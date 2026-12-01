export interface PublicEnv {
  readonly apiBaseUrl: string;
}

export class PublicEnvValidationError extends Error {
  readonly code = 'INVALID_PUBLIC_ENV' as const;

  constructor(message: string) {
    super(message);
    this.name = 'PublicEnvValidationError';
  }
}

const LOOPBACK_HTTP_HOSTNAMES = new Set<string>(['localhost', '127.0.0.1', '[::1]']);

function hasWhitespaceOrControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
    const ch = value.charAt(i);
    if (/\s/.test(ch)) {
      return true;
    }
  }
  return false;
}

/**
 * Pure parser for browser-visible frontend configuration (`NEXT_PUBLIC_API_BASE_URL`).
 *
 * Requires `https://` for all non-loopback origins. Permits `http://` strictly for normalized
 * loopback hostnames (`localhost`, `127.0.0.1`, `[::1]`) to support local development, CI, and
 * isolated production smoke runs without TLS certificates. Normalizes an optional single
 * trailing `/` via `URL.origin` and never applies a silent fallback.
 */
export function parsePublicEnv(rawApiBaseUrl: string | undefined): PublicEnv {
  if (rawApiBaseUrl === undefined || rawApiBaseUrl.length === 0) {
    throw new PublicEnvValidationError(
      'NEXT_PUBLIC_API_BASE_URL is required and must be a valid https:// origin (or loopback http:// origin).',
    );
  }

  if (rawApiBaseUrl !== rawApiBaseUrl.trim()) {
    throw new PublicEnvValidationError(
      'NEXT_PUBLIC_API_BASE_URL must not contain leading or trailing whitespace.',
    );
  }

  if (hasWhitespaceOrControlChars(rawApiBaseUrl)) {
    throw new PublicEnvValidationError(
      'NEXT_PUBLIC_API_BASE_URL must not contain whitespace or control characters.',
    );
  }

  if (rawApiBaseUrl.includes('?') || rawApiBaseUrl.includes('#')) {
    throw new PublicEnvValidationError(
      'NEXT_PUBLIC_API_BASE_URL must not include query strings or hash fragments.',
    );
  }

  if (rawApiBaseUrl.includes('\\')) {
    throw new PublicEnvValidationError(
      'NEXT_PUBLIC_API_BASE_URL must be a valid http:// or https:// origin.',
    );
  }

  if (!/^https?:\/\//i.test(rawApiBaseUrl)) {
    throw new PublicEnvValidationError(
      'NEXT_PUBLIC_API_BASE_URL must use http:// or https:// protocol.',
    );
  }

  const withoutScheme = rawApiBaseUrl.replace(/^https?:\/\//i, '');
  const firstSlashIdx = withoutScheme.indexOf('/');
  const rawAuthority = firstSlashIdx === -1 ? withoutScheme : withoutScheme.slice(0, firstSlashIdx);
  const rawPath = firstSlashIdx === -1 ? '' : withoutScheme.slice(firstSlashIdx);

  if (rawAuthority.length === 0) {
    throw new PublicEnvValidationError('NEXT_PUBLIC_API_BASE_URL must include a valid host.');
  }

  if (rawAuthority.includes('@')) {
    throw new PublicEnvValidationError('NEXT_PUBLIC_API_BASE_URL must not include credentials.');
  }

  if (rawPath !== '' && rawPath !== '/') {
    throw new PublicEnvValidationError('NEXT_PUBLIC_API_BASE_URL must not include a path segment.');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawApiBaseUrl);
  } catch {
    throw new PublicEnvValidationError(
      'NEXT_PUBLIC_API_BASE_URL must be a valid http:// or https:// origin.',
    );
  }

  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.hostname.length === 0 ||
    parsed.origin === 'null'
  ) {
    throw new PublicEnvValidationError(
      'NEXT_PUBLIC_API_BASE_URL must be a clean http:// or https:// origin.',
    );
  }

  const normalizedHostname = parsed.hostname.toLowerCase();
  if (parsed.protocol === 'http:' && !LOOPBACK_HTTP_HOSTNAMES.has(normalizedHostname)) {
    throw new PublicEnvValidationError(
      'NEXT_PUBLIC_API_BASE_URL must use https:// for non-loopback origins (http:// is permitted only for localhost, 127.0.0.1, or [::1]).',
    );
  }

  return Object.freeze({
    apiBaseUrl: parsed.origin,
  });
}

/**
 * Reads and validates the statically analyzable build-time public API origin.
 * Never reads server-only variables or dynamically indexes `process.env`.
 */
export function getPublicEnv(): PublicEnv {
  return parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL);
}
