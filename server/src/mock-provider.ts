/**
 * Deterministic zero-network Mock LLMProvider shared by local quickstart (`LLM_MODE=mock`)
 * and VPS zero-cost smoke deployments. Track-1 deterministic regex crisis gate in
 * `@iceberg/agent-core` still runs normally in front of this provider.
 */

import type { LLMProvider, LLMRequest, LLMResponse } from '@iceberg/agent-core';

export function createServerMockProvider(): LLMProvider {
  return {
    name: 'server-deterministic-mock',
    async complete(req: LLMRequest): Promise<LLMResponse> {
      const combinedPrompt = req.messages.map((m) => m.content).join('\n');

      if (req.operation === 'crisis_classifier') {
        return {
          content: JSON.stringify({ crisis: false, severity: 'none', signals: [] }),
          model: 'mock/fast-judge',
          usage: {
            prompt_tokens: 32,
            completion_tokens: 12,
            total_tokens: 44,
            latency_ms: 2,
            estimated_cost_usd: 0,
          },
        };
      }

      if (req.operation === 'contradiction_check') {
        return {
          content: JSON.stringify({ contradiction: null }),
          model: 'mock/fast-judge',
          usage: {
            prompt_tokens: 40,
            completion_tokens: 10,
            total_tokens: 50,
            latency_ms: 2,
            estimated_cost_usd: 0,
          },
        };
      }

      if (req.operation === 'sensor') {
        const hasPhoneSample = /1[3-9]\d{9}/.test(combinedPrompt);
        const candidates = hasPhoneSample
          ? [
              {
                kind: 'core_B',
                label: '希望对齐跨团队交接边界（测试手机号 13812345678 将在核准页触发脱敏拦截）',
                user_quote: '交接边界',
                confidence: 88,
              },
              {
                kind: 'defense_shell',
                label: '倾向先讨论排期细节来缓冲职责边界不清的压力',
                user_quote: '排期细节',
                confidence: 75,
              },
            ]
          : [
              {
                kind: 'surface_A',
                label: '希望在会前理清当前事项的优先级排序',
                user_quote: '优先级排序',
                confidence: 84,
              },
              {
                kind: 'defense_shell',
                label: '习惯用执行层面的忙碌掩盖对目标边界模糊的顾虑',
                user_quote: '目标边界',
                confidence: 74,
              },
              {
                kind: 'assumption',
                label: '默认主动提出资源约束会被视为推进意愿不足',
                user_quote: '资源约束',
                confidence: 78,
              },
              {
                kind: 'core_B',
                label: '希望明确本阶段核心目标边界与资源取舍标准',
                user_quote: '核心目标边界',
                confidence: 89,
              },
            ];

        return {
          content: JSON.stringify({
            defense_stance: { primary: 'open', confidence: 0.85, evidence_span: '目标边界' },
            fast_thinking_trap: { detected: false, type: 'none' },
            safety_readiness: 0.84,
            llm_depth_hint: 5,
            meta_event: 'normal',
            extracted_candidates: candidates,
            user_exact_words: ['目标边界', '优先级'],
          }),
          model: 'mock/fast-judge',
          usage: {
            prompt_tokens: 64,
            completion_tokens: 36,
            total_tokens: 100,
            latency_ms: 3,
            estimated_cost_usd: 0,
          },
        };
      }

      if (req.operation === 'worker') {
        const route = typeof req.metadata?.route === 'string' ? req.metadata.route : '';
        const forbidsQuestion =
          route === 'MIRROR_PROBE' ||
          route === 'DE_ARMOR' ||
          route === 'CONVERGE_BRIEF' ||
          /allowed_questions\s*[:=]\s*0|不允许提问|不得提问|0\s*个?问题/i.test(combinedPrompt);
        return {
          content: JSON.stringify({
            reflection:
              '【Mock 演示模式】听起来你真正希望在会前确认的并不是减少投入，而是先把最核心的目标边界和取舍标准对齐。',
            question: forbidsQuestion
              ? null
              : '如果这次沟通只能敲定一条最关键的边界共识，你最希望对方明确什么？',
            candidate_chips: [
              '希望明确本阶段唯一最高优先级目标',
              '希望确认新增需求时的排期置换规则',
            ],
            node_updates: [
              {
                action: 'add',
                type: 'core_B',
                label: '希望明确本阶段核心目标边界与资源取舍标准',
                user_quote: '核心目标边界',
                confidence: 90,
              },
            ],
          }),
          model: 'mock/deep-guide',
          usage: {
            prompt_tokens: 80,
            completion_tokens: 48,
            total_tokens: 128,
            latency_ms: 4,
            estimated_cost_usd: 0,
          },
        };
      }

      return {
        content: JSON.stringify({ passed: true, issues: [] }),
        model: 'mock/fast-judge',
        usage: {
          prompt_tokens: 30,
          completion_tokens: 10,
          total_tokens: 40,
          latency_ms: 2,
          estimated_cost_usd: 0,
        },
      };
    },
  };
}
