/**
 * Respondent-facing HTTP API client.
 *
 * Security invariants (§5.1, §5.2, §5.3):
 *  - Only talks to same-origin `/api/*` by default (never sends tokens to third-party origins).
 *  - Never logs tokens, request payloads, or raw user text.
 *  - Enforces strict request-body allowlists matching `server/src/routes.ts` and <= 16 KB limit.
 *  - Never leaks raw HTTP 500 server body to UI.
 *  - Maps 401/404 (`link_unavailable` / `not_found`), 409 (`approval_conflict` / `crisis_halted` /
 *    `session_completed` / `turn_in_progress`), 410 (`session_expired`), 422 (`pii_review_required` /
 *    `workplace_double_confirm_required` / `guardrail_rejected`) into typed errors.
 */

import {
  MAX_EDITED_LABEL_CHARS,
  MAX_KNOWN_ITEM_CHARS,
  MAX_KNOWN_LIST_ITEMS,
  MAX_REQUEST_BODY_BYTES,
  MAX_SOLO_TOPIC_CHARS,
  MAX_TURN_TEXT_CHARS,
  NON_MEDICAL_DISCLAIMER,
  type ApprovalPreviewInput,
  type ApprovalSubmitInput,
  type CompletedConflictPayload,
  type CreateSoloSessionInput,
  type CrisisConflictPayload,
  type ExpiredPayload,
  type GuardrailRejectedPayload,
  type NodeApprovalDecisionInput,
  type PiiReviewRequiredPayload,
  type RedeemShortLinkResponse,
  type RespondentApprovalPreviewResponse,
  type RespondentApprovalStateResponse,
  type RespondentApprovalSubmitResponse,
  type RespondentApprovalWithdrawResponse,
  type RespondentEscapeResponse,
  type RespondentSessionResponse,
  type RespondentTurnResponse,
  type SoloConfigResponse,
} from './types.js';

export type ApiErrorKind =
  | 'aborted'
  | 'link_unavailable'
  | 'solo_access_code_invalid'
  | 'rate_limited'
  | 'session_invalid'
  | 'invalid_request'
  | 'payload_too_large'
  | 'turn_in_progress'
  | 'approval_conflict'
  | 'crisis_halted'
  | 'session_completed'
  | 'session_expired'
  | 'pii_review_required'
  | 'workplace_double_confirm_required'
  | 'guardrail_rejected'
  | 'service_unavailable'
  | 'server_error'
  | 'network_error';

export const UNIFORM_LINK_UNAVAILABLE_MESSAGE =
  '该短链无效、已使用或已失效，请联系发起人获取新的专属链接。';

export const UNIFORM_SESSION_INVALID_MESSAGE =
  '当前会话已失效或无法访问，请重新打开有效链接。';

export const GENERIC_SERVER_ERROR_MESSAGE =
  '服务暂时不可用，请稍后再试。';

export class RespondentApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status: number;
  readonly sessionInvalidated: boolean;
  readonly crisisPayload?: CrisisConflictPayload;
  readonly completedPayload?: CompletedConflictPayload;
  readonly piiReviewPayload?: PiiReviewRequiredPayload;
  readonly guardrailPayload?: GuardrailRejectedPayload;
  readonly expiredPayload?: ExpiredPayload;

  constructor(options: {
    kind: ApiErrorKind;
    status: number;
    message: string;
    sessionInvalidated?: boolean;
    crisisPayload?: CrisisConflictPayload;
    completedPayload?: CompletedConflictPayload;
    piiReviewPayload?: PiiReviewRequiredPayload;
    guardrailPayload?: GuardrailRejectedPayload;
    expiredPayload?: ExpiredPayload;
  }) {
    super(options.message);
    this.name = 'RespondentApiError';
    this.kind = options.kind;
    this.status = options.status;
    this.sessionInvalidated = options.sessionInvalidated ?? false;
    this.crisisPayload = options.crisisPayload;
    this.completedPayload = options.completedPayload;
    this.piiReviewPayload = options.piiReviewPayload;
    this.guardrailPayload = options.guardrailPayload;
    this.expiredPayload = options.expiredPayload;
  }
}

export interface RespondentClientOptions {
  /** Base path prefix; defaults to '' (same-origin `/api/*`). */
  apiBase?: string;
  fetchImpl?: typeof fetch;
}

function resolveSafeApiBase(configured?: string): string {
  const raw = (configured ?? '').trim();
  if (!raw) return '';
  // Reject protocol-relative or cross-origin URLs when running in a browser window so tokens
  // cannot be accidentally exfiltrated to third-party origins (§5.1).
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

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function serializeAllowedBody(payload: Record<string, unknown>): string {
  const serialized = JSON.stringify(payload);
  if (utf8ByteLength(serialized) > MAX_REQUEST_BODY_BYTES) {
    throw new RespondentApiError({
      kind: 'payload_too_large',
      status: 413,
      message: '提交内容超过单次请求上限（16 KB），请精简后重试。',
    });
  }
  return serialized;
}

function sanitizeNodeDecisions(decisions: readonly NodeApprovalDecisionInput[]): NodeApprovalDecisionInput[] {
  return decisions.map((item) => {
    const clean: NodeApprovalDecisionInput = {
      node_key: item.node_key.trim(),
      share_approved: item.share_approved === true,
    };
    if (item.edited_label !== undefined) {
      const trimmed = item.edited_label.trim();
      if (trimmed.length === 0 || trimmed.length > MAX_EDITED_LABEL_CHARS) {
        throw new RespondentApiError({
          kind: 'invalid_request',
          status: 400,
          message: `节点改写文案需在 1–${MAX_EDITED_LABEL_CHARS} 字之间。`,
        });
      }
      clean.edited_label = trimmed;
    }
    return clean;
  });
}

/**
 * Strictly validate `known_names` / `known_companies` without silent truncation (PR #9 Defect #3).
 * Empty entries (after trim) are ignored; >50 items or >80 chars throws `invalid_request` (400)
 * without echoing any user-entered content.
 */
function validateKnownListStrict(
  values: readonly string[] | undefined,
  fieldLabel: string,
): string[] | undefined {
  if (!values || values.length === 0) return undefined;
  const cleaned = values.map((v) => v.trim()).filter((v) => v.length > 0);
  if (cleaned.length === 0) return undefined;

  if (cleaned.length > MAX_KNOWN_LIST_ITEMS) {
    throw new RespondentApiError({
      kind: 'invalid_request',
      status: 400,
      message: `${fieldLabel}数量超出上限（最多 ${MAX_KNOWN_LIST_ITEMS} 个），请删减后重试。`,
    });
  }

  for (const item of cleaned) {
    if (item.length > MAX_KNOWN_ITEM_CHARS) {
      throw new RespondentApiError({
        kind: 'invalid_request',
        status: 400,
        message: `${fieldLabel}单条长度超出上限（每项最多 ${MAX_KNOWN_ITEM_CHARS} 字），请缩短后重试。`,
      });
    }
  }

  return cleaned;
}

async function safeParseJson(res: Response): Promise<Record<string, unknown> | null> {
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

export class RespondentApiClient {
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: RespondentClientOptions = {}) {
    this.apiBase = resolveSafeApiBase(options.apiBase);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  private buildUrl(path: string): string {
    return `${this.apiBase}${path}`;
  }

  private async requestJson<T>(
    path: string,
    init: {
      method: 'GET' | 'POST';
      token?: string;
      body?: Record<string, unknown>;
      isRedeem?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    if (init.signal?.aborted) {
      throw new RespondentApiError({
        kind: 'aborted',
        status: 0,
        message: '',
      });
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (init.token) {
      headers.Authorization = `Bearer ${init.token}`;
    }

    let bodyText: string | undefined;
    if (init.method === 'POST') {
      headers['Content-Type'] = 'application/json';
      bodyText = serializeAllowedBody(init.body ?? {});
    }

    let res: Response;
    try {
      res = await this.fetchImpl(this.buildUrl(path), {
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
        throw new RespondentApiError({
          kind: 'aborted',
          status: 0,
          message: '',
        });
      }
      throw new RespondentApiError({
        kind: 'network_error',
        status: 0,
        message: '网络连接异常，请检查网络后重试。',
      });
    }

    if (res.ok) {
      const parsed = await safeParseJson(res);
      if (!parsed) {
        throw new RespondentApiError({
          kind: 'server_error',
          status: res.status,
          message: GENERIC_SERVER_ERROR_MESSAGE,
        });
      }
      return parsed as unknown as T;
    }

    // Never expose raw server details on 500+ (§4.4, §5.5).
    if (res.status >= 500) {
      if (res.status === 503) {
        throw new RespondentApiError({
          kind: 'service_unavailable',
          status: 503,
          message: '对话服务暂不可用或额度受限，请稍后再试。',
        });
      }
      throw new RespondentApiError({
        kind: 'server_error',
        status: res.status,
        message: GENERIC_SERVER_ERROR_MESSAGE,
      });
    }

    const errBody = await safeParseJson(res);
    const errCode = typeof errBody?.error === 'string' ? errBody.error : '';

    if (res.status === 404 && (init.isRedeem || errCode === 'link_unavailable')) {
      throw new RespondentApiError({
        kind: 'link_unavailable',
        status: 404,
        message: UNIFORM_LINK_UNAVAILABLE_MESSAGE,
        sessionInvalidated: true,
      });
    }

    if (res.status === 403 && errCode === 'solo_access_code_invalid') {
      throw new RespondentApiError({
        kind: 'solo_access_code_invalid',
        status: 403,
        message:
          typeof errBody?.message === 'string' && errBody.message.length > 0
            ? errBody.message
            : '访问口令无效或未填写，请向分享者确认后再试。',
      });
    }

    if (res.status === 429 || errCode === 'rate_limited') {
      throw new RespondentApiError({
        kind: 'rate_limited',
        status: 429,
        message: '请求过于频繁，请稍候片刻再试。',
      });
    }

    if (res.status === 401 || res.status === 404) {
      throw new RespondentApiError({
        kind: 'session_invalid',
        status: res.status,
        message: UNIFORM_SESSION_INVALID_MESSAGE,
        sessionInvalidated: true,
      });
    }

    if (res.status === 413) {
      throw new RespondentApiError({
        kind: 'payload_too_large',
        status: 413,
        message: '提交内容超过大小上限（16 KB），请缩短后重试。',
      });
    }

    if (res.status === 410 || errCode === 'session_expired') {
      throw new RespondentApiError({
        kind: 'session_expired',
        status: 410,
        message:
          typeof errBody?.message === 'string' && errBody.message.length > 0
            ? errBody.message
            : '本次梳理会话已过期。',
        expiredPayload: {
          convergence_status:
            (errBody?.convergence_status as ExpiredPayload['convergence_status']) ?? null,
          deliverables: (errBody?.deliverables as ExpiredPayload['deliverables']) ?? null,
        },
      });
    }

    if (res.status === 409) {
      if (errCode === 'crisis_halted') {
        throw new RespondentApiError({
          kind: 'crisis_halted',
          status: 409,
          message: '为了你的安全，本次梳理已暂停，请优先联系下方专业心理援助热线。',
          crisisPayload: {
            hotlines: Array.isArray(errBody?.hotlines)
              ? (errBody.hotlines as CrisisConflictPayload['hotlines'])
              : [],
            disclaimer:
              typeof errBody?.disclaimer === 'string'
                ? errBody.disclaimer
                : NON_MEDICAL_DISCLAIMER,
          },
        });
      }

      if (errCode === 'approval_conflict') {
        throw new RespondentApiError({
          kind: 'approval_conflict',
          status: 409,
          message:
            typeof errBody?.message === 'string' && errBody.message.length > 0
              ? errBody.message
              : '对话内容或核准状态已更新，当前待确认预览版本已过期，请重新预览最新内容后再确认提交。',
        });
      }

      if (errCode === 'session_completed') {
        throw new RespondentApiError({
          kind: 'session_completed',
          status: 409,
          message: '本次梳理已完成，可继续查看洞察卡或进行核准。',
          completedPayload: {
            convergence_status:
              (errBody?.convergence_status as CompletedConflictPayload['convergence_status']) ??
              null,
            deliverables:
              (errBody?.deliverables as CompletedConflictPayload['deliverables']) ?? null,
            disclaimer:
              typeof errBody?.disclaimer === 'string'
                ? errBody.disclaimer
                : NON_MEDICAL_DISCLAIMER,
          },
        });
      }

      if (errCode === 'turn_in_progress') {
        throw new RespondentApiError({
          kind: 'turn_in_progress',
          status: 409,
          message: '上一轮回复正在整理中，请稍后再发送。',
        });
      }
    }

    if (res.status === 422) {
      if (errCode === 'pii_review_required' && errBody?.preview) {
        throw new RespondentApiError({
          kind: 'pii_review_required',
          status: 422,
          message:
            typeof errBody.message === 'string' && errBody.message.length > 0
              ? errBody.message
              : '检测到疑似可识别身份信息，已自动脱敏，请核对脱敏预览后勾选确认再提交。',
          piiReviewPayload: {
            approval_status: 'pending_pii_review',
            state_version:
              typeof errBody.state_version === 'number' ? errBody.state_version : 1,
            pii_findings: Array.isArray(errBody.pii_findings)
              ? (errBody.pii_findings as PiiReviewRequiredPayload['pii_findings'])
              : [],
            preview: errBody.preview as PiiReviewRequiredPayload['preview'],
          },
        });
      }

      if (errCode === 'workplace_double_confirm_required') {
        throw new RespondentApiError({
          kind: 'workplace_double_confirm_required',
          status: 422,
          message:
            typeof errBody?.message === 'string' && errBody.message.length > 0
              ? errBody.message
              : '该探针为职场委托场景，请勾选职场二次确认后再提交核准。',
        });
      }

      if (errCode === 'guardrail_rejected') {
        throw new RespondentApiError({
          kind: 'guardrail_rejected',
          status: 422,
          message:
            typeof errBody?.message === 'string' && errBody.message.length > 0
              ? errBody.message
              : '简报草稿未通过安全/隐私护栏校验，请改写或取消勾选相关节点后重新预览。',
          guardrailPayload: {
            approval_status: 'pending_pii_review',
            violations: Array.isArray(errBody?.violations)
              ? (errBody.violations as GuardrailRejectedPayload['violations'])
              : [],
          },
        });
      }
    }

    // 400 or other client validation error — do NOT auto-retry (§4.4)
    throw new RespondentApiError({
      kind: 'invalid_request',
      status: res.status,
      message: '请求参数有误，请检查填写内容后重试。',
    });
  }

  /** GET /api/solo/config — check whether Solo mode requires an access code. */
  getSoloConfig(signal?: AbortSignal): Promise<SoloConfigResponse> {
    return this.requestJson<SoloConfigResponse>('/api/solo/config', {
      method: 'GET',
      signal,
    });
  }

  /** POST /api/solo/sessions — start a direct Solo self-exploration session (no short link). */
  createSoloSession(
    input: CreateSoloSessionInput,
    signal?: AbortSignal,
  ): Promise<RedeemShortLinkResponse> {
    const topic = input.topic.trim();
    if (topic.length === 0 || topic.length > MAX_SOLO_TOPIC_CHARS) {
      return Promise.reject(
        new RespondentApiError({
          kind: 'invalid_request',
          status: 400,
          message: `请用 1–${MAX_SOLO_TOPIC_CHARS} 字写下想梳理的议题。`,
        }),
      );
    }
    const body: Record<string, unknown> = { topic };
    if (input.opening_prompt !== undefined && input.opening_prompt.trim().length > 0) {
      body.opening_prompt = input.opening_prompt.trim();
    }
    if (input.max_turns !== undefined) {
      body.max_turns = input.max_turns;
    }
    if (input.access_code !== undefined && input.access_code.trim().length > 0) {
      body.access_code = input.access_code.trim();
    }
    return this.requestJson<RedeemShortLinkResponse>('/api/solo/sessions', {
      method: 'POST',
      body,
      signal,
    });
  }

  /** POST /api/short-links/:token/redeem — body MUST be empty object `{}`. */
  redeemShortLink(token: string, signal?: AbortSignal): Promise<RedeemShortLinkResponse> {
    const cleanToken = token.trim();
    if (!cleanToken) {
      return Promise.reject(
        new RespondentApiError({
          kind: 'link_unavailable',
          status: 404,
          message: UNIFORM_LINK_UNAVAILABLE_MESSAGE,
          sessionInvalidated: true,
        }),
      );
    }
    return this.requestJson<RedeemShortLinkResponse>(
      `/api/short-links/${encodeURIComponent(cleanToken)}/redeem`,
      {
        method: 'POST',
        body: {},
        isRedeem: true,
        signal,
      },
    );
  }

  /** GET /api/sessions/:sessionId */
  getSession(
    sessionId: string,
    sessionToken: string,
    signal?: AbortSignal,
  ): Promise<RespondentSessionResponse> {
    return this.requestJson<RespondentSessionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: 'GET',
        token: sessionToken,
        signal,
      },
    );
  }

  /** POST /api/sessions/:sessionId/turns — body ONLY `{ text }`, <= 2000 chars. */
  submitTurn(
    sessionId: string,
    sessionToken: string,
    text: string,
    signal?: AbortSignal,
  ): Promise<RespondentTurnResponse> {
    const trimmed = text.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_TURN_TEXT_CHARS) {
      return Promise.reject(
        new RespondentApiError({
          kind: 'invalid_request',
          status: 400,
          message: `输入内容需在 1–${MAX_TURN_TEXT_CHARS} 字之间。`,
        }),
      );
    }
    return this.requestJson<RespondentTurnResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/turns`,
      {
        method: 'POST',
        token: sessionToken,
        body: { text: trimmed },
        signal,
      },
    );
  }

  /** POST /api/sessions/:sessionId/escape — body MUST be empty object `{}`. */
  escapeToBrief(
    sessionId: string,
    sessionToken: string,
    signal?: AbortSignal,
  ): Promise<RespondentEscapeResponse> {
    return this.requestJson<RespondentEscapeResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/escape`,
      {
        method: 'POST',
        token: sessionToken,
        body: {},
        signal,
      },
    );
  }

  /** GET /api/sessions/:sessionId/approval */
  getApprovalState(
    sessionId: string,
    sessionToken: string,
    signal?: AbortSignal,
  ): Promise<RespondentApprovalStateResponse> {
    return this.requestJson<RespondentApprovalStateResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/approval`,
      {
        method: 'GET',
        token: sessionToken,
        signal,
      },
    );
  }

  /** POST /api/sessions/:sessionId/approval/preview — strict allowlisted body. */
  previewApproval(
    sessionId: string,
    sessionToken: string,
    input: ApprovalPreviewInput,
    signal?: AbortSignal,
  ): Promise<RespondentApprovalPreviewResponse> {
    let knownNames: string[] | undefined;
    let knownCompanies: string[] | undefined;
    let cleanDecisions: NodeApprovalDecisionInput[];
    try {
      knownNames = validateKnownListStrict(input.known_names, '补充人名');
      knownCompanies = validateKnownListStrict(input.known_companies, '补充公司/机构名');
      cleanDecisions = sanitizeNodeDecisions(input.node_decisions);
    } catch (err) {
      return Promise.reject(err);
    }
    const body: Record<string, unknown> = {
      node_decisions: cleanDecisions,
    };
    if (knownNames) body.known_names = knownNames;
    if (knownCompanies) body.known_companies = knownCompanies;

    return this.requestJson<RespondentApprovalPreviewResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/approval/preview`,
      {
        method: 'POST',
        token: sessionToken,
        body,
        signal,
      },
    );
  }

  /** POST /api/sessions/:sessionId/approval — strict allowlisted body + mandatory expected_state_version. */
  submitApproval(
    sessionId: string,
    sessionToken: string,
    input: ApprovalSubmitInput,
    signal?: AbortSignal,
  ): Promise<RespondentApprovalSubmitResponse> {
    if (!Number.isInteger(input.expected_state_version) || input.expected_state_version < 1) {
      return Promise.reject(
        new RespondentApiError({
          kind: 'invalid_request',
          status: 400,
          message: '缺少有效的预览快照版本号，请先重新预览后再提交。',
        }),
      );
    }

    let knownNames: string[] | undefined;
    let knownCompanies: string[] | undefined;
    let cleanDecisions: NodeApprovalDecisionInput[];
    try {
      knownNames = validateKnownListStrict(input.known_names, '补充人名');
      knownCompanies = validateKnownListStrict(input.known_companies, '补充公司/机构名');
      cleanDecisions = sanitizeNodeDecisions(input.node_decisions);
    } catch (err) {
      return Promise.reject(err);
    }
    const body: Record<string, unknown> = {
      node_decisions: cleanDecisions,
      explicit_consent: input.explicit_consent === true,
      expected_state_version: input.expected_state_version,
    };
    if (input.confirm_pii_redactions !== undefined) {
      body.confirm_pii_redactions = input.confirm_pii_redactions === true;
    }
    if (input.workplace_double_confirm !== undefined) {
      body.workplace_double_confirm = input.workplace_double_confirm === true;
    }
    if (knownNames) body.known_names = knownNames;
    if (knownCompanies) body.known_companies = knownCompanies;

    return this.requestJson<RespondentApprovalSubmitResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/approval`,
      {
        method: 'POST',
        token: sessionToken,
        body,
        signal,
      },
    );
  }

  /** POST /api/sessions/:sessionId/approval/withdraw — body MUST be empty object `{}`. */
  withdrawApproval(
    sessionId: string,
    sessionToken: string,
    signal?: AbortSignal,
  ): Promise<RespondentApprovalWithdrawResponse> {
    return this.requestJson<RespondentApprovalWithdrawResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/approval/withdraw`,
      {
        method: 'POST',
        token: sessionToken,
        body: {},
        signal,
      },
    );
  }
}
