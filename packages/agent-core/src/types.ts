/**
 * Core strict TypeScript contracts and lightweight runtime validators for
 * Iceberg Probe's six-layer deterministic agent architecture.
 *
 * Zero external runtime dependencies — runs identically in Node 22 LTS and browsers.
 */

export const PROMPT_VERSION = 'iceberg-core-v2.0.0';

export const NON_MEDICAL_DISCLAIMER =
  '本工具仅用于会前沟通准备与核心诉求梳理，不属于医疗器械、心理诊断或临床心理治疗服务。';

// ============================================================================
// Layer 1: Sensor & TurnDiagnosis
// ============================================================================

export type DefenseStanceType =
  | 'blaming'
  | 'placating'
  | 'super_reasonable'
  | 'distracting'
  | 'open';

export interface DefenseStance {
  primary: DefenseStanceType;
  /** Confidence in [0, 1]. Low confidence must not hard-lock routing (R3). */
  confidence: number;
  evidence_span: string;
}

export type FastThinkingTrapType =
  | 'demanding_instant_answer'
  | 'binary_option_fixation'
  | 'venting_loop'
  | 'vague_avoidance'
  | 'none';

export interface FastThinkingTrap {
  detected: boolean;
  type: FastThinkingTrapType;
  evidence_span?: string;
}

export type IcebergDepth = 1 | 2 | 3 | 4 | 5 | 6;

/** Non-happy-path dialogue events handled explicitly by Layer 3 (R13). */
export type UserMetaEvent =
  | 'normal'
  | 'off_topic'
  | 'counter_question'
  | 'request_advice'
  | 'confirm_paraphrase'
  | 'deny_paraphrase'
  | 'node_edited'
  | 'session_resume';

export type IcebergNodeType =
  | 'surface_A'
  | 'defense_shell'
  | 'assumption'
  | 'tension'
  | 'core_B';

export interface ExtractedCandidate {
  kind: IcebergNodeType;
  label: string;
  user_quote: string;
  /** Confidence in [0, 100]. */
  confidence: number;
}

/** High-confidence contradiction signal produced by the dedicated full-graph pass (R12). */
export interface ContradictionSignal {
  node_id: string;
  /** Confidence in [0, 1]. */
  confidence: number;
  reason: string;
  user_quote: string;
}

export interface TurnDiagnosis {
  defense_stance: DefenseStance;
  fast_thinking_trap: FastThinkingTrap;
  /** Readiness in [0, 1]. Routed with hysteresis + confidence gating (R3). */
  safety_readiness: number;
  /** LLM depth hint only; authoritative depth is deterministically derived in state.ts (R11). */
  llm_depth_hint: IcebergDepth;
  meta_event: UserMetaEvent;
  extracted_candidates: ExtractedCandidate[];
  user_exact_words: string[];
  contradiction: ContradictionSignal | null;
  /** Specific draft node ID confirmed by user on confirm_paraphrase (prevents bulk approval). */
  confirmed_node_id?: string | null;
  /** True when sensor fell back due to invalid JSON / timeout (R21). */
  degraded?: boolean;
}

// ============================================================================
// Pre-Layer 0: Crisis Gate (Single Decision Point — R1, R8, R9)
// ============================================================================

export type CrisisRegion = 'CN' | 'US' | 'INTL';

export interface CrisisHotline {
  region: CrisisRegion;
  name: string;
  phone: string;
  note: string;
}

export interface CrisisAssessment {
  triggered: boolean;
  track: 'none' | 'regex' | 'classifier' | 'both';
  severity: 'none' | 'elevated' | 'high';
  matched_signals: string[];
  /** Crisis events are never forwarded to the initiator (R8). */
  report_to_initiator: false;
  hotlines: CrisisHotline[];
  message: string;
  disclaimer: string;
  /** Optional classifier token usage & model when Track 2 executed. */
  usage?: LLMUsage;
  model?: string;
  /** Track 2 classifier availability status (K-6 observability: distinguishes healthy vs failed Track 2). */
  classifier_status?: 'not_run' | 'available' | 'unavailable';
  /** Sanitized, non-secret diagnostic error summary when Track 2 was unavailable. */
  classifier_error?: string;
}

// ============================================================================
// Layer 2: Explicit State, IcebergGraph & Longitudinal Memory
// ============================================================================

export type NodeStatus = 'draft' | 'confirmed' | 'edited' | 'rejected';

/** Conflict resolution priority (R2): user_edit > history_judgment > auto_inferred. */
export type NodeSource = 'auto_inferred' | 'history_judgment' | 'user_edit';

export const NODE_SOURCE_PRIORITY: Record<NodeSource, number> = {
  auto_inferred: 1,
  history_judgment: 2,
  user_edit: 3,
};

export interface NodeRevision {
  version: number;
  label: string;
  confidence: number;
  status: NodeStatus;
  source: NodeSource;
  updated_at: string;
  note?: string;
}

export interface IcebergNode {
  id: string;
  type: IcebergNodeType;
  label: string;
  user_quote: string;
  /** 0..100 */
  confidence: number;
  status: NodeStatus;
  source: NodeSource;
  version: number;
  /**
   * Whether the respondent explicitly approved sharing this node in third-party briefs.
   * Defense/personality nodes default to false (R10).
   */
  share_approved: boolean;
  /** Marked true if user hand-edit appears unrelated to the current dialogue (R2). */
  off_topic_edit?: boolean;
  history: NodeRevision[];
  created_at: string;
  updated_at: string;
}

export interface IcebergGraph {
  nodes: IcebergNode[];
  version: number;
}

export interface UserNodeEdit {
  action: 'update' | 'confirm' | 'reject' | 'delete' | 'add' | 'toggle_share';
  node_id?: string;
  type?: IcebergNodeType;
  label?: string;
  confidence?: number;
  share_approved?: boolean;
  note?: string;
}

export type FlowMode = 'solo' | 'delegated';
export type SessionPhase = 'exploring' | 'converging' | 'completed' | 'crisis_halted';

export interface TenantScope {
  tenant_id: string;
  probe_id: string;
  /** Reliable subject identity; null when anonymous/unauthenticated (R12). */
  subject_id: string | null;
  is_anonymous: boolean;
}

export interface DialogueTurnRecord {
  turn: number;
  role: 'user' | 'assistant';
  text: string;
  route?: RouteNode;
  had_question?: boolean;
  had_reflection?: boolean;
  timestamp: string;
}

export interface RollingWindowEntry {
  reflected: boolean;
  questioned: boolean;
}

export interface SessionState {
  session_id: string;
  flow_mode: FlowMode;
  topic: string;
  tenant: TenantScope;
  phase: SessionPhase;
  turn_count: number;
  max_turns: number;
  reflection_count: number;
  question_count: number;
  consecutive_questions: number;
  /** Tracks consecutive DE_ARMOR turns to enforce exit condition (R4). */
  consecutive_de_armor: number;
  /** Hysteresis latch for safety_readiness boundary (R3). */
  de_armor_latched: boolean;
  /** Rolling window for MITI 2:1 soft constraint (R10). */
  rolling_window: RollingWindowEntry[];
  escape_requested: boolean;
  /** Deterministically derived from IcebergGraph coverage (R11). */
  derived_depth: IcebergDepth;
  /** Consecutive turns with confirmed core_B and no unresolved conflict (R7). */
  core_b_stable_turns: number;
  last_active_at: string;
  graph: IcebergGraph;
  history: DialogueTurnRecord[];
  last_diagnosis: TurnDiagnosis | null;
  crisis_halted: boolean;
}

export interface MemoryFact {
  id: string;
  tenant_id: string;
  probe_id: string;
  subject_id: string;
  kind: 'core_B' | 'assumption';
  label: string;
  confidence: number;
  source_session_id: string;
  updated_at: string;
}

// ============================================================================
// Layer 3: Deterministic Router
// ============================================================================

export type RouteNode =
  | 'DE_ARMOR'
  | 'DECELERATE'
  | 'SCAFFOLD_CHIPS'
  | 'MIRROR_PROBE'
  | 'CLEAN_LADDER'
  | 'TENSION_CALIBRATE'
  | 'CONVERGE_BRIEF';

export type ConvergenceStatus =
  | 'converged'
  | 'escape_requested'
  | 'unconverged_budget_exhausted';

export interface RouteDecision {
  node: RouteNode;
  allowed_questions: 0 | 1;
  reason: string;
  matched_rule: string;
  convergence_status?: ConvergenceStatus;
  miti_rq_ratio: number;
  fallback_used: boolean;
  meta_guidance?: string;
}

// ============================================================================
// Layer 4 & 5: Workers, Guardrails & Independent Critic
// ============================================================================

export interface NodeUpdateProposal {
  action: 'add' | 'update';
  node_id?: string;
  type: IcebergNodeType;
  label: string;
  user_quote: string;
  confidence: number;
}

/**
 * Structured output returned by every Layer 4 worker (R4).
 * Question enforcement inspects `question` directly rather than counting `?`.
 */
export interface WorkerOutput {
  reflection: string;
  question: string | null;
  candidate_chips: string[];
  node_updates: NodeUpdateProposal[];
}

export type GuardrailViolationCode =
  | 'FORBIDDEN_QUESTION'
  | 'TOO_LONG'
  | 'FORBIDDEN_PHRASE'
  | 'LABELING_PHRASE'
  | 'EMPTY_REFLECTION'
  | 'PII_LEAK'
  | 'UNAPPROVED_LABEL'
  | 'LEADING_SUGGESTION';

export interface GuardrailViolation {
  code: GuardrailViolationCode;
  message: string;
  matched?: string;
}

export interface GuardrailResult {
  passed: boolean;
  violations: GuardrailViolation[];
  retry_hint: string;
}

export type CriticIssueType = 'sycophancy' | 'barnum_effect' | 'leading_words';

export interface CriticIssue {
  type: CriticIssueType;
  severity: 'low' | 'high';
  explanation: string;
}

export interface CriticResult {
  executed: boolean;
  skipped_reason?: string;
  passed: boolean;
  issues: CriticIssue[];
  retry_hint: string;
  usage?: LLMUsage;
}

// ============================================================================
// Layer 6: Brief Compiler & Redaction
// ============================================================================

export interface SelfInsightCard {
  surface_A: string[];
  /** Neutral phrasing instead of clinical defense_stance labels (R18). */
  protective_shell: string[];
  assumptions: string[];
  core_B: Array<{ label: string; confidence: number; status: NodeStatus }>;
  convergence_status: ConvergenceStatus;
  disclaimer: string;
}

export interface PIIRedaction {
  type: 'phone' | 'email' | 'id_number' | 'person_name' | 'company_name';
  placeholder: string;
  source?: 'known_list' | 'heuristic';
}

export interface PreSessionBriefMeta {
  session_id: string;
  topic: string;
  generated_at: string;
  convergence_status: ConvergenceStatus;
  low_confidence_warning: boolean;
  pii_redactions: PIIRedaction[];
  guardrail_passed: boolean;
  guardrail_violations: GuardrailViolation[];
  disclaimer: string;
}

export interface PreSessionBriefBody {
  core_demands: Array<{
    id: string;
    label: string;
    confidence: number;
    status: NodeStatus;
  }>;
  background_assumptions: string[];
  unresolved_tensions: string[];
  /** Only populated with neutral tips when explicitly approved by respondent (R10). */
  communication_notes: string[];
}

export type PreSessionBriefBase = PreSessionBriefMeta & PreSessionBriefBody;

export interface DeliverablePreSessionBrief
  extends PreSessionBriefMeta,
    PreSessionBriefBody {
  delivery_status: 'deliverable';
  pii_review_required: false;
  markdown: string;
}

export interface NeedsPIIReviewPreSessionBrief extends PreSessionBriefMeta {
  delivery_status: 'needs_pii_review';
  pii_review_required: true;
  /** Number of heuristic PII redactions detected; consumed by approval gate to block blind promotion. */
  unresolved_pii_count: number;
  /** All deliverable representations are withheld at type & runtime level until explicit PII review approval. */
  markdown?: never;
  core_demands?: never;
  background_assumptions?: never;
  unresolved_tensions?: never;
  communication_notes?: never;
  /** Preview shown ONLY to the respondent for manual PII review before release. */
  review_preview_markdown: string;
  /** Structured preview held exclusively for respondent review/editing before release. */
  review_preview_body: PreSessionBriefBody;
}

export type PreSessionBrief =
  | DeliverablePreSessionBrief
  | NeedsPIIReviewPreSessionBrief;

export interface CompiledDeliverables {
  self_insight_card: SelfInsightCard;
  pre_session_brief: PreSessionBrief;
}

// ============================================================================
// LLM Provider & X-Ray TurnTrace
// ============================================================================

export type LLMModelRole = 'fast_judge' | 'deep_guide';

export type LLMOperation =
  | 'crisis_classifier'
  | 'sensor'
  | 'contradiction_check'
  | 'worker'
  | 'critic'
  | 'brief_compiler'
  | 'baseline';

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LLMRequest {
  role: LLMModelRole;
  operation: LLMOperation;
  messages: LLMMessage[];
  temperature?: number;
  max_tokens?: number;
  json_mode?: boolean;
  timeout_ms?: number;
  metadata?: Record<string, string | number | boolean>;
}

export interface LLMUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  latency_ms: number;
  estimated_cost_usd?: number;
}

export interface LLMResponse {
  content: string;
  model: string;
  usage: LLMUsage;
  raw_json?: unknown;
}

export interface LLMProvider {
  readonly name: string;
  complete(request: LLMRequest): Promise<LLMResponse>;
}

export interface TraceStoragePolicy {
  store_raw_user_text: boolean;
  store_rejected_drafts: boolean;
  retention_hours: number;
}

// TODO(Step 3 server/): Re-introduce TRACE_STORE_RAW_TEXT & TRACE_RETENTION_HOURS env loaders
// when server/ runtime config is wired up. Safe hardcoded defaults stay active until then.
export const DEFAULT_TRACE_POLICY: TraceStoragePolicy = {
  store_raw_user_text: false,
  store_rejected_drafts: false,
  retention_hours: 24,
};

export interface AttemptTrace {
  attempt: number;
  draft_text?: string;
  worker_output?: WorkerOutput;
  guardrail: GuardrailResult;
  critic?: CriticResult;
}

export interface TurnTrace {
  trace_id: string;
  session_id: string;
  turn: number;
  timestamp: string;
  prompt_version: string;
  models: {
    fast_judge?: string;
    deep_guide?: string;
  };
  retention_expires_at: string;
  user_input_stored?: string;
  crisis: CrisisAssessment;
  diagnosis: TurnDiagnosis | null;
  route: RouteDecision | null;
  attempts: AttemptTrace[];
  degraded_to_template: boolean;
  final_text: string;
  total_usage: LLMUsage;
  llm_call_count: number;
}

// ============================================================================
// Runtime Validators & Shared Helpers
// ============================================================================

const VALID_STANCES: ReadonlySet<string> = new Set<DefenseStanceType>([
  'blaming',
  'placating',
  'super_reasonable',
  'distracting',
  'open',
]);

const VALID_TRAPS: ReadonlySet<string> = new Set<FastThinkingTrapType>([
  'demanding_instant_answer',
  'binary_option_fixation',
  'venting_loop',
  'vague_avoidance',
  'none',
]);

const VALID_META_EVENTS: ReadonlySet<string> = new Set<UserMetaEvent>([
  'normal',
  'off_topic',
  'counter_question',
  'request_advice',
  'confirm_paraphrase',
  'deny_paraphrase',
  'node_edited',
  'session_resume',
]);

const VALID_NODE_TYPES: ReadonlySet<string> = new Set<IcebergNodeType>([
  'surface_A',
  'defense_shell',
  'assumption',
  'tension',
  'core_B',
]);

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function emptyUsage(): LLMUsage {
  return {
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    latency_ms: 0,
    estimated_cost_usd: 0,
  };
}

export function mergeUsage(a: LLMUsage, b: LLMUsage): LLMUsage {
  return {
    prompt_tokens: a.prompt_tokens + b.prompt_tokens,
    completion_tokens: a.completion_tokens + b.completion_tokens,
    total_tokens: a.total_tokens + b.total_tokens,
    latency_ms: a.latency_ms + b.latency_ms,
    estimated_cost_usd: (a.estimated_cost_usd ?? 0) + (b.estimated_cost_usd ?? 0),
  };
}

export function safeParseJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenced?.[1] ?? trimmed;
  try {
    return { ok: true, value: JSON.parse(candidate) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function validateTurnDiagnosis(raw: unknown): { ok: true; value: TurnDiagnosis } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: 'TurnDiagnosis must be an object' };
  }

  const stanceRaw = raw.defense_stance;
  if (!isRecord(stanceRaw) || typeof stanceRaw.primary !== 'string' || !VALID_STANCES.has(stanceRaw.primary)) {
    return { ok: false, error: 'Invalid defense_stance.primary' };
  }
  const stanceConfidence = typeof stanceRaw.confidence === 'number' ? clamp(stanceRaw.confidence, 0, 1) : NaN;
  if (!Number.isFinite(stanceConfidence)) {
    return { ok: false, error: 'Invalid defense_stance.confidence' };
  }

  const trapRaw = raw.fast_thinking_trap;
  if (!isRecord(trapRaw) || typeof trapRaw.detected !== 'boolean' || typeof trapRaw.type !== 'string' || !VALID_TRAPS.has(trapRaw.type)) {
    return { ok: false, error: 'Invalid fast_thinking_trap' };
  }

  if (typeof raw.safety_readiness !== 'number' || !Number.isFinite(raw.safety_readiness)) {
    return { ok: false, error: 'Invalid safety_readiness' };
  }

  const depthNum = typeof raw.llm_depth_hint === 'number' ? Math.round(raw.llm_depth_hint) : 1;
  const clampedDepth = clamp(depthNum, 1, 6) as IcebergDepth;

  const metaEventRaw = typeof raw.meta_event === 'string' && VALID_META_EVENTS.has(raw.meta_event)
    ? (raw.meta_event as UserMetaEvent)
    : 'normal';

  const candidates: ExtractedCandidate[] = [];
  if (Array.isArray(raw.extracted_candidates)) {
    for (const item of raw.extracted_candidates) {
      if (
        isRecord(item) &&
        typeof item.kind === 'string' &&
        VALID_NODE_TYPES.has(item.kind) &&
        typeof item.label === 'string' &&
        item.label.trim().length > 0
      ) {
        candidates.push({
          kind: item.kind as IcebergNodeType,
          label: item.label.trim(),
          user_quote: typeof item.user_quote === 'string' ? item.user_quote.trim() : '',
          confidence: typeof item.confidence === 'number' ? clamp(Math.round(item.confidence), 0, 100) : 50,
        });
      }
    }
  }

  const exactWords: string[] = Array.isArray(raw.user_exact_words)
    ? raw.user_exact_words.filter((w): w is string => typeof w === 'string' && w.trim().length > 0).map((w) => w.trim())
    : [];

  let contradiction: ContradictionSignal | null = null;
  if (isRecord(raw.contradiction) && typeof raw.contradiction.node_id === 'string' && raw.contradiction.node_id.trim().length > 0) {
    contradiction = {
      node_id: raw.contradiction.node_id.trim(),
      confidence: typeof raw.contradiction.confidence === 'number' ? clamp(raw.contradiction.confidence, 0, 1) : 0,
      reason: typeof raw.contradiction.reason === 'string' ? raw.contradiction.reason.trim() : '',
      user_quote: typeof raw.contradiction.user_quote === 'string' ? raw.contradiction.user_quote.trim() : '',
    };
  }

  const confirmedNodeId =
    typeof raw.confirmed_node_id === 'string' && raw.confirmed_node_id.trim().length > 0
      ? raw.confirmed_node_id.trim()
      : null;

  return {
    ok: true,
    value: {
      defense_stance: {
        primary: stanceRaw.primary as DefenseStanceType,
        confidence: stanceConfidence,
        evidence_span: typeof stanceRaw.evidence_span === 'string' ? stanceRaw.evidence_span : '',
      },
      fast_thinking_trap: {
        detected: trapRaw.detected,
        type: trapRaw.type as FastThinkingTrapType,
        evidence_span: typeof trapRaw.evidence_span === 'string' ? trapRaw.evidence_span : undefined,
      },
      safety_readiness: clamp(raw.safety_readiness, 0, 1),
      llm_depth_hint: clampedDepth,
      meta_event: metaEventRaw,
      extracted_candidates: candidates,
      user_exact_words: exactWords,
      contradiction,
      confirmed_node_id: confirmedNodeId,
    },
  };
}

export function validateWorkerOutput(raw: unknown): { ok: true; value: WorkerOutput } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: 'WorkerOutput must be an object' };
  }
  if (typeof raw.reflection !== 'string') {
    return { ok: false, error: 'WorkerOutput.reflection must be a string' };
  }
  const question =
    raw.question === null || raw.question === undefined
      ? null
      : typeof raw.question === 'string'
        ? raw.question.trim() || null
        : undefined;
  if (question === undefined) {
    return { ok: false, error: 'WorkerOutput.question must be string | null' };
  }

  const chips: string[] = Array.isArray(raw.candidate_chips)
    ? raw.candidate_chips.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim())
    : [];

  const updates: NodeUpdateProposal[] = [];
  if (Array.isArray(raw.node_updates)) {
    for (const u of raw.node_updates) {
      if (
        isRecord(u) &&
        (u.action === 'add' || u.action === 'update') &&
        typeof u.type === 'string' &&
        VALID_NODE_TYPES.has(u.type) &&
        typeof u.label === 'string' &&
        u.label.trim().length > 0
      ) {
        updates.push({
          action: u.action,
          node_id: typeof u.node_id === 'string' ? u.node_id : undefined,
          type: u.type as IcebergNodeType,
          label: u.label.trim(),
          user_quote: typeof u.user_quote === 'string' ? u.user_quote.trim() : '',
          confidence: typeof u.confidence === 'number' ? clamp(Math.round(u.confidence), 0, 100) : 50,
        });
      }
    }
  }

  return {
    ok: true,
    value: {
      reflection: raw.reflection.trim(),
      question,
      candidate_chips: chips,
      node_updates: updates,
    },
  };
}

export function renderWorkerOutputText(output: WorkerOutput): string {
  const parts: string[] = [];
  if (output.reflection.trim().length > 0) {
    parts.push(output.reflection.trim());
  }
  if (output.question !== null && output.question.trim().length > 0) {
    parts.push(output.question.trim());
  }
  return parts.join('\n\n');
}
