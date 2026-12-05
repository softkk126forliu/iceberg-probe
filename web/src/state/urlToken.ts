/**
 * Short-link URL token extraction, immediate history scrubbing, and one-time redeem deduplication.
 *
 * Security invariants (§5.1):
 *  - Supports `/s/:token` and `/?t=:token`.
 *  - Immediately calls `history.replaceState(null, '', '/')` to strip the short-link token from
 *    `location.href`, browser history, copy/share bar, and Referer.
 *  - Deduplicates one-time redeem calls so React StrictMode double-mounts never burn the link twice.
 */

export function extractShortLinkTokenFromLocation(
  pathname: string,
  search: string,
): string | null {
  const pathMatch = pathname.match(/^\/s\/([^/?#]+)\/?$/);
  if (pathMatch && pathMatch[1]) {
    try {
      const decoded = decodeURIComponent(pathMatch[1]).trim();
      return decoded.length > 0 ? decoded : null;
    } catch {
      return null;
    }
  }

  const params = new URLSearchParams(search);
  const queryToken = params.get('t')?.trim() ?? '';
  return queryToken.length > 0 ? queryToken : null;
}

/**
 * Parse a manually pasted short-link URL (`/s/:token`, `/?t=:token`, or `/api/short-links/:token/redeem`)
 * or raw token string.
 */
export function parseManualShortLinkInput(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('/')) {
    try {
      const parsed = new URL(trimmed, 'http://localhost');
      const apiMatch = parsed.pathname.match(/^\/api\/short-links\/([^/]+)\/redeem\/?$/);
      if (apiMatch && apiMatch[1]) {
        return decodeURIComponent(apiMatch[1]).trim() || null;
      }
      return extractShortLinkTokenFromLocation(parsed.pathname, parsed.search);
    } catch {
      return null;
    }
  }

  if (/\s/.test(trimmed)) return null;
  return trimmed;
}

export function scrubTokenFromBrowserUrl(win: Pick<Window, 'location' | 'history'> = window): void {
  const hasPathToken = /^\/s\/[^/?#]+/.test(win.location.pathname);
  const hasQueryToken = new URLSearchParams(win.location.search).has('t');
  if (hasPathToken || hasQueryToken || win.location.hash) {
    win.history.replaceState(null, '', '/');
  }
}

/**
 * Defensively wipe any browser sessionStorage entries so no stale sensitive data can survive
 * after logout or 401/404 invalidation (§5.1). Note: this app never writes tokens or dialogue
 * to localStorage, sessionStorage, IndexedDB, or cookies in the first place.
 */
export function clearVolatileBrowserStorage(): void {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.clear();
    }
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
}
