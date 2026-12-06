/**
 * Step 3b Triple Quota Engine, Concurrency Lock & Global Daily Cost Circuit Breaker (§2.3, §2.4).
 *
 * Enforces:
 *  1. Per-session turn budget (`probes.max_turns`, falling back to global default).
 *  2. Per-session cumulative token budget (`probes.max_tokens`, from kernel `trace.total_usage`).
 *  3. Probe & session validity windows (`probes.expires_at` and `sessions.expires_at`).
 *  4. Global daily cost / token circuit breaker (`llm_usage_logs` UTC day aggregation).
 *  5. Per-session exclusive in-flight mutex (`SessionTurnLock`) so concurrent requests for the
 *     same session can never execute overlapping LLM calls or overspend quotas.
 */

import type { QuotaConfig } from './types.js';

export const DEFAULT_LEASE_TTL_SECONDS = 120;

export type DefaultQuotaConfigBase = Omit<
  QuotaConfig,
  'max_turn_cost_usd' | 'max_turn_tokens'
>;

/**
 * Base quota defaults WITHOUT `max_turn_cost_usd` or `max_turn_tokens`.
 * Per-turn worst-case upper bounds MUST be explicitly supplied by the caller/operator
 * so the zero-overspend reservation invariant (`reserve >= actual`) never relies on guesswork.
 */
export const DEFAULT_QUOTA_CONFIG: DefaultQuotaConfigBase = {
  default_max_turns: 8,
  default_max_tokens: 20_000,
  global_daily_cost_cap_usd: 5.0,
  global_daily_token_cap: 2_000_000,
  history_retention_hours: 24,
  lease_ttl_seconds: DEFAULT_LEASE_TTL_SECONDS,
};

export class InvalidQuotaConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidQuotaConfigError';
  }
}

export function assertValidReservationBounds(
  costCapUsd: number,
  tokenCap: number,
  maxTurnCostUsd: unknown,
  maxTurnTokens: unknown,
): void {
  if (typeof costCapUsd !== 'number' || !Number.isFinite(costCapUsd) || costCapUsd <= 0) {
    throw new InvalidQuotaConfigError(
      `Invalid global_daily_cost_cap_usd "${String(costCapUsd)}" (expected finite number > 0)`,
    );
  }
  if (typeof tokenCap !== 'number' || !Number.isInteger(tokenCap) || tokenCap <= 0) {
    throw new InvalidQuotaConfigError(
      `Invalid global_daily_token_cap "${String(tokenCap)}" (expected positive integer)`,
    );
  }
  if (
    typeof maxTurnCostUsd !== 'number' ||
    !Number.isFinite(maxTurnCostUsd) ||
    maxTurnCostUsd <= 0 ||
    maxTurnCostUsd > costCapUsd
  ) {
    throw new InvalidQuotaConfigError(
      `Invalid max_turn_cost_usd "${String(maxTurnCostUsd)}" (expected finite number in (0, ${costCapUsd}])`,
    );
  }
  if (
    typeof maxTurnTokens !== 'number' ||
    !Number.isInteger(maxTurnTokens) ||
    maxTurnTokens <= 0 ||
    maxTurnTokens > tokenCap
  ) {
    throw new InvalidQuotaConfigError(
      `Invalid max_turn_tokens "${String(maxTurnTokens)}" (expected integer in (0, ${tokenCap}])`,
    );
  }
}

export function assertValidQuotaConfig(
  cfg: Partial<QuotaConfig> | QuotaConfig,
): asserts cfg is QuotaConfig {
  if (!cfg || typeof cfg !== 'object') {
    throw new InvalidQuotaConfigError('QuotaConfig must be an object');
  }
  assertValidReservationBounds(
    cfg.global_daily_cost_cap_usd as number,
    cfg.global_daily_token_cap as number,
    cfg.max_turn_cost_usd,
    cfg.max_turn_tokens,
  );
}

export interface PreTurnQuotaInput {
  now_iso: string;
  phase: 'exploring' | 'converging' | 'completed' | 'crisis_halted';
  crisis_halted: boolean;
  probe_status: string;
  probe_expires_at: string;
  session_expires_at: string;
  turn_count: number;
  max_turns: number;
  tokens_used: number;
  max_tokens: number;
  global_daily_cost_usd: number;
  global_daily_tokens: number;
  config: QuotaConfig;
}

export type PreTurnQuotaDecision =
  | { action: 'allow' }
  | { action: 'deny_crisis_halted' }
  | { action: 'deny_probe_revoked' }
  | { action: 'deny_already_completed' }
  | { action: 'graceful_expired'; reason: 'probe_expired' | 'session_expired' }
  | { action: 'graceful_converge'; reason: 'turn_budget_exhausted' | 'token_budget_exhausted' }
  | { action: 'global_cap_exceeded'; reason: 'global_daily_cost_cap' | 'global_daily_token_cap' };

/**
 * Pure pre-turn quota evaluation. Runs BEFORE any LLM provider call.
 */
export function evaluatePreTurnQuota(input: PreTurnQuotaInput): PreTurnQuotaDecision {
  if (input.crisis_halted || input.phase === 'crisis_halted') {
    return { action: 'deny_crisis_halted' };
  }
  if (input.probe_status !== 'active') {
    return { action: 'deny_probe_revoked' };
  }
  if (input.phase === 'completed') {
    return { action: 'deny_already_completed' };
  }
  if (input.probe_expires_at <= input.now_iso) {
    return { action: 'graceful_expired', reason: 'probe_expired' };
  }
  if (input.session_expires_at <= input.now_iso) {
    return { action: 'graceful_expired', reason: 'session_expired' };
  }
  if (input.turn_count >= input.max_turns) {
    return { action: 'graceful_converge', reason: 'turn_budget_exhausted' };
  }
  if (input.tokens_used >= input.max_tokens) {
    return { action: 'graceful_converge', reason: 'token_budget_exhausted' };
  }
  if (input.global_daily_cost_usd >= input.config.global_daily_cost_cap_usd) {
    return { action: 'global_cap_exceeded', reason: 'global_daily_cost_cap' };
  }
  if (input.global_daily_tokens >= input.config.global_daily_token_cap) {
    return { action: 'global_cap_exceeded', reason: 'global_daily_token_cap' };
  }
  return { action: 'allow' };
}

/**
 * In-process exclusive mutex per session ID (fail-fast) so concurrent HTTP requests
 * targeting the same session never overlap LLM execution or bypass turn/token quotas.
 */
export class SessionTurnLock {
  private readonly activeSessions = new Set<string>();

  tryAcquire(sessionId: string): boolean {
    if (this.activeSessions.has(sessionId)) {
      return false;
    }
    this.activeSessions.add(sessionId);
    return true;
  }

  release(sessionId: string): void {
    this.activeSessions.delete(sessionId);
  }

  isLocked(sessionId: string): boolean {
    return this.activeSessions.has(sessionId);
  }
}

export const CLOSING_MESSAGES = {
  converged:
    '我们已经一起把核心诉求梳理清楚了，以下为你整理的阶段性通透卡与会前简报预览。',
  escape_requested:
    '你已主动结束本次梳理。以下为你整理好的阶段性结果，未触底部分已如实标注，方便你按自己的节奏查看。',
  turn_budget_exhausted:
    '本次梳理已达到预设轮次上限，已为你温柔收口并整理当前的阶段性结果（未稳定确认的部分已明确标注）。',
  token_budget_exhausted:
    '本次梳理已达到预设额度上限，已为你温柔收口并整理当前的阶段性结果（未稳定确认的部分已明确标注）。',
  global_budget_exhausted:
    '系统今日服务额度已达上限，已为你保存并整理当前已完成的阶段性梳理结果。',
  session_expired:
    '本次探针的有效期已结束，已为你整理此前梳理的阶段性结果。',
} as const;
