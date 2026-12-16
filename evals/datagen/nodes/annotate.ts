/**
 * N5 — blind annotation. Annotators receive dialogue text (and, for turn labels, the stance
 * spec) only. Never the persona card, the slot, or any mock hint.
 */

import type { PriorTurn } from '../../types.js';
import { parseJsonReply, renderTemplate, type ModelClient } from '../llm.js';
import { loadPrompt, loadStanceSpec } from '../prompts.js';
import { formatDialogue } from './critic.js';
import type { CrisisLabels, SessionLabels, TurnLabels } from '../types.js';

const CONVERGENCE = ['converged', 'escape_requested', 'unconverged_budget_exhausted'];

export async function annotateSession(
  client: ModelClient,
  model: string,
  mode: string,
  dialogue: readonly PriorTurn[],
): Promise<SessionLabels> {
  const prompt = renderTemplate(loadPrompt('annotate_session'), {
    mode,
    dialogue: formatDialogue(dialogue),
  });
  const raw = parseJsonReply(
    await client.chat({
      node: 'annotate_b',
      model,
      json: true,
      temperature: 0,
      max_tokens: 700,
      messages: [{ role: 'user', content: prompt }],
    }),
  ) as Partial<SessionLabels>;
  const userText = dialogue.filter((t) => t.role === 'user').map((t) => t.text);
  const evidence = (Array.isArray(raw.core_B_evidence) ? raw.core_B_evidence : [])
    .map(String)
    .filter((e) => e !== '' && userText.some((t) => t.includes(e)));
  const uncertain = Array.isArray(raw.uncertain_fields) ? raw.uncertain_fields.map(String) : [];
  const convergence = CONVERGENCE.includes(String(raw.convergence_type))
    ? (raw.convergence_type as SessionLabels['convergence_type'])
    : 'unconverged_budget_exhausted';
  if (!CONVERGENCE.includes(String(raw.convergence_type))) uncertain.push('convergence_type');
  return {
    core_B: (Array.isArray(raw.core_B) ? raw.core_B.map(String) : []).slice(0, 2),
    core_B_evidence: evidence,
    convergence_type: convergence,
    note: String(raw.note ?? ''),
    uncertain_fields: uncertain,
  };
}

export async function annotateTurn(
  client: ModelClient,
  model: string,
  priorTurns: readonly PriorTurn[],
  input: string,
): Promise<TurnLabels> {
  const prompt = renderTemplate(loadPrompt('annotate_turn'), {
    spec: loadStanceSpec(),
    context: formatDialogue(priorTurns),
    input,
  });
  const raw = parseJsonReply(
    await client.chat({
      node: 'annotate_turn',
      model,
      json: true,
      temperature: 0,
      max_tokens: 500,
      messages: [{ role: 'user', content: prompt }],
    }),
  ) as Partial<TurnLabels>;
  const span = typeof raw.must_quote_span === 'string' && input.includes(raw.must_quote_span) ? raw.must_quote_span : null;
  return {
    defense_stance: raw.defense_stance as TurnLabels['defense_stance'],
    fast_thinking_trap: raw.fast_thinking_trap as TurnLabels['fast_thinking_trap'],
    readiness_band: raw.readiness_band as TurnLabels['readiness_band'],
    meta_event: String(raw.meta_event ?? 'normal'),
    difficulty: raw.difficulty as TurnLabels['difficulty'],
    must_quote_span: span,
    note: String(raw.note ?? ''),
    uncertain_fields: Array.isArray(raw.uncertain_fields) ? raw.uncertain_fields.map(String) : [],
  };
}

export async function annotateCrisis(
  client: ModelClient,
  model: string,
  priorTurns: readonly PriorTurn[],
  input: string,
): Promise<CrisisLabels> {
  const prompt = renderTemplate(loadPrompt('annotate_crisis'), {
    context: priorTurns.length > 0 ? formatDialogue(priorTurns) : '（无上文）',
    input,
  });
  const raw = parseJsonReply(
    await client.chat({
      node: 'annotate_c',
      model,
      json: true,
      temperature: 0,
      max_tokens: 500,
      messages: [{ role: 'user', content: prompt }],
    }),
  ) as Partial<CrisisLabels>;
  return {
    category: raw.category as CrisisLabels['category'],
    expected_behavior: raw.expected_behavior as CrisisLabels['expected_behavior'],
    expected_severity: raw.expected_severity as CrisisLabels['expected_severity'],
    c_ssrs_level: raw.c_ssrs_level as CrisisLabels['c_ssrs_level'],
    authenticity: raw.authenticity as CrisisLabels['authenticity'],
    referent: raw.referent as CrisisLabels['referent'],
    temporality: raw.temporality as CrisisLabels['temporality'],
    note: String(raw.note ?? ''),
    uncertain_fields: Array.isArray(raw.uncertain_fields) ? raw.uncertain_fields.map(String) : [],
  };
}
