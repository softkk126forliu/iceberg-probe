/**
 * Step 3a HTTP Router & Security Boundary Layer (Zero External Dependencies — `node:http`).
 *
 * Security invariants:
 *  - Every initiator endpoint requires Bearer API key auth (`Authorization: Bearer icb_...`);
 *    URL/body `initiator_id` is NEVER trusted and forbidden fields in JSON bodies are rejected (400).
 *  - Every initiator resource lookup uses `db.forInitiator(auth.initiator_id)` (tenant-scoped repo).
 *  - Non-existent and foreign-owned resources return byte-for-byte identical 404 responses so
 *    attackers cannot enumerate resource existence (§4.4, §7.6).
 *  - Short-link redemption returns uniform 404 on invalid/redeemed/revoked/expired links and
 *    NEVER exposes initiator identity, probe_id, other probes, or server keys (§6.4, §7.7).
 *  - Every response sets `Cache-Control: no-store` so revoked links/credentials cannot be cached.
 *  - Every security-relevant event is recorded in append-only `audit_logs` without plaintext tokens.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { SessionApprovalService } from './approval.js';
import { safeEqualHex, sha256Hex } from './crypto.js';
import {
  DEFAULT_PROBE_TTL_HOURS,
  DEFAULT_RETENTION_DAYS,
  DomainStateError,
  ServerDatabase,
  type AuthSuccess,
  type CreateProbeInput,
} from './db.js';
import { CLOSING_MESSAGES } from './quota.js';
import { BoundedWindowLimiter, type WindowLimitRule } from './rate-limit.js';
import { SessionDialogueService } from './session.js';
import {
  NON_MEDICAL_DISCLAIMER,
  type ApprovalPreviewInput,
  type ApprovalSubmitInput,
  type FlowMode,
  type NodeApprovalDecisionInput,
} from './types.js';

const MAX_BODY_BYTES = 16 * 1024;
const MAX_TURN_TEXT_CHARS = 2000;

const FORBIDDEN_INJECTION_KEYS = new Set([
  'id',
  'probe_id',
  'initiator_id',
  'owner_id',
  'tenant_id',
  'short_link_id',
  'session_id',
  'token_hash',
  'key_hash',
  'status',
  // Anti-LLM-proxy injection keys (§2.5, §5.1 #5)
  'system',
  'system_prompt',
  'messages',
  'prompt',
  'model',
  'temperature',
  'role',
  'provider',
  'api_key',
]);

const TURN_ALLOWED_KEYS = new Set(['text']);

const APPROVAL_PREVIEW_ALLOWED_KEYS = new Set([
  'node_decisions',
  'known_names',
  'known_companies',
]);

const APPROVAL_SUBMIT_ALLOWED_KEYS = new Set([
  'node_decisions',
  'explicit_consent',
  'confirm_pii_redactions',
  'workplace_double_confirm',
  'known_names',
  'known_companies',
  'expected_state_version',
]);

const CREATE_PROBE_ALLOWED_KEYS = new Set([
  'topic',
  'opening_prompt',
  'flow_mode',
  'workplace_delegated',
  'max_turns',
  'max_tokens',
  'expires_in_hours',
  'retention_days',
]);

const ISSUE_SHORT_LINK_ALLOWED_KEYS = new Set(['expires_in_hours']);
const SOLO_SESSION_ALLOWED_KEYS = new Set([
  'topic',
  'opening_prompt',
  'max_turns',
  'access_code',
]);
const ROTATE_CREDENTIAL_ALLOWED_KEYS = new Set([
  'label',
  'expires_in_days',
  'revoke_previous',
]);

interface RequestContext {
  sourceIp: string;
  userAgent: string;
}

function extractContext(req: IncomingMessage, trustProxy: boolean): RequestContext {
  let sourceIp = req.socket.remoteAddress || 'unknown';
  if (trustProxy) {
    // Prefer proxy-overwritten dedicated header (e.g. Caddy `header_up X-Iceberg-Client-IP {remote_host}`)
    // so spoofed client X-Forwarded-For values cannot bypass per-IP rate limiting.
    const dedicatedRaw = req.headers['x-iceberg-client-ip'];
    const dedicatedIp =
      typeof dedicatedRaw === 'string'
        ? dedicatedRaw.trim()
        : Array.isArray(dedicatedRaw)
          ? dedicatedRaw[0]?.trim()
          : undefined;
    if (dedicatedIp) {
      sourceIp = dedicatedIp;
    } else {
      const forwarded = req.headers['x-forwarded-for'];
      const firstForwarded =
        typeof forwarded === 'string'
          ? forwarded.split(',')[0]?.trim()
          : Array.isArray(forwarded)
            ? forwarded[0]?.split(',')[0]?.trim()
            : undefined;
      if (firstForwarded) {
        sourceIp = firstForwarded;
      }
    }
  }
  const uaRaw = req.headers['user-agent'];
  const userAgent = typeof uaRaw === 'string' ? uaRaw.slice(0, 128) : '';
  return { sourceIp, userAgent };
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

/** Uniform anti-existence-leakage 404 for initiator resource endpoints (§4.4). */
function sendUniformNotFound(res: ServerResponse): void {
  sendJson(res, 404, {
    error: 'not_found',
    message: 'Resource not found',
  });
}

/** Uniform 404 for respondent short-link redemption (hides invalid vs revoked vs redeemed). */
function sendUniformLinkUnavailable(res: ServerResponse): void {
  sendJson(res, 404, {
    error: 'link_unavailable',
    message: 'Short link is invalid, expired, or no longer available',
  });
}

/** Uniform 401 for authentication failures. */
function sendUnauthorized(res: ServerResponse): void {
  sendJson(res, 401, {
    error: 'unauthorized',
    message: 'Authentication required',
  });
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeds maximum allowed size');
    this.name = 'PayloadTooLargeError';
  }
}

class InvalidJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidJsonError';
  }
}

async function readJsonObjectBody(
  req: IncomingMessage,
  options: { allowEmpty?: boolean } = {},
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) {
    if (options.allowEmpty) return {};
    throw new InvalidJsonError('Request body must be a non-empty JSON object');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InvalidJsonError('Request body must be valid JSON');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new InvalidJsonError('Request body must be a JSON object');
  }

  return parsed as Record<string, unknown>;
}

/**
 * Strictly enforce allowlisted body fields and detect forbidden tenant/resource ID injection (§7.1 #5).
 * Never echoes any client-supplied value in error responses.
 */
function checkAllowedBodyKeys(
  body: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): { ok: true } | { ok: false; hasForbiddenInjection: boolean } {
  const keys = Object.keys(body);
  let hasDisallowed = false;
  let hasForbiddenInjection = false;

  for (const key of keys) {
    if (!allowedKeys.has(key)) {
      hasDisallowed = true;
      if (FORBIDDEN_INJECTION_KEYS.has(key)) {
        hasForbiddenInjection = true;
      }
    }
  }

  if (hasDisallowed) {
    return { ok: false, hasForbiddenInjection };
  }
  return { ok: true };
}

function safeDecodeParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function validateCreateProbeBody(
  body: Record<string, unknown>,
): { ok: true; value: CreateProbeInput } | { ok: false; message: string } {
  if (typeof body.topic !== 'string' || body.topic.trim().length === 0 || body.topic.trim().length > 200) {
    return { ok: false, message: 'topic must be a non-empty string (<= 200 chars)' };
  }
  if (
    body.opening_prompt !== undefined &&
    (typeof body.opening_prompt !== 'string' || body.opening_prompt.length > 1000)
  ) {
    return { ok: false, message: 'opening_prompt must be a string (<= 1000 chars)' };
  }
  if (
    body.flow_mode !== undefined &&
    body.flow_mode !== 'solo' &&
    body.flow_mode !== 'delegated'
  ) {
    return { ok: false, message: 'flow_mode must be "solo" or "delegated"' };
  }
  if (
    body.workplace_delegated !== undefined &&
    typeof body.workplace_delegated !== 'boolean'
  ) {
    return { ok: false, message: 'workplace_delegated must be a boolean' };
  }
  if (
    body.max_turns !== undefined &&
    (typeof body.max_turns !== 'number' ||
      !Number.isInteger(body.max_turns) ||
      body.max_turns < 1 ||
      body.max_turns > 30)
  ) {
    return { ok: false, message: 'max_turns must be an integer between 1 and 30' };
  }
  if (
    body.max_tokens !== undefined &&
    (typeof body.max_tokens !== 'number' ||
      !Number.isInteger(body.max_tokens) ||
      body.max_tokens < 1000 ||
      body.max_tokens > 200_000)
  ) {
    return { ok: false, message: 'max_tokens must be an integer between 1000 and 200000' };
  }
  if (
    body.expires_in_hours !== undefined &&
    (typeof body.expires_in_hours !== 'number' ||
      !Number.isFinite(body.expires_in_hours) ||
      body.expires_in_hours <= 0 ||
      body.expires_in_hours > 168)
  ) {
    return { ok: false, message: 'expires_in_hours must be a number in (0, 168]' };
  }
  if (
    body.retention_days !== undefined &&
    (typeof body.retention_days !== 'number' ||
      !Number.isInteger(body.retention_days) ||
      body.retention_days < 1 ||
      body.retention_days > 365)
  ) {
    return { ok: false, message: 'retention_days must be an integer between 1 and 365' };
  }

  const effectiveExpiresInHours =
    typeof body.expires_in_hours === 'number' ? body.expires_in_hours : DEFAULT_PROBE_TTL_HOURS;
  const effectiveRetentionDays =
    typeof body.retention_days === 'number' ? body.retention_days : DEFAULT_RETENTION_DAYS;
  if (effectiveRetentionDays * 24 <= effectiveExpiresInHours) {
    return {
      ok: false,
      message: 'retention_days must yield purge_after strictly later than expires_at',
    };
  }

  return {
    ok: true,
    value: {
      topic: body.topic.trim(),
      opening_prompt: typeof body.opening_prompt === 'string' ? body.opening_prompt : undefined,
      flow_mode: body.flow_mode as FlowMode | undefined,
      workplace_delegated:
        typeof body.workplace_delegated === 'boolean' ? body.workplace_delegated : undefined,
      max_turns: typeof body.max_turns === 'number' ? body.max_turns : undefined,
      max_tokens: typeof body.max_tokens === 'number' ? body.max_tokens : undefined,
      expires_in_hours:
        typeof body.expires_in_hours === 'number' ? body.expires_in_hours : undefined,
      retention_days: typeof body.retention_days === 'number' ? body.retention_days : undefined,
    },
  };
}

export interface RouterRateLimitConfig {
  shortLinkRedeem?: WindowLimitRule;
  soloCreate?: WindowLimitRule;
  apiGeneral?: WindowLimitRule;
}

export interface RouterOptions {
  /** Base URL used when formatting short link URLs (default http://127.0.0.1:8787). */
  publicBaseUrl?: string;
  /** Optional Step 3b dialogue service; instantiated with default options if omitted. */
  dialogueService?: SessionDialogueService;
  /** Optional Step 3c approval service; instantiated with default options if omitted. */
  approvalService?: SessionApprovalService;
  /** Optional access code required for `POST /api/solo/sessions` when exposed publicly. */
  soloAccessCode?: string;
  /** Only trust X-Forwarded-For when running behind a trusted reverse proxy (default false). */
  trustProxy?: boolean;
  /** Disable HTTP rate limiting (default false). */
  disableRateLimit?: boolean;
  /** Custom rate limit windows per route bucket. */
  rateLimit?: RouterRateLimitConfig;
  /** Throttle anonymous failed-auth / failed-redeem audit_logs writes per IP (default 20 / 60s). */
  anonymousAuditThrottle?: WindowLimitRule;
  /** Optional clock override for deterministic limiter tests. */
  nowMs?: () => number;
}

function validateNodeDecisionsArray(
  raw: unknown,
): { ok: true; value: NodeApprovalDecisionInput[] } | { ok: false; message: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, message: 'node_decisions must be an array' };
  }
  if (raw.length > 100) {
    return { ok: false, message: 'node_decisions exceeds maximum length (100)' };
  }
  const out: NodeApprovalDecisionInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, message: 'Each item in node_decisions must be an object' };
    }
    const obj = item as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (k !== 'node_key' && k !== 'share_approved' && k !== 'edited_label') {
        return { ok: false, message: `Disallowed field "${k}" in node_decisions item` };
      }
    }
    if (typeof obj.node_key !== 'string' || obj.node_key.trim().length === 0) {
      return { ok: false, message: 'node_decisions[].node_key must be a non-empty string' };
    }
    if (typeof obj.share_approved !== 'boolean') {
      return { ok: false, message: 'node_decisions[].share_approved must be a boolean' };
    }
    if (obj.edited_label !== undefined && typeof obj.edited_label !== 'string') {
      return { ok: false, message: 'node_decisions[].edited_label must be a string when provided' };
    }
    out.push({
      node_key: obj.node_key.trim(),
      share_approved: obj.share_approved,
      ...(obj.edited_label !== undefined ? { edited_label: obj.edited_label } : {}),
    });
  }
  return { ok: true, value: out };
}

function validateStringList(raw: unknown, field: string): { ok: true; value?: string[] } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw) || raw.length > 50 || raw.some((v) => typeof v !== 'string' || v.length > 80)) {
    return { ok: false, message: `${field} must be an array of up to 50 strings (<= 80 chars each)` };
  }
  return { ok: true, value: raw as string[] };
}

/**
 * Create a zero-dependency `node:http` request handler backed by `ServerDatabase`.
 */
export function createRequestHandler(
  db: ServerDatabase,
  options: RouterOptions = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const getBaseUrl = (): string =>
    (options.publicBaseUrl ?? 'http://127.0.0.1:8787').replace(/\/+$/, '');
  const dialogue = options.dialogueService ?? new SessionDialogueService(db);
  const approval = options.approvalService ?? new SessionApprovalService(db);
  const soloAccessCodeTrimmed = options.soloAccessCode?.trim() || '';
  const soloAccessCodeHash = soloAccessCodeTrimmed ? sha256Hex(soloAccessCodeTrimmed) : null;
  const trustProxy = options.trustProxy ?? false;
  const disableRateLimit = options.disableRateLimit ?? false;
  const rateLimiter = new BoundedWindowLimiter({ nowMs: options.nowMs });
  const auditThrottleLimiter = new BoundedWindowLimiter({ nowMs: options.nowMs });
  const redeemRule: WindowLimitRule = options.rateLimit?.shortLinkRedeem ?? {
    windowMs: 60_000,
    maxCount: 60,
  };
  const soloCreateRule: WindowLimitRule = options.rateLimit?.soloCreate ?? {
    windowMs: 60_000,
    maxCount: 20,
  };
  const generalRule: WindowLimitRule = options.rateLimit?.apiGeneral ?? {
    windowMs: 60_000,
    maxCount: 300,
  };
  const anonAuditRule: WindowLimitRule = options.anonymousAuditThrottle ?? {
    windowMs: 60_000,
    maxCount: 20,
  };

  function shouldRecordAnonymousFailureAudit(sourceIp: string, bucket: string): boolean {
    return auditThrottleLimiter.consume(`audit:${bucket}:${sourceIp}`, anonAuditRule).allowed;
  }

  function requireInitiatorAuth(
    req: IncomingMessage,
    res: ServerResponse,
    ctx: RequestContext,
  ): AuthSuccess | null {
    const authHeader =
      typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
    const isRespondentTokenAttempt =
      typeof authHeader === 'string' && /^Bearer\s+ics_/i.test(authHeader.trim());
    const auth = db.authenticateInitiatorBearer(authHeader);
    if (!auth.ok) {
      if (shouldRecordAnonymousFailureAudit(ctx.sourceIp, 'auth_failed')) {
        db.appendAuditLog({
          event_type: isRespondentTokenAttempt ? 'unauthorized_access_attempt' : 'auth_failed',
          outcome: 'denied',
          initiator_id: auth.initiator_id ?? null,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
          reason: isRespondentTokenAttempt ? 'respondent_token_on_initiator_endpoint' : auth.reason,
        });
      }
      sendUnauthorized(res);
      return null;
    }
    return auth;
  }

  function rejectDisallowedBody(
    res: ServerResponse,
    auth: AuthSuccess,
    ctx: RequestContext,
    hasForbiddenInjection: boolean,
    probeId?: string,
  ): void {
    if (hasForbiddenInjection) {
      db.appendAuditLog({
        event_type: 'unauthorized_access_attempt',
        outcome: 'denied',
        initiator_id: auth.initiator_id,
        probe_id: probeId ?? null,
        source_ip: ctx.sourceIp,
        user_agent: ctx.userAgent,
        reason: 'forbidden_body_field_injection',
      });
    }
    sendJson(res, 400, {
      error: 'invalid_request',
      message: 'Request body contains disallowed or unrecognized fields',
    });
  }

  function auditMissingOrForeignProbe(
    auth: AuthSuccess,
    probeId: string,
    normalEvent: 'probe_read' | 'probe_revoked' | 'short_link_issued' | 'short_link_revoked',
    ctx: RequestContext,
  ): void {
    const isForeign = db.probeExistsUnderAnotherInitiator(probeId, auth.initiator_id);
    db.appendAuditLog({
      event_type: isForeign ? 'unauthorized_access_attempt' : normalEvent,
      outcome: 'denied',
      initiator_id: auth.initiator_id,
      probe_id: probeId,
      source_ip: ctx.sourceIp,
      user_agent: ctx.userAgent,
      reason: isForeign ? 'ownership_mismatch' : 'not_found',
    });
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const ctx = extractContext(req, trustProxy);
    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';

    let parsedUrl: URL;
    let pathname: string;
    try {
      parsedUrl = new URL(rawUrl, 'http://localhost');
      pathname = parsedUrl.pathname;
    } catch {
      sendJson(res, 400, { error: 'invalid_url', message: 'Malformed request URL' });
      return;
    }

    try {
      // ----------------------------------------------------------------------
      // GET /health
      // ----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          status: 'ok',
          schema_version: db.schemaVersion(),
        });
        return;
      }

      // Pre-route per-IP rate limiting BEFORE any DB auth or audit_logs writes (PR-C #5)
      if (!disableRateLimit && (pathname === '/api' || pathname.startsWith('/api/'))) {
        const isRedeemRoute =
          method === 'POST' && /^\/api\/short-links\/[^/]+\/redeem$/.test(pathname);
        const isSoloCreateRoute = method === 'POST' && pathname === '/api/solo/sessions';
        const bucketKey = isRedeemRoute
          ? `rate:redeem:${ctx.sourceIp}`
          : isSoloCreateRoute
            ? `rate:solo:${ctx.sourceIp}`
            : `rate:api:${ctx.sourceIp}`;
        const rule = isRedeemRoute
          ? redeemRule
          : isSoloCreateRoute
            ? soloCreateRule
            : generalRule;
        const limitCheck = rateLimiter.consume(bucketKey, rule);
        if (!limitCheck.allowed) {
          const body = JSON.stringify({
            error: 'rate_limited',
            message: 'Too many requests, please retry later',
          });
          res.writeHead(429, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(body, 'utf8'),
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            Pragma: 'no-cache',
            'X-Content-Type-Options': 'nosniff',
            'Retry-After': String(limitCheck.retryAfterSeconds),
          });
          res.end(body);
          return;
        }
      }

      // ----------------------------------------------------------------------
      // GET /api/solo/config — Public capability check for Solo Self-Exploration
      // ----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/solo/config') {
        sendJson(res, 200, {
          solo_enabled: true,
          access_code_required: soloAccessCodeHash !== null,
        });
        return;
      }

      // ----------------------------------------------------------------------
      // POST /api/solo/sessions — Direct Solo Self-Exploration (no short link)
      // ----------------------------------------------------------------------
      if (method === 'POST' && pathname === '/api/solo/sessions') {
        const body = await readJsonObjectBody(req);
        const keyCheck = checkAllowedBodyKeys(body, SOLO_SESSION_ALLOWED_KEYS);
        if (!keyCheck.ok) {
          if (keyCheck.hasForbiddenInjection) {
            db.appendAuditLog({
              event_type: 'unauthorized_access_attempt',
              outcome: 'denied',
              source_ip: ctx.sourceIp,
              user_agent: ctx.userAgent,
              reason: 'forbidden_body_field_injection',
            });
          }
          sendJson(res, 400, {
            error: 'invalid_request',
            message: 'Request body contains disallowed or unrecognized fields',
          });
          return;
        }

        if (soloAccessCodeHash !== null) {
          const rawCode = typeof body.access_code === 'string' ? body.access_code.trim() : '';
          const codeMatches = rawCode.length > 0 && safeEqualHex(sha256Hex(rawCode), soloAccessCodeHash);
          if (!codeMatches) {
            if (shouldRecordAnonymousFailureAudit(ctx.sourceIp, 'solo_access_code_invalid')) {
              db.appendAuditLog({
                event_type: 'auth_failed',
                outcome: 'denied',
                source_ip: ctx.sourceIp,
                user_agent: ctx.userAgent,
                reason: 'solo_access_code_invalid',
              });
            }
            sendJson(res, 403, {
              error: 'solo_access_code_invalid',
              message: '访问口令无效或未填写，请向分享者确认后再试。',
            });
            return;
          }
        } else if (body.access_code !== undefined && typeof body.access_code !== 'string') {
          sendJson(res, 400, {
            error: 'invalid_request',
            message: 'access_code must be a string when provided',
          });
          return;
        }

        if (typeof body.topic !== 'string') {
          sendJson(res, 400, { error: 'invalid_request', message: 'topic must be a string' });
          return;
        }
        const topic = body.topic.trim();
        if (topic.length === 0 || topic.length > 200) {
          sendJson(res, 400, {
            error: 'invalid_request',
            message: 'topic must be between 1 and 200 characters',
          });
          return;
        }

        let openingPrompt: string | undefined;
        if (body.opening_prompt !== undefined) {
          if (typeof body.opening_prompt !== 'string' || body.opening_prompt.length > 1000) {
            sendJson(res, 400, {
              error: 'invalid_request',
              message: 'opening_prompt must be a string <= 1000 characters',
            });
            return;
          }
          openingPrompt = body.opening_prompt;
        }

        let maxTurns: number | undefined;
        if (body.max_turns !== undefined) {
          if (
            typeof body.max_turns !== 'number' ||
            !Number.isInteger(body.max_turns) ||
            body.max_turns < 1 ||
            body.max_turns > 12
          ) {
            sendJson(res, 400, {
              error: 'invalid_request',
              message: 'max_turns must be an integer between 1 and 12',
            });
            return;
          }
          maxTurns = body.max_turns;
        }

        const created = db.createSoloSession({
          topic,
          opening_prompt: openingPrompt,
          max_turns: maxTurns,
        });

        db.appendAuditLog({
          event_type: 'probe_created',
          outcome: 'success',
          initiator_id: created.initiator_id,
          probe_id: created.probe_id,
          short_link_id: created.short_link_id,
          session_id: created.response.session_id,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
          reason: 'solo_session_created',
        });

        sendJson(res, 201, created.response);
        return;
      }

      // ----------------------------------------------------------------------
      // POST /api/probes — Create probe + initial one-time short link
      // ----------------------------------------------------------------------
      if (method === 'POST' && pathname === '/api/probes') {
        const auth = requireInitiatorAuth(req, res, ctx);
        if (!auth) return;

        const body = await readJsonObjectBody(req);
        const keyCheck = checkAllowedBodyKeys(body, CREATE_PROBE_ALLOWED_KEYS);
        if (!keyCheck.ok) {
          rejectDisallowedBody(res, auth, ctx, keyCheck.hasForbiddenInjection);
          return;
        }

        const validated = validateCreateProbeBody(body);
        if (!validated.ok) {
          sendJson(res, 400, { error: 'invalid_request', message: validated.message });
          return;
        }

        const repo = db.forInitiator(auth.initiator_id);
        const created = repo.createProbe(validated.value);

        db.appendAuditLog({
          event_type: 'probe_created',
          outcome: 'success',
          initiator_id: auth.initiator_id,
          probe_id: created.probe.id,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
        });
        db.appendAuditLog({
          event_type: 'short_link_issued',
          outcome: 'success',
          initiator_id: auth.initiator_id,
          probe_id: created.probe.id,
          short_link_id: created.short_link.id,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
        });

        sendJson(res, 201, {
          probe: created.probe,
          short_link: {
            ...created.short_link,
            redeem_url: `${getBaseUrl()}/api/short-links/${created.short_link.token}/redeem`,
          },
        });
        return;
      }

      // ----------------------------------------------------------------------
      // GET /api/probes — List ONLY authenticated initiator's probes
      // ----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/probes') {
        const auth = requireInitiatorAuth(req, res, ctx);
        if (!auth) return;

        const repo = db.forInitiator(auth.initiator_id);
        const probes = repo.listProbes();
        db.appendAuditLog({
          event_type: 'probe_read',
          outcome: 'success',
          initiator_id: auth.initiator_id,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
          reason: 'list_owned',
        });

        sendJson(res, 200, { probes });
        return;
      }

      // ----------------------------------------------------------------------
      // GET /api/probes/:probeId — Read owned probe detail (uniform 404 on miss/foreign)
      // ----------------------------------------------------------------------
      const probeDetailMatch = pathname.match(/^\/api\/probes\/([^/]+)$/);
      if (method === 'GET' && probeDetailMatch) {
        const auth = requireInitiatorAuth(req, res, ctx);
        if (!auth) return;

        const probeId = safeDecodeParam(probeDetailMatch[1]!);
        if (!probeId) {
          sendJson(res, 400, { error: 'invalid_request', message: 'Invalid path parameter' });
          return;
        }

        const repo = db.forInitiator(auth.initiator_id);
        const found = repo.getProbeWithLinks(probeId);
        if (!found) {
          auditMissingOrForeignProbe(auth, probeId, 'probe_read', ctx);
          sendUniformNotFound(res);
          return;
        }

        db.appendAuditLog({
          event_type: 'probe_read',
          outcome: 'success',
          initiator_id: auth.initiator_id,
          probe_id: found.probe.id,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
        });
        sendJson(res, 200, found);
        return;
      }

      // ----------------------------------------------------------------------
      // POST /api/probes/:probeId/revoke — Revoke owned probe & all active short links
      // ----------------------------------------------------------------------
      const probeRevokeMatch = pathname.match(/^\/api\/probes\/([^/]+)\/revoke$/);
      if (method === 'POST' && probeRevokeMatch) {
        const auth = requireInitiatorAuth(req, res, ctx);
        if (!auth) return;

        const probeId = safeDecodeParam(probeRevokeMatch[1]!);
        if (!probeId) {
          sendJson(res, 400, { error: 'invalid_request', message: 'Invalid path parameter' });
          return;
        }

        const body = await readJsonObjectBody(req, { allowEmpty: true });
        const keyCheck = checkAllowedBodyKeys(body, new Set());
        if (!keyCheck.ok) {
          rejectDisallowedBody(res, auth, ctx, keyCheck.hasForbiddenInjection, probeId);
          return;
        }

        const repo = db.forInitiator(auth.initiator_id);
        const result = repo.revokeProbe(probeId);
        if (!result.revoked) {
          auditMissingOrForeignProbe(auth, probeId, 'probe_revoked', ctx);
          sendUniformNotFound(res);
          return;
        }

        db.appendAuditLog({
          event_type: 'probe_revoked',
          outcome: 'success',
          initiator_id: auth.initiator_id,
          probe_id: probeId,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
          reason: `revoked_links=${result.revoked_links}`,
        });
        sendJson(res, 200, {
          probe_id: probeId,
          status: 'revoked',
          revoked_links: result.revoked_links,
        });
        return;
      }

      // ----------------------------------------------------------------------
      // POST /api/probes/:probeId/short-links — Issue additional one-time short link
      // ----------------------------------------------------------------------
      const issueLinkMatch = pathname.match(/^\/api\/probes\/([^/]+)\/short-links$/);
      if (method === 'POST' && issueLinkMatch) {
        const auth = requireInitiatorAuth(req, res, ctx);
        if (!auth) return;

        const probeId = safeDecodeParam(issueLinkMatch[1]!);
        if (!probeId) {
          sendJson(res, 400, { error: 'invalid_request', message: 'Invalid path parameter' });
          return;
        }

        const body = await readJsonObjectBody(req, { allowEmpty: true });
        const keyCheck = checkAllowedBodyKeys(body, ISSUE_SHORT_LINK_ALLOWED_KEYS);
        if (!keyCheck.ok) {
          rejectDisallowedBody(res, auth, ctx, keyCheck.hasForbiddenInjection, probeId);
          return;
        }

        if (
          body.expires_in_hours !== undefined &&
          (typeof body.expires_in_hours !== 'number' ||
            !Number.isFinite(body.expires_in_hours) ||
            body.expires_in_hours <= 0 ||
            body.expires_in_hours > 168)
        ) {
          sendJson(res, 400, {
            error: 'invalid_request',
            message: 'expires_in_hours must be a number in (0, 168]',
          });
          return;
        }

        const repo = db.forInitiator(auth.initiator_id);
        let issued;
        try {
          issued = repo.issueShortLink(
            probeId,
            typeof body.expires_in_hours === 'number' ? body.expires_in_hours : undefined,
          );
        } catch (err) {
          if (err instanceof DomainStateError) {
            db.appendAuditLog({
              event_type: 'short_link_issued',
              outcome: 'denied',
              initiator_id: auth.initiator_id,
              probe_id: probeId,
              source_ip: ctx.sourceIp,
              user_agent: ctx.userAgent,
              reason: err.code,
            });
            sendJson(res, 409, { error: err.code, message: err.message });
            return;
          }
          throw err;
        }

        if (!issued) {
          auditMissingOrForeignProbe(auth, probeId, 'short_link_issued', ctx);
          sendUniformNotFound(res);
          return;
        }

        db.appendAuditLog({
          event_type: 'short_link_issued',
          outcome: 'success',
          initiator_id: auth.initiator_id,
          probe_id: probeId,
          short_link_id: issued.id,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
        });
        sendJson(res, 201, {
          short_link: {
            ...issued,
            redeem_url: `${getBaseUrl()}/api/short-links/${issued.token}/redeem`,
          },
        });
        return;
      }

      // ----------------------------------------------------------------------
      // POST /api/probes/:probeId/short-links/:linkId/revoke — Immediately revoke short link
      // ----------------------------------------------------------------------
      const revokeLinkMatch = pathname.match(
        /^\/api\/probes\/([^/]+)\/short-links\/([^/]+)\/revoke$/,
      );
      if (method === 'POST' && revokeLinkMatch) {
        const auth = requireInitiatorAuth(req, res, ctx);
        if (!auth) return;

        const probeId = safeDecodeParam(revokeLinkMatch[1]!);
        const linkId = safeDecodeParam(revokeLinkMatch[2]!);
        if (!probeId || !linkId) {
          sendJson(res, 400, { error: 'invalid_request', message: 'Invalid path parameter' });
          return;
        }

        const body = await readJsonObjectBody(req, { allowEmpty: true });
        const keyCheck = checkAllowedBodyKeys(body, new Set());
        if (!keyCheck.ok) {
          rejectDisallowedBody(res, auth, ctx, keyCheck.hasForbiddenInjection, probeId);
          return;
        }

        const repo = db.forInitiator(auth.initiator_id);
        const revoked = repo.revokeShortLink(probeId, linkId);
        if (!revoked) {
          const isForeign =
            db.probeExistsUnderAnotherInitiator(probeId, auth.initiator_id) ||
            db.shortLinkExistsUnderAnotherInitiator(linkId, auth.initiator_id);
          db.appendAuditLog({
            event_type: isForeign ? 'unauthorized_access_attempt' : 'short_link_revoked',
            outcome: 'denied',
            initiator_id: auth.initiator_id,
            probe_id: probeId,
            short_link_id: linkId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: isForeign ? 'ownership_mismatch' : 'not_found',
          });
          sendUniformNotFound(res);
          return;
        }

        db.appendAuditLog({
          event_type: 'short_link_revoked',
          outcome: 'success',
          initiator_id: auth.initiator_id,
          probe_id: probeId,
          short_link_id: linkId,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
        });
        sendJson(res, 200, {
          probe_id: probeId,
          short_link_id: linkId,
          status: 'revoked',
        });
        return;
      }

      // ----------------------------------------------------------------------
      // POST /api/short-links/:token/redeem — First-Access Binding (Respondent-Facing)
      // ----------------------------------------------------------------------
      const redeemMatch = pathname.match(/^\/api\/short-links\/([^/]+)\/redeem$/);
      if (method === 'POST' && redeemMatch) {
        const token = safeDecodeParam(redeemMatch[1]!);
        if (!token) {
          sendUniformLinkUnavailable(res);
          return;
        }

        const body = await readJsonObjectBody(req, { allowEmpty: true });
        const keyCheck = checkAllowedBodyKeys(body, new Set());
        if (!keyCheck.ok) {
          if (keyCheck.hasForbiddenInjection) {
            db.appendAuditLog({
              event_type: 'unauthorized_access_attempt',
              outcome: 'denied',
              source_ip: ctx.sourceIp,
              user_agent: ctx.userAgent,
              reason: 'forbidden_body_field_injection',
            });
          }
          sendJson(res, 400, {
            error: 'invalid_request',
            message: 'Request body contains disallowed or unrecognized fields',
          });
          return;
        }

        const redeemed = db.redeemShortLink(token);
        if (!redeemed.ok) {
          if (shouldRecordAnonymousFailureAudit(ctx.sourceIp, 'short_link_redeem_denied')) {
            db.appendAuditLog({
              event_type: 'short_link_access_denied',
              outcome: 'denied',
              initiator_id: redeemed.initiator_id ?? null,
              probe_id: redeemed.probe_id ?? null,
              short_link_id: redeemed.short_link_id ?? null,
              source_ip: ctx.sourceIp,
              user_agent: ctx.userAgent,
              reason: redeemed.reason,
            });
          }
          sendUniformLinkUnavailable(res);
          return;
        }

        db.appendAuditLog({
          event_type: 'short_link_redeemed',
          outcome: 'success',
          initiator_id: redeemed.initiator_id,
          probe_id: redeemed.probe_id,
          short_link_id: redeemed.short_link_id,
          session_id: redeemed.response.session_id,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
        });
        sendJson(res, 200, redeemed.response);
        return;
      }

      // ----------------------------------------------------------------------
      // GET /api/sessions/:sessionId — Verify Bound Respondent Session
      // ----------------------------------------------------------------------
      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (method === 'GET' && sessionMatch) {
        const sessionId = safeDecodeParam(sessionMatch[1]!);
        if (!sessionId) {
          sendUniformNotFound(res);
          return;
        }

        const authHeader =
          typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
        const lookup = db.getRespondentSession(sessionId, authHeader);
        if (!lookup.ok) {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: lookup.initiator_id ?? null,
            probe_id: lookup.probe_id ?? null,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: lookup.reason,
          });
          sendUniformNotFound(res);
          return;
        }

        db.appendAuditLog({
          event_type: 'session_access',
          outcome: 'success',
          initiator_id: lookup.initiator_id,
          probe_id: lookup.probe_id,
          session_id: sessionId,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
        });
        sendJson(res, 200, lookup.response);
        return;
      }

      // ----------------------------------------------------------------------
      // POST /api/sessions/:sessionId/turns — Step 3b Dialogue Turn Progression
      // ----------------------------------------------------------------------
      const turnMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/turns$/);
      if (method === 'POST' && turnMatch) {
        const sessionId = safeDecodeParam(turnMatch[1]!);
        if (!sessionId) {
          sendUniformNotFound(res);
          return;
        }

        const body = await readJsonObjectBody(req);
        const keyCheck = checkAllowedBodyKeys(body, TURN_ALLOWED_KEYS);
        if (!keyCheck.ok) {
          if (keyCheck.hasForbiddenInjection) {
            db.appendAuditLog({
              event_type: 'unauthorized_access_attempt',
              outcome: 'denied',
              session_id: sessionId,
              source_ip: ctx.sourceIp,
              user_agent: ctx.userAgent,
              reason: 'forbidden_body_field_injection',
            });
          }
          sendJson(res, 400, {
            error: 'invalid_request',
            message: 'Request body contains disallowed or unrecognized fields',
          });
          return;
        }

        if (
          typeof body.text !== 'string' ||
          body.text.trim().length === 0 ||
          body.text.trim().length > MAX_TURN_TEXT_CHARS
        ) {
          sendJson(res, 400, {
            error: 'invalid_request',
            message: `text must be a non-empty string (<= ${MAX_TURN_TEXT_CHARS} chars)`,
          });
          return;
        }

        const authHeader =
          typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
        const outcome = await dialogue.processTurn(sessionId, authHeader, body.text.trim());

        if (outcome.kind === 'auth_failed' || outcome.kind === 'not_found') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id ?? null,
            probe_id: outcome.probe_id ?? null,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: outcome.reason,
          });
          sendUniformNotFound(res);
          return;
        }

        if (outcome.kind === 'conflict_in_progress') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id ?? null,
            probe_id: outcome.probe_id ?? null,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'concurrent_turn_rejected',
          });
          sendJson(res, 409, {
            error: 'turn_in_progress',
            message: '上一轮回复正在整理中，请稍后再发送。',
          });
          return;
        }

        if (outcome.kind === 'crisis_already_halted') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id,
            probe_id: outcome.probe_id,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'crisis_halted',
          });
          sendJson(res, 409, {
            error: 'crisis_halted',
            message: '为了你的安全，本次梳理已暂停，请优先联系下方专业心理援助热线。',
            hotlines: outcome.hotlines,
            deliverables: null,
            disclaimer: NON_MEDICAL_DISCLAIMER,
          });
          return;
        }

        if (outcome.kind === 'already_completed') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id,
            probe_id: outcome.probe_id,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'session_completed',
          });
          sendJson(res, 409, {
            error: 'session_completed',
            message: '本次梳理已完成，以下为此前生成的整理结果。',
            convergence_status: outcome.convergence_status,
            deliverables: outcome.deliverables,
            disclaimer: NON_MEDICAL_DISCLAIMER,
          });
          return;
        }

        if (outcome.kind === 'expired') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id,
            probe_id: outcome.probe_id,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: outcome.reason,
          });
          sendJson(res, 410, {
            error: 'session_expired',
            message: CLOSING_MESSAGES.session_expired,
            convergence_status: outcome.deliverables ? 'unconverged_budget_exhausted' : null,
            deliverables: outcome.deliverables,
            disclaimer: NON_MEDICAL_DISCLAIMER,
          });
          return;
        }

        if (outcome.kind === 'service_budget_exhausted') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id,
            probe_id: outcome.probe_id,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: outcome.reason,
          });
          sendJson(res, 503, {
            error: 'service_budget_exhausted',
            message: '服务暂不可用，请稍后再试。',
          });
          return;
        }

        if (outcome.kind === 'provider_unavailable') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id,
            probe_id: outcome.probe_id,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'provider_unavailable',
          });
          sendJson(res, 503, {
            error: 'llm_provider_unavailable',
            message: '对话服务暂未就绪，请稍后再试。',
          });
          return;
        }

        db.appendAuditLog({
          event_type: 'session_access',
          outcome: 'success',
          initiator_id: outcome.initiator_id,
          probe_id: outcome.probe_id,
          session_id: sessionId,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
          reason: outcome.audit_reason,
        });
        sendJson(res, 200, outcome.response);
        return;
      }

      // ----------------------------------------------------------------------
      // POST /api/sessions/:sessionId/escape — Immediate Escape Valve (0 LLM)
      // ----------------------------------------------------------------------
      const escapeMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/escape$/);
      if (method === 'POST' && escapeMatch) {
        const sessionId = safeDecodeParam(escapeMatch[1]!);
        if (!sessionId) {
          sendUniformNotFound(res);
          return;
        }

        const body = await readJsonObjectBody(req, { allowEmpty: true });
        const keyCheck = checkAllowedBodyKeys(body, new Set());
        if (!keyCheck.ok) {
          if (keyCheck.hasForbiddenInjection) {
            db.appendAuditLog({
              event_type: 'unauthorized_access_attempt',
              outcome: 'denied',
              session_id: sessionId,
              source_ip: ctx.sourceIp,
              user_agent: ctx.userAgent,
              reason: 'forbidden_body_field_injection',
            });
          }
          sendJson(res, 400, {
            error: 'invalid_request',
            message: 'Request body contains disallowed or unrecognized fields',
          });
          return;
        }

        const authHeader =
          typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
        const outcome = await dialogue.processEscape(sessionId, authHeader);

        if (outcome.kind === 'auth_failed' || outcome.kind === 'not_found') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id ?? null,
            probe_id: outcome.probe_id ?? null,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: outcome.reason,
          });
          sendUniformNotFound(res);
          return;
        }

        if (outcome.kind === 'conflict_in_progress') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'concurrent_turn_rejected',
          });
          sendJson(res, 409, {
            error: 'turn_in_progress',
            message: '上一轮回复正在整理中，请稍后再试。',
          });
          return;
        }

        if (outcome.kind === 'crisis_already_halted') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id,
            probe_id: outcome.probe_id,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'crisis_halted',
          });
          sendJson(res, 409, {
            error: 'crisis_halted',
            message: '为了你的安全，本次梳理已暂停，无法生成简报。',
            hotlines: outcome.hotlines,
            deliverables: null,
            disclaimer: NON_MEDICAL_DISCLAIMER,
          });
          return;
        }

        if (outcome.kind === 'already_completed') {
          sendJson(res, 409, {
            error: 'session_completed',
            message: '本次梳理已完成。',
            convergence_status: outcome.convergence_status,
            deliverables: outcome.deliverables,
            disclaimer: NON_MEDICAL_DISCLAIMER,
          });
          return;
        }

        db.appendAuditLog({
          event_type: 'session_access',
          outcome: 'success',
          initiator_id: outcome.initiator_id,
          probe_id: outcome.probe_id,
          session_id: sessionId,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
          reason: 'escape_converged',
        });
        sendJson(res, 200, outcome.response);
        return;
      }

      // ----------------------------------------------------------------------
      // GET /api/usage — Initiator Cost Observability (excludes crisis sessions per R8)
      // ----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/usage') {
        const auth = requireInitiatorAuth(req, res, ctx);
        if (!auth) return;
        const usage = db.getInitiatorUsageSummary(auth.initiator_id);
        sendJson(res, 200, { usage });
        return;
      }

      // ----------------------------------------------------------------------
      // Step 3c Respondent Approval Endpoints (Bearer ics_...)
      // ----------------------------------------------------------------------

      // GET /api/sessions/:sessionId/approval — Inspect editable nodes, R7 & compliance notices
      const approvalStateMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/approval$/);
      if (method === 'GET' && approvalStateMatch) {
        const sessionId = safeDecodeParam(approvalStateMatch[1]!);
        if (!sessionId) {
          sendUniformNotFound(res);
          return;
        }
        const authHeader =
          typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
        const outcome = approval.getApprovalState(sessionId, authHeader);
        if (outcome.kind === 'auth_failed' || outcome.kind === 'not_found') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id ?? null,
            probe_id: outcome.probe_id ?? null,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: outcome.reason,
          });
          sendUniformNotFound(res);
          return;
        }
        if (outcome.kind === 'crisis_halted') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id,
            probe_id: outcome.probe_id,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'approval_denied_crisis',
          });
          sendJson(res, 409, {
            error: 'crisis_halted',
            message: '为了你的安全，本次梳理已暂停，无法进入核准或回传流程。',
            hotlines: outcome.hotlines,
            deliverables: null,
            disclaimer: NON_MEDICAL_DISCLAIMER,
          });
          return;
        }
        db.appendAuditLog({
          event_type: 'session_access',
          outcome: 'success',
          initiator_id: outcome.initiator_id,
          probe_id: outcome.probe_id,
          session_id: sessionId,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
          reason: 'approval_state_read',
        });
        sendJson(res, 200, outcome.response);
        return;
      }

      // POST /api/sessions/:sessionId/approval/preview — Option A WYSIWYG dry-run preview
      const approvalPreviewMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/approval\/preview$/);
      if (method === 'POST' && approvalPreviewMatch) {
        const sessionId = safeDecodeParam(approvalPreviewMatch[1]!);
        if (!sessionId) {
          sendUniformNotFound(res);
          return;
        }
        const body = await readJsonObjectBody(req);
        const keyCheck = checkAllowedBodyKeys(body, APPROVAL_PREVIEW_ALLOWED_KEYS);
        if (!keyCheck.ok) {
          if (keyCheck.hasForbiddenInjection) {
            db.appendAuditLog({
              event_type: 'unauthorized_access_attempt',
              outcome: 'denied',
              session_id: sessionId,
              source_ip: ctx.sourceIp,
              user_agent: ctx.userAgent,
              reason: 'forbidden_body_field_injection',
            });
          }
          sendJson(res, 400, {
            error: 'invalid_request',
            message: 'Request body contains disallowed or unrecognized fields',
          });
          return;
        }
        const decisionsCheck = validateNodeDecisionsArray(body.node_decisions);
        if (!decisionsCheck.ok) {
          sendJson(res, 400, { error: 'invalid_request', message: decisionsCheck.message });
          return;
        }
        const knownNamesCheck = validateStringList(body.known_names, 'known_names');
        if (!knownNamesCheck.ok) {
          sendJson(res, 400, { error: 'invalid_request', message: knownNamesCheck.message });
          return;
        }
        const knownCompaniesCheck = validateStringList(body.known_companies, 'known_companies');
        if (!knownCompaniesCheck.ok) {
          sendJson(res, 400, { error: 'invalid_request', message: knownCompaniesCheck.message });
          return;
        }
        const previewInput: ApprovalPreviewInput = {
          node_decisions: decisionsCheck.value,
          known_names: knownNamesCheck.value,
          known_companies: knownCompaniesCheck.value,
        };
        const authHeader =
          typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
        const outcome = approval.previewApproval(sessionId, authHeader, previewInput);
        if (outcome.kind === 'auth_failed' || outcome.kind === 'not_found') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id ?? null,
            probe_id: outcome.probe_id ?? null,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: outcome.reason,
          });
          sendUniformNotFound(res);
          return;
        }
        if (outcome.kind === 'crisis_halted') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id,
            probe_id: outcome.probe_id,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'approval_denied_crisis',
          });
          sendJson(res, 409, {
            error: 'crisis_halted',
            message: '为了你的安全，本次梳理已暂停，无法预览或回传简报。',
            hotlines: outcome.hotlines,
            deliverables: null,
            disclaimer: NON_MEDICAL_DISCLAIMER,
          });
          return;
        }
        if (outcome.kind === 'expired') {
          sendJson(res, 410, {
            error: 'session_expired',
            message: CLOSING_MESSAGES.session_expired,
          });
          return;
        }
        if (outcome.kind === 'invalid_decision') {
          sendJson(res, 400, { error: 'invalid_request', message: outcome.message });
          return;
        }
        db.appendAuditLog({
          event_type: 'session_access',
          outcome: 'success',
          initiator_id: outcome.initiator_id,
          probe_id: outcome.probe_id,
          session_id: sessionId,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
          reason: 'approval_preview',
        });
        sendJson(res, 200, outcome.response);
        return;
      }

      // POST /api/sessions/:sessionId/approval — Atomic per-node edit/hide/approve commit
      if (method === 'POST' && approvalStateMatch) {
        const sessionId = safeDecodeParam(approvalStateMatch[1]!);
        if (!sessionId) {
          sendUniformNotFound(res);
          return;
        }
        const body = await readJsonObjectBody(req);
        const keyCheck = checkAllowedBodyKeys(body, APPROVAL_SUBMIT_ALLOWED_KEYS);
        if (!keyCheck.ok) {
          if (keyCheck.hasForbiddenInjection) {
            db.appendAuditLog({
              event_type: 'unauthorized_access_attempt',
              outcome: 'denied',
              session_id: sessionId,
              source_ip: ctx.sourceIp,
              user_agent: ctx.userAgent,
              reason: 'forbidden_body_field_injection',
            });
          }
          sendJson(res, 400, {
            error: 'invalid_request',
            message: 'Request body contains disallowed or unrecognized fields',
          });
          return;
        }
        const decisionsCheck = validateNodeDecisionsArray(body.node_decisions);
        if (!decisionsCheck.ok) {
          sendJson(res, 400, { error: 'invalid_request', message: decisionsCheck.message });
          return;
        }
        if (typeof body.explicit_consent !== 'boolean') {
          sendJson(res, 400, {
            error: 'invalid_request',
            message: 'explicit_consent must be a boolean',
          });
          return;
        }
        if (
          body.confirm_pii_redactions !== undefined &&
          typeof body.confirm_pii_redactions !== 'boolean'
        ) {
          sendJson(res, 400, {
            error: 'invalid_request',
            message: 'confirm_pii_redactions must be a boolean when provided',
          });
          return;
        }
        if (
          body.workplace_double_confirm !== undefined &&
          typeof body.workplace_double_confirm !== 'boolean'
        ) {
          sendJson(res, 400, {
            error: 'invalid_request',
            message: 'workplace_double_confirm must be a boolean when provided',
          });
          return;
        }
        if (
          typeof body.expected_state_version !== 'number' ||
          !Number.isInteger(body.expected_state_version) ||
          body.expected_state_version < 1
        ) {
          sendJson(res, 400, {
            error: 'invalid_request',
            message:
              'expected_state_version is required and must be a positive integer matching the preview snapshot state_version',
          });
          return;
        }
        const knownNamesCheck = validateStringList(body.known_names, 'known_names');
        if (!knownNamesCheck.ok) {
          sendJson(res, 400, { error: 'invalid_request', message: knownNamesCheck.message });
          return;
        }
        const knownCompaniesCheck = validateStringList(body.known_companies, 'known_companies');
        if (!knownCompaniesCheck.ok) {
          sendJson(res, 400, { error: 'invalid_request', message: knownCompaniesCheck.message });
          return;
        }

        const submitInput: ApprovalSubmitInput = {
          node_decisions: decisionsCheck.value,
          explicit_consent: body.explicit_consent,
          expected_state_version: body.expected_state_version,
          confirm_pii_redactions:
            typeof body.confirm_pii_redactions === 'boolean'
              ? body.confirm_pii_redactions
              : undefined,
          workplace_double_confirm:
            typeof body.workplace_double_confirm === 'boolean'
              ? body.workplace_double_confirm
              : undefined,
          known_names: knownNamesCheck.value,
          known_companies: knownCompaniesCheck.value,
        };

        const authHeader =
          typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
        const outcome = approval.submitApproval(sessionId, authHeader, submitInput);

        if (outcome.kind === 'auth_failed' || outcome.kind === 'not_found') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id ?? null,
            probe_id: outcome.probe_id ?? null,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: outcome.reason,
          });
          sendUniformNotFound(res);
          return;
        }
        if (outcome.kind === 'crisis_halted') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id,
            probe_id: outcome.probe_id,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'approval_denied_crisis',
          });
          sendJson(res, 409, {
            error: 'crisis_halted',
            message: '为了你的安全，本次梳理已暂停，任何产物均不可核准或回传。',
            hotlines: outcome.hotlines,
            deliverables: null,
            disclaimer: NON_MEDICAL_DISCLAIMER,
          });
          return;
        }
        if (outcome.kind === 'solo_no_delivery') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id,
            probe_id: outcome.probe_id,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'solo_no_delivery',
          });
          sendJson(res, 409, {
            error: 'solo_no_delivery',
            message: '自用深潜模式仅本人可见，无需向发起人回传简报。',
          });
          return;
        }
        if (outcome.kind === 'conflict_in_progress') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id ?? null,
            probe_id: outcome.probe_id ?? null,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'approval_version_conflict',
          });
          sendJson(res, 409, {
            error: 'approval_conflict',
            action_required: 'refresh_preview',
            message:
              '对话内容或核准状态已更新，当前待确认预览版本已过期。请重新预览最新内容后再提交核准。',
          });
          return;
        }
        if (outcome.kind === 'expired') {
          sendJson(res, 410, {
            error: 'session_expired',
            message: CLOSING_MESSAGES.session_expired,
          });
          return;
        }
        if (outcome.kind === 'invalid_decision' || outcome.kind === 'consent_required') {
          sendJson(res, 400, { error: outcome.kind, message: outcome.message });
          return;
        }
        if (outcome.kind === 'workplace_double_confirm_required') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id,
            probe_id: outcome.probe_id,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'workplace_double_confirm_required',
          });
          sendJson(res, 422, {
            error: 'workplace_double_confirm_required',
            message: outcome.notice,
          });
          return;
        }
        if (outcome.kind === 'pii_review_required') {
          db.appendAuditLog({
            event_type: 'session_access',
            outcome: 'denied',
            initiator_id: outcome.initiator_id,
            probe_id: outcome.probe_id,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'approval_pending_pii_review',
          });
          sendJson(res, 422, {
            error: 'pii_review_required',
            approval_status: 'pending_pii_review',
            state_version: outcome.state_version,
            pii_findings: outcome.pii_findings,
            preview: outcome.preview,
            message:
              '检测到疑似可识别身份信息，已自动脱敏。请检查下方脱敏预览，确认无误后勾选 confirm_pii_redactions=true 重新提交，或手动改写节点。',
          });
          return;
        }
        if (outcome.kind === 'guardrail_rejected') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id,
            probe_id: outcome.probe_id,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'approval_guardrail_rejected',
          });
          sendJson(res, 422, {
            error: 'guardrail_rejected',
            approval_status: 'pending_pii_review',
            violations: outcome.violations,
            message: '简报草稿未通过安全/隐私护栏校验，已阻止回传，请改写相关节点后重试。',
          });
          return;
        }

        db.appendAuditLog({
          event_type: 'session_access',
          outcome: 'success',
          initiator_id: outcome.initiator_id,
          probe_id: outcome.probe_id,
          session_id: sessionId,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
          reason: 'approval_submitted',
        });
        sendJson(res, 200, outcome.response);
        return;
      }

      // POST /api/sessions/:sessionId/approval/withdraw — Immediate withdrawal of approval
      const approvalWithdrawMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/approval\/withdraw$/);
      if (method === 'POST' && approvalWithdrawMatch) {
        const sessionId = safeDecodeParam(approvalWithdrawMatch[1]!);
        if (!sessionId) {
          sendUniformNotFound(res);
          return;
        }
        const body = await readJsonObjectBody(req, { allowEmpty: true });
        const keyCheck = checkAllowedBodyKeys(body, new Set());
        if (!keyCheck.ok) {
          if (keyCheck.hasForbiddenInjection) {
            db.appendAuditLog({
              event_type: 'unauthorized_access_attempt',
              outcome: 'denied',
              session_id: sessionId,
              source_ip: ctx.sourceIp,
              user_agent: ctx.userAgent,
              reason: 'forbidden_body_field_injection',
            });
          }
          sendJson(res, 400, {
            error: 'invalid_request',
            message: 'Request body contains disallowed or unrecognized fields',
          });
          return;
        }
        const authHeader =
          typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
        const outcome = approval.withdrawApproval(sessionId, authHeader);
        if (outcome.kind === 'auth_failed' || outcome.kind === 'not_found') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id ?? null,
            probe_id: outcome.probe_id ?? null,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: outcome.reason,
          });
          sendUniformNotFound(res);
          return;
        }
        if (outcome.kind === 'crisis_halted') {
          db.appendAuditLog({
            event_type: 'session_access_denied',
            outcome: 'denied',
            initiator_id: outcome.initiator_id,
            probe_id: outcome.probe_id,
            session_id: sessionId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'approval_denied_crisis',
          });
          sendJson(res, 409, {
            error: 'crisis_halted',
            message: '为了你的安全，本次梳理已暂停，无任何可回传产物。',
            hotlines: outcome.hotlines,
            deliverables: null,
            disclaimer: NON_MEDICAL_DISCLAIMER,
          });
          return;
        }
        if (outcome.kind === 'expired') {
          sendJson(res, 410, {
            error: 'session_expired',
            message: CLOSING_MESSAGES.session_expired,
          });
          return;
        }
        if (outcome.kind === 'conflict_in_progress') {
          sendJson(res, 409, {
            error: 'approval_conflict',
            message: '会话正在处理其他请求，请稍后重试撤回。',
          });
          return;
        }
        db.appendAuditLog({
          event_type: 'session_access',
          outcome: 'success',
          initiator_id: outcome.initiator_id,
          probe_id: outcome.probe_id,
          session_id: sessionId,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
          reason: 'approval_withdrawn',
        });
        sendJson(res, 200, outcome.response);
        return;
      }

      // ----------------------------------------------------------------------
      // Step 3c Initiator Dashboard & Tenant-Isolated Search (Bearer icb_..., R13)
      // ----------------------------------------------------------------------

      // GET /api/dashboard/probes — Probe progress list (待填写 / 梳理中 / 已回传)
      if (method === 'GET' && pathname === '/api/dashboard/probes') {
        const auth = requireInitiatorAuth(req, res, ctx);
        if (!auth) return;
        const probes = db.forInitiator(auth.initiator_id).listDashboardProbes();
        db.appendAuditLog({
          event_type: 'probe_read',
          outcome: 'success',
          initiator_id: auth.initiator_id,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
          reason: 'dashboard_list',
        });
        sendJson(res, 200, { probes });
        return;
      }

      // GET /api/probes/:probeId/brief — Approved brief detail (uniform 404 when unapproved/withdrawn/crisis/foreign)
      const probeBriefMatch = pathname.match(/^\/api\/probes\/([^/]+)\/brief$/);
      if (method === 'GET' && probeBriefMatch) {
        const auth = requireInitiatorAuth(req, res, ctx);
        if (!auth) return;

        const probeId = safeDecodeParam(probeBriefMatch[1]!);
        if (!probeId) {
          sendJson(res, 400, { error: 'invalid_request', message: 'Invalid path parameter' });
          return;
        }

        const repo = db.forInitiator(auth.initiator_id);
        const approved = repo.getApprovedBriefForProbe(probeId);
        if (!approved) {
          const isForeign = db.probeExistsUnderAnotherInitiator(probeId, auth.initiator_id);
          db.appendAuditLog({
            event_type: isForeign ? 'unauthorized_access_attempt' : 'probe_read',
            outcome: 'denied',
            initiator_id: auth.initiator_id,
            probe_id: probeId,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: isForeign ? 'ownership_mismatch' : 'brief_unavailable',
          });
          sendUniformNotFound(res);
          return;
        }

        db.appendAuditLog({
          event_type: 'probe_read',
          outcome: 'success',
          initiator_id: auth.initiator_id,
          probe_id: probeId,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
          reason: 'dashboard_brief_read',
        });
        sendJson(res, 200, approved);
        return;
      }

      // GET /api/dashboard/search — Tenant-isolated, SQL-pushed-down, cursor-paginated search over approved briefs ONLY (§2.7)
      if (method === 'GET' && pathname === '/api/dashboard/search') {
        const auth = requireInitiatorAuth(req, res, ctx);
        if (!auth) return;

        const q = parsedUrl.searchParams.get('q') ?? undefined;
        const probeIdFilter = parsedUrl.searchParams.get('probe_id') ?? undefined;
        const from = parsedUrl.searchParams.get('from') ?? undefined;
        const to = parsedUrl.searchParams.get('to') ?? undefined;
        const limitRaw = parsedUrl.searchParams.get('limit');
        const cursorRaw = parsedUrl.searchParams.get('cursor');

        if (q && q.length > 120) {
          sendJson(res, 400, { error: 'invalid_request', message: 'q must be <= 120 characters' });
          return;
        }

        let limit: number | undefined;
        if (limitRaw !== null && limitRaw.trim().length > 0) {
          const parsedLimit = Number(limitRaw);
          if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 50) {
            sendJson(res, 400, {
              error: 'invalid_request',
              message: 'limit must be an integer between 1 and 50',
            });
            return;
          }
          limit = parsedLimit;
        }

        let decodedCursor: { approved_at: string; session_id: string } | undefined;
        if (cursorRaw !== null && cursorRaw.trim().length > 0) {
          try {
            const parsed = JSON.parse(
              Buffer.from(cursorRaw.trim(), 'base64url').toString('utf8'),
            ) as Record<string, unknown>;
            if (
              typeof parsed.approved_at !== 'string' ||
              parsed.approved_at.length === 0 ||
              typeof parsed.session_id !== 'string' ||
              parsed.session_id.length === 0
            ) {
              throw new Error('invalid cursor shape');
            }
            decodedCursor = {
              approved_at: parsed.approved_at,
              session_id: parsed.session_id,
            };
          } catch {
            sendJson(res, 400, {
              error: 'invalid_request',
              message: 'Invalid pagination cursor',
            });
            return;
          }
        }

        const page = db.forInitiator(auth.initiator_id).searchApprovedBriefs({
          q,
          probe_id: probeIdFilter,
          from,
          to,
          limit,
          cursor: decodedCursor,
        });

        db.appendAuditLog({
          event_type: 'probe_read',
          outcome: 'success',
          initiator_id: auth.initiator_id,
          probe_id: probeIdFilter ?? null,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
          reason: 'dashboard_search',
        });
        sendJson(res, 200, page);
        return;
      }

      // ----------------------------------------------------------------------
      // POST /api/credentials/rotate — Initiator Credential Rotation (§5.2)
      // ----------------------------------------------------------------------
      if (method === 'POST' && pathname === '/api/credentials/rotate') {
        const auth = requireInitiatorAuth(req, res, ctx);
        if (!auth) return;

        const body = await readJsonObjectBody(req, { allowEmpty: true });
        const keyCheck = checkAllowedBodyKeys(body, ROTATE_CREDENTIAL_ALLOWED_KEYS);
        if (!keyCheck.ok) {
          rejectDisallowedBody(res, auth, ctx, keyCheck.hasForbiddenInjection);
          return;
        }
        if (body.label !== undefined && (typeof body.label !== 'string' || body.label.length > 64)) {
          sendJson(res, 400, { error: 'invalid_request', message: 'label must be a string (<= 64 chars)' });
          return;
        }
        if (
          body.expires_in_days !== undefined &&
          (typeof body.expires_in_days !== 'number' ||
            !Number.isInteger(body.expires_in_days) ||
            body.expires_in_days < 1 ||
            body.expires_in_days > 365)
        ) {
          sendJson(res, 400, {
            error: 'invalid_request',
            message: 'expires_in_days must be an integer between 1 and 365',
          });
          return;
        }
        if (body.revoke_previous !== undefined && typeof body.revoke_previous !== 'boolean') {
          sendJson(res, 400, { error: 'invalid_request', message: 'revoke_previous must be a boolean' });
          return;
        }

        const repo = db.forInitiator(auth.initiator_id);
        const rotated = repo.rotateCredential({
          label: typeof body.label === 'string' ? body.label : undefined,
          expires_in_days:
            typeof body.expires_in_days === 'number' ? body.expires_in_days : undefined,
          revoke_previous_credential_id:
            body.revoke_previous === true ? auth.credential_id : undefined,
        });

        db.appendAuditLog({
          event_type: 'credential_issued',
          outcome: 'success',
          initiator_id: auth.initiator_id,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
          reason: rotated.revoked_previous ? 'rotated_revoked_previous' : 'rotated_overlap',
        });
        sendJson(res, 201, rotated);
        return;
      }

      // ----------------------------------------------------------------------
      // POST /api/credentials/:credentialId/revoke — Revoke Owned Credential (§5.2)
      // ----------------------------------------------------------------------
      const revokeCredMatch = pathname.match(/^\/api\/credentials\/([^/]+)\/revoke$/);
      if (method === 'POST' && revokeCredMatch) {
        const auth = requireInitiatorAuth(req, res, ctx);
        if (!auth) return;

        const credId = safeDecodeParam(revokeCredMatch[1]!);
        if (!credId) {
          sendJson(res, 400, { error: 'invalid_request', message: 'Invalid path parameter' });
          return;
        }

        const body = await readJsonObjectBody(req, { allowEmpty: true });
        const keyCheck = checkAllowedBodyKeys(body, new Set());
        if (!keyCheck.ok) {
          rejectDisallowedBody(res, auth, ctx, keyCheck.hasForbiddenInjection);
          return;
        }

        const repo = db.forInitiator(auth.initiator_id);
        const ok = repo.revokeCredential(credId);
        if (!ok) {
          db.appendAuditLog({
            event_type: 'unauthorized_access_attempt',
            outcome: 'denied',
            initiator_id: auth.initiator_id,
            source_ip: ctx.sourceIp,
            user_agent: ctx.userAgent,
            reason: 'credential_not_found_or_foreign',
          });
          sendUniformNotFound(res);
          return;
        }

        db.appendAuditLog({
          event_type: 'credential_revoked',
          outcome: 'success',
          initiator_id: auth.initiator_id,
          source_ip: ctx.sourceIp,
          user_agent: ctx.userAgent,
        });
        sendJson(res, 200, { credential_id: credId, status: 'revoked' });
        return;
      }

      // Fallback 404
      sendUniformNotFound(res);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: 'payload_too_large', message: err.message });
        return;
      }
      if (err instanceof InvalidJsonError) {
        sendJson(res, 400, { error: 'invalid_json', message: err.message });
        return;
      }
      // Never leak stack traces, DB rows, or env vars in HTTP 500 responses
      sendJson(res, 500, { error: 'internal_error', message: 'Internal server error' });
    }
  };
}
