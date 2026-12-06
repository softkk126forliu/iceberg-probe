/**
 * Initiator-facing API DTOs aligned strictly with `server/src/types.ts` and `server/src/routes.ts`.
 *
 * Isolated from 4a respondent state/client (§5.1).
 * Never includes `token_hash`, `key_hash`, `session_token_hash`, or raw dialogue fields (§5.2, §5.3).
 */

export const INITIATOR_MAX_TOPIC_CHARS = 200;
export const INITIATOR_MAX_OPENING_PROMPT_CHARS = 1000;
export const INITIATOR_MIN_TURNS = 1;
export const INITIATOR_MAX_TURNS = 30;
export const INITIATOR_MIN_TOKENS = 1000;
export const INITIATOR_MAX_TOKENS = 200_000;
export const INITIATOR_MAX_EXPIRES_HOURS = 168;
export const INITIATOR_MIN_RETENTION_DAYS = 1;
export const INITIATOR_MAX_RETENTION_DAYS = 365;
export const INITIATOR_MAX_SEARCH_QUERY_CHARS = 120;
export const INITIATOR_MIN_SEARCH_LIMIT = 1;
export const INITIATOR_MAX_SEARCH_LIMIT = 50;
export const INITIATOR_MAX_CREDENTIAL_LABEL_CHARS = 64;
export const INITIATOR_MAX_BODY_BYTES = 16 * 1024;

export type InitiatorFlowMode = 'solo' | 'delegated';
export type InitiatorProbeStatus = 'active' | 'revoked' | 'completed' | 'expired';
export type InitiatorShortLinkStatus = 'active' | 'redeemed' | 'revoked' | 'expired';
export type InitiatorProgressStatus = 'pending' | 'in_progress' | 'delivered' | 'expired';
export type InitiatorProgressLabel = '待填写' | '梳理中' | '已回传' | '已过期';
export type InitiatorConvergenceStatus =
  | 'converged'
  | 'escape_requested'
  | 'unconverged_budget_exhausted';

export interface InitiatorProbeRecord {
  id: string;
  initiator_id: string;
  topic: string;
  opening_prompt: string;
  flow_mode: InitiatorFlowMode;
  workplace_delegated: boolean;
  status: InitiatorProbeStatus;
  max_turns: number;
  max_tokens: number;
  expires_at: string;
  purge_after: string;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
}

/** Owner-safe short-link view (never contains `token_hash` or plaintext token after initial issue). */
export interface InitiatorShortLinkView {
  id: string;
  probe_id: string;
  status: InitiatorShortLinkStatus;
  expires_at: string;
  redeemed_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

/** One-time issued short link returned ONLY on `201` creation/issuance. */
export interface IssuedOneTimeShortLink extends InitiatorShortLinkView {
  token: string;
  redeem_url: string;
}

export interface CreateProbeRequestInput {
  topic: string;
  opening_prompt?: string;
  flow_mode?: InitiatorFlowMode;
  workplace_delegated?: boolean;
  max_turns?: number;
  max_tokens?: number;
  expires_in_hours?: number;
  retention_days?: number;
}

export interface CreateProbeResponse {
  probe: InitiatorProbeRecord;
  short_link: IssuedOneTimeShortLink;
}

export interface ProbeDetailResponse {
  probe: InitiatorProbeRecord;
  short_links: InitiatorShortLinkView[];
}

export interface RevokeProbeResponse {
  probe_id: string;
  status: 'revoked';
  revoked_links: number;
}

export interface IssueShortLinkResponse {
  short_link: IssuedOneTimeShortLink;
}

export interface RevokeShortLinkResponse {
  probe_id: string;
  short_link_id: string;
  status: 'revoked';
}

export interface InitiatorUsageSummary {
  total_turns_recorded: number;
  total_llm_calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  estimated_cost_usd: number;
}

export interface InitiatorBoardProbeItem {
  probe_id: string;
  topic: string;
  probe_status: InitiatorProbeStatus;
  workplace_delegated: boolean;
  progress_status: InitiatorProgressStatus;
  progress_label: InitiatorProgressLabel;
  has_approved_brief: boolean;
  approved_at: string | null;
  created_at: string;
  expires_at: string;
}

export interface InitiatorBriefPayload {
  schema_version: 1;
  topic: string;
  convergence_status: InitiatorConvergenceStatus;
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

export interface InitiatorBriefView {
  probe_id: string;
  topic: string;
  workplace_delegated: boolean;
  approved_at: string;
  brief: InitiatorBriefPayload;
}

export interface InitiatorSearchItem {
  probe_id: string;
  topic: string;
  workplace_delegated: boolean;
  approved_at: string;
  brief: InitiatorBriefPayload;
}

export interface InitiatorSearchPage {
  results: InitiatorSearchItem[];
  limit: number;
  has_more: boolean;
  next_cursor: string | null;
}

export interface InitiatorSearchQuery {
  q?: string;
  probe_id?: string;
  from?: string;
  to?: string;
  limit?: number;
  /** Opaque base64url cursor returned by server `next_cursor` — NEVER constructed client-side. */
  cursor?: string;
}

export interface InitiatorCredentialView {
  id: string;
  initiator_id: string;
  key_prefix: string;
  label: string;
  status: 'active' | 'revoked';
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  last_used_at: string | null;
}

export interface RotateCredentialInput {
  label?: string;
  expires_in_days?: number;
  revoke_previous?: boolean;
}

export interface RotateCredentialResponse {
  credential: InitiatorCredentialView;
  api_key: string;
  revoked_previous: boolean;
}

export interface RevokeCredentialResponse {
  credential_id: string;
  status: 'revoked';
}
