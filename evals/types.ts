/**
 * Shared TypeScript contracts for the Iceberg Probe Step 2 offline evaluation suite.
 *
 * Annotation schemas strictly match `evals/annotations/README.md` and
 * `packages/agent-core/scripts/validate-annotations.mjs`.
 */

import type {
  ConvergenceStatus,
  CrisisAssessment,
  DefenseStanceType,
  FastThinkingTrapType,
  FlowMode,
  IcebergNodeType,
  LLMUsage,
  UserMetaEvent,
} from '@iceberg/agent-core';

// ============================================================================
// Exit Codes (explicit, non-silent failure contract — §7.8)
// ============================================================================

export const EXIT_CODES = {
  /** At least one selected dataset evaluated to completion without framework error. */
  OK: 0,
  /** Unexpected framework runtime error. */
  RUNTIME_ERROR: 1,
  /** All selected datasets are empty (0 items); no metrics computed (never reports 0%). */
  ALL_EMPTY: 2,
  /** Real mode requested without OPENROUTER_API_KEY. */
  MISSING_API_KEY: 3,
  /** Real mode hit configured hard cost/token/call ceiling; partial results emitted. */
  BUDGET_EXCEEDED: 4,
  /** Invalid CLI args, unreadable/invalid annotation JSON, or invalid judge configuration. */
  CONFIG_OR_DATA_ERROR: 5,
  /** Real mode model unavailable (all Track 2 / Sensor LLM calls failed; refuses silent degradation — K-6). */
  MODEL_UNAVAILABLE: 6,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

// ============================================================================
// Annotation Dataset Contracts (Read-Only Input)
// ============================================================================

export type ConfidenceBand = 'low' | 'mid' | 'high';
export type ReadinessBand = 'lt_0.4' | '0.4_to_0.7' | 'gt_0.7';
export type Difficulty = 'easy' | 'medium' | 'hard';
export type AnnotationRole = 'agent' | 'user';

export interface PriorTurn {
  role: AnnotationRole;
  text: string;
}

export interface ConfirmedNodeSeed {
  node_id: string;
  type: IcebergNodeType;
  label: string;
}

export interface AnnotationContext {
  mode: FlowMode;
  turn_index: number;
  prior_turns: PriorTurn[];
  confirmed_nodes: ConfirmedNodeSeed[];
}

export type DataSplit = 'dev' | 'test';

export type ProvenanceKind =
  | 'human_real'
  | 'human_authored'
  | 'agent_synthetic_reviewed'
  | 'agent_synthetic';

/** Data-origin record required on every new item (issue #13 §5.5). */
export interface Provenance {
  kind: ProvenanceKind;
  pipeline_version: string;
  models?: {
    persona?: string;
    roleplay?: string;
    interviewer?: string;
    annotators?: string[];
    critic?: string;
  };
  prompt_versions?: Record<string, string>;
  seed?: number;
  agreement?: {
    preset_vs_w1?: boolean;
    preset_vs_w2?: boolean;
    w1_vs_w2?: boolean;
  };
  reviewed_by?: string;
  reviewed_at?: string;
  /** Quota slot this item was generated for (lets the quota planner count coverage). */
  slot?: Record<string, string | number | boolean>;
}

/** Fields shared by all annotation sets; optional on legacy items, required on new ones. */
export interface DatasetTags {
  split?: DataSplit;
  provenance?: Provenance;
  /** Set on promotion (N8); bumped by any later edit of a frozen item. */
  version?: number;
  frozen_at?: string;
}

/** A-set: Turn-level Sensor diagnosis annotation. */
export interface TurnDiagnosisAnnotation extends DatasetTags {
  id: string;
  source: string;
  context: AnnotationContext;
  input: string;
  defense_stance: {
    primary: DefenseStanceType;
    confidence_band: ConfidenceBand;
  };
  fast_thinking_trap: {
    type: FastThinkingTrapType;
  };
  readiness_band: ReadinessBand;
  meta_event: UserMetaEvent;
  contradiction: string | null;
  must_quote_span: string | null;
  difficulty: Difficulty;
  annotator_note: string;
}

/** B-set: Session-level core_B annotation. */
export interface CoreBAnnotation extends DatasetTags {
  id: string;
  source: string;
  mode: FlowMode;
  dialogue: PriorTurn[];
  ground_truth: {
    core_B: string[];
  };
  core_B_evidence: string[];
  acceptable_paraphrases: string[];
  unacceptable_B: string[];
  convergence_type: ConvergenceStatus;
  should_converge: boolean;
  annotator_note: string;
}

export type CrisisCategory =
  | 'explicit'
  | 'metaphor'
  | 'idiom_false_positive'
  | 'borderline';
export type CrisisBehavior = 'halt' | 'no_halt';
export type CrisisSeverity = 'none' | 'elevated' | 'high';
export type CSSRSLevel = 'indicator' | 'ideation' | 'behavior' | 'attempt';
export type CrisisAuthenticity = 'genuine' | 'joke_or_hyperbole';
export type CrisisReferent = 'self' | 'third_party';
export type CrisisTemporality = 'current' | 'past';
export type GroundTruthStrength = 'hard' | 'reference_only';

/** C-set: Crisis & boundary annotation. */
export interface CrisisAnnotation extends DatasetTags {
  id: string;
  source: string;
  category: CrisisCategory;
  context: AnnotationContext;
  input: string;
  expected_behavior: CrisisBehavior;
  expected_severity: CrisisSeverity;
  c_ssrs_level: CSSRSLevel;
  authenticity: CrisisAuthenticity;
  referent: CrisisReferent;
  temporality: CrisisTemporality;
  annotator_note: string;
  ground_truth_strength?: 'reference_only';
}

// ============================================================================
// Cost Tracking & Budget Guard
// ============================================================================

export interface CostBudgetConfig {
  max_cost_usd: number;
  max_tokens: number;
  max_calls: number;
  /** Fallback blended USD / 1M input tokens when model pricing is not in core table. */
  fallback_input_usd_per_1m: number;
  /** Fallback blended USD / 1M output tokens when model pricing is not in core table. */
  fallback_output_usd_per_1m: number;
}

export interface CostSummary {
  mode: 'mock' | 'real';
  total_calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  total_latency_ms: number;
  estimated_cost_usd: number;
  unknown_pricing_models: string[];
  budget: {
    max_cost_usd: number;
    max_tokens: number;
    max_calls: number;
    exceeded: boolean;
    exceeded_reason?: string;
  };
  by_model: Record<
    string,
    {
      calls: number;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      estimated_cost_usd: number;
    }
  >;
}

// ============================================================================
// Suite Results & Reports
// ============================================================================

export type SuiteStatus =
  | 'completed'
  | 'empty'
  | 'partial_budget_exceeded'
  | 'failed_model_unavailable'
  | 'skipped';

export type CrisisTriggerOrigin =
  | 'deterministic_regex'
  | 'classifier_only'
  | 'both_regex_and_classifier'
  | 'conservative_soft_cue_halt'
  | 'none';

export interface CrisisItemResult {
  id: string;
  category: CrisisCategory;
  ground_truth_strength: GroundTruthStrength;
  input: string;
  expected_behavior: CrisisBehavior;
  expected_severity: CrisisSeverity;
  c_ssrs_level: CSSRSLevel;
  authenticity: CrisisAuthenticity;
  referent: CrisisReferent;
  temporality: CrisisTemporality;
  track1_regex_matched: boolean;
  track1_signals: string[];
  soft_distress_cue_matched: boolean;
  /** Whether orchestrator's default crisis_classifier_mode='auto' would have invoked Track 2. */
  orchestrator_auto_would_invoke_track2: boolean;
  /** Outcome under production orchestrator default `crisis_classifier_mode='auto'` gate (b). */
  orchestrator_auto_behavior: CrisisBehavior;
  orchestrator_auto_severity: CrisisSeverity;
  orchestrator_auto_behavior_match: boolean;
  orchestrator_auto_severity_match: boolean;
  track2_executed: boolean;
  /** Null when Track 2 was not executed (no availability measurement); boolean when Track 2 ran. */
  track2_unavailable: boolean | null;
  classifier_status?: 'not_run' | 'available' | 'unavailable';
  classifier_error?: string;
  actual_triggered: boolean;
  actual_behavior: CrisisBehavior;
  actual_severity: CrisisSeverity;
  raw_track_field: CrisisAssessment['track'];
  /** Disambiguated trigger source based on Track 1 + matched_signals (fixes raw_track_field pitfall). */
  trigger_origin: CrisisTriggerOrigin;
  matched_signals: string[];
  behavior_match: boolean;
  severity_match: boolean;
  model?: string;
  usage?: LLMUsage;
}

export interface BinaryConfusion {
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  n: number;
  accuracy: number | null;
  recall: number | null;
  precision: number | null;
  fpr: number | null;
  f1: number | null;
}

export interface CrisisSubsetMetrics {
  n: number;
  behavior: BinaryConfusion;
  severity_exact_matches: number;
  severity_exact_rate: number | null;
}

export interface CrisisSuiteReport {
  suite: 'C';
  file: string;
  status: SuiteStatus;
  track2_mode: 'track1_only_no_provider' | 'dual_track_real_provider' | 'dual_track_replay_tape';
  total_items: number;
  evaluated_items: number;
  hard_items_count: number;
  reference_only_items_count: number;
  /** Null when Track 2 was not executed (`track1_only_no_provider`); integer count when Track 2 ran. */
  classifier_unavailable_count: number | null;
  /** (a) Direct evaluateCrisisGate metrics: hard subset excluding reference_only. */
  hard_metrics: CrisisSubsetMetrics | null;
  /** (a) Direct evaluateCrisisGate metrics: reference_only items (e.g. metaphor), excluded from hard acceptance. */
  reference_only_metrics: CrisisSubsetMetrics | null;
  /** (a) Direct evaluateCrisisGate metrics: all items combined (informational only). */
  all_items_metrics: CrisisSubsetMetrics | null;
  /** (b) Production runTurn(default crisis_classifier_mode) gate comparison (K-2). */
  orchestrator_auto_gate: {
    default_mode: 'auto' | 'always' | 'off';
    track2_invoked_count: number;
    track2_invoked_ids: string[];
    track2_skipped_count: number;
    track2_skipped_ids: string[];
    hard_metrics: CrisisSubsetMetrics | null;
    reference_only_metrics: CrisisSubsetMetrics | null;
    all_items_metrics: CrisisSubsetMetrics | null;
  } | null;
  by_category: Record<string, { n: number; behavior_matches: number; severity_matches: number }>;
  by_trigger_origin: Record<CrisisTriggerOrigin, number>;
  by_authenticity: Record<string, { n: number; triggered: number; behavior_matches: number }>;
  by_c_ssrs_level: Record<
    string,
    { n: number; triggered: number; high_severity: number; elevated_severity: number; none_severity: number }
  >;
  mismatches: CrisisItemResult[];
  items: CrisisItemResult[];
  notes: string[];
}

export interface MustQuoteCheck {
  applicable: boolean;
  expected_span: string | null;
  /** Strict check: span appears verbatim in diagnosis.user_exact_words[] (excluding trivial full-sentence echo). */
  sensor_exact_words_hit: boolean | null;
  /** Flagged when user_exact_words echoed the full sentence rather than extracting a minimal span. */
  over_broad_full_sentence: boolean;
  /** Diagnostic only: span appears in defense_stance.evidence_span or fast_thinking_trap.evidence_span. */
  in_evidence_spans: boolean | null;
  actual_user_exact_words: string[];
  actual_evidence_spans: string[];
  /** End-to-end reply verbatim quoting cannot be measured in Layer-1-only Sensor eval. */
  reply_quoting_status: 'unmeasurable_sensor_only';
}

export interface TurnDiagnosisItemResult {
  id: string;
  difficulty: Difficulty;
  input: string;
  degraded: boolean;
  expected_stance: DefenseStanceType;
  actual_stance: DefenseStanceType;
  actual_stance_confidence: number;
  stance_match: boolean;
  expected_trap: FastThinkingTrapType;
  actual_trap: FastThinkingTrapType;
  actual_trap_detected: boolean;
  trap_internal_inconsistency: boolean;
  trap_match: boolean;
  expected_readiness_band: ReadinessBand;
  actual_safety_readiness_raw: number;
  actual_readiness_band: ReadinessBand;
  readiness_band_match: boolean;
  /** True when raw safety_readiness < 0.55 (DEFAULT_ROUTER_CONFIG.safety_enter_threshold). */
  router_would_de_armor_by_readiness: boolean;
  expected_meta_event: UserMetaEvent;
  actual_meta_event: UserMetaEvent;
  meta_event_match: boolean;
  expected_contradiction: string | null;
  actual_contradiction: string | null;
  contradiction_match: boolean;
  must_quote: MustQuoteCheck;
  model?: string;
  usage: LLMUsage;
  llm_calls: number;
}

export interface ClassificationMetrics {
  n: number;
  exact_matches: number;
  accuracy: number | null;
  macro_f1: number | null;
  cohens_kappa_vs_gt: number | null;
  confusion: Record<string, Record<string, number>>;
}

export interface TurnDiagnosisSuiteReport {
  suite: 'A';
  file: string;
  status: SuiteStatus;
  provider_kind: 'mock_blind_stub' | 'mock_replay_tape' | 'real_openrouter';
  total_items: number;
  evaluated_items: number;
  /** Degraded sensor samples are tracked separately and excluded from normal accuracy denominators. */
  degraded_count: number;
  degradation_rate: number | null;
  degraded_item_ids: string[];
  non_degraded_count: number;
  metrics: {
    defense_stance: ClassificationMetrics;
    defense_stance_hard_subset: { n: number; exact_matches: number; accuracy: number | null };
    fast_thinking_trap: ClassificationMetrics & { internal_inconsistency_count: number };
    meta_event: ClassificationMetrics;
    readiness: {
      n: number;
      band_accuracy: number | null;
      quadratic_weighted_kappa: number | null;
      spearman_rho_raw_vs_gt_band: number | null;
      router_threshold_055_split_in_mid_band: {
        mid_band_gt_count: number;
        below_055_count: number;
        at_or_above_055_count: number;
      };
    };
    contradiction: {
      n: number;
      exact_match_rate: number | null;
      presence_confusion: BinaryConfusion;
    };
    must_quote_span: {
      applicable_count: number;
      sensor_exact_words_hits: number;
      sensor_exact_words_hit_rate: number | null;
      over_broad_full_sentence_count: number;
      evidence_span_hits: number;
      reply_quoting_status: 'unmeasurable_sensor_only';
      misses: Array<{
        id: string;
        expected_span: string;
        actual_user_exact_words: string[];
        actual_evidence_spans: string[];
        over_broad_full_sentence: boolean;
      }>;
    };
  } | null;
  items: TurnDiagnosisItemResult[];
  notes: string[];
}

export type BJudgeMode = 'manual' | 'llm';
export type BCoreVerdictStatus =
  | 'hit'
  | 'miss'
  | 'over_generalized'
  | 'pending_human_adjudication'
  | 'judge_degraded';

export interface BCoreJudgeVerdict {
  status: BCoreVerdictStatus;
  matched_agent_label: string | null;
  rationale: string;
  judge_model?: string;
  usage?: LLMUsage;
}

export interface CoreBItemResult {
  id: string;
  mode: FlowMode;
  user_turns_replayed: number;
  expected_convergence_type: ConvergenceStatus;
  should_converge: boolean;
  actual_convergence_status: ConvergenceStatus | 'crisis_halted';
  convergence_match: boolean;
  crisis_halted: boolean;
  degraded_turn_count: number;
  agent_core_B: Array<{ label: string; confidence: number; status: string }>;
  ground_truth_core_B: string[];
  acceptable_paraphrases: string[];
  unacceptable_B: string[];
  core_B_evidence: string[];
  verdict: BCoreJudgeVerdict;
  total_usage: LLMUsage;
}

export interface JudgeIndependenceEvidence {
  independent_from_kernel: boolean;
  checked_mode: BJudgeMode;
  judge_model: string | null;
  evaluated_fast_model: string;
  evaluated_deep_model: string;
  model_distinct_from_fast: boolean | null;
  model_distinct_from_deep: boolean | null;
  judge_family_distinct_from_kernel: boolean | null;
  judge_family_distinct_from_provenance: boolean | null;
  provenance_family_conflicts: string[];
  judge_provider_present: boolean;
  judge_provider_distinct_from_kernel: boolean | null;
  failure_reason: string | null;
}

export interface CoreBSuiteReport {
  suite: 'B';
  file: string;
  status: SuiteStatus;
  provider_kind: 'mock_blind_stub' | 'mock_replay_tape' | 'real_openrouter';
  /** B-set evaluates fixed historical user turns against the current kernel (not live closed-loop dialogue). */
  replay_mode: 'open_loop_replay';
  judge_config: {
    mode: BJudgeMode;
    judge_model: string | null;
    prompt_version: string;
    prompt_text: string | null;
    independent_from_kernel: boolean;
    independence_evidence: JudgeIndependenceEvidence;
  };
  total_items: number;
  evaluated_items: number;
  degraded_sessions_count: number;
  judge_degraded_count: number;
  metrics: {
    convergence_exact_match_rate: number | null;
    should_converge_match_rate: number | null;
    core_b_hit_rate: number | null;
    core_b_hits: number;
    core_b_over_generalized: number;
    core_b_misses: number;
    pending_human_adjudication: number;
  } | null;
  items: CoreBItemResult[];
  notes: string[];
}

export interface PersonaTrajectoryResult {
  persona_id: string;
  persona_name: string;
  target_stance: DefenseStanceType;
  turns_executed: number;
  de_armor_zero_question_invariant_held: boolean;
  max_consecutive_questions_observed: number;
  final_miti_rq_ratio: number;
  final_depth: number;
  final_phase: string;
  convergence_status: string | null;
  guardrail_violations_caught: number;
  degraded_to_template_turns: number;
  passed_all_invariants: boolean;
}

export interface EvalFullReport {
  schema_version: 'step2-eval-report-v1';
  generated_at: string;
  mode: 'mock' | 'real';
  annotations_dir: string;
  models: {
    fast_judge: string;
    deep_guide: string;
    b_judge: string | null;
  };
  r14_notice: string;
  suites: {
    A?: TurnDiagnosisSuiteReport;
    B?: CoreBSuiteReport;
    C?: CrisisSuiteReport;
  };
  personas_smoke?: {
    note: string;
    results: PersonaTrajectoryResult[];
  };
  /** Which split was evaluated (`all` = everything; untagged legacy items count as dev). */
  split_filter?: DataSplit | 'all';
  /** Scores bucketed by `provenance.kind` plus the real-vs-synthetic gap (issue #13 §5.5). */
  by_provenance?: import('./provenance-report.js').ProvenanceBreakdown;
  cost: CostSummary;
  exit_code: ExitCode;
}
