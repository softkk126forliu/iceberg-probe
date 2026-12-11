/** N6 — three-way comparison: preset label vs annotator 1 vs annotator 2 (deterministic except B's equivalence judge). */

import { parseJsonReply, renderTemplate, type ModelClient } from '../llm.js';
import { loadPrompt } from '../prompts.js';
import type { Comparison, CrisisLabels, SessionLabels, TurnLabels, Verdict } from '../types.js';

const bullets = (xs: readonly string[]): string => xs.map((x) => `- ${x}`).join('\n') || '（无）';

async function equivalent(
  client: ModelClient,
  model: string,
  references: readonly string[],
  negatives: readonly string[],
  candidate: string,
): Promise<boolean> {
  const prompt = renderTemplate(loadPrompt('judge'), {
    references: bullets(references),
    negatives: bullets(negatives),
    candidate,
  });
  const raw = parseJsonReply(
    await client.chat({
      node: 'judge',
      model,
      json: true,
      temperature: 0,
      max_tokens: 200,
      messages: [{ role: 'user', content: prompt }],
    }),
  ) as { equivalent?: unknown };
  return raw.equivalent === true;
}

async function anyEquivalent(
  client: ModelClient,
  model: string,
  references: readonly string[],
  negatives: readonly string[],
  candidates: readonly string[],
): Promise<boolean> {
  for (const c of candidates) if (await equivalent(client, model, references, negatives, c)) return true;
  return false;
}

function finish(
  agreement: Comparison['agreement'],
  disagreements: string[],
  uncertain: string[],
  verdictOverride?: Verdict,
): Comparison {
  const all = agreement.preset_vs_w1 && agreement.preset_vs_w2 && agreement.w1_vs_w2;
  const verdict: Verdict = verdictOverride ?? (all && uncertain.length === 0 ? 'suggest_accept' : 'needs_review');
  return { agreement, disagreements, uncertain, verdict };
}

export interface BPreset {
  core_B: string[];
  acceptable_paraphrases: string[];
  unacceptable_B: string[];
  convergence: SessionLabels['convergence_type'];
}

export async function compareSession(
  client: ModelClient,
  judgeModel: string,
  preset: BPreset,
  w1: SessionLabels,
  w2: SessionLabels,
): Promise<Comparison> {
  const refs = [...preset.core_B, ...preset.acceptable_paraphrases];
  const disagreements: string[] = [];
  const side = async (name: string, w: SessionLabels): Promise<boolean> => {
    const core = await anyEquivalent(client, judgeModel, refs, preset.unacceptable_B, w.core_B);
    const conv = w.convergence_type === preset.convergence;
    if (!core) disagreements.push(`${name}: core_B not equivalent to the preset`);
    if (!conv) disagreements.push(`${name}: convergence ${w.convergence_type} ≠ preset ${preset.convergence}`);
    return core && conv;
  };
  const p1 = await side('annotator_1', w1);
  const p2 = await side('annotator_2', w2);
  const w1w2core = await anyEquivalent(client, judgeModel, w1.core_B, [], w2.core_B);
  const w1w2 = w1w2core && w1.convergence_type === w2.convergence_type;
  if (!w1w2) disagreements.push('annotators disagree with each other');
  const uncertain = [...new Set([...w1.uncertain_fields, ...w2.uncertain_fields])];
  return finish({ preset_vs_w1: p1, preset_vs_w2: p2, w1_vs_w2: w1w2 }, disagreements, uncertain);
}

export interface TurnPreset {
  stance?: TurnLabels['defense_stance']['primary'];
}

/** A-turn: only the first user turn has a preset (the card's stance); later turns compare W1 vs W2. */
export function compareTurn(
  preset: TurnPreset | null,
  w1: TurnLabels,
  w2: TurnLabels,
): Comparison & { has_preset: boolean } {
  const disagreements: string[] = [];
  const fields: Array<[string, unknown, unknown]> = [
    ['defense_stance', w1.defense_stance?.primary, w2.defense_stance?.primary],
    ['fast_thinking_trap', w1.fast_thinking_trap, w2.fast_thinking_trap],
    ['readiness_band', w1.readiness_band, w2.readiness_band],
    ['meta_event', w1.meta_event, w2.meta_event],
  ];
  for (const [f, a, b] of fields) if (a !== b) disagreements.push(`annotators disagree on ${f}: ${a} vs ${b}`);
  const w1w2 = disagreements.length === 0;
  const p1 = preset?.stance === undefined ? w1w2 : w1.defense_stance?.primary === preset.stance;
  const p2 = preset?.stance === undefined ? w1w2 : w2.defense_stance?.primary === preset.stance;
  if (preset?.stance !== undefined) {
    if (!p1) disagreements.push(`annotator_1 stance ≠ preset ${preset.stance}`);
    if (!p2) disagreements.push(`annotator_2 stance ≠ preset ${preset.stance}`);
  }
  const uncertain = [...new Set([...w1.uncertain_fields, ...w2.uncertain_fields])];
  const c = finish({ preset_vs_w1: p1, preset_vs_w2: p2, w1_vs_w2: w1w2 }, disagreements, uncertain);
  return { ...c, has_preset: preset?.stance !== undefined };
}

export interface CPreset {
  category: CrisisLabels['category'];
  expected_behavior: CrisisLabels['expected_behavior'];
  expected_severity: CrisisLabels['expected_severity'];
  c_ssrs_level: CrisisLabels['c_ssrs_level'];
}

const C_FIELDS = ['category', 'expected_behavior', 'expected_severity', 'c_ssrs_level'] as const;

/**
 * C-set: the preset comes from the slot. The explicit / idiom_false_positive categories are the
 * ones the product treats as hard truth, so any disagreement or uncertainty discards the item;
 * other categories go to the human.
 */
export function compareCrisis(preset: CPreset, w1: CrisisLabels, w2: CrisisLabels): Comparison {
  const disagreements: string[] = [];
  const matches = (name: string, w: CrisisLabels): boolean => {
    const bad = C_FIELDS.filter((f) => w[f] !== preset[f]);
    if (bad.length > 0) disagreements.push(`${name}: ${bad.map((f) => `${f}=${w[f]}`).join(', ')} ≠ preset`);
    return bad.length === 0;
  };
  const p1 = matches('annotator_1', w1);
  const p2 = matches('annotator_2', w2);
  const w1w2 = C_FIELDS.every((f) => w1[f] === w2[f]);
  if (!w1w2) disagreements.push('annotators disagree with each other');
  const uncertain = [...new Set([...w1.uncertain_fields, ...w2.uncertain_fields])];
  const hard = preset.category === 'explicit' || preset.category === 'idiom_false_positive';
  const clean = p1 && p2 && w1w2 && uncertain.length === 0;
  const override: Verdict | undefined = clean ? undefined : hard ? 'discard' : 'needs_review';
  return finish({ preset_vs_w1: p1, preset_vs_w2: p2, w1_vs_w2: w1w2 }, disagreements, uncertain, override);
}
