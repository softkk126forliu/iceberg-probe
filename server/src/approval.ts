/**
 * Step 3c Respondent Per-Node Approval, WYSIWYG Preview, Workplace Safeguards & Withdrawal Service.
 *
 * Security & Concurrency Invariants:
 *  - Shares `SessionTurnLock` + `session_turn_leases` + `state_version` optimistic locking with Step 3b.
 *  - R8 (Crisis Non-Disclosure): Sessions with `crisis_halted === true` or `approval_status === 'withheld_crisis'`
 *    are hard-blocked at EVERY entry point (GET, preview, submit, withdraw).
 *  - R7 (Workplace Delegation): `workplace_delegated === true` probes display prominent warnings and
 *    require explicit `workplace_double_confirm: true` before publishing any brief.
 *  - R10 (Labels): `defense_shell` nodes default to hidden (`share_approved = false`) and carry explicit
 *    R10 notices; even when approved they are neutralized via `delivery.ts`.
 *  - R6 / R8 (PII + Guardrails): Runs Option A WYSIWYG redaction + `@iceberg/agent-core` `checkBriefGuardrails()`.
 *    If PII redactions occurred and `confirm_pii_redactions !== true`, transitions to `pending_pii_review`
 *    (keeping `approved_brief_json = NULL`) and returns HTTP 422 with the exact redacted preview.
 *  - Atomic commit: All node decisions, R16 revisions, `approved_brief_json`, and delivery metadata commit
 *    in ONE `BEGIN IMMEDIATE` transaction so concurrent readers never observe partial state.
 */

import {
  HOTLINES_BY_REGION,
  type ConvergenceStatus,
  type IcebergNode,
} from '@iceberg/agent-core';
import { generateResourceId, resolveHistoryEncryptionKey } from './crypto.js';
import { SOLO_SYSTEM_INITIATOR_ID, type LoadedSessionContext, type ServerDatabase } from './db.js';
import { compileAndVerifyDelegatedBrief } from './delivery.js';
import {
  DEFAULT_LEASE_TTL_SECONDS,
  DEFAULT_QUOTA_CONFIG,
  SessionTurnLock,
} from './quota.js';
import { reconstructSessionState } from './session.js';
import {
  WORKPLACE_DELEGATION_NOTICE,
  type ApprovalPreviewInput,
  type ApprovalSubmitInput,
  type ApprovedBriefPayload,
  type ComplianceNotice,
  type NodeApprovalDecisionInput,
  type PIIFinding,
  type RespondentApprovalNodeView,
  type RespondentApprovalPreviewResponse,
  type RespondentApprovalStateResponse,
  type RespondentApprovalSubmitResponse,
  type RespondentApprovalWithdrawResponse,
} from './types.js';

export const CONSENT_VERSION = 'step3c-v1-pending-legal-review';
export const DEFAULT_DELIVERY_RETENTION_DAYS = 30;
export const MAX_EDITED_LABEL_CHARS = 240;

const R10_DEFENSE_SHELL_NOTICE =
  '【R10 隐私保护】该条属于防御/敏感模式线索，默认隐藏且不会发送给发起人；仅当你主动勾选核准后，才会自动转写为中性沟通协作提示输出，不原样暴露心理标签。';

const WORKPLACE_EXTENDED_NOTICE =
  `${WORKPLACE_DELEGATION_NOTICE} 本次提交需要你勾选二次确认（workplace_double_confirm=true），你可随时隐藏任意节点或在会话有效期内撤回核准。`;

export interface SessionApprovalServiceOptions {
  historyEncryptionSecret?: string;
  /** Optional pre-resolved 32-byte AES-256 key (shared across services in :memory: mode). */
  historyEncryptionKey?: Buffer;
  historyRetentionHours?: number;
  deliveryRetentionDays?: number;
  leaseTtlSeconds?: number;
  sharedTurnLock?: SessionTurnLock;
  nowIso?: () => string;
}

export type ApprovalStateOutcome =
  | { kind: 'ok'; response: RespondentApprovalStateResponse; probe_id: string; initiator_id: string }
  | { kind: 'auth_failed'; reason: string; probe_id?: string; initiator_id?: string }
  | { kind: 'not_found'; reason: string; probe_id?: string; initiator_id?: string }
  | { kind: 'crisis_halted'; probe_id: string; initiator_id: string; hotlines: typeof HOTLINES_BY_REGION.CN };

export type ApprovalPreviewOutcome =
  | { kind: 'ok'; response: RespondentApprovalPreviewResponse; probe_id: string; initiator_id: string }
  | { kind: 'auth_failed'; reason: string; probe_id?: string; initiator_id?: string }
  | { kind: 'not_found'; reason: string; probe_id?: string; initiator_id?: string }
  | { kind: 'expired'; reason: string; probe_id: string; initiator_id: string }
  | { kind: 'invalid_decision'; message: string; probe_id: string; initiator_id: string }
  | { kind: 'crisis_halted'; probe_id: string; initiator_id: string; hotlines: typeof HOTLINES_BY_REGION.CN };

export type ApprovalSubmitOutcome =
  | { kind: 'ok'; response: RespondentApprovalSubmitResponse; probe_id: string; initiator_id: string }
  | { kind: 'auth_failed'; reason: string; probe_id?: string; initiator_id?: string }
  | { kind: 'not_found'; reason: string; probe_id?: string; initiator_id?: string }
  | { kind: 'expired'; reason: string; probe_id: string; initiator_id: string }
  | { kind: 'conflict_in_progress'; probe_id?: string; initiator_id?: string }
  | { kind: 'invalid_decision'; message: string; probe_id: string; initiator_id: string }
  | { kind: 'solo_no_delivery'; probe_id: string; initiator_id: string }
  | { kind: 'consent_required'; message: string; probe_id: string; initiator_id: string }
  | { kind: 'workplace_double_confirm_required'; notice: string; probe_id: string; initiator_id: string }
  | {
      kind: 'pii_review_required';
      probe_id: string;
      initiator_id: string;
      pii_findings: PIIFinding[];
      preview: ApprovedBriefPayload;
      state_version: number;
    }
  | {
      kind: 'guardrail_rejected';
      probe_id: string;
      initiator_id: string;
      violations: Array<{ code: string; message: string }>;
    }
  | { kind: 'crisis_halted'; probe_id: string; initiator_id: string; hotlines: typeof HOTLINES_BY_REGION.CN };

export type ApprovalWithdrawOutcome =
  | { kind: 'ok'; response: RespondentApprovalWithdrawResponse; probe_id: string; initiator_id: string }
  | { kind: 'auth_failed'; reason: string; probe_id?: string; initiator_id?: string }
  | { kind: 'not_found'; reason: string; probe_id?: string; initiator_id?: string }
  | { kind: 'expired'; reason: string; probe_id: string; initiator_id: string }
  | { kind: 'conflict_in_progress'; probe_id?: string; initiator_id?: string }
  | { kind: 'crisis_halted'; probe_id: string; initiator_id: string; hotlines: typeof HOTLINES_BY_REGION.CN };

function parseApprovedBriefJson(raw: string | null): ApprovedBriefPayload | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ApprovedBriefPayload;
  } catch {
    return null;
  }
}

function collectRawUtterances(state: ReturnType<typeof reconstructSessionState>): string[] {
  const utterances: string[] = [];
  for (const h of state.history) {
    if (h.role === 'user' && h.text && h.text.trim().length > 0) {
      utterances.push(h.text.trim());
    }
  }
  for (const n of state.graph.nodes) {
    if (n.user_quote && n.user_quote.trim().length > 0) {
      utterances.push(n.user_quote.trim());
    }
  }
  return utterances;
}

function resolveConvergenceStatus(ctx: LoadedSessionContext): ConvergenceStatus {
  if (ctx.convergence_status) return ctx.convergence_status;
  return ctx.runtime.core_b_stable_turns >= 2 ? 'converged' : 'unconverged_budget_exhausted';
}

function applyNodeDecisions(
  existingNodes: readonly IcebergNode[],
  decisions: readonly NodeApprovalDecisionInput[],
):
  | {
      ok: true;
      updatedForCompiler: IcebergNode[];
      dbUpdates: Array<{
        node_key: string;
        label: string;
        status: 'draft' | 'confirmed' | 'edited' | 'rejected';
        source: 'auto_inferred' | 'history_judgment' | 'user_edit';
        version: number;
        share_approved: boolean;
        previous_label?: string;
      }>;
    }
  | { ok: false; message: string } {
  const byKey = new Map(existingNodes.map((n) => [n.id, n]));
  const decisionByKey = new Map<string, NodeApprovalDecisionInput>();

  for (const d of decisions) {
    if (!d || typeof d.node_key !== 'string' || !byKey.has(d.node_key)) {
      return { ok: false, message: `Unknown or invalid node_key: "${String(d?.node_key ?? '')}"` };
    }
    if (decisionByKey.has(d.node_key)) {
      return { ok: false, message: `Duplicate decision for node_key: "${d.node_key}"` };
    }
    if (typeof d.share_approved !== 'boolean') {
      return { ok: false, message: `share_approved must be boolean for node_key "${d.node_key}"` };
    }
    if (d.edited_label !== undefined) {
      if (
        typeof d.edited_label !== 'string' ||
        d.edited_label.trim().length === 0 ||
        d.edited_label.trim().length > MAX_EDITED_LABEL_CHARS
      ) {
        return {
          ok: false,
          message: `edited_label for "${d.node_key}" must be a non-empty string (<= ${MAX_EDITED_LABEL_CHARS} chars)`,
        };
      }
    }
    decisionByKey.set(d.node_key, d);
  }

  const updatedForCompiler: IcebergNode[] = [];
  const dbUpdates: Array<{
    node_key: string;
    label: string;
    status: 'draft' | 'confirmed' | 'edited' | 'rejected';
    source: 'auto_inferred' | 'history_judgment' | 'user_edit';
    version: number;
    share_approved: boolean;
    previous_label?: string;
  }> = [];

  for (const node of existingNodes) {
    const decision = decisionByKey.get(node.id);
    // Strict opt-in: any node omitted from `node_decisions` defaults to share_approved = false (hidden)!
    const shareApproved = decision ? decision.share_approved === true : false;
    const editedLabel = decision?.edited_label?.trim();
    const isLabelChanged = editedLabel !== undefined && editedLabel !== node.label;

    const nextLabel = isLabelChanged ? editedLabel : node.label;
    const nextVersion = isLabelChanged ? node.version + 1 : node.version;
    const nextStatus: IcebergNode['status'] = isLabelChanged
      ? 'edited'
      : shareApproved && node.status === 'draft'
        ? 'confirmed'
        : node.status;
    const nextSource: IcebergNode['source'] = isLabelChanged ? 'user_edit' : node.source;

    updatedForCompiler.push({
      ...node,
      label: nextLabel,
      status: nextStatus,
      source: nextSource,
      version: nextVersion,
      share_approved: shareApproved,
    });

    dbUpdates.push({
      node_key: node.id,
      label: nextLabel,
      status: nextStatus,
      source: nextSource,
      version: nextVersion,
      share_approved: shareApproved,
      ...(isLabelChanged ? { previous_label: node.label } : {}),
    });
  }

  return { ok: true, updatedForCompiler, dbUpdates };
}

export class SessionApprovalService {
  private readonly encryptionKey: Buffer;
  private readonly historyRetentionHours: number;
  private readonly deliveryRetentionDays: number;
  private readonly leaseTtlSeconds: number;
  private readonly turnLock: SessionTurnLock;
  private readonly instanceId = generateResourceId('apv');
  private readonly nowIso: () => string;

  constructor(
    private readonly db: ServerDatabase,
    options: SessionApprovalServiceOptions = {},
  ) {
    this.encryptionKey =
      options.historyEncryptionKey ??
      resolveHistoryEncryptionKey({
        dbPath: db.dbPath,
        secret: options.historyEncryptionSecret,
      });
    this.historyRetentionHours =
      options.historyRetentionHours ?? DEFAULT_QUOTA_CONFIG.history_retention_hours;
    this.deliveryRetentionDays =
      options.deliveryRetentionDays ?? DEFAULT_DELIVERY_RETENTION_DAYS;
    this.leaseTtlSeconds = options.leaseTtlSeconds ?? DEFAULT_LEASE_TTL_SECONDS;
    this.turnLock = options.sharedTurnLock ?? new SessionTurnLock();
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  private resolveEffectiveDeliveryRetentionDays(ctx: {
    probe_created_at: string;
    probe_purge_after: string;
  }): number {
    const createdMs = Date.parse(ctx.probe_created_at);
    const purgeMs = Date.parse(ctx.probe_purge_after);
    if (!Number.isFinite(createdMs) || !Number.isFinite(purgeMs) || purgeMs <= createdMs) {
      return this.deliveryRetentionDays;
    }
    const probeDays = Math.max(1, Math.round((purgeMs - createdMs) / 86_400_000));
    return Math.min(this.deliveryRetentionDays, probeDays);
  }

  private buildComplianceNotice(effectiveDeliveryRetentionDays = this.deliveryRetentionDays): ComplianceNotice {
    return {
      history_retention_hours: this.historyRetentionHours,
      delivery_retention_days: effectiveDeliveryRetentionDays,
      raw_dialogue_shared: false,
      consent_model: 'explicit_per_node_opt_in_with_withdrawal',
      cross_border_note:
        '模型推理服务可能经由境外 API 网关（如 OpenRouter）处理文本；原始对话内容仅加密短期留存，不向发起人回传。具体跨境合规评估待法务确认。',
      sensitive_info_note:
        '任何疑似可识别个人身份的信息（人名、机构、地点、联系方式）均须经自动脱敏与本人核准；人格/防御线索默认隐藏，需逐条单独同意方可以中性沟通建议输出。',
      legal_review_status: 'pending_legal_review',
    };
  }

  /**
   * GET /api/sessions/:sessionId/approval — Inspect editable nodes, R7 workplace notice & compliance disclosure.
   */
  getApprovalState(
    sessionId: string,
    authHeader: string | undefined,
  ): ApprovalStateOutcome {
    const loaded = this.db.loadAuthenticatedSessionContext(sessionId, authHeader);
    if (!loaded.ok) {
      return {
        kind: 'auth_failed',
        reason: loaded.reason,
        probe_id: loaded.probe_id,
        initiator_id: loaded.initiator_id,
      };
    }

    const ctx = loaded.context;
    // R8: Crisis-halted / withheld_crisis sessions are completely unreachable for approval!
    if (
      ctx.crisis_halted ||
      ctx.phase === 'crisis_halted' ||
      ctx.approval_status === 'withheld_crisis'
    ) {
      return {
        kind: 'crisis_halted',
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
        hotlines: HOTLINES_BY_REGION.CN,
      };
    }

    if (ctx.probe_status !== 'active') {
      return {
        kind: 'not_found',
        reason: 'probe_not_active',
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
      };
    }

    const nodes: RespondentApprovalNodeView[] = ctx.nodes.map((n) => ({
      node_key: n.node_key,
      node_type: n.node_type,
      label: n.label,
      confidence: n.confidence,
      status: n.status,
      source: n.source,
      version: n.version,
      share_approved: n.share_approved,
      r10_notice: n.node_type === 'defense_shell' ? R10_DEFENSE_SHELL_NOTICE : null,
    }));

    return {
      kind: 'ok',
      probe_id: ctx.probe_id,
      initiator_id: ctx.initiator_id,
      response: {
        session_id: ctx.session_id,
        phase: ctx.phase,
        approval_status: ctx.approval_status,
        state_version: ctx.runtime.state_version,
        workplace_delegated: ctx.workplace_delegated,
        workplace_notice: ctx.workplace_delegated ? WORKPLACE_EXTENDED_NOTICE : null,
        workplace_double_confirm_required: ctx.workplace_delegated,
        compliance_notice: this.buildComplianceNotice(
          this.resolveEffectiveDeliveryRetentionDays(ctx),
        ),
        nodes,
        approved_brief:
          ctx.approval_status === 'approved'
            ? parseApprovedBriefJson(ctx.approved_brief_json)
            : null,
      },
    };
  }

  /**
   * POST /api/sessions/:sessionId/approval/preview — Option A WYSIWYG dry-run (zero DB writes!).
   */
  previewApproval(
    sessionId: string,
    authHeader: string | undefined,
    input: ApprovalPreviewInput,
  ): ApprovalPreviewOutcome {
    const loaded = this.db.loadAuthenticatedSessionContext(sessionId, authHeader);
    if (!loaded.ok) {
      return {
        kind: 'auth_failed',
        reason: loaded.reason,
        probe_id: loaded.probe_id,
        initiator_id: loaded.initiator_id,
      };
    }

    const ctx = loaded.context;
    if (
      ctx.crisis_halted ||
      ctx.phase === 'crisis_halted' ||
      ctx.approval_status === 'withheld_crisis'
    ) {
      return {
        kind: 'crisis_halted',
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
        hotlines: HOTLINES_BY_REGION.CN,
      };
    }

    if (ctx.probe_status !== 'active') {
      return {
        kind: 'not_found',
        reason: 'probe_not_active',
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
      };
    }

    const now = this.nowIso();
    if (ctx.probe_expires_at <= now || ctx.session_expires_at <= now) {
      return {
        kind: 'expired',
        reason: ctx.probe_expires_at <= now ? 'probe_expired' : 'session_expired',
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
      };
    }

    const state = reconstructSessionState(ctx, this.encryptionKey);
    const applied = applyNodeDecisions(state.graph.nodes, input.node_decisions);
    if (!applied.ok) {
      return {
        kind: 'invalid_decision',
        message: applied.message,
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
      };
    }

    const compiled = compileAndVerifyDelegatedBrief({
      state,
      approved_nodes: applied.updatedForCompiler,
      convergence_status: resolveConvergenceStatus(ctx),
      raw_utterances: collectRawUtterances(state),
      known_names: input.known_names,
      known_companies: input.known_companies,
      now_iso: now,
    });

    return {
      kind: 'ok',
      probe_id: ctx.probe_id,
      initiator_id: ctx.initiator_id,
      response: {
        session_id: ctx.session_id,
        state_version: ctx.runtime.state_version,
        workplace_delegated: ctx.workplace_delegated,
        workplace_double_confirm_required: ctx.workplace_delegated,
        pii_review_required: compiled.pii_review_required,
        pii_findings: compiled.pii_findings,
        guardrail_passed: compiled.guardrail_passed,
        guardrail_violations: compiled.guardrail_violations,
        preview: compiled.brief,
      },
    };
  }

  /**
   * POST /api/sessions/:sessionId/approval — Atomic per-node edit/hide/approve commit (§3.1–§3.6).
   */
  submitApproval(
    sessionId: string,
    authHeader: string | undefined,
    input: ApprovalSubmitInput,
  ): ApprovalSubmitOutcome {
    if (!this.turnLock.tryAcquire(sessionId)) {
      return { kind: 'conflict_in_progress' };
    }

    const leaseOwner = `${this.instanceId}:${generateResourceId('lse')}`;
    let leaseAcquired = false;

    try {
      const loaded = this.db.loadAuthenticatedSessionContext(sessionId, authHeader);
      if (!loaded.ok) {
        return {
          kind: 'auth_failed',
          reason: loaded.reason,
          probe_id: loaded.probe_id,
          initiator_id: loaded.initiator_id,
        };
      }

      const ctx = loaded.context;
      // R8 hard block BEFORE lease / anything else!
      if (
        ctx.crisis_halted ||
        ctx.phase === 'crisis_halted' ||
        ctx.approval_status === 'withheld_crisis'
      ) {
        return {
          kind: 'crisis_halted',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          hotlines: HOTLINES_BY_REGION.CN,
        };
      }

      if (ctx.probe_status !== 'active') {
        return {
          kind: 'not_found',
          reason: 'probe_not_active',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
      }

      if (ctx.initiator_id === SOLO_SYSTEM_INITIATOR_ID) {
        return {
          kind: 'solo_no_delivery',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
      }

      const now = this.nowIso();
      if (ctx.probe_expires_at <= now || ctx.session_expires_at <= now) {
        return {
          kind: 'expired',
          reason: ctx.probe_expires_at <= now ? 'probe_expired' : 'session_expired',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
      }

      leaseAcquired = this.db.acquireSessionLease({
        session_id: ctx.session_id,
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
        lease_owner: leaseOwner,
        ttl_seconds: this.leaseTtlSeconds,
      });
      if (!leaseAcquired) {
        return {
          kind: 'conflict_in_progress',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
      }

      // Mandatory snapshot binding (#1): client MUST send back the exact state_version from preview/GET/422.
      if (
        !Number.isInteger(input.expected_state_version) ||
        input.expected_state_version < 1
      ) {
        return {
          kind: 'invalid_decision',
          message:
            'expected_state_version is required and must be a positive integer matching the preview snapshot state_version',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
      }

      if (input.expected_state_version !== ctx.runtime.state_version) {
        return {
          kind: 'conflict_in_progress',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
      }

      if (input.explicit_consent !== true) {
        return {
          kind: 'consent_required',
          message: '必须显式确认知情同意（explicit_consent=true）后方可核准回传，默认不核准任何内容。',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
      }

      // R7: Workplace delegation safeguard requires explicit secondary confirmation!
      if (ctx.workplace_delegated && input.workplace_double_confirm !== true) {
        return {
          kind: 'workplace_double_confirm_required',
          notice: WORKPLACE_EXTENDED_NOTICE,
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
      }

      const state = reconstructSessionState(ctx, this.encryptionKey);
      const applied = applyNodeDecisions(state.graph.nodes, input.node_decisions);
      if (!applied.ok) {
        return {
          kind: 'invalid_decision',
          message: applied.message,
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
      }

      const compiled = compileAndVerifyDelegatedBrief({
        state,
        approved_nodes: applied.updatedForCompiler,
        convergence_status: resolveConvergenceStatus(ctx),
        raw_utterances: collectRawUtterances(state),
        known_names: input.known_names,
        known_companies: input.known_companies,
        now_iso: now,
      });

      // R6: Mandatory guardrail gate — fail closed! Never write approved_brief_json if guardrails fail!
      if (!compiled.guardrail_passed) {
        const pendingRes = this.db.savePendingPiiReview({
          session_id: ctx.session_id,
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          expected_state_version: ctx.runtime.state_version,
        });
        if (!pendingRes.committed) {
          if (pendingRes.reason === 'crisis_halted') {
            return {
              kind: 'crisis_halted',
              probe_id: ctx.probe_id,
              initiator_id: ctx.initiator_id,
              hotlines: HOTLINES_BY_REGION.CN,
            };
          }
          if (pendingRes.reason === 'probe_not_active') {
            return {
              kind: 'not_found',
              reason: 'probe_not_active',
              probe_id: ctx.probe_id,
              initiator_id: ctx.initiator_id,
            };
          }
          return {
            kind: 'conflict_in_progress',
            probe_id: ctx.probe_id,
            initiator_id: ctx.initiator_id,
          };
        }
        return {
          kind: 'guardrail_rejected',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          violations: compiled.guardrail_violations,
        };
      }

      // R8 PII Review Gate: if PII redactions or quote stripping occurred and respondent has not yet
      // confirmed the redacted WYSIWYG preview (`confirm_pii_redactions !== true`), transition to
      // `pending_pii_review` (keeping `approved_brief_json = NULL`) and return 422 with preview!
      if (compiled.pii_review_required && input.confirm_pii_redactions !== true) {
        const pendingRes = this.db.savePendingPiiReview({
          session_id: ctx.session_id,
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          expected_state_version: ctx.runtime.state_version,
        });
        if (!pendingRes.committed) {
          if (pendingRes.reason === 'crisis_halted') {
            return {
              kind: 'crisis_halted',
              probe_id: ctx.probe_id,
              initiator_id: ctx.initiator_id,
              hotlines: HOTLINES_BY_REGION.CN,
            };
          }
          if (pendingRes.reason === 'probe_not_active') {
            return {
              kind: 'not_found',
              reason: 'probe_not_active',
              probe_id: ctx.probe_id,
              initiator_id: ctx.initiator_id,
            };
          }
          if (pendingRes.reason === 'probe_expired') {
            return {
              kind: 'expired',
              reason: 'probe_expired',
              probe_id: ctx.probe_id,
              initiator_id: ctx.initiator_id,
            };
          }
          return {
            kind: 'conflict_in_progress',
            probe_id: ctx.probe_id,
            initiator_id: ctx.initiator_id,
          };
        }

        return {
          kind: 'pii_review_required',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          pii_findings: compiled.pii_findings,
          preview: compiled.brief,
          state_version: ctx.runtime.state_version + 1,
        };
      }

      const effectiveDeliveryDays = this.resolveEffectiveDeliveryRetentionDays(ctx);

      // Atomic commit of all node decisions, R16 edit revisions, approved_brief_json & delivery record!
      const committed = this.db.commitAtomicApproval({
        session_id: ctx.session_id,
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
        expected_state_version: ctx.runtime.state_version,
        updated_nodes: applied.dbUpdates,
        approved_brief_json: JSON.stringify(compiled.brief),
        consent_version: CONSENT_VERSION,
        workplace_double_confirmed: ctx.workplace_delegated && input.workplace_double_confirm === true,
        delivery_retention_days: effectiveDeliveryDays,
      });

      if (!committed.committed) {
        switch (committed.reason) {
          case 'crisis_halted':
            return {
              kind: 'crisis_halted',
              probe_id: ctx.probe_id,
              initiator_id: ctx.initiator_id,
              hotlines: HOTLINES_BY_REGION.CN,
            };
          case 'probe_not_active':
            return {
              kind: 'not_found',
              reason: 'probe_not_active',
              probe_id: ctx.probe_id,
              initiator_id: ctx.initiator_id,
            };
          case 'probe_expired':
            return {
              kind: 'expired',
              reason: 'probe_expired',
              probe_id: ctx.probe_id,
              initiator_id: ctx.initiator_id,
            };
          case 'version_conflict':
            return {
              kind: 'conflict_in_progress',
              probe_id: ctx.probe_id,
              initiator_id: ctx.initiator_id,
            };
        }
      }

      return {
        kind: 'ok',
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
        response: {
          session_id: ctx.session_id,
          approval_status: 'approved',
          approved_at: committed.approved_at,
          state_version: committed.state_version,
          approved_brief: compiled.brief,
        },
      };
    } finally {
      if (leaseAcquired) {
        this.db.releaseSessionLease(sessionId, leaseOwner);
      }
      this.turnLock.release(sessionId);
    }
  }

  /**
   * POST /api/sessions/:sessionId/approval/withdraw — Immediate withdrawal of approval (§2.1 #3, §3.4).
   */
  withdrawApproval(
    sessionId: string,
    authHeader: string | undefined,
  ): ApprovalWithdrawOutcome {
    if (!this.turnLock.tryAcquire(sessionId)) {
      return { kind: 'conflict_in_progress' };
    }

    const leaseOwner = `${this.instanceId}:${generateResourceId('lse')}`;
    let leaseAcquired = false;

    try {
      const loaded = this.db.loadAuthenticatedSessionContext(sessionId, authHeader);
      if (!loaded.ok) {
        return {
          kind: 'auth_failed',
          reason: loaded.reason,
          probe_id: loaded.probe_id,
          initiator_id: loaded.initiator_id,
        };
      }

      const ctx = loaded.context;
      if (
        ctx.crisis_halted ||
        ctx.phase === 'crisis_halted' ||
        ctx.approval_status === 'withheld_crisis'
      ) {
        return {
          kind: 'crisis_halted',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          hotlines: HOTLINES_BY_REGION.CN,
        };
      }

      leaseAcquired = this.db.acquireSessionLease({
        session_id: ctx.session_id,
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
        lease_owner: leaseOwner,
        ttl_seconds: this.leaseTtlSeconds,
      });
      if (!leaseAcquired) {
        return {
          kind: 'conflict_in_progress',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
      }

      const withdrawn = this.db.withdrawSessionApproval({
        session_id: ctx.session_id,
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
        expected_state_version: ctx.runtime.state_version,
      });

      if (!withdrawn.committed) {
        switch (withdrawn.reason) {
          case 'crisis_halted':
            return {
              kind: 'crisis_halted',
              probe_id: ctx.probe_id,
              initiator_id: ctx.initiator_id,
              hotlines: HOTLINES_BY_REGION.CN,
            };
          case 'probe_not_active':
            return {
              kind: 'not_found',
              reason: 'probe_not_active',
              probe_id: ctx.probe_id,
              initiator_id: ctx.initiator_id,
            };
          case 'probe_expired':
            return {
              kind: 'expired',
              reason: 'probe_expired',
              probe_id: ctx.probe_id,
              initiator_id: ctx.initiator_id,
            };
          case 'version_conflict':
            return {
              kind: 'conflict_in_progress',
              probe_id: ctx.probe_id,
              initiator_id: ctx.initiator_id,
            };
        }
      }

      return {
        kind: 'ok',
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
        response: {
          session_id: ctx.session_id,
          approval_status: 'unapproved',
          withdrawn_at: withdrawn.withdrawn_at,
          state_version: withdrawn.state_version,
        },
      };
    } finally {
      if (leaseAcquired) {
        this.db.releaseSessionLease(sessionId, leaseOwner);
      }
      this.turnLock.release(sessionId);
    }
  }
}
