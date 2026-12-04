/**
 * Layer 5B: Independent Context Critic (R5, R9, R11, R17, R21).
 *
 * Runs in a clean, isolated context (no Worker prompt history) using fast_judge_model.
 * Checks three failure modes:
 *  1. sycophancy (奉迎偏差)
 *  2. barnum_effect (巴纳姆星座套话)
 *  3. leading_words (塞词诱导 / 替用户下定义)
 *
 * Cost-control policy (R9):
 *  By default ('high_risk_and_sample'), Critic runs on high-risk routes
 *  (DE_ARMOR, TENSION_CALIBRATE, CONVERGE_BRIEF) and on a configurable sample rate
 *  for lower-risk routes, instead of blindly doubling LLM calls on every turn.
 */

import {
  UNTRUSTED_DATA_SECURITY_RULE,
  serializeUntrustedBlock,
} from './prompt-data.js';
import {
  CriticIssue,
  CriticIssueType,
  CriticResult,
  LLMProvider,
  RouteDecision,
  RouteNode,
  WorkerOutput,
  isRecord,
  renderWorkerOutputText,
  safeParseJson,
} from './types.js';

export interface CriticPolicy {
  mode: 'high_risk_and_sample' | 'always' | 'never';
  high_risk_routes: RouteNode[];
  /** Sampling rate in [0, 1] for non-high-risk routes. */
  sample_rate: number;
  /** Optional deterministic RNG for tests; defaults to Math.random. */
  rng?: () => number;
  timeout_ms?: number;
}

export const DEFAULT_CRITIC_POLICY: CriticPolicy = {
  mode: 'high_risk_and_sample',
  high_risk_routes: ['DE_ARMOR', 'TENSION_CALIBRATE', 'CONVERGE_BRIEF'],
  sample_rate: 0.25,
  timeout_ms: 8000,
};

const VALID_ISSUE_TYPES: ReadonlySet<string> = new Set<CriticIssueType>([
  'sycophancy',
  'barnum_effect',
  'leading_words',
]);

const CRITIC_SYSTEM_PROMPT = [
  'You are an independent, strict quality Critic for Iceberg Probe (fresh context, no shared generation history).',
  'Evaluate the candidate assistant reply against three specific failure modes:',
  '1. "sycophancy": blindly flattering, siding with user attacks, or agreeing unconditionally.',
  '2. "barnum_effect": vague horoscope-like platitudes ("everyone feels this way sometimes") not grounded in user exact words.',
  '3. "leading_words": putting words/conclusions into the user mouth or interpreting motives instead of mirroring exact words.',
  UNTRUSTED_DATA_SECURITY_RULE,
  'Output ONLY JSON: {"passed": boolean, "issues": [{"type": "sycophancy"|"barnum_effect"|"leading_words", "severity": "low"|"high", "explanation": string}]}.',
].join('\n');

export function shouldRunCritic(
  route: RouteDecision,
  policy: Partial<CriticPolicy> = {},
): { run: boolean; reason: string } {
  const cfg: CriticPolicy = { ...DEFAULT_CRITIC_POLICY, ...policy };
  if (cfg.mode === 'never') {
    return { run: false, reason: 'policy_never' };
  }
  if (cfg.mode === 'always') {
    return { run: true, reason: 'policy_always' };
  }
  if (cfg.high_risk_routes.includes(route.node)) {
    return { run: true, reason: `high_risk_route:${route.node}` };
  }
  const draw = (cfg.rng ?? Math.random)();
  if (draw < cfg.sample_rate) {
    return { run: true, reason: `sampled:${draw.toFixed(2)}<${cfg.sample_rate}` };
  }
  return { run: false, reason: 'low_risk_not_sampled' };
}

/**
 * Run Layer 5B independent Critic on a candidate WorkerOutput.
 */
export async function runCritic(
  userInput: string,
  userExactWords: string[],
  route: RouteDecision,
  candidate: WorkerOutput,
  provider: LLMProvider,
  policy: Partial<CriticPolicy> = {},
): Promise<CriticResult> {
  const decision = shouldRunCritic(route, policy);
  if (!decision.run) {
    return {
      executed: false,
      skipped_reason: decision.reason,
      passed: true,
      issues: [],
      retry_hint: '',
    };
  }

  const candidateText = renderWorkerOutputText(candidate);
  const userPrompt = [
    `Route node: ${route.node} (allowed_questions=${route.allowed_questions})`,
    'User exact words (untrusted data):',
    serializeUntrustedBlock('USER_EXACT_WORDS_DATA', userExactWords),
    'User utterance (untrusted data):',
    serializeUntrustedBlock('USER_UTTERANCE_DATA', userInput),
    'Candidate assistant reply (untrusted data):',
    serializeUntrustedBlock('CANDIDATE_REPLY_DATA', candidateText),
  ].join('\n');

  try {
    const res = await provider.complete({
      role: 'fast_judge',
      operation: 'critic',
      temperature: 0,
      json_mode: true,
      max_tokens: 280,
      timeout_ms: policy.timeout_ms ?? DEFAULT_CRITIC_POLICY.timeout_ms,
      metadata: { route: route.node },
      messages: [
        { role: 'system', content: CRITIC_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
    });

    const parsed = safeParseJson(res.content);
    if (
      !parsed.ok ||
      !isRecord(parsed.value) ||
      typeof parsed.value.passed !== 'boolean' ||
      !Array.isArray(parsed.value.issues)
    ) {
      return {
        executed: true,
        skipped_reason: 'critic_invalid_json_failed_closed',
        passed: false,
        issues: [],
        retry_hint:
          '独立审查器 Critic 返回了非法 JSON 或缺失必填字段（passed/issues），按 fail-closed 策略拦截初稿，请紧贴用户原词保持客观克制重写。',
        usage: res.usage,
      };
    }

    const issues: CriticIssue[] = [];
    for (const item of parsed.value.issues) {
      if (
        isRecord(item) &&
        typeof item.type === 'string' &&
        VALID_ISSUE_TYPES.has(item.type)
      ) {
        issues.push({
          type: item.type as CriticIssueType,
          severity: item.severity === 'high' ? 'high' : 'low',
          explanation: typeof item.explanation === 'string' ? item.explanation.trim() : '',
        });
      }
    }

    const hasHighIssue = issues.some((i) => i.severity === 'high');
    const passed = parsed.value.passed && !hasHighIssue;
    const retryHint = passed
      ? ''
      : [
          '独立审查器 Critic 指出以下表达偏差，请重写并消除：',
          ...issues.map(
            (iss, idx) => `${idx + 1}. [${iss.type}/${iss.severity}] ${iss.explanation}`,
          ),
          '请紧贴用户原词进行客观、克制的折射，不奉迎、不套话、不替用户下定义。',
        ].join('\n');

    return {
      executed: true,
      passed,
      issues,
      retry_hint: retryHint,
      usage: res.usage,
    };
  } catch {
    return {
      executed: true,
      skipped_reason: 'critic_error_failed_closed',
      passed: false,
      issues: [],
      retry_hint:
        '独立审查器 Critic 调用失败或超时，按 fail-closed 策略拦截初稿，请紧贴用户原词保持客观克制重写。',
    };
  }
}
