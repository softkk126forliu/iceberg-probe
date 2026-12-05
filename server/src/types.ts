/**
 * Step 3a Server Contracts — Storage Models, API DTOs, Audit Events, and Error Codes.
 *
 * Zero LLM dependency. Field names align with `packages/agent-core/src/types.ts`
 * so Step 3b/3c can attach orchestrator turns, quotas, and brief approval cleanly.
 */

export const NON_MEDICAL_DISCLAIMER =
  '本工具仅用于会前沟通准备与核心诉求梳理，不属于医疗器械、心理诊断或临床心理治疗服务。';

export const WORKPLACE_DELEGATION_NOTICE =
  '提示：本探针由职场相关发起人创建，参与梳理完全基于您的知情同意；您的原始对话不会被回传，任何简报内容均须经您逐条确认后才可共享。';

// ============================================================================
// Server Exit Codes (CLI / Startup Contract — §6.6)
// ============================================================================

export const SERVER_EXIT_CODES = {
  OK: 0,
  RUNTIME_ERROR: 1,
  UNSUPPORTED_NODE_VERSION: 2,
  MIGRATION_FAILED: 3,
  INVALID_CONFIG: 4,
} as const;

export type ServerExitCode = (typeof SERVER_EXIT_CODES)[keyof typeof SERVER_EXIT_CODES];

// ============================================================================
// Domain Enums (aligned with packages/agent-core/src/types.ts)
// ============================================================================

export type FlowMode = 'solo' | 'delegated';
export type SessionPhase = 'exploring' | 'converging' | 'completed' | 'crisis_halted';
export type ConvergenceStatus =
  | 'converged'
  | 'escape_requested'
  | 'unconverged_budget_exhausted';
export type IcebergNodeType =
  | 'surface_A'
  | 'defense_shell'
  | 'assumption'
  | 'tension'
  | 'core_B';
export type NodeStatus = 'draft' | 'confirmed' | 'edited' | 'rejected';
export type NodeSource = 'auto_inferred' | 'history_judgment' | 'user_edit';

export type InitiatorRoleContext =
  | 'general'
  | 'counselor'
  | 'coach'
  | 'workplace_manager'
  | 'workplace_hr';

export type InitiatorStatus = 'active' | 'disabled';
export type CredentialStatus = 'active' | 'revoked';
export type ProbeStatus = 'active' | 'revoked' | 'completed' | 'expired';
export type ShortLinkStatus = 'active' | 'redeemed' | 'revoked' | 'expired';
export type ApprovalStatus =
  | 'unapproved'
  | 'pending_pii_review'
  | 'approved'
  | 'withheld_crisis';

// ============================================================================
// Database Record Shapes
// ============================================================================

export interface InitiatorRecord {
  id: string;
  display_name: string;
  role_context: InitiatorRoleContext;
  status: InitiatorStatus;
  created_at: string;
  updated_at: string;
}

export interface InitiatorCredentialRecord {
  id: string;
  initiator_id: string;
  key_prefix: string;
  key_hash: string;
  label: string;
  status: CredentialStatus;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  last_used_at: string | null;
}

export interface ProbeRecord {
  id: string;
  initiator_id: string;
  topic: string;
  opening_prompt: string;
  flow_mode: FlowMode;
  workplace_delegated: boolean;
  status: ProbeStatus;
  max_turns: number;
  max_tokens: number;
  expires_at: string;
  purge_after: string;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
}

export interface ShortLinkRecord {
  id: string;
  probe_id: string;
  initiator_id: string;
  token_hash: string;
  status: ShortLinkStatus;
  expires_at: string;
  redeemed_at: string | null;
  redeemed_session_id: string | null;
  revoked_at: string | null;
  created_at: string;
}

/** Public-to-owner short link view (NEVER contains token_hash or plaintext token). */
export interface ShortLinkOwnerView {
  id: string;
  probe_id: string;
  status: ShortLinkStatus;
  expires_at: string;
  redeemed_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface SessionRecord {
  id: string;
  probe_id: string;
  initiator_id: string;
  short_link_id: string;
  session_token_hash: string;
  subject_id: string | null;
  is_anonymous: boolean;
  phase: SessionPhase;
  crisis_halted: boolean;
  turn_count: number;
  tokens_used: number;
  approval_status: ApprovalStatus;
  convergence_status: ConvergenceStatus | null;
  approved_brief_json: string | null;
  approved_at: string | null;
  expires_at: string;
  purge_after: string;
  created_at: string;
  updated_at: string;
}

// ============================================================================
// Audit Log Contracts (Append-Only — R13)
// ============================================================================

export type AuditEventType =
  | 'probe_created'
  | 'probe_read'
  | 'probe_revoked'
  | 'short_link_issued'
  | 'short_link_redeemed'
  | 'short_link_access_denied'
  | 'short_link_revoked'
  | 'session_access'
  | 'session_access_denied'
  | 'unauthorized_access_attempt'
  | 'auth_failed'
  | 'credential_issued'
  | 'credential_revoked';

export type AuditOutcome = 'success' | 'denied';

export interface AuditLogInput {
  event_type: AuditEventType;
  outcome: AuditOutcome;
  initiator_id?: string | null;
  probe_id?: string | null;
  short_link_id?: string | null;
  session_id?: string | null;
  source_ip?: string;
  user_agent?: string;
  reason?: string;
}

export interface AuditLogRecord {
  id: number;
  occurred_at: string;
  event_type: AuditEventType;
  outcome: AuditOutcome;
  initiator_id: string | null;
  probe_id: string | null;
  short_link_id: string | null;
  session_id: string | null;
  source_ip: string;
  user_agent: string;
  reason: string;
}

// ============================================================================
// Respondent-Facing Safe Views (NEVER include initiator identity or server keys)
// ============================================================================

export interface RespondentProbeView {
  topic: string;
  opening_prompt: string;
  flow_mode: FlowMode;
  workplace_delegated: boolean;
  workplace_notice: string | null;
  max_turns: number;
  expires_at: string;
  disclaimer: string;
}

export interface RedeemShortLinkResponse {
  session_id: string;
  session_token: string;
  phase: SessionPhase;
  approval_status: ApprovalStatus;
  session_expires_at: string;
  probe: RespondentProbeView;
}

export interface RespondentSessionResponse {
  session_id: string;
  phase: SessionPhase;
  approval_status: ApprovalStatus;
  turn_count: number;
  max_turns: number;
  convergence_status: ConvergenceStatus | null;
  session_expires_at: string;
  probe: RespondentProbeView;
}

// ============================================================================
// Step 3b: Dialogue Progression, Quota & Cost Observability Contracts
// ============================================================================

export type ClosureReason =
  | 'converged'
  | 'escape_requested'
  | 'turn_budget_exhausted'
  | 'token_budget_exhausted'
  | 'global_budget_exhausted'
  | 'session_expired'
  | 'crisis_halted';

export interface RespondentDeliverablesView {
  self_insight_card: {
    surface_A: string[];
    protective_shell: string[];
    assumptions: string[];
    core_B: Array<{ label: string; confidence: number; status: NodeStatus }>;
    convergence_status: ConvergenceStatus;
    disclaimer: string;
  };
  brief_preview: {
    convergence_status: ConvergenceStatus;
    low_confidence_warning: boolean;
    unconverged_notice: string | null;
    markdown: string;
    disclaimer: string;
  };
}

export interface RespondentHotline {
  region: string;
  name: string;
  phone: string;
  note: string;
}

export interface RespondentTurnResponse {
  session_id: string;
  turn_number: number;
  max_turns: number;
  phase: SessionPhase;
  derived_depth: number;
  reply_text: string;
  candidate_chips: string[];
  converged: boolean;
  crisis_halted: boolean;
  convergence_status: ConvergenceStatus | null;
  closure_reason: ClosureReason | null;
  closing_message: string | null;
  /** True when the LLM provider errored/timed out and the kernel explicitly degraded to a safe template. */
  service_degraded: boolean;
  deliverables: RespondentDeliverablesView | null;
  hotlines: RespondentHotline[];
  disclaimer: string;
}

export interface RespondentEscapeResponse {
  session_id: string;
  phase: SessionPhase;
  converged: true;
  convergence_status: 'escape_requested';
  closure_reason: 'escape_requested';
  closing_message: string;
  deliverables: RespondentDeliverablesView;
  disclaimer: string;
}

export interface QuotaConfig {
  default_max_turns: number;
  default_max_tokens: number;
  global_daily_cost_cap_usd: number;
  global_daily_token_cap: number;
  history_retention_hours: number;
  /** Optional explicit per-turn cost reservation for atomic global budget admission. */
  estimated_turn_cost_usd?: number;
  /** Optional explicit per-turn token reservation for atomic global budget admission. */
  estimated_turn_tokens?: number;
  /** Shared DB session turn lease TTL in seconds (default 120s). */
  lease_ttl_seconds?: number;
}

export interface UsageAggregateSummary {
  total_turns_recorded: number;
  total_llm_calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  estimated_cost_usd: number;
}

// ============================================================================
// Step 3c: Respondent Approval, PII Redaction, Delivery & Initiator Dashboard
// ============================================================================

export type PIICategory =
  | 'phone'
  | 'email'
  | 'id_number'
  | 'contact_handle'
  | 'employee_id'
  | 'person_name'
  | 'company_name'
  | 'location'
  | 'verbatim_quote';

export interface PIIFinding {
  category: PIICategory;
  placeholder: string;
  source: 'deterministic' | 'known_list' | 'heuristic';
  field: string;
}

/**
 * Initiator-facing approved brief payload stored in `sessions.approved_brief_json`.
 *
 * Security invariants:
 *  - ZERO raw dialogue history, ZERO `user_quote`, ZERO unapproved/hidden nodes.
 *  - ZERO internal node keys/IDs, ZERO node counts, ZERO hidden-node counts, ZERO edit versions,
 *    ZERO redaction counts (prevents existence side-channels between sessions with vs without hidden nodes).
 *  - Strictly verified through `@iceberg/agent-core`'s `checkBriefGuardrails()` (R6) and R10 neutralization.
 */
export interface ApprovedBriefPayload {
  schema_version: 1;
  topic: string;
  convergence_status: ConvergenceStatus;
  low_confidence_warning: boolean;
  core_demands: Array<{
    label: string;
    confidence: number;
  }>;
  background_assumptions: string[];
  unresolved_tensions: string[];
  communication_notes: string[];
  markdown: string;
  disclaimer: string;
}

export interface NodeApprovalDecisionInput {
  node_key: string;
  share_approved: boolean;
  edited_label?: string;
}

export interface ApprovalPreviewInput {
  node_decisions: NodeApprovalDecisionInput[];
  known_names?: string[];
  known_companies?: string[];
}

export interface ApprovalSubmitInput extends ApprovalPreviewInput {
  explicit_consent: boolean;
  /** Required snapshot version returned by GET /approval, POST /approval/preview, or 422 pii_review_required. */
  expected_state_version: number;
  confirm_pii_redactions?: boolean;
  workplace_double_confirm?: boolean;
}

export interface ComplianceNotice {
  history_retention_hours: number;
  delivery_retention_days: number;
  raw_dialogue_shared: false;
  consent_model: 'explicit_per_node_opt_in_with_withdrawal';
  cross_border_note: string;
  sensitive_info_note: string;
  /** R18: Honest legal review status — NEVER claims legal/compliance sign-off. */
  legal_review_status: 'pending_legal_review';
}

export interface RespondentApprovalNodeView {
  node_key: string;
  node_type: 'surface_A' | 'defense_shell' | 'assumption' | 'tension' | 'core_B';
  label: string;
  confidence: number;
  status: NodeStatus;
  source: NodeSource;
  version: number;
  share_approved: boolean;
  /** R10 notice for defense_shell nodes explaining default hiding and neutralization. */
  r10_notice: string | null;
}

export interface RespondentApprovalStateResponse {
  session_id: string;
  phase: SessionPhase;
  approval_status: ApprovalStatus;
  state_version: number;
  workplace_delegated: boolean;
  workplace_notice: string | null;
  workplace_double_confirm_required: boolean;
  compliance_notice: ComplianceNotice;
  nodes: RespondentApprovalNodeView[];
  approved_brief: ApprovedBriefPayload | null;
}

export interface RespondentApprovalPreviewResponse {
  session_id: string;
  /** Snapshot version bound to this preview; MUST be sent back as `expected_state_version` on POST /approval. */
  state_version: number;
  workplace_delegated: boolean;
  workplace_double_confirm_required: boolean;
  pii_review_required: boolean;
  pii_findings: PIIFinding[];
  guardrail_passed: boolean;
  guardrail_violations: Array<{ code: string; message: string }>;
  /** WYSIWYG: exact redacted payload that the initiator will see if approved. */
  preview: ApprovedBriefPayload;
}

export interface RespondentApprovalSubmitResponse {
  session_id: string;
  approval_status: 'approved';
  approved_at: string;
  state_version: number;
  approved_brief: ApprovedBriefPayload;
}

export interface RespondentApprovalWithdrawResponse {
  session_id: string;
  approval_status: 'unapproved';
  withdrawn_at: string;
  state_version: number;
}

export type DashboardProgressStatus = 'pending' | 'in_progress' | 'delivered' | 'expired';

export interface DashboardProbeItem {
  probe_id: string;
  topic: string;
  probe_status: ProbeStatus;
  workplace_delegated: boolean;
  progress_status: DashboardProgressStatus;
  progress_label: '待填写' | '梳理中' | '已回传' | '已过期';
  has_approved_brief: boolean;
  approved_at: string | null;
  created_at: string;
  expires_at: string;
}

export interface InitiatorBriefResponse {
  probe_id: string;
  topic: string;
  workplace_delegated: boolean;
  approved_at: string;
  brief: ApprovedBriefPayload;
}

export interface DashboardSearchResultItem {
  probe_id: string;
  topic: string;
  workplace_delegated: boolean;
  approved_at: string;
  brief: ApprovedBriefPayload;
}

export interface DashboardSearchPage {
  results: DashboardSearchResultItem[];
  limit: number;
  has_more: boolean;
  next_cursor: string | null;
}


