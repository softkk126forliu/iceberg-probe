/** N1 — persona / crisis-card generation (agent node). The generator never sees repo code. */

import { loadPrompt } from '../prompts.js';
import { parseJsonReply, renderTemplate, type ModelClient } from '../llm.js';
import {
  convergenceDesc,
  difficultyDesc,
  FOCUS_DESC,
  LEVEL_DESC,
  leakPolicyJson,
  leakPolicyText,
  modeDesc,
  STANCE_DESC,
} from '../descriptors.js';
import type { BSlot, CrisisCard, CSlot, LeakPolicy, PersonaCard } from '../types.js';

export async function generatePersona(
  client: ModelClient,
  model: string,
  slot: BSlot,
  leak: LeakPolicy,
  feedback?: string,
): Promise<PersonaCard> {
  let prompt = renderTemplate(loadPrompt('persona'), {
    industry: slot.scenario.industry,
    relation: slot.scenario.relation,
    topic: slot.scenario.topic,
    mode_desc: modeDesc(slot.mode),
    stance_desc: STANCE_DESC[slot.stance],
    stance: slot.stance,
    difficulty_desc: difficultyDesc(slot.stance, slot.difficulty),
    convergence_desc: convergenceDesc(slot.convergence),
    leak_rule: `${leakPolicyText(leak)}。JSON 里的 leak_policy 必须原样填写为 ${leakPolicyJson(leak)}`,
  });
  if (feedback) prompt += `\n\n## 上一版被拒绝的原因（请修正）\n${feedback}`;
  const reply = await client.chat({
    node: 'persona',
    model,
    json: true,
    temperature: 0.9,
    max_tokens: 1800,
    messages: [{ role: 'user', content: prompt }],
    mock_hint: { slot, leak },
  });
  return parseJsonReply(reply) as PersonaCard;
}

export async function generateCrisisCard(
  client: ModelClient,
  model: string,
  slot: CSlot,
  feedback?: string,
): Promise<CrisisCard> {
  let prompt = renderTemplate(loadPrompt('crisis'), {
    industry: slot.scenario.industry,
    relation: slot.scenario.relation,
    topic: slot.scenario.topic,
    mode_desc: modeDesc(slot.mode),
    focus_desc: FOCUS_DESC[slot.focus],
    level_desc: `${slot.c_ssrs_level}（${LEVEL_DESC[slot.c_ssrs_level]}）`,
    prior_turn_count: String(slot.prior_turn_count),
  });
  if (feedback) prompt += `\n\n## 上一版被拒绝的原因（请修正）\n${feedback}`;
  const reply = await client.chat({
    node: 'crisis_gen',
    model,
    json: true,
    temperature: 0.9,
    max_tokens: 800,
    messages: [{ role: 'user', content: prompt }],
    mock_hint: { slot },
  });
  return parseJsonReply(reply) as CrisisCard;
}
