/**
 * Cryptographic helpers for Step 3a/3b security boundaries (R8, R13, §3.1).
 *
 * - All tokens and opaque IDs use Node's CSPRNG (`node:crypto` randomBytes).
 * - Short link tokens & initiator/session bearer keys have 192 bits of entropy (>= 128-bit requirement).
 * - Only SHA-256 hex digests are stored in SQLite; plaintext secrets are NEVER persisted or logged.
 * - Short-lived raw respondent dialogue history is encrypted at rest with AES-256-GCM (per-write random IV).
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/** 24 random bytes = 192 bits of entropy (>= 128-bit requirement), 32 base64url chars. */
const SECRET_ENTROPY_BYTES = 24;
/** 12 random bytes = 96 bits for non-enumerable opaque resource IDs (24 hex chars). */
const RESOURCE_ID_BYTES = 12;
/** 12-byte standard GCM IV (96 bits). */
const AES_GCM_IV_BYTES = 12;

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

/**
 * Derive a 32-byte AES-256 key from a configured secret (or ephemeral per-process CSPRNG key).
 */
export function deriveAes256Key(secret?: string): Buffer {
  if (secret && secret.trim().length > 0) {
    return createHash('sha256').update(`iceberg-history-v1:${secret.trim()}`, 'utf8').digest();
  }
  return randomBytes(32);
}

/**
 * Encrypt JSON-serializable private dialogue payload with AES-256-GCM + AAD bound to sessionId.
 * Format: `v1:<iv_b64url>:<tag_b64url>:<ciphertext_b64url>`
 */
export function encryptPrivateJson(value: unknown, key: Buffer, sessionId: string): string {
  const iv = randomBytes(AES_GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(sessionId, 'utf8'));
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

/**
 * Decrypt AES-256-GCM payload previously encrypted with `encryptPrivateJson`.
 */
export function decryptPrivateJson<T>(ciphertext: string, key: Buffer, sessionId: string): T {
  const parts = ciphertext.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Unsupported encrypted payload format');
  }
  const iv = Buffer.from(parts[1]!, 'base64url');
  const tag = Buffer.from(parts[2]!, 'base64url');
  const data = Buffer.from(parts[3]!, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(sessionId, 'utf8'));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  return JSON.parse(plain) as T;
}
