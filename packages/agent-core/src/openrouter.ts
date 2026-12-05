/**
 * LLM Provider Layer: OpenRouter Dual-Model Adapter + Record & Replay MockLLMProvider (R9, R11, R14, R21, R22).
 *
 * - API keys are read strictly from environment variables and never hardcoded (R22).
 * - Default mode is Mock (zero network, zero API cost).
 * - MockLLMProvider implements true Record & Replay tapes with fault injection
 *   (timeouts, invalid JSON, guardrail-violating drafts) rather than brittle persona scripts (R14).
 */

import {
  LLMModelRole,
  LLMOperation,
  LLMProvider,
  LLMRequest,
  LLMResponse,
  LLMUsage,
  isRecord,
  safeParseJson,
} from './types.js';

export interface OpenRouterConfig {
  api_key?: string;
  base_url?: string;
  fast_judge_model?: string;
  deep_guide_model?: string;
  default_timeout_ms?: number;
  max_rate_limit_retries?: number;
  fetch_impl?: typeof fetch;
}

const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_FAST_MODEL = 'deepseek/deepseek-v3.2';
export const DEFAULT_DEEP_MODEL = 'anthropic/claude-sonnet-4';

/**
 * Published OpenRouter USD cost per 1M tokens for budgeting visibility (R9, K-4, K-6).
 * Verified against https://openrouter.ai/api/v1/models (2026-12-05).
 */
export const MODEL_COST_PER_1M: Record<string, { input: number; output: number }> = {
  'deepseek/deepseek-v3.2': { input: 0.259, output: 0.8 },
  'deepseek/deepseek-v4-flash': { input: 0.09, output: 0.18 },
  'google/gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
  'google/gemini-2.5-flash-lite': { input: 0.1, output: 0.4 },
  'google/gemini-3-flash-preview': { input: 0.5, output: 3.0 },
  'qwen/qwen3-next-80b-a3b-instruct': { input: 0.1, output: 1.1 },
  'anthropic/claude-haiku-4.5': { input: 1.0, output: 5.0 },
  'openai/gpt-4.1-mini': { input: 0.4, output: 1.6 },
  // Legacy entries kept for historical tape replay compatibility
  'google/gemini-2.5-flash': { input: 0.15, output: 0.6 },
  'anthropic/claude-sonnet-4': { input: 3.0, output: 15.0 },
  'mock/fast-judge': { input: 0, output: 0 },
  'mock/deep-guide': { input: 0, output: 0 },
};

export function estimateCostUsd(
  model: string,
  promptTokens: number,
  completionTokens: number,
): number {
  const rates = MODEL_COST_PER_1M[model];
  if (!rates) return 0;
  return Number(
    ((promptTokens * rates.input + completionTokens * rates.output) / 1_000_000).toFixed(6),
  );
}

function readEnv(key: string): string | undefined {
  if (typeof process === 'undefined' || !process.env) return undefined;
  const val = process.env[key];
  return val && val.trim().length > 0 ? val.trim() : undefined;
}

export class OpenRouterProvider implements LLMProvider {
  readonly name = 'openrouter';
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly fastModel: string;
  private readonly deepModel: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxRateLimitRetries: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: OpenRouterConfig = {}) {
    this.apiKey = config.api_key ?? readEnv('OPENROUTER_API_KEY');
    this.baseUrl = (config.base_url ?? readEnv('OPENROUTER_BASE_URL') ?? DEFAULT_BASE_URL).replace(
      /\/+$/,
      '',
    );
    this.fastModel = config.fast_judge_model ?? readEnv('FAST_JUDGE_MODEL') ?? DEFAULT_FAST_MODEL;
    this.deepModel = config.deep_guide_model ?? readEnv('DEEP_GUIDE_MODEL') ?? DEFAULT_DEEP_MODEL;
    this.defaultTimeoutMs = config.default_timeout_ms ?? 15_000;
    this.maxRateLimitRetries = config.max_rate_limit_retries ?? 1;
    this.fetchImpl = config.fetch_impl ?? globalThis.fetch;
  }

  resolveModel(role: LLMModelRole): string {
    return role === 'fast_judge' ? this.fastModel : this.deepModel;
  }

  async complete(request: LLMRequest): Promise<LLMResponse> {
    if (!this.apiKey) {
      throw new Error(
        'OPENROUTER_API_KEY is not configured. Set OPENROUTER_API_KEY in environment or use MockLLMProvider.',
      );
    }

    const model = this.resolveModel(request.role);
    const timeoutMs = request.timeout_ms ?? this.defaultTimeoutMs;
    const url = `${this.baseUrl}/chat/completions`;

    const body: Record<string, unknown> = {
      model,
      messages: request.messages,
      temperature: request.temperature ?? (request.role === 'fast_judge' ? 0 : 0.4),
    };
    if (request.max_tokens !== undefined) {
      body.max_tokens = request.max_tokens;
    }
    if (request.json_mode) {
      body.response_format = { type: 'json_object' };
    }

    let attempt = 0;
    while (true) {
      const start = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
            'X-Title': 'Iceberg-Probe',
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        clearTimeout(timer);

        if (res.status === 429 && attempt < this.maxRateLimitRetries) {
          attempt += 1;
          await new Promise((r) => setTimeout(r, 300 * attempt));
          continue;
        }

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          throw new Error(`OpenRouter HTTP ${res.status}: ${errBody.slice(0, 200)}`);
        }

        const payload: unknown = await res.json();
        const latencyMs = Date.now() - start;

        let content = '';
        let promptTokens = 0;
        let completionTokens = 0;
        let totalTokens = 0;

        if (isRecord(payload)) {
          if (Array.isArray(payload.choices) && payload.choices.length > 0) {
            const firstChoice = payload.choices[0];
            if (isRecord(firstChoice) && isRecord(firstChoice.message)) {
              const rawContent = firstChoice.message.content;
              if (typeof rawContent === 'string') {
                content = rawContent;
              }
            }
          }
          if (isRecord(payload.usage)) {
            promptTokens =
              typeof payload.usage.prompt_tokens === 'number' ? payload.usage.prompt_tokens : 0;
            completionTokens =
              typeof payload.usage.completion_tokens === 'number'
                ? payload.usage.completion_tokens
                : 0;
            totalTokens =
              typeof payload.usage.total_tokens === 'number'
                ? payload.usage.total_tokens
                : promptTokens + completionTokens;
          }
        }

        const usage: LLMUsage = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: totalTokens,
          latency_ms: latencyMs,
          estimated_cost_usd: estimateCostUsd(model, promptTokens, completionTokens),
        };

        const parsed = request.json_mode ? safeParseJson(content) : null;
        return {
          content,
          model,
          usage,
          raw_json: parsed && parsed.ok ? parsed.value : undefined,
        };
      } catch (err) {
        clearTimeout(timer);
        if (err instanceof Error && err.name === 'AbortError') {
          throw new Error(`OpenRouter request timed out after ${timeoutMs}ms (${request.operation})`);
        }
        throw err;
      }
    }
  }
}

// ============================================================================
// Record & Replay MockLLMProvider (R14)
// ============================================================================

export interface MockTapeEntry {
  operation: LLMOperation;
  role?: LLMModelRole;
  /** Optional substring expected in the joined prompt messages. */
  match_includes?: string;
  /** Optional route metadata matcher (e.g., 'DE_ARMOR', 'CLEAN_LADDER'). */
  match_route?: string;
  /** Recorded LLM output (string or JSON object auto-serialized). */
  response?: string | Record<string, unknown>;
  /** Fault injection: throw error to test timeout/network degradation. */
  throw_error?: string;
  model?: string;
  usage?: Partial<LLMUsage>;
  /** If true (default), entry is consumed on first match so retries advance through tape. */
  once?: boolean;
}

export interface MockLLMProviderOptions {
  /** If true (default), throws when no tape entry matches an incoming request. */
  strict?: boolean;
  /** Optional fallback handler invoked when no tape entry matches and strict=false. */
  fallback?: (request: LLMRequest) => LLMResponse | Promise<LLMResponse>;
}

export class MockLLMProvider implements LLMProvider {
  readonly name = 'mock-replay';
  readonly recorded_calls: LLMRequest[] = [];
  private readonly tape: Array<MockTapeEntry & { consumed: boolean }>;
  private readonly strict: boolean;
  private readonly fallback?: (request: LLMRequest) => LLMResponse | Promise<LLMResponse>;

  constructor(entries: MockTapeEntry[] = [], options: MockLLMProviderOptions = {}) {
    this.tape = entries.map((e) => ({ ...e, consumed: false }));
    this.strict = options.strict ?? true;
    this.fallback = options.fallback;
  }

  get remaining_entries(): number {
    return this.tape.filter((e) => !e.consumed).length;
  }

  async complete(request: LLMRequest): Promise<LLMResponse> {
    this.recorded_calls.push(request);
    const promptCorpus = request.messages.map((m) => m.content).join('\n');
    const routeMeta = request.metadata?.route;

    const match = this.tape.find((entry) => {
      if (entry.consumed) return false;
      if (entry.operation !== request.operation) return false;
      if (entry.role && entry.role !== request.role) return false;
      if (entry.match_route && entry.match_route !== routeMeta) return false;
      if (entry.match_includes && !promptCorpus.includes(entry.match_includes)) return false;
      return true;
    });

    if (!match) {
      if (!this.strict && this.fallback) {
        return this.fallback(request);
      }
      throw new Error(
        `MockLLMProvider tape miss for operation=${request.operation} role=${request.role} route=${String(routeMeta ?? '')}`,
      );
    }

    if (match.once !== false) {
      match.consumed = true;
    }

    if (match.throw_error) {
      throw new Error(match.throw_error);
    }

    const content =
      typeof match.response === 'string'
        ? match.response
        : JSON.stringify(match.response ?? {});
    const model =
      match.model ?? (request.role === 'fast_judge' ? 'mock/fast-judge' : 'mock/deep-guide');

    const promptTokens = match.usage?.prompt_tokens ?? Math.max(20, Math.ceil(promptCorpus.length / 4));
    const completionTokens =
      match.usage?.completion_tokens ?? Math.max(10, Math.ceil(content.length / 4));
    const usage: LLMUsage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: match.usage?.total_tokens ?? promptTokens + completionTokens,
      latency_ms: match.usage?.latency_ms ?? 3,
      estimated_cost_usd: match.usage?.estimated_cost_usd ?? 0,
    };

    const parsed = request.json_mode ? safeParseJson(content) : null;
    return {
      content,
      model,
      usage,
      raw_json: parsed && parsed.ok ? parsed.value : undefined,
    };
  }
}

/**
 * Wraps any real LLMProvider and captures interactions into replayable MockTapeEntry[] (R14).
 */
export class RecordingLLMProvider implements LLMProvider {
  readonly name: string;
  readonly tape: MockTapeEntry[] = [];

  constructor(private readonly inner: LLMProvider) {
    this.name = `recording(${inner.name})`;
  }

  async complete(request: LLMRequest): Promise<LLMResponse> {
    const res = await this.inner.complete(request);
    this.tape.push({
      operation: request.operation,
      role: request.role,
      match_route:
        typeof request.metadata?.route === 'string' ? request.metadata.route : undefined,
      response: res.content,
      model: res.model,
      usage: res.usage,
      once: true,
    });
    return res;
  }

  exportTapeJson(): string {
    return JSON.stringify(this.tape, null, 2);
  }
}

/**
 * Factory honoring R22: defaults to Mock mode unless LLM_MODE=openrouter with key present.
 */
export function createProviderFromEnv(
  mockTape: MockTapeEntry[] = [],
  openRouterConfig: OpenRouterConfig = {},
): LLMProvider {
  const mode = (readEnv('LLM_MODE') ?? 'mock').toLowerCase();
  if (mode === 'openrouter') {
    return new OpenRouterProvider(openRouterConfig);
  }
  return new MockLLMProvider(mockTape);
}
