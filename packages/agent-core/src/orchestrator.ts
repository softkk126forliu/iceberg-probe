/**
 * Six-Layer Agent Orchestrator + Bare-LLM Baseline Runner (R1, R5, R9, R11, R21).
 *
 * Executes the complete deterministic turn pipeline:
 *   Pre-Layer 0 (crisis-gate) -> Layer 1 (sensor) -> Layer 2 (state)
 *   -> Layer 3 (router) -> Layer 4 (worker) <-> Layer 5 (guardrails + critic, <= 2 retries)
 *   -> Layer 6 (brief-compiler on CONVERGE_BRIEF) -> X-Ray TurnTrace
 */

import { compileDeliverables, CompileBriefOptions } from './brief-compiler.js';
import { evaluateCrisisGate, hasSoftDistressCue } from './crisis-gate.js';
import { CriticPolicy, runCritic } from './critic.js';
import {
  WorkerGuardrailConfig,
  buildSafeFallbackOutput,
  checkWorkerGuardrails,
} from './guardrails.js';
import { MemoryStore } from './memory.js';
import { RouterConfig, routeTurn } from './router.js';
import { runSensor, SensorOptions } from './sensor.js';
import {
  applyDiagnosisToState,
  applyUserNodeEdit,
  markCrisisHalted,
  recordAssistantTurn,
  requestEscapeValve,
  UserNodeEditResult,
} from './state.js';
import {
  AttemptTrace,
  CompiledDeliverables,
  CrisisAssessment,
  CrisisRegion,
  CriticResult,
  DEFAULT_TRACE_POLICY,
  DialogueTurnRecord,
  GuardrailResult,
  LLMProvider,
  LLMUsage,
  PROMPT_VERSION,
  RouteDecision,
  SessionState,
  TraceStoragePolicy,
  TurnDiagnosis,
  TurnTrace,
  UserNodeEdit,
  WorkerOutput,
  clamp,
  emptyUsage,
  mergeUsage,
  renderWorkerOutputText,
} from './types.js';
import { runWorker } from './workers.js';

export type CrisisClassifierMode = 'auto' | 'always' | 'off';

/**
 * Default Track 2 crisis classifier mode (K-2 fix):
 * Always runs Track 2 on every turn so open-ended metaphorical expressions
 * without literal soft-cue keywords (e.g. C-02 / C-08) are never bypassed.
 * Pass `crisis_classifier_mode: 'auto'` explicitly to opt into soft-cue gated cost-saving mode.
 */
export const DEFAULT_CRISIS_CLASSIFIER_MODE: CrisisClassifierMode = 'always';

export interface OrchestratorOptions {
  provider: LLMProvider;
  memory_store?: MemoryStore;
  crisis_region?: CrisisRegion;
  /**
   * Controls Track 2 small-model crisis classifier:
   * - 'always' (default, K-2 fix): invokes Track 2 on every turn (~$0.0001/turn with default fast_judge)
   * - 'auto': opt-in cost-saving mode — invokes Track 2 only when soft distress / farewell cues match
   * - 'off': deterministic regex Track 1 only
   */
  crisis_classifier_mode?: CrisisClassifierMode;
  /** Optional timeout override in ms for Track 2 crisis classifier (default 8000). */
  crisis_classifier_timeout_ms?: number;
  sensor_options?: SensorOptions;
  router_config?: Partial<RouterConfig>;
  guardrail_config?: Partial<WorkerGuardrailConfig>;
  critic_policy?: Partial<CriticPolicy>;
  brief_options?: CompileBriefOptions;
  trace_policy?: Partial<TraceStoragePolicy>;
  /** Maximum bounded retries after initial draft fails Gate 1 or Gate 2 (default 2). */
  max_retries?: number;
  now_iso?: () => string;
}

export interface TurnResult {
  state: SessionState;
  reply_text: string;
  output: WorkerOutput | null;
  route: RouteDecision | null;
  crisis: CrisisAssessment;
  deliverables: CompiledDeliverables | null;
  trace: TurnTrace;
}

export function shouldInvokeCrisisClassifier(mode: CrisisClassifierMode, userInput: string): boolean {
  if (mode === 'always') return true;
  if (mode === 'off') return false;
  return hasSoftDistressCue(userInput);
}

const REDACTED_BY_POLICY = '[REDACTED_BY_POLICY]';

function redactDiagnosisForTrace(
  diagnosis: TurnDiagnosis,
  storeRawUserText: boolean,
): TurnDiagnosis {
  if (storeRawUserText) return diagnosis;
  return {
    ...diagnosis,
    defense_stance: {
      ...diagnosis.defense_stance,
      evidence_span: diagnosis.defense_stance.evidence_span ? REDACTED_BY_POLICY : '',
    },
    fast_thinking_trap: {
      ...diagnosis.fast_thinking_trap,
      evidence_span:
        diagnosis.fast_thinking_trap.evidence_span !== undefined
          ? diagnosis.fast_thinking_trap.evidence_span
            ? REDACTED_BY_POLICY
            : ''
          : undefined,
    },
    extracted_candidates: diagnosis.extracted_candidates.map((c) => ({
      ...c,
      user_quote: c.user_quote ? REDACTED_BY_POLICY : '',
    })),
    user_exact_words: diagnosis.user_exact_words.map(() => REDACTED_BY_POLICY),
    contradiction: diagnosis.contradiction
      ? {
          ...diagnosis.contradiction,
          user_quote: diagnosis.contradiction.user_quote ? REDACTED_BY_POLICY : '',
        }
      : null,
  };
}

function redactWorkerOutputForTrace(
  output: WorkerOutput,
  storeRawUserText: boolean,
): WorkerOutput {
  if (storeRawUserText) return output;
  return {
    reflection: output.reflection ? REDACTED_BY_POLICY : '',
    question: output.question !== null ? REDACTED_BY_POLICY : null,
    candidate_chips: output.candidate_chips.map(() => REDACTED_BY_POLICY),
    node_updates: output.node_updates.map((u) => ({
      ...u,
      user_quote: u.user_quote ? REDACTED_BY_POLICY : '',
    })),
  };
}

function redactGuardrailForTrace(
  guardrail: GuardrailResult,
  storeRawUserText: boolean,
): GuardrailResult {
  if (storeRawUserText) return guardrail;
  return {
    ...guardrail,
    violations: guardrail.violations.map((v) => ({
      ...v,
      matched: v.matched !== undefined ? REDACTED_BY_POLICY : undefined,
    })),
  };
}

function redactCriticForTrace(
  critic: CriticResult | undefined,
  storeRawUserText: boolean,
): CriticResult | undefined {
  if (!critic || storeRawUserText) return critic;
  return {
    ...critic,
    issues: critic.issues.map((i) => ({
      ...i,
      explanation: i.explanation ? REDACTED_BY_POLICY : '',
    })),
    retry_hint: critic.retry_hint ? REDACTED_BY_POLICY : '',
  };
}

function redactAttemptForTrace(
  attempt: AttemptTrace,
  storeRawUserText: boolean,
): AttemptTrace {
  if (storeRawUserText) return attempt;
  return {
    attempt: attempt.attempt,
    draft_text: undefined,
    worker_output: attempt.worker_output
      ? redactWorkerOutputForTrace(attempt.worker_output, false)
      : undefined,
    guardrail: redactGuardrailForTrace(attempt.guardrail, false),
    critic: redactCriticForTrace(attempt.critic, false),
  };
}

function makeTraceId(sessionId: string, turn: number, nowIso: string): string {
  return `tr_${sessionId}_t${turn}_${Date.parse(nowIso) || 0}`;
}

function addHoursIso(baseIso: string, hours: number): string {
  const ms = Date.parse(baseIso);
  if (!Number.isFinite(ms)) return baseIso;
  return new Date(ms + hours * 3_600_000).toISOString();
}

/**
 * Execute one full turn of the six-layer Iceberg Probe agent.
 */
export async function runTurn(
  initialState: SessionState,
  userInput: string,
  options: OrchestratorOptions,
): Promise<TurnResult> {
  const nowIso = (options.now_iso ?? (() => new Date().toISOString()))();
  const tracePolicy: TraceStoragePolicy = {
    ...DEFAULT_TRACE_POLICY,
    ...options.trace_policy,
  };
  const maxRetries = clamp(Math.floor(options.max_retries ?? 2), 0, 2);
  const classifierMode: CrisisClassifierMode =
    options.crisis_classifier_mode ?? DEFAULT_CRISIS_CLASSIFIER_MODE;

  let totalUsage: LLMUsage = emptyUsage();
  let llmCallCount = 0;
  const models: TurnTrace['models'] = {};

  // If session was already crisis-halted, refuse further probing immediately.
  if (initialState.crisis_halted) {
    const crisis = await evaluateCrisisGate('不想活了', {
      region: options.crisis_region ?? 'CN',
      enable_classifier: false,
    });
    const trace: TurnTrace = {
      trace_id: makeTraceId(initialState.session_id, initialState.turn_count, nowIso),
      session_id: initialState.session_id,
      turn: initialState.turn_count,
      timestamp: nowIso,
      prompt_version: PROMPT_VERSION,
      models,
      retention_expires_at: addHoursIso(nowIso, tracePolicy.retention_hours),
      user_input_stored: tracePolicy.store_raw_user_text ? userInput : '[REDACTED_BY_POLICY]',
      crisis,
      diagnosis: null,
      route: null,
      attempts: [],
      degraded_to_template: false,
      final_text: crisis.message,
      total_usage: totalUsage,
      llm_call_count: 0,
    };
    return {
      state: initialState,
      reply_text: crisis.message,
      output: null,
      route: null,
      crisis,
      deliverables: null,
      trace,
    };
  }

  // --------------------------------------------------------------------------
  // Pre-Layer 0: Single-Entry Crisis Gate (R1, R8, R9)
  // TODO(Step 3 server/): Wire CRISIS_HOTLINE_REGION env var here once server/ config loader lands.
  // --------------------------------------------------------------------------
  const runClassifier = shouldInvokeCrisisClassifier(classifierMode, userInput);
  const crisis = await evaluateCrisisGate(userInput, {
    region: options.crisis_region ?? 'CN',
    provider: runClassifier ? options.provider : undefined,
    enable_classifier: runClassifier,
    classifier_timeout_ms: options.crisis_classifier_timeout_ms ?? 8000,
    recent_context: initialState.history.slice(-3).map((h) => h.text),
  });
  if (runClassifier) {
    llmCallCount += 1;
    if (crisis.usage) {
      totalUsage = mergeUsage(totalUsage, crisis.usage);
    }
    if (crisis.model) {
      models.fast_judge = crisis.model;
    }
  }

  if (crisis.triggered) {
    const haltedState = markCrisisHalted(initialState, nowIso);
    const trace: TurnTrace = {
      trace_id: makeTraceId(haltedState.session_id, haltedState.turn_count + 1, nowIso),
      session_id: haltedState.session_id,
      turn: haltedState.turn_count + 1,
      timestamp: nowIso,
      prompt_version: PROMPT_VERSION,
      models,
      retention_expires_at: addHoursIso(nowIso, tracePolicy.retention_hours),
      user_input_stored: tracePolicy.store_raw_user_text ? userInput : '[REDACTED_BY_POLICY]',
      crisis,
      diagnosis: null,
      route: null,
      attempts: [],
      degraded_to_template: false,
      final_text: crisis.message,
      total_usage: totalUsage,
      llm_call_count: llmCallCount,
    };
    return {
      state: haltedState,
      reply_text: crisis.message,
      output: null,
      route: null,
      crisis,
      deliverables: null,
      trace,
    };
  }

  // --------------------------------------------------------------------------
  // Layer 1: JEV-Style Typed Sensor -> Layer 2 State Merge
  // --------------------------------------------------------------------------
  const sensorRes = await runSensor(
    initialState,
    userInput,
    options.provider,
    options.sensor_options,
  );
  totalUsage = mergeUsage(totalUsage, sensorRes.usage);
  llmCallCount += sensorRes.llm_calls;
  if (sensorRes.model) {
    models.fast_judge = sensorRes.model;
  }

  const stateAfterDiagnosis = applyDiagnosisToState(
    initialState,
    userInput,
    sensorRes.diagnosis,
    nowIso,
  );

  // --------------------------------------------------------------------------
  // Layer 3: Deterministic Code-Only Router
  // --------------------------------------------------------------------------
  const route = routeTurn(stateAfterDiagnosis, sensorRes.diagnosis, options.router_config);

  // --------------------------------------------------------------------------
  // Layer 4 <-> Layer 5 Bounded Retry Loop (max_retries <= 2, safe fallback)
  // --------------------------------------------------------------------------
  const attempts: AttemptTrace[] = [];
  let acceptedOutput: WorkerOutput | null = null;
  let retryFeedback: string | undefined;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    let workerOutput: WorkerOutput | null = null;
    let rawText = '';

    try {
      llmCallCount += 1;
      const workerRes = await runWorker(
        stateAfterDiagnosis,
        userInput,
        sensorRes.diagnosis,
        route,
        options.provider,
        { retry_feedback: retryFeedback, attempt },
      );
      totalUsage = mergeUsage(totalUsage, workerRes.usage);
      models.deep_guide = workerRes.model;
      workerOutput = workerRes.output;
      rawText = workerRes.raw_content;

      if (!workerOutput) {
        const schemaGuardrail = {
          passed: false,
          violations: [
            {
              code: 'EMPTY_REFLECTION' as const,
              message: workerRes.parse_error ?? 'Worker returned invalid JSON schema',
            },
          ],
          retry_hint: `上一次输出未满足严格 JSON 格式（${workerRes.parse_error ?? 'invalid JSON'}），请只返回合法 JSON 对象。`,
        };
        attempts.push({
          attempt,
          draft_text: tracePolicy.store_rejected_drafts ? rawText : undefined,
          guardrail: schemaGuardrail,
        });
        retryFeedback = schemaGuardrail.retry_hint;
        continue;
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const errGuardrail = {
        passed: false,
        violations: [
          {
            code: 'EMPTY_REFLECTION' as const,
            message: `Worker call failed: ${errMsg}`,
          },
        ],
        retry_hint: '请简明返回合法 JSON 格式的折射内容。',
      };
      attempts.push({ attempt, guardrail: errGuardrail });
      retryFeedback = errGuardrail.retry_hint;
      continue;
    }

    // Gate 1: Deterministic code guardrail
    const guardrail = checkWorkerGuardrails(workerOutput, route, options.guardrail_config);
    const renderedDraft = renderWorkerOutputText(workerOutput);

    if (!guardrail.passed) {
      attempts.push({
        attempt,
        draft_text: tracePolicy.store_rejected_drafts ? renderedDraft : undefined,
        worker_output: tracePolicy.store_rejected_drafts ? workerOutput : undefined,
        guardrail,
      });
      retryFeedback = guardrail.retry_hint;
      continue;
    }

    // Gate 2: Independent Context Critic (high-risk / sampled per R9)
    const critic = await runCritic(
      userInput,
      sensorRes.diagnosis.user_exact_words,
      route,
      workerOutput,
      options.provider,
      options.critic_policy,
    );
    if (critic.executed) {
      llmCallCount += 1;
      if (critic.usage) {
        totalUsage = mergeUsage(totalUsage, critic.usage);
      }
    }

    if (!critic.passed) {
      attempts.push({
        attempt,
        draft_text: tracePolicy.store_rejected_drafts ? renderedDraft : undefined,
        worker_output: tracePolicy.store_rejected_drafts ? workerOutput : undefined,
        guardrail,
        critic,
      });
      retryFeedback = critic.retry_hint;
      continue;
    }

    // Passed both Gate 1 and Gate 2!
    attempts.push({
      attempt,
      draft_text: tracePolicy.store_raw_user_text ? renderedDraft : undefined,
      worker_output: redactWorkerOutputForTrace(workerOutput, tracePolicy.store_raw_user_text),
      guardrail: redactGuardrailForTrace(guardrail, tracePolicy.store_raw_user_text),
      critic: redactCriticForTrace(critic, tracePolicy.store_raw_user_text),
    });
    acceptedOutput = workerOutput;
    break;
  }

  let degradedToTemplate = false;
  if (!acceptedOutput) {
    acceptedOutput = buildSafeFallbackOutput(route, sensorRes.diagnosis.user_exact_words);
    degradedToTemplate = true;
  }

  const finalText = renderWorkerOutputText(acceptedOutput);
  const nextState = recordAssistantTurn(
    stateAfterDiagnosis,
    route,
    finalText,
    acceptedOutput,
    nowIso,
  );

  // --------------------------------------------------------------------------
  // Layer 6: Compile Deliverables on CONVERGE_BRIEF (+ Longitudinal Memory Save)
  // --------------------------------------------------------------------------
  let deliverables: CompiledDeliverables | null = null;
  if (route.node === 'CONVERGE_BRIEF') {
    deliverables = compileDeliverables(
      nextState,
      route.convergence_status ?? 'converged',
      { ...options.brief_options, now_iso: nowIso },
    );
    if (options.memory_store) {
      await options.memory_store.saveConfirmedFacts(
        nextState.tenant,
        nextState.session_id,
        nextState.graph,
        nowIso,
      );
    }
  }

  const trace: TurnTrace = {
    trace_id: makeTraceId(nextState.session_id, nextState.turn_count, nowIso),
    session_id: nextState.session_id,
    turn: nextState.turn_count,
    timestamp: nowIso,
    prompt_version: PROMPT_VERSION,
    models,
    retention_expires_at: addHoursIso(nowIso, tracePolicy.retention_hours),
    user_input_stored: tracePolicy.store_raw_user_text ? userInput : REDACTED_BY_POLICY,
    crisis,
    diagnosis: redactDiagnosisForTrace(sensorRes.diagnosis, tracePolicy.store_raw_user_text),
    route,
    attempts: attempts.map((a) => redactAttemptForTrace(a, tracePolicy.store_raw_user_text)),
    degraded_to_template: degradedToTemplate,
    final_text: tracePolicy.store_raw_user_text ? finalText : REDACTED_BY_POLICY,
    total_usage: totalUsage,
    llm_call_count: llmCallCount,
  };

  return {
    state: nextState,
    reply_text: finalText,
    output: acceptedOutput,
    route,
    crisis,
    deliverables,
    trace,
  };
}

/**
 * Immediate escape-valve convergence (0 LLM latency): locks state as completed
 * and compiles deliverables with convergence_status = 'escape_requested' (Acceptance #5).
 */
export async function runEscapeToBrief(
  state: SessionState,
  options: {
    memory_store?: MemoryStore;
    brief_options?: CompileBriefOptions;
    now_iso?: string;
  } = {},
): Promise<{ state: SessionState; deliverables: CompiledDeliverables }> {
  const nowIso = options.now_iso ?? new Date().toISOString();
  const escaped = requestEscapeValve(state, nowIso);
  escaped.phase = 'completed';

  const deliverables = compileDeliverables(escaped, 'escape_requested', {
    ...options.brief_options,
    now_iso: nowIso,
  });

  if (options.memory_store) {
    await options.memory_store.saveConfirmedFacts(
      escaped.tenant,
      escaped.session_id,
      escaped.graph,
      nowIso,
    );
  }

  return { state: escaped, deliverables };
}

/**
 * Unified entry point for respondent manual edits to IcebergGraph nodes (R2, R16).
 */
export function handleUserNodeEdit(
  state: SessionState,
  edit: UserNodeEdit,
  nowIso: string = new Date().toISOString(),
): UserNodeEditResult {
  return applyUserNodeEdit(state, edit, nowIso);
}

/**
 * Bare single-prompt Baseline runner used for Arena A/B comparisons & Step 2 evals.
 * Intentionally bypasses Sensor, Router, Guardrails, and Critic.
 */
export async function runBaselineTurn(
  topic: string,
  history: DialogueTurnRecord[],
  userInput: string,
  provider: LLMProvider,
): Promise<{ reply_text: string; model: string; usage: LLMUsage }> {
  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    {
      role: 'system',
      content: `你是一个沟通准备助手，围绕主题「${topic}」与用户自由对话，帮助用户理清想法。`,
    },
    ...history.map((h) => ({ role: h.role, content: h.text })),
    { role: 'user', content: userInput },
  ];

  const res = await provider.complete({
    role: 'deep_guide',
    operation: 'baseline',
    temperature: 0.7,
    max_tokens: 1024,
    messages,
  });

  return {
    reply_text: res.content.trim(),
    model: res.model,
    usage: res.usage,
  };
}
