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

/** Minimum character length for `ICEBERG_HISTORY_ENCRYPTION_SECRET` on persistent storage. */
export const MIN_HISTORY_ENCRYPTION_SECRET_LENGTH = 32;

export class InvalidEncryptionConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidEncryptionConfigError';
  }
}

/**
 * Derive a 32-byte AES-256 key from a configured secret (or ephemeral per-process CSPRNG key).
 * For persistent SQLite storage, ALWAYS use `resolveHistoryEncryptionKey()` so restarts never
 * silently generate an incompatible random key.
 */
export function deriveAes256Key(secret?: string): Buffer {
  if (secret && secret.trim().length > 0) {
    return createHash('sha256').update(`iceberg-history-v1:${secret.trim()}`, 'utf8').digest();
  }
  return randomBytes(32);
}

/**
 * Enforce the deployment encryption key contract:
 *  - Persistent SQLite DB paths (`dbPath !== ':memory:'`) MUST provide a stable secret of at least
 *    `MIN_HISTORY_ENCRYPTION_SECRET_LENGTH` (32) characters; never silently fall back to random bytes.
 *  - Ephemeral `:memory:` databases may omit the secret and receive a per-process CSPRNG key;
 *    if a secret IS explicitly provided, it must still satisfy the >= 32 char minimum.
 */
export function resolveHistoryEncryptionKey(options: {
  dbPath: string;
  secret?: string;
}): Buffer {
  const isMemory = options.dbPath.trim() === ':memory:';
  const trimmed = options.secret?.trim() ?? '';

  if (trimmed.length === 0) {
    if (isMemory) {
      return randomBytes(32);
    }
    throw new InvalidEncryptionConfigError(
      `Persistent SQLite storage ("${options.dbPath}") requires ICEBERG_HISTORY_ENCRYPTION_SECRET ` +
        `to be set (>= ${MIN_HISTORY_ENCRYPTION_SECRET_LENGTH} characters). Without a stable secret, ` +
        `encrypted session history becomes permanently unreadable after restart. ` +
        `Fix: generate one with \`openssl rand -base64 32\` and export ICEBERG_HISTORY_ENCRYPTION_SECRET, ` +
        `or explicitly set ICEBERG_DB_PATH=:memory: for ephemeral testing.`,
    );
  }

  if (trimmed.length < MIN_HISTORY_ENCRYPTION_SECRET_LENGTH) {
    throw new InvalidEncryptionConfigError(
      `ICEBERG_HISTORY_ENCRYPTION_SECRET is too short (${trimmed.length} chars; minimum is ` +
        `${MIN_HISTORY_ENCRYPTION_SECRET_LENGTH} characters for sufficient entropy). ` +
        `Fix: generate a strong secret with \`openssl rand -base64 32\`.`,
    );
  }

  return deriveAes256Key(trimmed);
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
