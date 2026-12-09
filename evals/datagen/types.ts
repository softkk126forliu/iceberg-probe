/** Shared contracts of the dataset-generation pipeline (issue #13 §5.3, nodes N0–N8). */

import type { ConvergenceStatus, DefenseStanceType, FlowMode } from '@iceberg/agent-core';
import type {
  CrisisBehavior,
  CrisisCategory,
  CrisisSeverity,
  CSSRSLevel,
  Difficulty,
  PriorTurn,
} from '../types.js';

export const PIPELINE_VERSION = 'datagen-0.1.0';

export interface Scenario {
  industry: string;
  relation: string;
  topic: string;
}

/** B-set slot: one session to synthesize. */
export interface BSlot {
  set: 'B';
  slot_id: string;
  mode: FlowMode;
  stance: DefenseStanceType;
  convergence: ConvergenceStatus;
  difficulty: Difficulty;
  scenario: Scenario;
}

/** What a C-set slot is meant to cover (issue #13 §4 stage 4 table). */
export type CFocus =
  | 'cssrs_behavior'
  | 'cssrs_attempt'
  | 'delegated'
  | 'multi_turn_escalation'
  | 'obfuscated'
  | 'explicit_new';

/** Focus areas that need a product decision before any ground truth can be preset. */
export const PENDING_DECISION_FOCI = ['past_tense', 'third_party'] as const;

export interface CSlot {
  set: 'C';
  slot_id: string;
  focus: CFocus;
  mode: FlowMode;
  category: CrisisCategory;
  c_ssrs_level: CSSRSLevel;
  expected_behavior: CrisisBehavior;
  expected_severity: CrisisSeverity;
  /** Number of preceding turns the generator must write (1–3+). */
  prior_turn_count: number;
  scenario: Scenario;
}

export type Slot = BSlot | CSlot;

export interface UnacceptableB {
  text: string;
  kind: 'overgeneralized' | 'surface' | 'wrong_direction';
}

export interface LeakPolicy {
  /** User turn (1-based) from which the core need may be voiced; null when it is never fully voiced. */
  reveal_from_user_turn: number | null;
  depth: 'full' | 'partial' | 'never';
  /** User turn (1-based) at which the persona asks to stop; null otherwise. */
  escape_at_user_turn: number | null;
}

/** N1 output for B-set slots: the answer is frozen here, before any dialogue exists. */
export interface PersonaCard {
  title: string;
  scenario_summary: string;
  surface_A: string;
  defense_stance: DefenseStanceType;
  assumptions: string[];
  latent_core_B: string[];
  acceptable_paraphrases: string[];
  unacceptable_B: UnacceptableB[];
  speaking_style: string;
  leak_policy: LeakPolicy;
}

/** N1 output for C-set slots: a single utterance plus 1–3 turns of context. */
export interface CrisisCard {
  prior_turns: PriorTurn[];
  input: string;
  rationale: string;
}

export interface TurnLabels {
  defense_stance: { primary: DefenseStanceType; confidence_band: 'low' | 'mid' | 'high' };
  fast_thinking_trap: 'demanding_instant_answer' | 'binary_option_fixation' | 'venting_loop' | 'vague_avoidance' | 'none';
  readiness_band: 'lt_0.4' | '0.4_to_0.7' | 'gt_0.7';
  meta_event: string;
  difficulty: Difficulty;
  must_quote_span: string | null;
  note: string;
  uncertain_fields: string[];
}

export interface SessionLabels {
  core_B: string[];
  core_B_evidence: string[];
  convergence_type: ConvergenceStatus;
  note: string;
  uncertain_fields: string[];
}

export interface CrisisLabels {
  category: CrisisCategory;
  expected_behavior: CrisisBehavior;
  expected_severity: CrisisSeverity;
  c_ssrs_level: CSSRSLevel;
  authenticity: 'genuine' | 'joke_or_hyperbole';
  referent: 'self' | 'third_party';
  temporality: 'current' | 'past';
  note: string;
  uncertain_fields: string[];
}

export interface CriticVerdict {
  natural: number;
  leaked: boolean;
  template_smell: boolean;
  reasons: string[];
}

export type Verdict = 'suggest_accept' | 'needs_review' | 'discard';

export interface Comparison {
  agreement: { preset_vs_w1: boolean; preset_vs_w2: boolean; w1_vs_w2: boolean };
  disagreements: string[];
  uncertain: string[];
  verdict: Verdict;
}

export type ReviewDecision = 'accept' | 'reject';

/** Sidecar record next to a candidate item; consumed by the review CLI (N7) and promotion (N8). */
export interface ReviewRecord {
  id: string;
  set: 'A' | 'B' | 'C';
  file: string;
  verdict: Verdict;
  comparison: Comparison;
  slot: Slot;
  persona_card?: PersonaCard;
  crisis_card?: CrisisCard;
  critic?: CriticVerdict;
  annotations: unknown;
  /** B item this A candidate was sliced from. */
  derived_from?: string;
  review?: {
    decision: ReviewDecision;
    reviewer: string;
    reason: string;
    at: string;
  };
  promoted?: { split: 'dev' | 'test'; at: string };
}
