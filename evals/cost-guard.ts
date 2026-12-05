/**
 * Cost tracking and hard budget ceiling enforcement for Step 2 evaluations (R14 / §6.5).
 *
 * Wraps any LLMProvider to:
 *  - Record per-call and per-model token usage, latency, and estimated USD cost.
 *  - Enforce configurable hard ceilings (`max_cost_usd`, `max_tokens`, `max_calls`)
 *    BEFORE and AFTER each real LLM call so runaway eval runs halt gracefully.
 *  - Never silently treat unknown real models as $0: applies conservative fallback
 *    rates and flags them in `unknown_pricing_models`.
 */

import {
  estimateCostUsd,
  type LLMProvider,
  type LLMRequest,
  type LLMResponse,
  type LLMUsage,
} from '@iceberg/agent-core';
import type { CostBudgetConfig, CostSummary } from './types.js';

export const DEFAULT_COST_BUDGET: CostBudgetConfig = {
  max_cost_usd: 0.5,
  max_tokens: 200_000,
  max_calls: 200,
  // Conservative fallback rates when a model is absent from agent-core's pricing map
  fallback_input_usd_per_1m: 3.0,
  fallback_output_usd_per_1m: 15.0,
};

export class BudgetExceededError extends Error {
  readonly code = 'BUDGET_EXCEEDED';
  constructor(
    message: string,
    public readonly summary: CostSummary,
  ) {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

export class CostBudgetGuard {
  private totalCalls = 0;
  private promptTokens = 0;
  private completionTokens = 0;
  private totalTokens = 0;
  private totalLatencyMs = 0;
  private estimatedCostUsd = 0;
  private exceeded = false;
  private exceededReason?: string;
  private readonly unknownPricingModels = new Set<string>();
  private readonly byModel = new Map<
    string,
    {
      calls: number;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      estimated_cost_usd: number;
    }
  >();

  constructor(
    public readonly mode: 'mock' | 'real',
    public readonly config: CostBudgetConfig = DEFAULT_COST_BUDGET,
  ) {}

  /** Pre-call check: abort before spending additional budget if already at/over limit. */
  checkBeforeCall(): void {
    if (this.mode === 'mock') return;

    if (this.totalCalls >= this.config.max_calls) {
      this.trip(
        `LLM call limit reached (${this.totalCalls}/${this.config.max_calls} calls)`,
      );
    }
    if (this.totalTokens >= this.config.max_tokens) {
      this.trip(
        `Token limit reached (${this.totalTokens}/${this.config.max_tokens} tokens)`,
      );
    }
    if (this.estimatedCostUsd >= this.config.max_cost_usd) {
      this.trip(
        `Cost limit reached ($${this.estimatedCostUsd.toFixed(6)} / $${this.config.max_cost_usd.toFixed(6)})`,
      );
    }
  }

  /** Record a completed call's usage and check post-call budget invariants. */
  record(model: string, usage: LLMUsage): void {
    this.totalCalls += 1;
    this.promptTokens += usage.prompt_tokens;
    this.completionTokens += usage.completion_tokens;
    this.totalTokens += usage.total_tokens;
    this.totalLatencyMs += usage.latency_ms;

    let callCost = 0;
    if (this.mode === 'real') {
      const coreCost =
        usage.estimated_cost_usd !== undefined && usage.estimated_cost_usd > 0
          ? usage.estimated_cost_usd
          : estimateCostUsd(model, usage.prompt_tokens, usage.completion_tokens);

      if (coreCost > 0) {
        callCost = coreCost;
      } else if (usage.total_tokens > 0) {
        // Real model returned tokens but is not in core pricing table: apply conservative fallback
        this.unknownPricingModels.add(model);
        callCost = Number(
          (
            (usage.prompt_tokens * this.config.fallback_input_usd_per_1m +
              usage.completion_tokens * this.config.fallback_output_usd_per_1m) /
            1_000_000
          ).toFixed(6),
        );
      }
    }

    this.estimatedCostUsd = Number((this.estimatedCostUsd + callCost).toFixed(6));

    const prev = this.byModel.get(model) ?? {
      calls: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      estimated_cost_usd: 0,
    };
    this.byModel.set(model, {
      calls: prev.calls + 1,
      prompt_tokens: prev.prompt_tokens + usage.prompt_tokens,
      completion_tokens: prev.completion_tokens + usage.completion_tokens,
      total_tokens: prev.total_tokens + usage.total_tokens,
      estimated_cost_usd: Number((prev.estimated_cost_usd + callCost).toFixed(6)),
    });

    if (this.mode === 'real') {
      if (this.estimatedCostUsd > this.config.max_cost_usd) {
        this.trip(
          `Cost ceiling exceeded ($${this.estimatedCostUsd.toFixed(6)} > $${this.config.max_cost_usd.toFixed(6)})`,
        );
      }
      if (this.totalTokens > this.config.max_tokens) {
        this.trip(
          `Token ceiling exceeded (${this.totalTokens} > ${this.config.max_tokens})`,
        );
      }
      if (this.totalCalls > this.config.max_calls) {
        this.trip(
          `Call ceiling exceeded (${this.totalCalls} > ${this.config.max_calls})`,
        );
      }
    }
  }

  get isExceeded(): boolean {
    return this.exceeded;
  }

  snapshot(): CostSummary {
    const byModelObj: CostSummary['by_model'] = {};
    for (const [k, v] of this.byModel.entries()) {
      byModelObj[k] = { ...v };
    }
    return {
      mode: this.mode,
      total_calls: this.totalCalls,
      prompt_tokens: this.promptTokens,
      completion_tokens: this.completionTokens,
      total_tokens: this.totalTokens,
      total_latency_ms: this.totalLatencyMs,
      estimated_cost_usd: this.mode === 'mock' ? 0 : this.estimatedCostUsd,
      unknown_pricing_models: [...this.unknownPricingModels],
      budget: {
        max_cost_usd: this.config.max_cost_usd,
        max_tokens: this.config.max_tokens,
        max_calls: this.config.max_calls,
        exceeded: this.exceeded,
        exceeded_reason: this.exceededReason,
      },
      by_model: byModelObj,
    };
  }

  private trip(reason: string): never {
    this.exceeded = true;
    this.exceededReason = reason;
    throw new BudgetExceededError(reason, this.snapshot());
  }
}

/**
 * Provider decorator that enforces CostBudgetGuard on every LLM completion call.
 */
export class BudgetedLLMProvider implements LLMProvider {
  readonly name: string;

  constructor(
    private readonly inner: LLMProvider,
    private readonly guard: CostBudgetGuard,
  ) {
    this.name = `budgeted(${inner.name})`;
  }

  async complete(request: LLMRequest): Promise<LLMResponse> {
    this.guard.checkBeforeCall();
    const res = await this.inner.complete(request);
    this.guard.record(res.model, res.usage);
    return res;
  }
}
