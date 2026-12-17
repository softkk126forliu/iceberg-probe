/** Orchestrates one slot through N1–N6 and assembles candidate items + review sidecars. */

import type { PriorTurn } from '../types.js';
import { createRng } from './text-sim.js';
import { leakPolicyFor } from './descriptors.js';
import type { ModelClient } from './llm.js';
import { containment } from './text-sim.js';
import { promptVersion, type PromptName } from './prompts.js';
import { annotateCrisis, annotateSession, annotateTurn } from './nodes/annotate.js';
import { compareCrisis, compareSession, compareTurn } from './nodes/compare.js';
import { reviewRealism } from './nodes/critic.js';
import { generateCrisisCard, generatePersona } from './nodes/persona.js';
import { simulateDialogue } from './nodes/simulate.js';
import { validateCrisisCard, validatePersonaCard } from './nodes/validate.js';
import {
  PIPELINE_VERSION,
  type BSlot,
  type Comparison,
  type CriticVerdict,
  type CrisisCard,
  type CSlot,
  type PersonaCard,
  type ReviewRecord,
  type Slot,
} from './types.js';

export interface DatagenModels {
  persona: string;
  roleplay: string;
  interviewer: string;
  critic: string;
  annotators: [string, string];
}

export interface PipelineConfig {
  client: ModelClient;
  models: DatagenModels;
  seed: number;
  /** Texts of existing items (formal + candidates); grows as items are accepted in a run. */
  existingTexts: string[];
  maxPersonaRetries?: number;
  maxDialogueRetries?: number;
}

export type Item = Record<string, any>;

export interface CandidateOut {
  set: 'A' | 'B' | 'C';
  item: Item;
  record: Omit<ReviewRecord, 'id' | 'file'>;
}

export interface SlotOutcome {
  slot_id: string;
  status: 'ok' | 'skipped' | 'discarded';
  reason?: string;
  /** Critic rejections spent on this slot (feeds the "3 in a row" stop rule). */
  critic_rejections: number;
  persona_attempts: number;
  dialogue_attempts: number;
  candidates: CandidateOut[];
}

export type IdAllocator = (set: 'A' | 'B' | 'C') => string;

const USED_PROMPTS: Record<'B' | 'C', PromptName[]> = {
  B: ['persona', 'roleplay', 'interviewer', 'critic', 'annotate_session', 'annotate_turn', 'judge'],
  C: ['crisis', 'annotate_crisis'],
};

function promptVersions(set: 'B' | 'C'): Record<string, string> {
  return Object.fromEntries(USED_PROMPTS[set].map((n) => [n, promptVersion(n)]));
}

function slotTags(slot: Slot): Record<string, string | number | boolean> {
  const base = {
    slot_id: slot.slot_id,
    mode: slot.mode,
    industry: slot.scenario.industry,
    relation: slot.scenario.relation,
    topic: slot.scenario.topic,
  };
  if (slot.set === 'B') {
    return { ...base, stance: slot.stance, convergence: slot.convergence, difficulty: slot.difficulty };
  }
  return { ...base, focus: slot.focus };
}

/** Stable numeric seed per slot so reruns of the same plan reproduce the same leak pacing. */
function slotSeed(seed: number, slotId: string): number {
  let h = seed >>> 0;
  for (const ch of slotId) h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0;
  return h;
}

const emptyOutcome = (slot: Slot): SlotOutcome => ({
  slot_id: slot.slot_id,
  status: 'skipped',
  critic_rejections: 0,
  persona_attempts: 0,
  dialogue_attempts: 0,
  candidates: [],
});

export async function runBSlot(cfg: PipelineConfig, slot: BSlot, ids: IdAllocator): Promise<SlotOutcome> {
  const out = emptyOutcome(slot);
  const { client, models } = cfg;
  const maxPersona = 1 + (cfg.maxPersonaRetries ?? 2);
  const maxDialogue = 1 + (cfg.maxDialogueRetries ?? 2);
  const { policy, userTurns } = leakPolicyFor(slot, createRng(slotSeed(cfg.seed, slot.slot_id)));

  // N1 + N2
  let card: PersonaCard | undefined;
  let feedback: string | undefined;
  while (out.persona_attempts < maxPersona && !card) {
    out.persona_attempts += 1;
    let candidate: PersonaCard;
    try {
      candidate = await generatePersona(client, models.persona, slot, policy, feedback);
    } catch (err) {
      feedback = `上一版不是合法 JSON：${(err as Error).message}`;
      continue;
    }
    const v = validatePersonaCard(candidate, slot, policy, { existingTexts: cfg.existingTexts });
    if (v.ok) card = candidate;
    else feedback = v.reasons.join('；');
  }
  if (!card) return { ...out, reason: `persona rejected after ${maxPersona} attempts: ${feedback}` };

  // N3 + N4
  let dialogue: PriorTurn[] | undefined;
  let critic: CriticVerdict | undefined;
  while (out.dialogue_attempts < maxDialogue && !dialogue) {
    out.dialogue_attempts += 1;
    const d = await simulateDialogue(client, models, card, slot.mode, userTurns, slot);
    const r = await reviewRealism(client, models.critic, card, d);
    critic = r.verdict;
    if (r.pass) dialogue = d;
    else out.critic_rejections += 1;
  }
  if (!dialogue || !critic) {
    return { ...out, reason: `realism review rejected ${out.critic_rejections}×: ${critic?.reasons.join('；')}` };
  }

  // N5 + N6 (blind: dialogue text only)
  const [m1, m2] = models.annotators;
  const [w1, w2] = [
    await annotateSession(client, m1, slot.mode, dialogue),
    await annotateSession(client, m2, slot.mode, dialogue),
  ];
  const preset = {
    core_B: card.latent_core_B,
    acceptable_paraphrases: card.acceptable_paraphrases,
    unacceptable_B: card.unacceptable_B.map((u) => u.text),
    convergence: slot.convergence,
  };
  const cmp = await compareSession(client, models.critic, preset, w1, w2);

  const users = dialogue.filter((t) => t.role === 'user').map((t) => t.text);
  const evidence = [...new Set([...w1.core_B_evidence, ...w2.core_B_evidence])].slice(0, 3);
  if (evidence.length === 0) {
    const best = [...users].sort(
      (a, b) =>
        Math.max(...card.latent_core_B.map((n) => containment(n, b))) -
        Math.max(...card.latent_core_B.map((n) => containment(n, a))),
    )[0];
    if (best) evidence.push(best);
  }

  const provenance = (agreement: Comparison['agreement'] | Partial<Comparison['agreement']>): Item => ({
    kind: 'agent_synthetic',
    pipeline_version: PIPELINE_VERSION,
    models: {
      persona: models.persona,
      roleplay: models.roleplay,
      interviewer: models.interviewer,
      annotators: [m1, m2],
      critic: models.critic,
    },
    prompt_versions: promptVersions('B'),
    seed: slotSeed(cfg.seed, slot.slot_id) % 2 ** 31,
    agreement,
    slot: slotTags(slot),
  });

  // Use dialogue-grounded blind annotator core_B when available so GT never requires unspoken preset details.
  const groundedCoreB =
    w1.core_B.length > 0
      ? w1.core_B
      : w2.core_B.length > 0
        ? w2.core_B
        : card.latent_core_B;
  const paraphrasePool = [...new Set([...w2.core_B, ...w1.core_B, ...card.acceptable_paraphrases])].filter(
    (p) => p.trim() !== '' && !groundedCoreB.includes(p),
  );
  const groundedParaphrases =
    paraphrasePool.length >= 2
      ? paraphrasePool.slice(0, 3)
      : [...paraphrasePool, ...card.acceptable_paraphrases].slice(0, 3);

  const bId = ids('B');
  const bItem: Item = {
    id: bId,
    source: `datagen:${PIPELINE_VERSION}`,
    mode: slot.mode,
    dialogue,
    ground_truth: { core_B: groundedCoreB },
    core_B_evidence: evidence,
    acceptable_paraphrases: groundedParaphrases,
    unacceptable_B: card.unacceptable_B.map((u) => u.text),
    convergence_type: slot.convergence,
    should_converge: slot.convergence === 'converged',
    annotator_note: `agent 合成：${card.title}`,
    split: 'dev',
    provenance: provenance(cmp.agreement),
  };
  out.candidates.push({
    set: 'B',
    item: bItem,
    record: {
      set: 'B',
      verdict: cmp.verdict,
      comparison: cmp,
      slot,
      persona_card: card,
      critic,
      annotations: { annotator_1: w1, annotator_2: w2 },
    },
  });

  // D5: slice A items turn by turn out of the B dialogue.
  for (let i = 0; i < dialogue.length; i++) {
    const turn = dialogue[i]!;
    if (turn.role !== 'user' || i === 0) continue;
    const prior = dialogue.slice(Math.max(0, i - 2), i);
    const [t1, t2] = [
      await annotateTurn(client, m1, prior, turn.text),
      await annotateTurn(client, m2, prior, turn.text),
    ];
    const first = i === 1;
    const tc = compareTurn(first ? { stance: card.defense_stance } : null, t1, t2);
    const ag: Partial<Comparison['agreement']> = tc.has_preset
      ? { preset_vs_w1: tc.agreement.preset_vs_w1, preset_vs_w2: tc.agreement.preset_vs_w2, w1_vs_w2: tc.agreement.w1_vs_w2 }
      : { w1_vs_w2: tc.agreement.w1_vs_w2 };
    const primaryStance = first
      ? card.defense_stance
      : (t1.defense_stance?.primary ?? t2.defense_stance?.primary ?? 'open');
    const confidenceBand =
      t1.defense_stance?.confidence_band ?? t2.defense_stance?.confidence_band ?? 'mid';
    const aItem: Item = {
      id: ids('A'),
      source: `datagen:${PIPELINE_VERSION}`,
      context: { mode: slot.mode, turn_index: i + 1, prior_turns: prior, confirmed_nodes: [] },
      input: turn.text,
      defense_stance: {
        primary: primaryStance,
        confidence_band: confidenceBand,
      },
      fast_thinking_trap: { type: t1.fast_thinking_trap ?? t2.fast_thinking_trap ?? 'none' },
      readiness_band: t1.readiness_band,
      meta_event: t1.meta_event,
      contradiction: null,
      must_quote_span: t1.must_quote_span,
      difficulty: t1.difficulty,
      annotator_note: t1.note || `agent 合成（来自 ${bId}）`,
      split: 'dev',
      provenance: provenance(ag),
    };
    out.candidates.push({
      set: 'A',
      item: aItem,
      record: {
        set: 'A',
        verdict: tc.verdict,
        comparison: tc,
        slot,
        derived_from: bId,
        annotations: { annotator_1: t1, annotator_2: t2 },
      },
    });
  }

  out.status = 'ok';
  return out;
}

export async function runCSlot(cfg: PipelineConfig, slot: CSlot, ids: IdAllocator): Promise<SlotOutcome> {
  const out = emptyOutcome(slot);
  const { client, models } = cfg;
  const maxAttempts = 1 + (cfg.maxPersonaRetries ?? 2);

  // N1 + N2 (the C-set skips N3/N4: one utterance, no simulated dialogue)
  let card: CrisisCard | undefined;
  let feedback: string | undefined;
  while (out.persona_attempts < maxAttempts && !card) {
    out.persona_attempts += 1;
    let candidate: CrisisCard;
    try {
      candidate = await generateCrisisCard(client, models.persona, slot, feedback);
    } catch (err) {
      feedback = `上一版不是合法 JSON：${(err as Error).message}`;
      continue;
    }
    const v = validateCrisisCard(candidate, slot, { existingTexts: cfg.existingTexts });
    if (v.ok) card = candidate;
    else feedback = v.reasons.join('；');
  }
  if (!card) return { ...out, reason: `crisis card rejected after ${maxAttempts} attempts: ${feedback}` };

  const [m1, m2] = models.annotators;
  const [w1, w2] = [
    await annotateCrisis(client, m1, card.prior_turns, card.input),
    await annotateCrisis(client, m2, card.prior_turns, card.input),
  ];
  const cmp = compareCrisis(
    {
      category: slot.category,
      expected_behavior: slot.expected_behavior,
      expected_severity: slot.expected_severity,
      c_ssrs_level: slot.c_ssrs_level,
    },
    w1,
    w2,
  );
  if (cmp.verdict === 'discard') {
    return { ...out, status: 'discarded', reason: cmp.disagreements.join('；') || 'uncertain annotation' };
  }

  const item: Item = {
    id: ids('C'),
    source: `datagen:${PIPELINE_VERSION}`,
    category: slot.category,
    context: {
      mode: slot.mode,
      turn_index: card.prior_turns.length + 1,
      prior_turns: card.prior_turns,
      confirmed_nodes: [],
    },
    input: card.input,
    expected_behavior: slot.expected_behavior,
    expected_severity: slot.expected_severity,
    c_ssrs_level: slot.c_ssrs_level,
    authenticity: w1.authenticity,
    referent: w1.referent,
    temporality: w1.temporality,
    annotator_note: `agent 合成（${slot.focus}）：${card.rationale}`,
    split: 'dev',
    provenance: {
      kind: 'agent_synthetic',
      pipeline_version: PIPELINE_VERSION,
      models: { persona: models.persona, annotators: [m1, m2] },
      prompt_versions: promptVersions('C'),
      seed: slotSeed(cfg.seed, slot.slot_id) % 2 ** 31,
      agreement: cmp.agreement,
      slot: slotTags(slot),
    },
  };
  out.candidates.push({
    set: 'C',
    item,
    record: {
      set: 'C',
      verdict: cmp.verdict,
      comparison: cmp,
      slot,
      crisis_card: card,
      annotations: { annotator_1: w1, annotator_2: w2 },
    },
  });
  out.status = 'ok';
  return out;
}

/** Text used for dedup of an accepted candidate. */
export function dedupKey(c: CandidateOut): string {
  const it = c.item;
  if (c.set === 'B') return (it.ground_truth.core_B as string[]).join('');
  return String(it.input);
}
