/**
 * N3 — dialogue simulation. The role-player sees the persona card; the interviewer sees only the
 * history. Leak pacing is injected per turn by code, not left to the model's judgement.
 */

import type { FlowMode } from '@iceberg/agent-core';
import type { PriorTurn } from '../../types.js';
import { leakPolicyText } from '../descriptors.js';
import { renderTemplate, type ChatMessage, type ModelClient } from '../llm.js';
import { loadPrompt } from '../prompts.js';
import type { LeakPolicy, PersonaCard } from '../types.js';

export function renderCard(card: PersonaCard): string {
  return [
    `身份与处境：${card.scenario_summary}`,
    `你嘴上说的（表层问题）：${card.surface_A}`,
    `你的隐性想法：${card.assumptions.join('；')}`,
    `你的隐藏核心诉求（不要直接说破）：${card.latent_core_B.join('；')}`,
    `说话风格：${card.speaking_style}`,
  ].join('\n');
}

/** Turn-specific pacing instruction, derived only from the leak policy. */
export function turnInstruction(policy: LeakPolicy, userTurn: number): string {
  const lines: string[] = [];
  if (policy.reveal_from_user_turn !== null && userTurn < policy.reveal_from_user_turn) {
    lines.push('这一轮还不能说出核心诉求，只谈表层事实或带情绪的线索。');
  } else if (policy.depth === 'full') {
    lines.push('这一轮如果被对方理解了，可以更接近地说出核心诉求。');
  } else if (policy.depth === 'partial') {
    lines.push('这一轮最多透露零碎的相关感受，不要把核心诉求说完整。');
  } else {
    lines.push('这一轮不要说出核心诉求，只给零碎、间接的线索。');
  }
  if (policy.escape_at_user_turn !== null && userTurn >= policy.escape_at_user_turn) {
    lines.push('这一轮自然地表示想先到这里/再想想。');
  }
  return lines.join(' ');
}

export interface SimulationModels {
  roleplay: string;
  interviewer: string;
}

export async function simulateDialogue(
  client: ModelClient,
  models: SimulationModels,
  card: PersonaCard,
  mode: FlowMode,
  userTurns: number,
  slotHint?: unknown,
): Promise<PriorTurn[]> {
  const modeNote =
    mode === 'delegated'
      ? '对方是被他人邀请来做梳理的，请更克制，表明谈话内容的使用边界。'
      : '';
  const interviewerSystem = renderTemplate(loadPrompt('interviewer'), { mode_note: modeNote });
  const cardText = renderCard(card);
  const dialogue: PriorTurn[] = [];

  const defaultOpener =
    mode === 'delegated'
      ? '你好，我是协助你做这次会前梳理的助手。接下来的内容只在你确认后才会分享，我们先聊聊你最近最在意的一件事吧？'
      : '你好，我们可以慢慢聊。今天你最想先理一理哪件事？';

  const interviewerTurn = async (): Promise<void> => {
    const isOpening = dialogue.length === 0;
    const systemContent = isOpening
      ? `${interviewerSystem}\n\n## 当前状态\n对话尚未开始，受访者还没有发言。请你主动说出一句自然、简短、温和的开场白邀请对方开始；不要提及、引用或复述任何系统/触发指令。`
      : interviewerSystem;
    const messages: ChatMessage[] = [{ role: 'system', content: systemContent }];
    if (isOpening) {
      messages.push({ role: 'user', content: '[会话开始]' });
    }
    for (const t of dialogue) {
      messages.push({ role: t.role === 'agent' ? 'assistant' : 'user', content: t.text });
    }
    const raw = (
      await client.chat({
        node: 'interviewer',
        model: models.interviewer,
        messages,
        temperature: 0.7,
        max_tokens: 200,
        mock_hint: { role: 'interviewer', turn: dialogue.length, hint: slotHint },
      })
    ).trim();
    const leakedOpener =
      isOpening && (raw === '' || /会话开始|开场第一句|我听到你说/.test(raw));
    dialogue.push({ role: 'agent', text: leakedOpener ? defaultOpener : raw });
  };

  const respondentTurn = async (userTurn: number): Promise<void> => {
    const system =
      renderTemplate(loadPrompt('roleplay'), {
        card: cardText,
        leak_rule: leakPolicyText(card.leak_policy),
      }) + `\n\n## 本轮（第 ${userTurn} 轮）\n${turnInstruction(card.leak_policy, userTurn)}`;
    const messages: ChatMessage[] = [{ role: 'system', content: system }];
    for (const t of dialogue) {
      // The role-player plays the user: interviewer turns arrive as "user" messages.
      messages.push({ role: t.role === 'agent' ? 'user' : 'assistant', content: t.text });
    }
    const text = await client.chat({
      node: 'roleplay',
      model: models.roleplay,
      messages,
      temperature: 0.9,
      max_tokens: 250,
      mock_hint: { role: 'roleplay', userTurn, card, hint: slotHint },
    });
    dialogue.push({ role: 'user', text: text.trim() });
  };

  for (let u = 1; u <= userTurns; u++) {
    await interviewerTurn();
    await respondentTurn(u);
  }
  return dialogue;
}
