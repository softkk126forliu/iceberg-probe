/**
 * Pure HTTP URL Rewrite & Build-Time API Origin Validator (§5.1).
 *
 * Security invariants:
 *  1. Only rewrites relative `/api/*` URLs or same-origin absolute URLs whose pathname starts with `/api/`.
 *  2. All other URLs (e.g. `/assets/*`, `/`, `/initiator`) return `null` so WebView's native `fetch` serves local assets.
 *  3. Cross-origin absolute URLs ALWAYS return `null` — never forwards `Authorization` headers to third-party origins.
 *  4. Unsafe raw URLs containing `..`, `%2e`, `%2f`, `%5c`, backslashes, or null bytes (`\0` / `%00`) THROW immediately.
 *  5. `apiOrigin` MUST be `https://` with no path, query, hash, userinfo, or trailing slash — invalid values THROW.
 *  6. `API_ORIGIN` comes exclusively from a build-time constant — NEVER from URL, deep link, storage, or `postMessage`.
 *  7. Zero `console.*` logging.
 */

declare const __ICEBERG_BUILD_API_ORIGIN__: string | undefined;

export const DEFAULT_BUILD_API_ORIGIN = 'https://api.iceberg-probe.example';

/**
 * Validate `apiOrigin` strictly (§5.1 #5).
 * Must be `https://host[:port]` with no trailing slash, path, query, hash, whitespace, or credentials.
 */
export function validateApiOrigin(apiOrigin: string): string {
  if (typeof apiOrigin !== 'string' || apiOrigin.length === 0) {
    throw new Error('Invalid apiOrigin: must be a non-empty string');
  }
  if (apiOrigin.trim() !== apiOrigin || /[\s\0\\]/.test(apiOrigin)) {
    throw new Error('Invalid apiOrigin: contains whitespace, null byte, or backslash');
  }
  if (!apiOrigin.startsWith('https://')) {
    throw new Error('Invalid apiOrigin: must start with https:// (cleartext http:// is forbidden)');
  }
  if (apiOrigin.endsWith('/')) {
    throw new Error('Invalid apiOrigin: trailing slash is forbidden');
  }
  if (apiOrigin.includes('?') || apiOrigin.includes('#')) {
    throw new Error('Invalid apiOrigin: query string and hash fragment are forbidden');
  }

  const afterScheme = apiOrigin.slice('https://'.length);
  if (afterScheme.length === 0 || afterScheme.includes('/')) {
    throw new Error('Invalid apiOrigin: path segments are forbidden');
  }

  let parsed: URL;
  try {
    parsed = new URL(apiOrigin);
  } catch {
    throw new Error('Invalid apiOrigin: malformed URL');
  }

  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new Error('Invalid apiOrigin: must be a pure https:// origin without credentials or path');
  }

  return parsed.origin;
}

const RAW_BUILD_ORIGIN: string =
  typeof __ICEBERG_BUILD_API_ORIGIN__ === 'string'
    ? __ICEBERG_BUILD_API_ORIGIN__
    : DEFAULT_BUILD_API_ORIGIN;

/**
 * Build-time API origin constant (§5.1 #6).
 * Never derived from runtime `location`, deep links, Web Storage, or `postMessage`.
 */
export const API_ORIGIN: string = validateApiOrigin(RAW_BUILD_ORIGIN);

function assertSafeRawUrl(rawUrl: string): void {
  if (typeof rawUrl !== 'string') {
    throw new Error('Invalid rawUrl: must be a string');
  }
  if (rawUrl.includes('\0') || /%00/i.test(rawUrl)) {
    throw new Error('Blocked unsafe URL: null byte detected');
  }
  if (rawUrl.includes('\\') || /%5c/i.test(rawUrl)) {
    throw new Error('Blocked unsafe URL: backslash detected');
  }
  if (rawUrl.includes('..') || /%(?:2e|2f)/i.test(rawUrl)) {
    throw new Error('Blocked unsafe URL: path traversal or encoded dot/slash detected');
  }
}

const FORBIDDEN_APP_ORIGIN_SCHEMES = new Set([
  'file:',
  'data:',
  'javascript:',
  'blob:',
  'about:',
]);

interface ParsedAppOrigin {
  readonly raw: string;
  readonly protocol: string;
  readonly hostLower: string;
  readonly standardOrigin: string | null;
}

function parseAppOrigin(rawOrigin: string): ParsedAppOrigin | null {
  if (typeof rawOrigin !== 'string' || rawOrigin.length === 0) {
    return null;
  }
  if (!/^[a-zA-Z][a-zA-Z\d+.-]*:\/\/[^/?#\s@]+$/.test(rawOrigin)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    return null;
  }

  if (
    FORBIDDEN_APP_ORIGIN_SCHEMES.has(parsed.protocol) ||
    parsed.host.length === 0 ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    return null;
  }

  return {
    raw: rawOrigin,
    protocol: parsed.protocol,
    hostLower: parsed.host.toLowerCase(),
    standardOrigin: parsed.origin !== 'null' ? parsed.origin : null,
  };
}

function isSameAppOrigin(candidate: URL, appOrigin: ParsedAppOrigin): boolean {
  if (candidate.username !== '' || candidate.password !== '') {
    return false;
  }
  if (candidate.protocol !== appOrigin.protocol) {
    return false;
  }
  if (appOrigin.standardOrigin !== null) {
    return candidate.origin === appOrigin.standardOrigin;
  }
  return (
    candidate.host.length > 0 &&
    candidate.host.toLowerCase() === appOrigin.hostLower
  );
}

function resolveDefaultAppOrigin(): string {
  if (
    typeof globalThis !== 'undefined' &&
    'location' in globalThis &&
    globalThis.location
  ) {
    const loc = globalThis.location;
    if (
      typeof loc.origin === 'string' &&
      loc.origin !== 'null' &&
      loc.origin.length > 0
    ) {
      return loc.origin;
    }
    // WKWebView custom schemes (e.g. `capacitor://localhost`) may expose an opaque
    // `location.origin === 'null'` while still providing `protocol` + `host`.
    if (
      typeof loc.protocol === 'string' &&
      loc.protocol.endsWith(':') &&
      typeof loc.host === 'string' &&
      loc.host.length > 0
    ) {
      return `${loc.protocol}//${loc.host}`;
    }
  }
  return 'https://localhost';
}

/**
 * Rewrite same-origin `/api/*` URLs to `${apiOrigin}/api/*` (§5.1).
 * Returns `null` for local assets and cross-origin URLs.
 */
export function rewriteApiUrl(
  rawUrl: string,
  apiOrigin: string,
  currentAppOrigin?: string,
): string | null {
  const validatedApiOrigin = validateApiOrigin(apiOrigin);
  assertSafeRawUrl(rawUrl);

  if (rawUrl.length === 0) {
    return null;
  }

  // Protocol-relative URLs (`//evil.example/api/...`) are cross-origin and MUST return `null`.
  if (rawUrl.startsWith('//')) {
    return null;
  }

  const effectiveAppOrigin = parseAppOrigin(currentAppOrigin ?? resolveDefaultAppOrigin());
  if (!effectiveAppOrigin) {
    return null;
  }

  // Case 1: Root-relative path (`/api/...`, `/assets/...`, `/`)
  if (rawUrl.startsWith('/')) {
    const qIdx = rawUrl.indexOf('?');
    const hIdx = rawUrl.indexOf('#');
    const cutIdx = qIdx === -1 ? hIdx : hIdx === -1 ? qIdx : Math.min(qIdx, hIdx);
    const rawPathname = cutIdx === -1 ? rawUrl : rawUrl.slice(0, cutIdx);

    if (/(?:^|\/)\.\.?(?:\/|$)/.test(rawPathname)) {
      throw new Error('Blocked unsafe URL: dot segment in pathname');
    }

    if (!rawPathname.startsWith('/api/')) {
      return null;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl, effectiveAppOrigin.raw);
    } catch {
      return null;
    }

    if (!isSameAppOrigin(parsed, effectiveAppOrigin) || !parsed.pathname.startsWith('/api/')) {
      return null;
    }

    return `${validatedApiOrigin}${parsed.pathname}${parsed.search}`;
  }

  // Case 2: Scheme-qualified absolute URL (`https://...`, `capacitor://...`, `http://...`, etc.)
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(rawUrl)) {
    // Inspect raw pathname before `new URL` normalizes dot segments
    const schemeEnd = rawUrl.indexOf('://');
    if (schemeEnd === -1) {
      return null;
    }

    const authorityAndRest = rawUrl.slice(schemeEnd + 3);
    const slashIdx = authorityAndRest.indexOf('/');
    if (slashIdx !== -1) {
      const rest = authorityAndRest.slice(slashIdx);
      const qIdx = rest.indexOf('?');
      const hIdx = rest.indexOf('#');
      const cutIdx = qIdx === -1 ? hIdx : hIdx === -1 ? qIdx : Math.min(qIdx, hIdx);
      const rawPath = cutIdx === -1 ? rest : rest.slice(0, cutIdx);
      if (/(?:^|\/)\.\.?(?:\/|$)/.test(rawPath)) {
        throw new Error('Blocked unsafe URL: dot segment in absolute URL pathname');
      }
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return null;
    }

    // Cross-origin absolute URLs MUST return `null` (§5.1 #3)
    if (!isSameAppOrigin(parsed, effectiveAppOrigin)) {
      return null;
    }

    if (!parsed.pathname.startsWith('/api/')) {
      return null;
    }

    return `${validatedApiOrigin}${parsed.pathname}${parsed.search}`;
  }

  // Relative paths without leading slash (`assets/app.js`, `api/probes`) are NOT `/api/` prefixed
  return null;
}
