/**
 * Cryptographic helpers for Step 3a security boundaries (R8, R13).
 *
 * - All tokens and opaque IDs use Node's CSPRNG (`node:crypto` randomBytes).
 * - Short link tokens & initiator/session bearer keys have 192 bits of entropy (>= 128-bit requirement).
 * - Only SHA-256 hex digests are stored in SQLite; plaintext secrets are NEVER persisted or logged.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** 24 random bytes = 192 bits of entropy (>= 128-bit requirement), 32 base64url chars. */
const SECRET_ENTROPY_BYTES = 24;
/** 12 random bytes = 96 bits for non-enumerable opaque resource IDs (24 hex chars). */
const RESOURCE_ID_BYTES = 12;

export function generateResourceId(prefix: string): string {
  return `${prefix}_${randomBytes(RESOURCE_ID_BYTES).toString('hex')}`;
}

export function generateShortLinkToken(): string {
  return randomBytes(SECRET_ENTROPY_BYTES).toString('base64url');
}

export function generateInitiatorApiKey(): { plaintext: string; prefix: string; hash: string } {
  const secret = randomBytes(SECRET_ENTROPY_BYTES).toString('base64url');
  const plaintext = `icb_${secret}`;
  return {
    plaintext,
    prefix: plaintext.slice(0, 12),
    hash: sha256Hex(plaintext),
  };
}

export function generateSessionToken(): { plaintext: string; hash: string } {
  const plaintext = `ics_${randomBytes(SECRET_ENTROPY_BYTES).toString('base64url')}`;
  return {
    plaintext,
    hash: sha256Hex(plaintext),
  };
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Constant-time comparison of two hex-encoded SHA-256 digests.
 */
export function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
