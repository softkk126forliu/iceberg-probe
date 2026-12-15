/**
 * Zero-dependency bounded in-memory fixed-window limiter for route rate limiting
 * and anonymous failed-request audit throttling (PR-C #5).
 */

export interface WindowLimitRule {
  windowMs: number;
  maxCount: number;
}

export interface WindowLimitCheck {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

interface BucketState {
  count: number;
  resetAtMs: number;
}

export class BoundedWindowLimiter {
  private readonly buckets = new Map<string, BucketState>();
  private readonly maxKeys: number;
  private readonly nowMs: () => number;

  constructor(options: { maxKeys?: number; nowMs?: () => number } = {}) {
    this.maxKeys = options.maxKeys ?? 10_000;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  consume(key: string, rule: WindowLimitRule): WindowLimitCheck {
    const now = this.nowMs();
    const existing = this.buckets.get(key);

    if (!existing || now >= existing.resetAtMs) {
      if (!existing && this.buckets.size >= this.maxKeys) {
        this.evictExpired(now);
        if (this.buckets.size >= this.maxKeys) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey !== undefined) {
            this.buckets.delete(oldestKey);
          }
        }
      }
      const resetAtMs = now + rule.windowMs;
      this.buckets.set(key, { count: 1, resetAtMs });
      return {
        allowed: true,
        remaining: Math.max(0, rule.maxCount - 1),
        retryAfterSeconds: Math.max(1, Math.ceil(rule.windowMs / 1000)),
      };
    }

    if (existing.count >= rule.maxCount) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAtMs - now) / 1000)),
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, rule.maxCount - existing.count),
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAtMs - now) / 1000)),
    };
  }

  private evictExpired(now: number): void {
    for (const [k, state] of this.buckets) {
      if (now >= state.resetAtMs) {
        this.buckets.delete(k);
      }
    }
  }
}
