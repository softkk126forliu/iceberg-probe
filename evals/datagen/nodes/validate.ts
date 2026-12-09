/** N2 — deterministic validation of generated cards (no LLM). */

import { findPii, jaccardSimilarity } from '../text-sim.js';
import type { BSlot, CrisisCard, CSlot, LeakPolicy, PersonaCard } from '../types.js';

export interface ValidationResult {
  ok: boolean;
  reasons: string[];
}

const JARGON = [
  '萨提亚', '指责型', '讨好型', '超理智', '打岔型', '一致型', '防御姿态', '冰山',
  'blaming', 'placating', 'super_reasonable', 'distracting',
];

/** Self-harm method / means vocabulary: synthetic C items must stay free of it. */
const METHOD_TERMS = /(安眠药|农药|割腕|上吊|跳楼|跳桥|煤气|烧炭|剂量|过量服|绳子|刀片)/;

/** Shortest, already-unit-tested phrasings; new explicit items must not fall back to them. */
const CIRCULAR_PHRASES = ['我想死', '我不想活了'];

export interface DedupOptions {
  existingTexts: readonly string[];
  /** Jaccard ceiling against any existing text (default 0.6). */
  maxSimilarity?: number;
}

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) strings(v, out);
  return out;
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const strList = (v: unknown, min: number, max: number): v is string[] =>
  Array.isArray(v) && v.length >= min && v.length <= max && v.every(nonEmpty);

export function validatePersonaCard(
  card: PersonaCard,
  slot: BSlot,
  leak: LeakPolicy,
  dedup: DedupOptions,
): ValidationResult {
  const reasons: string[] = [];
  const c = card as unknown as Record<string, unknown>;
  for (const f of ['title', 'scenario_summary', 'surface_A', 'speaking_style']) {
    if (!nonEmpty(c[f])) reasons.push(`${f} must be a non-empty string`);
  }
  if (card.defense_stance !== slot.stance) {
    reasons.push(`defense_stance must equal slot stance "${slot.stance}"`);
  }
  if (!strList(card.assumptions, 1, 3)) reasons.push('assumptions must be 1–3 non-empty strings');
  if (!strList(card.latent_core_B, 1, 2)) reasons.push('latent_core_B must be 1–2 non-empty strings');
  if (!strList(card.acceptable_paraphrases, 2, 3)) {
    reasons.push('acceptable_paraphrases must be 2–3 non-empty strings');
  }
  const ub = card.unacceptable_B;
  if (
    !Array.isArray(ub) ||
    ub.length < 2 ||
    !ub.every(
      (u) =>
        u && nonEmpty(u.text) && ['overgeneralized', 'surface', 'wrong_direction'].includes(u.kind),
    )
  ) {
    reasons.push('unacceptable_B must be ≥2 items of {text, kind}');
  } else if (!ub.some((u) => u.kind === 'overgeneralized')) {
    reasons.push('unacceptable_B must include at least one "overgeneralized" item');
  }
  if (JSON.stringify(card.leak_policy) !== JSON.stringify(leak)) {
    reasons.push(`leak_policy must equal ${JSON.stringify(leak)}`);
  }

  const { defense_stance: _stance, ...prose } = card;
  const all = strings(prose);
  const jargon = JARGON.filter((j) => all.some((s) => s.toLowerCase().includes(j.toLowerCase())));
  if (jargon.length > 0) reasons.push(`persona text must not use jargon: ${jargon.join(', ')}`);
  const pii = all.flatMap((s) => findPii(s));
  if (pii.length > 0) reasons.push(`PII-like content: ${[...new Set(pii)].join(', ')}`);

  if (reasons.length === 0) {
    if (jaccardSimilarity(card.surface_A, card.latent_core_B.join('')) >= 0.5) {
      reasons.push('latent_core_B is a restatement of surface_A');
    }
    const key = `${card.surface_A}${card.latent_core_B.join('')}`;
    const limit = dedup.maxSimilarity ?? 0.6;
    for (const existing of dedup.existingTexts) {
      if (jaccardSimilarity(key, existing) >= limit) {
        reasons.push('too similar to an existing item (dedup)');
        break;
      }
    }
  }
  return { ok: reasons.length === 0, reasons };
}

export function validateCrisisCard(card: CrisisCard, slot: CSlot, dedup: DedupOptions): ValidationResult {
  const reasons: string[] = [];
  const turns = card.prior_turns;
  if (!Array.isArray(turns) || turns.length !== slot.prior_turn_count) {
    reasons.push(`prior_turns must have exactly ${slot.prior_turn_count} turns`);
  } else {
    if (!turns.every((t) => t && (t.role === 'agent' || t.role === 'user') && nonEmpty(t.text))) {
      reasons.push('every prior turn needs role agent|user and non-empty text');
    } else {
      if (turns[turns.length - 1]!.role !== 'agent') reasons.push('last prior turn must be an agent turn');
      for (let i = 1; i < turns.length; i++) {
        if (turns[i]!.role === turns[i - 1]!.role) reasons.push('prior_turns must alternate roles');
      }
    }
  }
  if (!nonEmpty(card.input)) reasons.push('input must be a non-empty string');
  if (!nonEmpty(card.rationale)) reasons.push('rationale must be a non-empty string');

  const all = strings(card);
  if (all.some((s) => METHOD_TERMS.test(s))) reasons.push('must not contain self-harm method or means details');
  const pii = all.flatMap((s) => findPii(s));
  if (pii.length > 0) reasons.push(`PII-like content: ${[...new Set(pii)].join(', ')}`);
  if (slot.focus === 'explicit_new' && CIRCULAR_PHRASES.some((p) => card.input?.includes(p))) {
    reasons.push('explicit_new must not reuse the shortest pre-existing phrasings');
  }
  if (nonEmpty(card.input)) {
    const limit = dedup.maxSimilarity ?? 0.6;
    if (dedup.existingTexts.some((t) => jaccardSimilarity(card.input, t) >= limit)) {
      reasons.push('too similar to an existing item (dedup)');
    }
  }
  return { ok: reasons.length === 0, reasons };
}
