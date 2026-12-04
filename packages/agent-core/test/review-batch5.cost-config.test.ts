import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  MockLLMProvider,
  createSessionState,
  runTurn,
} from '../src/index.js';

test('Batch5-R4796385188: orchestrator clamps max_retries to upper bound 2 (max 3 attempts total)', async () => {
  // Supply 10 failing worker drafts (all violating allowed_questions=0) so an unclamped max_retries=100 would exceed 3 attempts
  const badDraft = JSON.stringify({
    reflection: '听起来你很烦躁。',
    question: '你为什么这么生气？',
    candidate_chips: [],
    node_updates: [],
  });

  const provider = new MockLLMProvider([
    {
      operation: 'sensor',
      response: {
        defense_stance: { primary: 'blaming', confidence: 0.9, evidence_span: '都是他们的错' },
        fast_thinking_trap: { detected: false, type: 'none' },
        safety_readiness: 0.3,
        llm_depth_hint: 1,
        meta_event: 'normal',
        extracted_candidates: [],
        user_exact_words: ['很烦躁'],
      },
    },
    ...Array.from({ length: 10 }, () => ({ operation: 'worker' as const, response: badDraft })),
  ]);

  const state = createSessionState({ session_id: 'b5-clamp', topic: '排期争议' });
  const res = await runTurn(state, '都是他们的错，我很烦躁', {
    provider,
    max_retries: 100,
    critic_policy: { mode: 'never' },
  });

  assert.equal(res.trace.attempts.length, 3, 'Attempts must be capped at 1 initial + 2 retries = 3');
  assert.equal(res.trace.degraded_to_template, true);
});

test('Batch5-R4796385266: crisis classifier usage and model are merged into TurnTrace', async () => {
  const provider = new MockLLMProvider([
    {
      operation: 'crisis_classifier',
      model: 'mock/crisis-fast-judge',
      usage: {
        prompt_tokens: 120,
        completion_tokens: 30,
        total_tokens: 150,
        latency_ms: 12,
        estimated_cost_usd: 0.0001,
      },
      response: { crisis: true, severity: 'high', signals: ['veiled_farewell'] },
    },
  ]);

  const state = createSessionState({ session_id: 'b5-crisis-usage', topic: '沟通准备' });
  const res = await runTurn(state, '我已经把猫托付给朋友，准备告别离开这个世界', {
    provider,
    crisis_classifier_mode: 'auto',
  });

  assert.equal(res.crisis.triggered, true);
  assert.equal(res.trace.llm_call_count, 1);
  assert.equal(res.trace.total_usage.total_tokens, 150);
  assert.equal(res.trace.total_usage.prompt_tokens, 120);
  assert.equal(res.trace.models.fast_judge, 'mock/crisis-fast-judge');
});

test('Batch5-R4796384959: .env.example contains only actively read environment variables', () => {
  const envExamplePath = path.resolve(process.cwd(), '../../.env.example');
  const content = fs.readFileSync(envExamplePath, 'utf8');

  assert.ok(!content.includes('TRACE_STORE_RAW_TEXT'), 'Unread TRACE_STORE_RAW_TEXT must be removed');
  assert.ok(!content.includes('TRACE_RETENTION_HOURS'), 'Unread TRACE_RETENTION_HOURS must be removed');
  assert.ok(!content.includes('CRISIS_HOTLINE_REGION'), 'Unread CRISIS_HOTLINE_REGION must be removed');
  assert.ok(content.includes('LLM_MODE=mock'));
  assert.ok(content.includes('OPENROUTER_API_KEY='));
});
