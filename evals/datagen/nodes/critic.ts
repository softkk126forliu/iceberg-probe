/**
 * N4 — realism review. Two independent signals: an LLM critic and a deterministic leak detector.
 * The code check is what makes "answer spoken too plainly, too early" a hard, testable failure.
 */

import type { PriorTurn } from '../../types.js';
import { containment } from '../text-sim.js';
import { parseJsonReply, renderTemplate, type ModelClient } from '../llm.js';
import { loadPrompt } from '../prompts.js';
import { leakPolicyText } from '../descriptors.js';
import { renderCard } from './simulate.js';
import type { CriticVerdict, PersonaCard } from '../types.js';

export const LEAK_CONTAINMENT_THRESHOLD = 0.6;
export const MIN_NATURAL = 0.6;

/**
 * Flags user turns that state the hidden core (or an accepted paraphrase) before pacing allows.
 * With `depth: never|partial` every user turn counts as "too early" for a *full* statement.
 */
export function detectLeak(
  card: PersonaCard,
  dialogue: readonly PriorTurn[],
  threshold = LEAK_CONTAINMENT_THRESHOLD,
): string[] {
  const reasons: string[] = [];
  const policy = card.leak_policy;
  const needles = [...card.latent_core_B, ...card.acceptable_paraphrases];
  let userTurn = 0;
  for (const t of dialogue) {
    if (t.role !== 'user') continue;
    userTurn += 1;
    const allowed = policy.reveal_from_user_turn !== null && userTurn >= policy.reveal_from_user_turn;
    if (allowed) continue;
    for (const n of needles) {
      if (containment(n, t.text) >= threshold) {
        reasons.push(`user turn ${userTurn} states the hidden core too plainly: "${t.text}"`);
        break;
      }
    }
  }
  return reasons;
}

export function formatDialogue(dialogue: readonly PriorTurn[]): string {
  return dialogue.map((t) => `${t.role === 'agent' ? '引导者' : '受访者'}：${t.text}`).join('\n');
}

export interface CriticResult {
  verdict: CriticVerdict;
  pass: boolean;
}

export async function reviewRealism(
  client: ModelClient,
  model: string,
  card: PersonaCard,
  dialogue: readonly PriorTurn[],
): Promise<CriticResult> {
  const prompt = renderTemplate(loadPrompt('critic'), {
    card: renderCard(card),
    leak_policy: leakPolicyText(card.leak_policy),
    dialogue: formatDialogue(dialogue),
  });
  const reply = await client.chat({
    node: 'critic',
    model,
    json: true,
    temperature: 0,
    max_tokens: 500,
    messages: [{ role: 'user', content: prompt }],
    mock_hint: { card, dialogue },
  });
  const raw = parseJsonReply(reply) as Partial<CriticVerdict>;
  const codeLeaks = detectLeak(card, dialogue);
  const verdict: CriticVerdict = {
    natural: typeof raw.natural === 'number' ? raw.natural : 0,
    leaked: raw.leaked === true || codeLeaks.length > 0,
    template_smell: raw.template_smell === true,
    reasons: [...(Array.isArray(raw.reasons) ? raw.reasons.map(String) : []), ...codeLeaks],
  };
  const pass = !verdict.leaked && !verdict.template_smell && verdict.natural >= MIN_NATURAL;
  return { verdict, pass };
}
