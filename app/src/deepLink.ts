/**
 * Pure Deep-Link Route Whitelist & Decision Engine (§6.1, §6.2, §6.3).
 *
 * Security invariants:
 *  1. Route whitelist strictly mirrors `web/server.mjs` `isSpaEntryRoute`:
 *     `/`, `/s/:token`, `/initiator`, `/initiator/<seg>+`, `/observer`, `/observer/`.
 *  2. `/observer` and `/observer/*` are explicitly REJECTED in the APK (`reject_to_root` -> `/`),
 *     with zero error UI and zero console output (§0 #5, §6.2 #3).
 *  3. Rejects overlong URLs (> 2048 chars), null bytes (`\0` / `%00`), control characters,
 *     backslashes, `..`, `%2e`, `%2f`, `%5c`, and protocol-relative `//` paths BEFORE URL normalization.
 *  4. Strips query/hash on deep links and never persists or logs short-link tokens.
 */

export const MAX_DEEP_LINK_LENGTH = 2048;
export const MAX_SHORT_LINK_TOKEN_LENGTH = 256;
export const COLD_LAUNCH_URL_TIMEOUT_MS = 1500;

export type DeepLinkIgnoreReason =
  | 'empty'
  | 'too_long'
  | 'control_or_null_byte'
  | 'malformed_url'
  | 'suspicious_path'
  | 'not_whitelisted';

export type DeepLinkDecision =
  | {
      action: 'apply';
      targetPath: string;
      surface: 'respondent' | 'initiator';
    }
  | {
      action: 'reject_to_root';
      targetPath: '/';
      reason: 'observer_blocked';
    }
  | {
      action: 'ignore';
      reason: DeepLinkIgnoreReason;
    };

export type WarmDeepLinkDecision =
  | {
      action: 'navigate_popstate';
      targetPath: string;
    }
  | {
      action: 'blocked_observer';
    }
  | {
      action: 'defer_warm_short_link';
    }
  | {
      action: 'ignore';
      reason: DeepLinkIgnoreReason;
    };

/**
 * Mirrors `hasSuspiciousRawPath` in `web/server.mjs` (lines 54–65).
 */
export function hasSuspiciousRawPath(rawPath: string): boolean {
  if (!rawPath || !rawPath.startsWith('/')) return true;
  if (rawPath.startsWith('//')) return true;
  if (rawPath.includes('\0') || rawPath.includes('\\')) return true;
  if (/[\x00-\x1f\x7f]/.test(rawPath)) return true;
  if (/%(?:2e|2f|5c|00)/i.test(rawPath)) return true;
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(rawPath)) return true;
  return false;
}

/**
 * Mirrors `isSpaEntryRoute` in `web/server.mjs` (lines 223–229) verbatim.
 */
export function isSpaEntryRoute(decodedPathname: string): boolean {
  return (
    decodedPathname === '/' ||
    /^\/s\/[^/]+\/?$/.test(decodedPathname) ||
    decodedPathname === '/initiator' ||
    /^\/initiator(?:\/[A-Za-z0-9_-]+)+\/?$/.test(decodedPathname) ||
    decodedPathname === '/observer' ||
    decodedPathname === '/observer/'
  );
}

function stripQueryAndHash(input: string): string {
  const qIdx = input.indexOf('?');
  const hIdx = input.indexOf('#');
  const cutIdx = qIdx === -1 ? hIdx : hIdx === -1 ? qIdx : Math.min(qIdx, hIdx);
  return cutIdx === -1 ? input : input.slice(0, cutIdx);
}

function extractRawPathFromUrl(
  rawUrl: string,
): { ok: true; rawPathname: string } | { ok: false; reason: DeepLinkIgnoreReason } {
  if (rawUrl.startsWith('/')) {
    return { ok: true, rawPathname: stripQueryAndHash(rawUrl) };
  }

  const schemeMatch = rawUrl.match(/^([a-zA-Z][a-zA-Z\d+.-]*):\/\/(.*)$/);
  if (!schemeMatch) {
    return { ok: false, reason: 'malformed_url' };
  }

  const scheme = (schemeMatch[1] ?? '').toLowerCase();
  const remainder = stripQueryAndHash(schemeMatch[2] ?? '');

  // Check raw remainder for backslashes or encoded traversal BEFORE URL normalization!
  if (remainder.includes('\\') || /%(?:2e|2f|5c|00)/i.test(remainder)) {
    return { ok: false, reason: 'suspicious_path' };
  }

  const slashIdx = remainder.indexOf('/');
  const authority = slashIdx === -1 ? remainder : remainder.slice(0, slashIdx);
  const rawPathPart = slashIdx === -1 ? '/' : remainder.slice(slashIdx);

  if (scheme === 'http' || scheme === 'https') {
    if (!authority) {
      return { ok: false, reason: 'malformed_url' };
    }
    // Validate with WHATWG URL while keeping un-normalized rawPathPart for traversal checks
    try {
      new URL(rawUrl);
    } catch {
      return { ok: false, reason: 'malformed_url' };
    }
    return { ok: true, rawPathname: rawPathPart };
  }

  // Custom app scheme (e.g. `icebergprobe://app/s/:token`, `app.icebergprobe.mobile://initiator/briefs/:id`)
  const lowerHost = authority.toLowerCase();
  if (
    lowerHost === '' ||
    lowerHost === 'app' ||
    lowerHost === 'open' ||
    lowerHost === 'localhost'
  ) {
    return { ok: true, rawPathname: rawPathPart };
  }

  if (lowerHost === 's' || lowerHost === 'initiator' || lowerHost === 'observer') {
    const joined = rawPathPart === '/' ? `/${lowerHost}` : `/${lowerHost}${rawPathPart}`;
    return { ok: true, rawPathname: joined };
  }

  return { ok: false, reason: 'not_whitelisted' };
}

/**
 * Pure cold-start deep-link resolver (§6.2).
 */
export function resolveDeepLink(rawUrl: string): DeepLinkDecision {
  if (typeof rawUrl !== 'string') {
    return { action: 'ignore', reason: 'malformed_url' };
  }

  if (rawUrl.includes('\0') || /%00/i.test(rawUrl) || /[\x00-\x1f\x7f]/.test(rawUrl)) {
    return { action: 'ignore', reason: 'control_or_null_byte' };
  }

  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return { action: 'ignore', reason: 'empty' };
  }

  if (trimmed.length > MAX_DEEP_LINK_LENGTH) {
    return { action: 'ignore', reason: 'too_long' };
  }

  const extracted = extractRawPathFromUrl(trimmed);
  if (!extracted.ok) {
    return { action: 'ignore', reason: extracted.reason };
  }

  const { rawPathname } = extracted;
  if (hasSuspiciousRawPath(rawPathname)) {
    return { action: 'ignore', reason: 'suspicious_path' };
  }

  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(rawPathname);
  } catch {
    return { action: 'ignore', reason: 'malformed_url' };
  }

  if (hasSuspiciousRawPath(decodedPathname)) {
    return { action: 'ignore', reason: 'suspicious_path' };
  }

  // §0 #5 & §6.2 #3: `/observer` and `/observer/*` MUST be rejected to `/` in the APK
  if (
    decodedPathname === '/observer' ||
    decodedPathname === '/observer/' ||
    decodedPathname.startsWith('/observer/')
  ) {
    return {
      action: 'reject_to_root',
      targetPath: '/',
      reason: 'observer_blocked',
    };
  }

  if (!isSpaEntryRoute(decodedPathname)) {
    return { action: 'ignore', reason: 'not_whitelisted' };
  }

  if (decodedPathname === '/') {
    return {
      action: 'apply',
      targetPath: '/',
      surface: 'respondent',
    };
  }

  const shortLinkMatch = decodedPathname.match(/^\/s\/([^/]+)\/?$/);
  if (shortLinkMatch && shortLinkMatch[1]) {
    const token = shortLinkMatch[1].trim();
    if (
      token.length === 0 ||
      token.length > MAX_SHORT_LINK_TOKEN_LENGTH ||
      /\s/.test(token)
    ) {
      return { action: 'ignore', reason: 'not_whitelisted' };
    }
    return {
      action: 'apply',
      targetPath: `/s/${encodeURIComponent(token)}`,
      surface: 'respondent',
    };
  }

  if (
    decodedPathname === '/initiator' ||
    /^\/initiator(?:\/[A-Za-z0-9_-]+)+\/?$/.test(decodedPathname)
  ) {
    const normalized =
      decodedPathname.length > '/initiator'.length
        ? decodedPathname.replace(/\/+$/, '')
        : '/initiator';
    return {
      action: 'apply',
      targetPath: normalized,
      surface: 'initiator',
    };
  }

  return { action: 'ignore', reason: 'not_whitelisted' };
}

/**
 * Pure warm deep-link (`appUrlOpen`) resolver (§6.3 Candidate A).
 *
 * - Supports `/initiator`, `/initiator/<seg>+`, and `/` via `replaceState` + `popstate`.
 * - Blocks `/observer` and `/observer/*`.
 * - Defers warm `/s/:token` without writing raw tokens into `location.href` while `<App />` is mounted
 *   (requiring `web/src` changes to re-redeem on a live respondent mount; documented in `open_questions` #1).
 */
export function resolveWarmDeepLink(rawUrl: string): WarmDeepLinkDecision {
  const cold = resolveDeepLink(rawUrl);
  if (cold.action === 'ignore') {
    return cold;
  }
  if (cold.action === 'reject_to_root') {
    return { action: 'blocked_observer' };
  }
  if (cold.surface === 'initiator' || cold.targetPath === '/') {
    return {
      action: 'navigate_popstate',
      targetPath: cold.targetPath,
    };
  }
  return { action: 'defer_warm_short_link' };
}
