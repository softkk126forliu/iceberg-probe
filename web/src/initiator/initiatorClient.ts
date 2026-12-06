/**
 * Independent Initiator HTTP Client (`Authorization: Bearer icb_...`).
 *
 * Security invariants (§5.1, §5.2, §5.3):
 *  - Completely separate class from 4a's `RespondentApiClient` — never accepts or shares `ics_` tokens.
 *  - Only sends requests to same-origin `/api/*` (`credentials: 'omit'`, `cache: 'no-store'`).
 *  - Never logs or echoes credentials, short-link plaintext tokens, or server HTTP 500 bodies.
 *  - Uniform 404 error message never distinguishes "non-existent" vs "owned by another initiator"
 *    vs "unapproved / withdrawn / expired".
 */

import {
  INITIATOR_MAX_BODY_BYTES,
  INITIATOR_MAX_CREDENTIAL_LABEL_CHARS,
  INITIATOR_MAX_EXPIRES_HOURS,
  INITIATOR_MAX_OPENING_PROMPT_CHARS,
  INITIATOR_MAX_RETENTION_DAYS,
  INITIATOR_MAX_SEARCH_QUERY_CHARS,
  INITIATOR_MAX_TOKENS,
  INITIATOR_MAX_TOPIC_CHARS,
  INITIATOR_MAX_TURNS,
  INITIATOR_MIN_RETENTION_DAYS,
  INITIATOR_MIN_TOKENS,
  INITIATOR_MIN_TURNS,
  type CreateProbeRequestInput,
  type CreateProbeResponse,
  type InitiatorBoardProbeItem,
  type InitiatorBriefView,
  type InitiatorProbeRecord,
  type InitiatorSearchPage,
  type InitiatorSearchQuery,
  type InitiatorUsageSummary,
  type IssueShortLinkResponse,
  type ProbeDetailResponse,
  type RevokeCredentialResponse,
  type RevokeProbeResponse,
  type RevokeShortLinkResponse,
  type RotateCredentialInput,
  type RotateCredentialResponse,
} from './initiatorTypes.js';

export type InitiatorErrorKind =
  | 'aborted'
  | 'unauthorized'
  | 'not_found'
  | 'conflict'
  | 'invalid_request'
  | 'payload_too_large'
  | 'server_error'
  | 'network_error';

export const INITIATOR_UNAUTHORIZED_MESSAGE =
  '发起人 API Key 无效、已吊销或已过期，请重新输入有效的 icb_ 凭证。';

export const INITIATOR_UNIFORM_NOT_FOUND_MESSAGE =
  '未找到对应资源或当前暂无可查看内容（可能不存在、尚未核准、已被撤回或已过有效期）。';

export const INITIATOR_SERVER_ERROR_MESSAGE =
  '服务暂时不可用，请稍后再试。';

export class InitiatorApiError extends Error {
  readonly kind: InitiatorErrorKind;
  readonly status: number;

  constructor(options: { kind: InitiatorErrorKind; status: number; message: string }) {
    super(options.message);
    this.name = 'InitiatorApiError';
    this.kind = options.kind;
    this.status = options.status;
  }
}

export interface InitiatorClientOptions {
  apiBase?: string;
  fetchImpl?: typeof fetch;
}

function resolveSameOriginBase(configured?: string): string {
  const raw = (configured ?? '').trim();
  if (!raw) return '';
  if (typeof window !== 'undefined' && window.location) {
    try {
      const parsed = new URL(raw, window.location.origin);
      if (parsed.origin !== window.location.origin) {
        return '';
      }
      return parsed.pathname.replace(/\/+$/, '');
    } catch {
      return '';
    }
  }
  return raw.replace(/\/+$/, '');
}

function assertNotRespondentToken(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new InitiatorApiError({
      kind: 'unauthorized',
      status: 401,
      message: INITIATOR_UNAUTHORIZED_MESSAGE,
    });
  }
  // Hard block accidental cross-role `ics_` respondent session token usage (§5.1).
  if (/^ics_/i.test(trimmed)) {
    throw new InitiatorApiError({
      kind: 'unauthorized',
      status: 401,
      message: INITIATOR_UNAUTHORIZED_MESSAGE,
    });
  }
  return trimmed;
}

function serializeInitiatorBody(payload: Record<string, unknown>): string {
  const text = JSON.stringify(payload);
  if (new TextEncoder().encode(text).length > INITIATOR_MAX_BODY_BYTES) {
    throw new InitiatorApiError({
      kind: 'payload_too_large',
      status: 413,
      message: '请求内容超出 16 KB 上限，请精简文本后重试。',
    });
  }
  return text;
}

async function parseJsonObject(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await res.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function validateCreateProbeInputClient(
  input: CreateProbeRequestInput,
): { ok: true; payload: Record<string, unknown> } | { ok: false; message: string } {
  const topic = input.topic.trim();
  if (topic.length === 0 || topic.length > INITIATOR_MAX_TOPIC_CHARS) {
    return { ok: false, message: `会谈主题须为 1–${INITIATOR_MAX_TOPIC_CHARS} 字。` };
  }

  const payload: Record<string, unknown> = { topic };

  if (input.opening_prompt !== undefined && input.opening_prompt.length > 0) {
    if (input.opening_prompt.length > INITIATOR_MAX_OPENING_PROMPT_CHARS) {
      return {
        ok: false,
        message: `开场欢迎语不能超过 ${INITIATOR_MAX_OPENING_PROMPT_CHARS} 字。`,
      };
    }
    payload.opening_prompt = input.opening_prompt;
  }

  if (input.flow_mode !== undefined) {
    if (input.flow_mode !== 'solo' && input.flow_mode !== 'delegated') {
      return { ok: false, message: '探针模式须为 delegated 或 solo。' };
    }
    payload.flow_mode = input.flow_mode;
  }

  if (input.workplace_delegated !== undefined) {
    payload.workplace_delegated = Boolean(input.workplace_delegated);
  }

  if (input.max_turns !== undefined) {
    if (
      !Number.isInteger(input.max_turns) ||
      input.max_turns < INITIATOR_MIN_TURNS ||
      input.max_turns > INITIATOR_MAX_TURNS
    ) {
      return {
        ok: false,
        message: `最大轮数须为 ${INITIATOR_MIN_TURNS}–${INITIATOR_MAX_TURNS} 之间的整数。`,
      };
    }
    payload.max_turns = input.max_turns;
  }

  if (input.max_tokens !== undefined) {
    if (
      !Number.isInteger(input.max_tokens) ||
      input.max_tokens < INITIATOR_MIN_TOKENS ||
      input.max_tokens > INITIATOR_MAX_TOKENS
    ) {
      return {
        ok: false,
        message: `单会话 Token 预算须为 ${INITIATOR_MIN_TOKENS}–${INITIATOR_MAX_TOKENS} 之间的整数。`,
      };
    }
    payload.max_tokens = input.max_tokens;
  }

  const effectiveExpiresHours = input.expires_in_hours ?? 24;
  if (
    !Number.isFinite(effectiveExpiresHours) ||
    effectiveExpiresHours <= 0 ||
    effectiveExpiresHours > INITIATOR_MAX_EXPIRES_HOURS
  ) {
    return {
      ok: false,
      message: `链接有效期须在 (0, ${INITIATOR_MAX_EXPIRES_HOURS}] 小时之间。`,
    };
  }
  if (input.expires_in_hours !== undefined) {
    payload.expires_in_hours = input.expires_in_hours;
  }

  const effectiveRetentionDays = input.retention_days ?? 30;
  if (
    !Number.isInteger(effectiveRetentionDays) ||
    effectiveRetentionDays < INITIATOR_MIN_RETENTION_DAYS ||
    effectiveRetentionDays > INITIATOR_MAX_RETENTION_DAYS
  ) {
    return {
      ok: false,
      message: `留存天数须为 ${INITIATOR_MIN_RETENTION_DAYS}–${INITIATOR_MAX_RETENTION_DAYS} 之间的整数。`,
    };
  }
  if (effectiveRetentionDays * 24 <= effectiveExpiresHours) {
    return {
      ok: false,
      message: '留存天数换算小时数必须严格大于探针有效期小时数（purge_after > expires_at）。',
    };
  }
  if (input.retention_days !== undefined) {
    payload.retention_days = input.retention_days;
  }

  return { ok: true, payload };
}

export class InitiatorApiClient {
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: InitiatorClientOptions = {}) {
    this.apiBase = resolveSameOriginBase(options.apiBase);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  private async requestJson<T>(
    path: string,
    init: {
      method: 'GET' | 'POST';
      apiKey: string;
      body?: Record<string, unknown>;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    if (init.signal?.aborted) {
      throw new InitiatorApiError({ kind: 'aborted', status: 0, message: '' });
    }

    let cleanKey: string;
    try {
      cleanKey = assertNotRespondentToken(init.apiKey);
    } catch (err) {
      throw err;
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${cleanKey}`,
    };

    let bodyText: string | undefined;
    if (init.method === 'POST') {
      headers['Content-Type'] = 'application/json';
      bodyText = serializeInitiatorBody(init.body ?? {});
    }

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiBase}${path}`, {
        method: init.method,
        headers,
        body: bodyText,
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: init.signal,
      });
    } catch (err) {
      if (init.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw new InitiatorApiError({ kind: 'aborted', status: 0, message: '' });
      }
      throw new InitiatorApiError({
        kind: 'network_error',
        status: 0,
        message: '网络连接异常，请检查网络后重试。',
      });
    }

    if (res.ok) {
      const parsed = await parseJsonObject(res);
      if (!parsed) {
        throw new InitiatorApiError({
          kind: 'server_error',
          status: res.status,
          message: INITIATOR_SERVER_ERROR_MESSAGE,
        });
      }
      return parsed as unknown as T;
    }

    if (res.status >= 500) {
      throw new InitiatorApiError({
        kind: 'server_error',
        status: res.status,
        message: INITIATOR_SERVER_ERROR_MESSAGE,
      });
    }

    if (res.status === 401) {
      throw new InitiatorApiError({
        kind: 'unauthorized',
        status: 401,
        message: INITIATOR_UNAUTHORIZED_MESSAGE,
      });
    }

    // Uniform 404: NEVER distinguish non-existent vs foreign-owned vs unapproved/withdrawn (§5.2)
    if (res.status === 404) {
      throw new InitiatorApiError({
        kind: 'not_found',
        status: 404,
        message: INITIATOR_UNIFORM_NOT_FOUND_MESSAGE,
      });
    }

    if (res.status === 413) {
      throw new InitiatorApiError({
        kind: 'payload_too_large',
        status: 413,
        message: '请求体超过 16 KB 上限，请精简输入后重试。',
      });
    }

    const errJson = await parseJsonObject(res);

    if (res.status === 409) {
      throw new InitiatorApiError({
        kind: 'conflict',
        status: 409,
        message: '当前探针已非活跃状态或已过期，无法执行该操作，已为你刷新最新列表。',
      });
    }

    // 400 validation error — do NOT auto-retry (§4.3)
    const serverReason = typeof errJson?.message === 'string' ? errJson.message : '';
    const friendly400 = serverReason.includes('limit')
      ? '检索每页条数（limit）必须为 1–50 之间的整数（HTTP 400），请修改后重试。'
      : '请求参数不符合服务端约束（HTTP 400），请检查填写范围后重试。';

    throw new InitiatorApiError({
      kind: 'invalid_request',
      status: res.status,
      message: friendly400,
    });
  }

  /** GET /api/usage — also used to verify `icb_` credential on entry. */
  async getUsage(apiKey: string, signal?: AbortSignal): Promise<InitiatorUsageSummary> {
    const res = await this.requestJson<{ usage: InitiatorUsageSummary }>('/api/usage', {
      method: 'GET',
      apiKey,
      signal,
    });
    return res.usage;
  }

  /** POST /api/probes — strict allowlist `{ topic, opening_prompt?, flow_mode?, workplace_delegated?, max_turns?, max_tokens?, expires_in_hours?, retention_days? }`. */
  createProbe(
    apiKey: string,
    input: CreateProbeRequestInput,
    signal?: AbortSignal,
  ): Promise<CreateProbeResponse> {
    const validated = validateCreateProbeInputClient(input);
    if (!validated.ok) {
      return Promise.reject(
        new InitiatorApiError({
          kind: 'invalid_request',
          status: 400,
          message: validated.message,
        }),
      );
    }
    return this.requestJson<CreateProbeResponse>('/api/probes', {
      method: 'POST',
      apiKey,
      body: validated.payload,
      signal,
    });
  }

  /** GET /api/probes */
  async listProbes(apiKey: string, signal?: AbortSignal): Promise<InitiatorProbeRecord[]> {
    const res = await this.requestJson<{ probes: InitiatorProbeRecord[] }>('/api/probes', {
      method: 'GET',
      apiKey,
      signal,
    });
    return res.probes;
  }

  /** GET /api/probes/:probeId */
  getProbeDetail(
    apiKey: string,
    probeId: string,
    signal?: AbortSignal,
  ): Promise<ProbeDetailResponse> {
    return this.requestJson<ProbeDetailResponse>(
      `/api/probes/${encodeURIComponent(probeId)}`,
      {
        method: 'GET',
        apiKey,
        signal,
      },
    );
  }

  /** POST /api/probes/:probeId/revoke — body MUST be `{}`. */
  revokeProbe(
    apiKey: string,
    probeId: string,
    signal?: AbortSignal,
  ): Promise<RevokeProbeResponse> {
    return this.requestJson<RevokeProbeResponse>(
      `/api/probes/${encodeURIComponent(probeId)}/revoke`,
      {
        method: 'POST',
        apiKey,
        body: {},
        signal,
      },
    );
  }

  /** POST /api/probes/:probeId/short-links — body `{ expires_in_hours? }`. */
  issueShortLink(
    apiKey: string,
    probeId: string,
    expiresInHours?: number,
    signal?: AbortSignal,
  ): Promise<IssueShortLinkResponse> {
    const body: Record<string, unknown> = {};
    if (expiresInHours !== undefined) {
      if (
        !Number.isFinite(expiresInHours) ||
        expiresInHours <= 0 ||
        expiresInHours > INITIATOR_MAX_EXPIRES_HOURS
      ) {
        return Promise.reject(
          new InitiatorApiError({
            kind: 'invalid_request',
            status: 400,
            message: `短链有效期须在 (0, ${INITIATOR_MAX_EXPIRES_HOURS}] 小时之间。`,
          }),
        );
      }
      body.expires_in_hours = expiresInHours;
    }
    return this.requestJson<IssueShortLinkResponse>(
      `/api/probes/${encodeURIComponent(probeId)}/short-links`,
      {
        method: 'POST',
        apiKey,
        body,
        signal,
      },
    );
  }

  /**
   * POST /api/probes/:probeId/short-links/:linkId/revoke — authoritative route in `server/src/routes.ts:728`.
   * Body MUST be empty object `{}`.
   */
  revokeShortLink(
    apiKey: string,
    probeId: string,
    linkId: string,
    signal?: AbortSignal,
  ): Promise<RevokeShortLinkResponse> {
    return this.requestJson<RevokeShortLinkResponse>(
      `/api/probes/${encodeURIComponent(probeId)}/short-links/${encodeURIComponent(linkId)}/revoke`,
      {
        method: 'POST',
        apiKey,
        body: {},
        signal,
      },
    );
  }

  /** GET /api/dashboard/probes */
  async listBoardProbes(
    apiKey: string,
    signal?: AbortSignal,
  ): Promise<InitiatorBoardProbeItem[]> {
    const res = await this.requestJson<{ probes: InitiatorBoardProbeItem[] }>(
      '/api/dashboard/probes',
      {
        method: 'GET',
        apiKey,
        signal,
      },
    );
    return res.probes;
  }

  /** GET /api/probes/:probeId/brief — never cached; returns uniform 404 when unapproved/withdrawn/expired/foreign. */
  getApprovedBrief(
    apiKey: string,
    probeId: string,
    signal?: AbortSignal,
  ): Promise<InitiatorBriefView> {
    return this.requestJson<InitiatorBriefView>(
      `/api/probes/${encodeURIComponent(probeId)}/brief`,
      {
        method: 'GET',
        apiKey,
        signal,
      },
    );
  }

  /** GET /api/dashboard/search — cursor passed verbatim from server `next_cursor`. */
  searchBriefs(
    apiKey: string,
    query: InitiatorSearchQuery,
    signal?: AbortSignal,
  ): Promise<InitiatorSearchPage> {
    if (query.q && query.q.length > INITIATOR_MAX_SEARCH_QUERY_CHARS) {
      return Promise.reject(
        new InitiatorApiError({
          kind: 'invalid_request',
          status: 400,
          message: `检索关键词不能超过 ${INITIATOR_MAX_SEARCH_QUERY_CHARS} 字。`,
        }),
      );
    }

    const params = new URLSearchParams();
    if (query.q && query.q.trim().length > 0) {
      params.set('q', query.q.trim());
    }
    if (query.probe_id && query.probe_id.trim().length > 0) {
      params.set('probe_id', query.probe_id.trim());
    }
    if (query.from && query.from.trim().length > 0) {
      params.set('from', query.from.trim());
    }
    if (query.to && query.to.trim().length > 0) {
      params.set('to', query.to.trim());
    }
    if (query.limit !== undefined) {
      params.set('limit', String(query.limit));
    }
    if (query.cursor && query.cursor.trim().length > 0) {
      params.set('cursor', query.cursor.trim());
    }

    const qs = params.toString();
    const path = qs ? `/api/dashboard/search?${qs}` : '/api/dashboard/search';
    return this.requestJson<InitiatorSearchPage>(path, {
      method: 'GET',
      apiKey,
      signal,
    });
  }

  /** POST /api/credentials/rotate */
  rotateCredential(
    apiKey: string,
    input: RotateCredentialInput,
    signal?: AbortSignal,
  ): Promise<RotateCredentialResponse> {
    const body: Record<string, unknown> = {};
    if (input.label !== undefined && input.label.trim().length > 0) {
      if (input.label.trim().length > INITIATOR_MAX_CREDENTIAL_LABEL_CHARS) {
        return Promise.reject(
          new InitiatorApiError({
            kind: 'invalid_request',
            status: 400,
            message: `凭证备注不能超过 ${INITIATOR_MAX_CREDENTIAL_LABEL_CHARS} 字。`,
          }),
        );
      }
      body.label = input.label.trim();
    }
    if (input.expires_in_days !== undefined) {
      if (
        !Number.isInteger(input.expires_in_days) ||
        input.expires_in_days < 1 ||
        input.expires_in_days > 365
      ) {
        return Promise.reject(
          new InitiatorApiError({
            kind: 'invalid_request',
            status: 400,
            message: '凭证有效天数须为 1–365 之间的整数。',
          }),
        );
      }
      body.expires_in_days = input.expires_in_days;
    }
    if (input.revoke_previous !== undefined) {
      body.revoke_previous = Boolean(input.revoke_previous);
    }

    return this.requestJson<RotateCredentialResponse>('/api/credentials/rotate', {
      method: 'POST',
      apiKey,
      body,
      signal,
    });
  }

  /** POST /api/credentials/:credentialId/revoke — body MUST be `{}`. */
  revokeCredential(
    apiKey: string,
    credentialId: string,
    signal?: AbortSignal,
  ): Promise<RevokeCredentialResponse> {
    return this.requestJson<RevokeCredentialResponse>(
      `/api/credentials/${encodeURIComponent(credentialId)}/revoke`,
      {
        method: 'POST',
        apiKey,
        body: {},
        signal,
      },
    );
  }
}
