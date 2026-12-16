/**
 * Per-call model selection for the datagen pipeline. Every node names the model it wants, so
 * the family guard can reason about who generated / role-played / annotated what.
 *
 * Secrets: the API key is read from the process environment at start-up only; it is never
 * written to disk, to candidates, or to provenance.
 */

import { OpenRouterProvider } from '@iceberg/agent-core';
import { BudgetedLLMProvider, CostBudgetGuard } from '../cost-guard.js';

export type NodeName =
  | 'persona'
  | 'crisis_gen'
  | 'roleplay'
  | 'interviewer'
  | 'critic'
  | 'annotate_b'
  | 'annotate_turn'
  | 'annotate_c'
  | 'judge';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatCall {
  node: NodeName;
  model: string;
  messages: ChatMessage[];
  json?: boolean;
  temperature?: number;
  max_tokens?: number;
  /**
   * Out-of-band hints for the offline mock client ONLY. Never sent to a real model and never
   * part of `messages`, so a blind annotator cannot see them.
   */
  mock_hint?: unknown;
}

export interface ModelClient {
  chat(call: ChatCall): Promise<string>;
}

export function createRealClient(guard: CostBudgetGuard, apiKey: string, baseUrl?: string): ModelClient {
  const providers = new Map<string, BudgetedLLMProvider>();
  const forModel = (model: string): BudgetedLLMProvider => {
    let p = providers.get(model);
    if (!p) {
      p = new BudgetedLLMProvider(
        new OpenRouterProvider({
          api_key: apiKey,
          base_url: baseUrl,
          fast_judge_model: model,
          default_timeout_ms: 90_000,
        }),
        guard,
      );
      providers.set(model, p);
    }
    return p;
  };
  return {
    async chat(call) {
      const res = await forModel(call.model).complete({
        role: 'fast_judge',
        operation: 'worker',
        messages: call.messages,
        json_mode: call.json,
        temperature: call.temperature ?? 0.7,
        max_tokens: call.max_tokens ?? 1500,
        metadata: { datagen_node: call.node },
      });
      return res.content;
    },
  };
}

/** Parses a model reply as JSON, tolerating Markdown code fences and surrounding prose. */
export function parseJsonReply(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(candidate.slice(start, end + 1));
    throw new Error('model reply is not valid JSON');
  }
}

/** Replaces `{{name}}` placeholders; throws on a placeholder without a value. */
export function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
    const v = vars[name];
    if (v === undefined) throw new Error(`prompt placeholder {{${name}}} has no value`);
    return v;
  });
}
