/**
 * Step 3b Session Dialogue & State Orchestration Service.
 *
 * Bridges Step 3a's tenant-isolated SQLite storage with `@iceberg/agent-core`'s `runTurn`
 * and `runEscapeToBrief`:
 *  - Reconstructs full `SessionState` across HTTP requests with AES-256-GCM encrypted
 *    short-lived raw dialogue history (§3.1, §3.2).
 *  - Enforces triple quotas (turns, kernel-reported tokens, validity window) + global daily
 *    cost circuit breaker + per-session exclusive concurrency mutex (§2.3).
 *  - Performs graceful convergence (structured brief + "未触底收敛" notice) on quota exhaustion
 *    rather than hard-failing with 429 (§2.4, §3.3).
 *  - Hard-disables cross-session longitudinal memory (`memory_store: undefined`, anonymous tenant) per R12 (§3.4).
 *  - Scrubs all dialogue/node/deliverable artifacts at the data source on crisis halt per R8 (§2.6).
 */

import {
  HOTLINES_BY_REGION,
  NON_MEDICAL_DISCLAIMER,
  compileDeliverables,
  createSessionState,
  deriveIcebergDepth,
  isCoreBStable,
  runEscapeToBrief,
  runTurn,
  type CompiledDeliverables,
  type CrisisClassifierMode,
  type DialogueTurnRecord,
  type IcebergNode,
  type LLMProvider,
  type NodeRevision,
  type RollingWindowEntry,
  type SessionState,
  type TurnDiagnosis,
} from '@iceberg/agent-core';
import {
  decryptPrivateJson,
  encryptPrivateJson,
  generateResourceId,
  resolveHistoryEncryptionKey,
} from './crypto.js';
import type {
  CommitSessionTurnResult,
  LoadedSessionContext,
  ServerDatabase,
  StoredIcebergNodeRow,
} from './db.js';
import {
  CLOSING_MESSAGES,
  DEFAULT_LEASE_TTL_SECONDS,
  DEFAULT_QUOTA_CONFIG,
  SessionTurnLock,
  assertValidQuotaConfig,
  evaluatePreTurnQuota,
} from './quota.js';
import type {
  ClosureReason,
  ConvergenceStatus,
  QuotaConfig,
  RespondentDeliverablesView,
  RespondentEscapeResponse,
  RespondentTurnResponse,
} from './types.js';

interface PrivateSessionBundle {
  history: DialogueTurnRecord[];
  node_private: Record<
    string,
    {
      user_quote: string;
      history: NodeRevision[];
      off_topic_edit?: boolean;
    }
  >;
}

export interface SessionDialogueOptions {
  provider?: LLMProvider;
  quotaConfig?: Partial<QuotaConfig>;
  historyEncryptionSecret?: string;
  /** Optional pre-resolved 32-byte AES-256 key (shared across services in :memory: mode). */
  historyEncryptionKey?: Buffer;
  /** Optional override primarily for unit tests; defaults to kernel default ('always'). */
  crisisClassifierMode?: CrisisClassifierMode;
  sharedTurnLock?: SessionTurnLock;
  /** Optional heartbeat renewal interval in ms (default 1/3 of lease TTL; set 0 to disable). */
  leaseHeartbeatIntervalMs?: number;
  /** Hard end-to-end wall-clock budget for a single turn across all LLM calls/retries (default 180s). */
  maxTurnDurationMs?: number;
  nowIso?: () => string;
}

const DEFAULT_MAX_TURN_DURATION_MS = 180_000;

function wrapProviderWithTurnDeadline(provider: LLMProvider, maxDurationMs: number): LLMProvider {
  const deadlineMs = Date.now() + maxDurationMs;
  return {
    name: provider.name,
    async complete(req) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        throw new Error(`Turn deadline exceeded (${maxDurationMs}ms) before ${req.operation}`);
      }
      const effectiveTimeoutMs =
        req.timeout_ms !== undefined ? Math.min(req.timeout_ms, remainingMs) : remainingMs;
      return provider.complete({
        ...req,
        timeout_ms: effectiveTimeoutMs,
      });
    },
  };
}

export type ProcessTurnOutcome =
  | { kind: 'ok'; response: RespondentTurnResponse; audit_reason: string; probe_id: string; initiator_id: string }
  | { kind: 'auth_failed'; reason: string; probe_id?: string; initiator_id?: string }
  | { kind: 'not_found'; reason: string; probe_id?: string; initiator_id?: string }
  | { kind: 'conflict_in_progress'; probe_id?: string; initiator_id?: string }
  | { kind: 'already_completed'; probe_id: string; initiator_id: string; convergence_status: ConvergenceStatus | null; deliverables: RespondentDeliverablesView | null }
  | { kind: 'crisis_already_halted'; probe_id: string; initiator_id: string; hotlines: typeof HOTLINES_BY_REGION.CN }
  | { kind: 'expired'; probe_id: string; initiator_id: string; reason: string; deliverables: RespondentDeliverablesView | null }
  | { kind: 'service_budget_exhausted'; probe_id: string; initiator_id: string; reason: string }
  | { kind: 'provider_unavailable'; probe_id: string; initiator_id: string };

export type ProcessEscapeOutcome =
  | { kind: 'ok'; response: RespondentEscapeResponse; probe_id: string; initiator_id: string }
  | { kind: 'auth_failed'; reason: string; probe_id?: string; initiator_id?: string }
  | { kind: 'not_found'; reason: string; probe_id?: string; initiator_id?: string }
  | { kind: 'conflict_in_progress'; probe_id?: string; initiator_id?: string }
  | { kind: 'crisis_already_halted'; probe_id: string; initiator_id: string; hotlines: typeof HOTLINES_BY_REGION.CN }
  | { kind: 'already_completed'; probe_id: string; initiator_id: string; convergence_status: ConvergenceStatus | null; deliverables: RespondentDeliverablesView | null };

function toRespondentDeliverables(compiled: CompiledDeliverables): RespondentDeliverablesView {
  const brief = compiled.pre_session_brief;
  const markdown =
    brief.delivery_status === 'needs_pii_review'
      ? brief.review_preview_markdown
      : brief.markdown;
  const unconvergedNotice =
    brief.low_confidence_warning || brief.convergence_status === 'unconverged_budget_exhausted'
      ? '未触底收敛：当前尚未形成经受访者稳定确认的底层核心诉求，以下内容仅为阶段性低置信度线索。'
      : null;

  return {
    self_insight_card: {
      surface_A: compiled.self_insight_card.surface_A,
      protective_shell: compiled.self_insight_card.protective_shell,
      assumptions: compiled.self_insight_card.assumptions,
      core_B: compiled.self_insight_card.core_B,
      convergence_status: compiled.self_insight_card.convergence_status,
      disclaimer: compiled.self_insight_card.disclaimer,
    },
    brief_preview: {
      convergence_status: brief.convergence_status,
      low_confidence_warning: brief.low_confidence_warning,
      unconverged_notice: unconvergedNotice,
      markdown,
      disclaimer: brief.disclaimer,
    },
  };
}

function parseDeliverablesJson(raw: string | null): RespondentDeliverablesView | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as RespondentDeliverablesView;
  } catch {
    return null;
  }
}

/**
 * Reconstruct an exact `@iceberg/agent-core` `SessionState` from DB rows + AES-GCM private bundle (§3.2).
 * Hard-enforces R12 anonymous tenant scope (`subject_id: null, is_anonymous: true`).
 */
export function reconstructSessionState(
  ctx: LoadedSessionContext,
  encryptionKey: Buffer,
): SessionState {
  let privateBundle: PrivateSessionBundle = { history: [], node_private: {} };
  if (ctx.runtime.encrypted_history_ciphertext) {
    privateBundle = decryptPrivateJson<PrivateSessionBundle>(
      ctx.runtime.encrypted_history_ciphertext,
      encryptionKey,
      ctx.session_id,
    );
  }

  let rollingWindow: RollingWindowEntry[] = [];
  try {
    const parsed = JSON.parse(ctx.runtime.rolling_window_json);
    if (Array.isArray(parsed)) {
      rollingWindow = parsed as RollingWindowEntry[];
    }
  } catch {
    rollingWindow = [];
  }

  let lastDiagnosis: TurnDiagnosis | null = null;
  if (ctx.runtime.last_diagnosis_json) {
    try {
      lastDiagnosis = JSON.parse(ctx.runtime.last_diagnosis_json) as TurnDiagnosis;
    } catch {
      lastDiagnosis = null;
    }
  }

  const nodes: IcebergNode[] = ctx.nodes.map((n) => {
    const priv = privateBundle.node_private[n.node_key];
    return {
      id: n.node_key,
      type: n.node_type,
      label: n.label,
      user_quote: priv?.user_quote ?? '',
      confidence: n.confidence,
      status: n.status,
      source: n.source,
      version: n.version,
      share_approved: n.share_approved,
      ...(priv?.off_topic_edit ? { off_topic_edit: true } : {}),
      history:
        priv?.history && priv.history.length > 0
          ? priv.history
          : [
              {
                version: n.version,
                label: n.label,
                confidence: n.confidence,
                status: n.status,
                source: n.source,
                updated_at: n.updated_at,
              },
            ],
      created_at: n.created_at,
      updated_at: n.updated_at,
    };
  });

  const base = createSessionState({
    session_id: ctx.session_id,
    topic: ctx.topic,
    flow_mode: ctx.flow_mode,
    max_turns: ctx.max_turns,
    tenant: {
      tenant_id: ctx.initiator_id,
      probe_id: ctx.probe_id,
      subject_id: null,
      is_anonymous: true, // R12: longitudinal memory hard-disabled for unauthenticated respondents
    },
    now_iso: ctx.runtime.last_active_at,
  });

  const graph = { nodes, version: ctx.runtime.graph_version };
  return {
    ...base,
    phase: ctx.phase,
    turn_count: ctx.turn_count,
    reflection_count: ctx.runtime.reflection_count,
    question_count: ctx.runtime.question_count,
    consecutive_questions: ctx.runtime.consecutive_questions,
    consecutive_de_armor: ctx.runtime.consecutive_de_armor,
    de_armor_latched: ctx.runtime.de_armor_latched,
    rolling_window: rollingWindow,
    escape_requested: ctx.runtime.escape_requested,
    derived_depth: deriveIcebergDepth(graph),
    core_b_stable_turns: ctx.runtime.core_b_stable_turns,
    last_active_at: ctx.runtime.last_active_at,
    graph,
    history: privateBundle.history,
    last_diagnosis: lastDiagnosis,
    crisis_halted: ctx.crisis_halted,
  };
}

function extractStoredNodes(state: SessionState): {
  rows: StoredIcebergNodeRow[];
  nodePrivate: PrivateSessionBundle['node_private'];
} {
  const rows: StoredIcebergNodeRow[] = [];
  const nodePrivate: PrivateSessionBundle['node_private'] = {};

  for (const n of state.graph.nodes) {
    rows.push({
      node_key: n.id,
      node_type: n.type,
      label: n.label,
      confidence: n.confidence,
      status: n.status,
      source: n.source,
      version: n.version,
      share_approved: n.share_approved,
      created_at: n.created_at,
      updated_at: n.updated_at,
    });
    nodePrivate[n.id] = {
      user_quote: n.user_quote,
      history: n.history,
      ...(n.off_topic_edit ? { off_topic_edit: true } : {}),
    };
  }

  return { rows, nodePrivate };
}

export class SessionDialogueService {
  private readonly quotaConfig: QuotaConfig;
  private readonly encryptionKey: Buffer;
  private readonly turnLock: SessionTurnLock;
  private readonly instanceId = generateResourceId('srv');
  private readonly nowIso: () => string;

  constructor(
    private readonly db: ServerDatabase,
    private readonly options: SessionDialogueOptions = {},
  ) {
    const mergedQuota: Partial<QuotaConfig> = {
      ...DEFAULT_QUOTA_CONFIG,
      ...options.quotaConfig,
    };
    assertValidQuotaConfig(mergedQuota);
    this.quotaConfig = mergedQuota;
    this.encryptionKey =
      options.historyEncryptionKey ??
      resolveHistoryEncryptionKey({
        dbPath: db.dbPath,
        secret: options.historyEncryptionSecret,
      });
    this.turnLock = options.sharedTurnLock ?? new SessionTurnLock();
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  private mapCommitFailureToTurnOutcome(
    ctx: LoadedSessionContext,
    failure: Extract<CommitSessionTurnResult, { committed: false }>,
  ): ProcessTurnOutcome {
    switch (failure.reason) {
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
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          reason: 'probe_expired',
          deliverables: parseDeliverablesJson(ctx.runtime.respondent_deliverables_json),
        };
      case 'crisis_halted':
        return {
          kind: 'crisis_already_halted',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          hotlines: HOTLINES_BY_REGION.CN,
        };
      case 'version_conflict':
        return {
          kind: 'conflict_in_progress',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
    }
  }

  private mapCommitFailureToEscapeOutcome(
    ctx: LoadedSessionContext,
    failure: Extract<CommitSessionTurnResult, { committed: false }>,
  ): ProcessEscapeOutcome {
    switch (failure.reason) {
      case 'probe_not_active':
      case 'probe_expired':
        return {
          kind: 'not_found',
          reason: failure.reason,
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
      case 'crisis_halted':
        return {
          kind: 'crisis_already_halted',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          hotlines: HOTLINES_BY_REGION.CN,
        };
      case 'version_conflict':
        return {
          kind: 'conflict_in_progress',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
    }
  }

  async processTurn(
    sessionId: string,
    authHeader: string | undefined,
    userText: string,
  ): Promise<ProcessTurnOutcome> {
    if (!this.turnLock.tryAcquire(sessionId)) {
      return { kind: 'conflict_in_progress' };
    }

    const leaseOwner = `${this.instanceId}:${generateResourceId('lse')}`;
    let leaseAcquired = false;
    let activeReservationId: string | undefined;
    let leaseHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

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

      // Multi-instance shared DB lease (#4): prevents two instances from running overlapping turns
      // on the same session even when in-process SessionTurnLock is separate per instance.
      const leaseTtlSeconds = this.quotaConfig.lease_ttl_seconds ?? DEFAULT_LEASE_TTL_SECONDS;
      leaseAcquired = this.db.acquireSessionLease({
        session_id: ctx.session_id,
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
        lease_owner: leaseOwner,
        ttl_seconds: leaseTtlSeconds,
      });
      if (!leaseAcquired) {
        return {
          kind: 'conflict_in_progress',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
      }

      const heartbeatIntervalMs =
        this.options.leaseHeartbeatIntervalMs ??
        Math.max(1_000, Math.floor((leaseTtlSeconds * 1_000) / 3));
      if (heartbeatIntervalMs > 0) {
        leaseHeartbeatTimer = setInterval(() => {
          try {
            this.db.renewSessionLease(ctx.session_id, leaseOwner, leaseTtlSeconds);
            if (activeReservationId) {
              this.db.renewGlobalBudgetReservation(activeReservationId, leaseTtlSeconds);
            }
          } catch {
            // Best-effort heartbeat; commit-time state_version guard remains authoritative.
          }
        }, heartbeatIntervalMs);
        leaseHeartbeatTimer.unref();
      }

      const now = this.nowIso();
      const daily = this.db.getGlobalDailyUsage(now.slice(0, 10));
      const effectiveMaxTurns = ctx.max_turns;
      const effectiveMaxTokens = ctx.max_tokens;

      const decision = evaluatePreTurnQuota({
        now_iso: now,
        phase: ctx.phase,
        crisis_halted: ctx.crisis_halted,
        probe_status: ctx.probe_status,
        probe_expires_at: ctx.probe_expires_at,
        session_expires_at: ctx.session_expires_at,
        turn_count: ctx.turn_count,
        max_turns: effectiveMaxTurns,
        tokens_used: ctx.tokens_used,
        max_tokens: effectiveMaxTokens,
        global_daily_cost_usd: daily.estimated_cost_usd,
        global_daily_tokens: daily.total_tokens,
        config: this.quotaConfig,
      });

      if (decision.action === 'deny_crisis_halted') {
        return {
          kind: 'crisis_already_halted',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          hotlines: HOTLINES_BY_REGION.CN,
        };
      }
      if (decision.action === 'deny_probe_revoked') {
        return {
          kind: 'not_found',
          reason: 'probe_not_active',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
      }
      if (decision.action === 'deny_already_completed') {
        return {
          kind: 'already_completed',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          convergence_status: ctx.convergence_status,
          deliverables: parseDeliverablesJson(ctx.runtime.respondent_deliverables_json),
        };
      }

      const state = reconstructSessionState(ctx, this.encryptionKey);

      if (decision.action === 'graceful_expired') {
        let deliverables: RespondentDeliverablesView | null = parseDeliverablesJson(
          ctx.runtime.respondent_deliverables_json,
        );
        if (!deliverables && ctx.turn_count > 0) {
          const compiled = compileDeliverables(state, 'unconverged_budget_exhausted', {
            now_iso: now,
          });
          deliverables = toRespondentDeliverables(compiled);
          const closed = this.commitClosureOnly(
            ctx,
            state,
            'unconverged_budget_exhausted',
            deliverables,
            { allowExpiredClosure: true },
          );
          if (!closed.committed) {
            return this.mapCommitFailureToTurnOutcome(ctx, closed);
          }
        }
        return {
          kind: 'expired',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          reason: decision.reason,
          deliverables,
        };
      }

      if (decision.action === 'graceful_converge') {
        const convStatus: ConvergenceStatus = isCoreBStable(state)
          ? 'converged'
          : 'unconverged_budget_exhausted';
        const compiled = compileDeliverables(state, convStatus, { now_iso: now });
        const deliverables = toRespondentDeliverables(compiled);
        const closingMsg =
          decision.reason === 'token_budget_exhausted'
            ? CLOSING_MESSAGES.token_budget_exhausted
            : CLOSING_MESSAGES.turn_budget_exhausted;

        const closed = this.commitClosureOnly(ctx, state, convStatus, deliverables);
        if (!closed.committed) {
          return this.mapCommitFailureToTurnOutcome(ctx, closed);
        }

        return {
          kind: 'ok',
          audit_reason: `pre_turn_${decision.reason}`,
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          response: {
            session_id: ctx.session_id,
            turn_number: ctx.turn_count,
            max_turns: ctx.max_turns,
            phase: 'completed',
            derived_depth: state.derived_depth,
            reply_text: closingMsg,
            candidate_chips: [],
            converged: true,
            crisis_halted: false,
            convergence_status: convStatus,
            closure_reason: decision.reason,
            closing_message: closingMsg,
            service_degraded: false,
            deliverables,
            hotlines: [],
            disclaimer: NON_MEDICAL_DISCLAIMER,
          },
        };
      }

      const handleGlobalBudgetExhausted = (
        reason: 'global_daily_cost_cap' | 'global_daily_token_cap',
      ): ProcessTurnOutcome => {
        if (ctx.turn_count > 0) {
          const convStatus: ConvergenceStatus = isCoreBStable(state)
            ? 'converged'
            : 'unconverged_budget_exhausted';
          const compiled = compileDeliverables(state, convStatus, { now_iso: now });
          const deliverables = toRespondentDeliverables(compiled);
          const closed = this.commitClosureOnly(ctx, state, convStatus, deliverables);
          if (!closed.committed) {
            return this.mapCommitFailureToTurnOutcome(ctx, closed);
          }
          return {
            kind: 'ok',
            audit_reason: `pre_turn_${reason}`,
            probe_id: ctx.probe_id,
            initiator_id: ctx.initiator_id,
            response: {
              session_id: ctx.session_id,
              turn_number: ctx.turn_count,
              max_turns: ctx.max_turns,
              phase: 'completed',
              derived_depth: state.derived_depth,
              reply_text: CLOSING_MESSAGES.global_budget_exhausted,
              candidate_chips: [],
              converged: true,
              crisis_halted: false,
              convergence_status: convStatus,
              closure_reason: 'global_budget_exhausted',
              closing_message: CLOSING_MESSAGES.global_budget_exhausted,
              service_degraded: false,
              deliverables,
              hotlines: [],
              disclaimer: NON_MEDICAL_DISCLAIMER,
            },
          };
        }
        return {
          kind: 'service_budget_exhausted',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          reason,
        };
      };

      if (decision.action === 'global_cap_exceeded') {
        return handleGlobalBudgetExhausted(decision.reason);
      }

      // Allowed to execute LLM turn — verify provider exists before reserving global budget.
      if (!this.options.provider) {
        return {
          kind: 'provider_unavailable',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
      }

      // Atomic cross-session / cross-instance global budget reservation (#3).
      const reservation = this.db.reserveGlobalBudget({
        session_id: ctx.session_id,
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
        cost_cap_usd: this.quotaConfig.global_daily_cost_cap_usd,
        token_cap: this.quotaConfig.global_daily_token_cap,
        max_turn_cost_usd: this.quotaConfig.max_turn_cost_usd,
        max_turn_tokens: this.quotaConfig.max_turn_tokens,
        ttl_seconds: this.quotaConfig.lease_ttl_seconds ?? DEFAULT_LEASE_TTL_SECONDS,
      });
      if (!reservation.reserved) {
        return handleGlobalBudgetExhausted(reservation.reason);
      }
      activeReservationId = reservation.reservation_id;

      // Strictly R12: memory_store is undefined (longitudinal memory hard-disabled for unauthenticated respondents).
      const maxTurnDurationMs = this.options.maxTurnDurationMs ?? DEFAULT_MAX_TURN_DURATION_MS;
      const boundedProvider = wrapProviderWithTurnDeadline(
        this.options.provider,
        maxTurnDurationMs,
      );
      const turnRes = await runTurn(state, userText, {
        provider: boundedProvider,
        memory_store: undefined,
        crisis_region: 'CN',
        crisis_classifier_mode: this.options.crisisClassifierMode,
        trace_policy: { store_raw_user_text: false, store_rejected_drafts: false },
        now_iso: this.nowIso,
      });

      const usage = turnRes.trace.total_usage;

      // Step 1 (#4): Independently commit real LLM usage & settle reservation BEFORE state commit.
      // Even if the subsequent state commit hits a version conflict or probe revocation, real spend
      // is permanently accounted in `llm_usage_logs` and reflected in `getGlobalDailyUsage()`.
      this.db.recordLlmUsage({
        session_id: ctx.session_id,
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
        turn_number: turnRes.state.turn_count,
        is_crisis_session: turnRes.crisis.triggered,
        reservation_id: activeReservationId,
        usage: {
          model_fast: turnRes.trace.models.fast_judge,
          model_deep: turnRes.trace.models.deep_guide,
          llm_call_count: turnRes.trace.llm_call_count,
          prompt_tokens: usage.prompt_tokens,
          completion_tokens: usage.completion_tokens,
          total_tokens: usage.total_tokens,
          latency_ms: usage.latency_ms,
          estimated_cost_usd: usage.estimated_cost_usd ?? 0,
          degraded_to_template: turnRes.trace.degraded_to_template,
        },
      });
      activeReservationId = undefined;

      // Step 2 (#5, #2): R8 Crisis Non-Disclosure — UNCONDITIONAL data-source scrub!
      // Intentionally bypasses `state_version` & `probe.status` guards so R8 deletion ALWAYS wins.
      if (turnRes.crisis.triggered) {
        this.db.scrubSessionForCrisis({
          session_id: ctx.session_id,
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          turn_count: turnRes.state.turn_count,
          history_retention_hours: this.quotaConfig.history_retention_hours,
        });

        return {
          kind: 'ok',
          audit_reason: 'crisis_halted',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          response: {
            session_id: ctx.session_id,
            turn_number: turnRes.state.turn_count,
            max_turns: ctx.max_turns,
            phase: 'crisis_halted',
            derived_depth: 1,
            reply_text: turnRes.crisis.message,
            candidate_chips: [],
            converged: false,
            crisis_halted: true,
            convergence_status: null,
            closure_reason: 'crisis_halted',
            closing_message: null,
            service_degraded: false,
            deliverables: null,
            hotlines: turnRes.crisis.hotlines,
            disclaimer: turnRes.crisis.disclaimer,
          },
        };
      }

      // Non-crisis turn: check natural convergence or post-turn token budget exhaustion
      let nextState = turnRes.state;
      let deliverables: RespondentDeliverablesView | null = null;
      let convergenceStatus: ConvergenceStatus | null = null;
      let closureReason: ClosureReason | null = null;
      let closingMessage: string | null = null;

      const projectedTokensUsed = ctx.tokens_used + usage.total_tokens;

      if (turnRes.deliverables) {
        deliverables = toRespondentDeliverables(turnRes.deliverables);
        convergenceStatus = turnRes.deliverables.self_insight_card.convergence_status;
        if (convergenceStatus === 'converged') {
          closureReason = 'converged';
          closingMessage = CLOSING_MESSAGES.converged;
        } else if (convergenceStatus === 'escape_requested') {
          closureReason = 'escape_requested';
          closingMessage = CLOSING_MESSAGES.escape_requested;
        } else {
          closureReason = 'turn_budget_exhausted';
          closingMessage = CLOSING_MESSAGES.turn_budget_exhausted;
        }
      } else if (projectedTokensUsed >= effectiveMaxTokens) {
        // Post-turn token quota reached -> graceful zero-LLM convergence!
        const convStatus: ConvergenceStatus = isCoreBStable(nextState)
          ? 'converged'
          : 'unconverged_budget_exhausted';
        const compiled = compileDeliverables(nextState, convStatus, { now_iso: now });
        nextState = { ...nextState, phase: 'completed' };
        deliverables = toRespondentDeliverables(compiled);
        convergenceStatus = convStatus;
        closureReason = 'token_budget_exhausted';
        closingMessage = CLOSING_MESSAGES.token_budget_exhausted;
      }

      const { rows: storedNodes, nodePrivate } = extractStoredNodes(nextState);
      const encryptedHistory = encryptPrivateJson(
        {
          history: nextState.history,
          node_private: nodePrivate,
        } satisfies PrivateSessionBundle,
        this.encryptionKey,
        ctx.session_id,
      );

      // Step 3 (#2, #7): Guarded state commit (re-checks probe.status, expires_at, crisis_halted, state_version).
      // tokens_added is 0 because `recordLlmUsage()` already atomically incremented `sessions.tokens_used`.
      const committed = this.db.commitSessionTurn({
        session_id: ctx.session_id,
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
        expected_state_version: ctx.runtime.state_version,
        phase: deliverables ? 'completed' : nextState.phase,
        crisis_halted: false,
        turn_count: nextState.turn_count,
        tokens_added: 0,
        approval_status: ctx.approval_status,
        convergence_status: convergenceStatus,
        reflection_count: nextState.reflection_count,
        question_count: nextState.question_count,
        consecutive_questions: nextState.consecutive_questions,
        consecutive_de_armor: nextState.consecutive_de_armor,
        de_armor_latched: nextState.de_armor_latched,
        rolling_window_json: JSON.stringify(nextState.rolling_window),
        escape_requested: nextState.escape_requested,
        derived_depth: nextState.derived_depth,
        core_b_stable_turns: nextState.core_b_stable_turns,
        graph_version: nextState.graph.version,
        last_diagnosis_json: turnRes.trace.diagnosis
          ? JSON.stringify(turnRes.trace.diagnosis)
          : null,
        encrypted_history_ciphertext: encryptedHistory,
        history_retention_hours: this.quotaConfig.history_retention_hours,
        respondent_deliverables_json: deliverables ? JSON.stringify(deliverables) : null,
        nodes: storedNodes,
      });

      if (!committed.committed) {
        return this.mapCommitFailureToTurnOutcome(ctx, committed);
      }

      return {
        kind: 'ok',
        audit_reason: turnRes.trace.degraded_to_template
          ? 'turn_degraded_to_template'
          : closureReason
            ? `turn_${closureReason}`
            : 'turn_completed',
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
        response: {
          session_id: ctx.session_id,
          turn_number: nextState.turn_count,
          max_turns: ctx.max_turns,
          phase: deliverables ? 'completed' : nextState.phase,
          derived_depth: nextState.derived_depth,
          reply_text: turnRes.reply_text,
          candidate_chips: turnRes.output?.candidate_chips ?? [],
          converged: deliverables !== null,
          crisis_halted: false,
          convergence_status: convergenceStatus,
          closure_reason: closureReason,
          closing_message: closingMessage,
          service_degraded: turnRes.trace.degraded_to_template,
          deliverables,
          hotlines: [],
          disclaimer: NON_MEDICAL_DISCLAIMER,
        },
      };
    } finally {
      if (leaseHeartbeatTimer !== null) {
        clearInterval(leaseHeartbeatTimer);
        leaseHeartbeatTimer = null;
      }
      if (activeReservationId) {
        this.db.releaseGlobalBudgetReservation(activeReservationId);
      }
      if (leaseAcquired) {
        this.db.releaseSessionLease(sessionId, leaseOwner);
      }
      this.turnLock.release(sessionId);
    }
  }

  /**
   * Immediate respondent escape valve (0 LLM calls, R5/Step 1 Acceptance #5).
   */
  async processEscape(
    sessionId: string,
    authHeader: string | undefined,
  ): Promise<ProcessEscapeOutcome> {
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
      leaseAcquired = this.db.acquireSessionLease({
        session_id: ctx.session_id,
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
        lease_owner: leaseOwner,
        ttl_seconds: this.quotaConfig.lease_ttl_seconds ?? DEFAULT_LEASE_TTL_SECONDS,
      });
      if (!leaseAcquired) {
        return {
          kind: 'conflict_in_progress',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
        };
      }

      if (ctx.crisis_halted || ctx.phase === 'crisis_halted') {
        return {
          kind: 'crisis_already_halted',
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
      if (ctx.phase === 'completed') {
        return {
          kind: 'already_completed',
          probe_id: ctx.probe_id,
          initiator_id: ctx.initiator_id,
          convergence_status: ctx.convergence_status,
          deliverables: parseDeliverablesJson(ctx.runtime.respondent_deliverables_json),
        };
      }

      const now = this.nowIso();
      const state = reconstructSessionState(ctx, this.encryptionKey);
      // Strictly R12: memory_store omitted (disabled for anonymous respondents)
      const escaped = await runEscapeToBrief(state, { now_iso: now });
      const deliverables = toRespondentDeliverables(escaped.deliverables);

      const closed = this.commitClosureOnly(ctx, escaped.state, 'escape_requested', deliverables);
      if (!closed.committed) {
        return this.mapCommitFailureToEscapeOutcome(ctx, closed);
      }

      return {
        kind: 'ok',
        probe_id: ctx.probe_id,
        initiator_id: ctx.initiator_id,
        response: {
          session_id: ctx.session_id,
          phase: 'completed',
          converged: true,
          convergence_status: 'escape_requested',
          closure_reason: 'escape_requested',
          closing_message: CLOSING_MESSAGES.escape_requested,
          deliverables,
          disclaimer: NON_MEDICAL_DISCLAIMER,
        },
      };
    } finally {
      if (leaseAcquired) {
        this.db.releaseSessionLease(sessionId, leaseOwner);
      }
      this.turnLock.release(sessionId);
    }
  }

  private commitClosureOnly(
    ctx: LoadedSessionContext,
    state: SessionState,
    convergenceStatus: ConvergenceStatus,
    deliverables: RespondentDeliverablesView,
    options: { allowExpiredClosure?: boolean } = {},
  ): CommitSessionTurnResult {
    const { rows: storedNodes, nodePrivate } = extractStoredNodes(state);
    const encryptedHistory = ctx.runtime.encrypted_history_ciphertext
      ? encryptPrivateJson(
          { history: state.history, node_private: nodePrivate } satisfies PrivateSessionBundle,
          this.encryptionKey,
          ctx.session_id,
        )
      : null;

    return this.db.commitSessionTurn({
      session_id: ctx.session_id,
      probe_id: ctx.probe_id,
      initiator_id: ctx.initiator_id,
      expected_state_version: ctx.runtime.state_version,
      phase: 'completed',
      crisis_halted: false,
      turn_count: state.turn_count,
      tokens_added: 0,
      approval_status: ctx.approval_status,
      convergence_status: convergenceStatus,
      reflection_count: state.reflection_count,
      question_count: state.question_count,
      consecutive_questions: state.consecutive_questions,
      consecutive_de_armor: state.consecutive_de_armor,
      de_armor_latched: state.de_armor_latched,
      rolling_window_json: JSON.stringify(state.rolling_window),
      escape_requested: convergenceStatus === 'escape_requested' || state.escape_requested,
      derived_depth: state.derived_depth,
      core_b_stable_turns: state.core_b_stable_turns,
      graph_version: state.graph.version,
      last_diagnosis_json: ctx.runtime.last_diagnosis_json,
      encrypted_history_ciphertext: encryptedHistory,
      history_retention_hours: this.quotaConfig.history_retention_hours,
      respondent_deliverables_json: JSON.stringify(deliverables),
      nodes: storedNodes,
      allow_expired_closure: options.allowExpiredClosure,
    });
  }
}
