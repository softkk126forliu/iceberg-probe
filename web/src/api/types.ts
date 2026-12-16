/**
 * Respondent-facing API DTOs strictly mirrored from `server/src/types.ts` and `server/src/routes.ts`.
 *
 * Contract priority: `server/src/types.ts` + `server/src/routes.ts` are authoritative.
 */

export const NON_MEDICAL_DISCLAIMER =
  '本工具仅用于会前沟通准备与核心诉求梳理，不属于医疗器械、心理诊断或临床心理治疗服务。';

export const MAX_TURN_TEXT_CHARS = 2000;
export const MAX_SOLO_TOPIC_CHARS = 200;
export const MAX_EDITED_LABEL_CHARS = 240;
export const MAX_REQUEST_BODY_BYTES = 16 * 1024;
export const MAX_KNOWN_LIST_ITEMS = 50;
export const MAX_KNOWN_ITEM_CHARS = 80;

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
export type ApprovalStatus =
  | 'unapproved'
  | 'pending_pii_review'
  | 'approved'
  | 'withheld_crisis';
export type ClosureReason =
  | 'converged'
  | 'escape_requested'
  | 'turn_budget_exhausted'
  | 'token_budget_exhausted'
  | 'global_budget_exhausted'
  | 'session_expired'
  | 'crisis_halted';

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

export interface SoloConfigResponse {
  solo_enabled: boolean;
  access_code_required: boolean;
}

export interface CreateSoloSessionInput {
  topic: string;
  opening_prompt?: string;
  max_turns?: number;
  access_code?: string;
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
  legal_review_status: 'pending_legal_review';
}

export interface RespondentApprovalNodeView {
  node_key: string;
  node_type: IcebergNodeType;
  label: string;
  confidence: number;
  status: NodeStatus;
  source: NodeSource;
  version: number;
  share_approved: boolean;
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
  state_version: number;
  workplace_delegated: boolean;
  workplace_double_confirm_required: boolean;
  pii_review_required: boolean;
  pii_findings: PIIFinding[];
  guardrail_passed: boolean;
  guardrail_violations: Array<{ code: string; message: string }>;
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

export interface CrisisConflictPayload {
  hotlines: RespondentHotline[];
  disclaimer: string;
}

export interface CompletedConflictPayload {
  convergence_status: ConvergenceStatus | null;
  deliverables: RespondentDeliverablesView | null;
  disclaimer: string;
}

export interface PiiReviewRequiredPayload {
  approval_status: 'pending_pii_review';
  state_version: number;
  pii_findings: PIIFinding[];
  preview: ApprovedBriefPayload;
}

export interface GuardrailRejectedPayload {
  approval_status: 'pending_pii_review';
  violations: Array<{ code: string; message: string }>;
}

export interface ExpiredPayload {
  convergence_status: ConvergenceStatus | null;
  deliverables: RespondentDeliverablesView | null;
}
