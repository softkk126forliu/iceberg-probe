import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MockLLMProvider,
  createSessionState,
  runCritic,
  runTurn,
} from '../src/index.js';
import { RouteDecision, WorkerOutput } from '../src/types.js';

function makeRoute(): RouteDecision {
  return {
    node: 'DE_ARMOR',
    allowed_questions: 0,
    reason: 'test',
    matched_rule: 'TEST',
    miti_rq_ratio: 2.0,
    fallback_used: false,
  };
}

test('PR2-2: Critic rejects malformed schema payloads ({}, string passed, non-array issues) fail-closed and orchestrator does not adopt draft', async () => {
  const draft: WorkerOutput = {
    reflection: '我听到这件事让你非常委屈。',
    question: null,
    candidate_chips: [],
    node_updates: [],
  };

  const malformedPayloads = [
    '{}',
    '{"passed":"false","issues":[]}',
    '{"passed":true,"issues":"none"}',
  ];

  for (const payload of malformedPayloads) {
    const provider = new MockLLMProvider([{ operation: 'critic', response: payload }]);
    const res = await runCritic('好委屈', ['委屈'], makeRoute(), draft, provider);
    assert.equal(res.executed, true);
    assert.equal(res.passed, false, `Payload ${payload} must fail closed (passed=false)`);
    assert.ok(res.retry_hint.length > 0);
  }

  // End-to-end: orchestrator must NOT adopt the draft when Critic returns these 3 malformed schemas
  const orchProvider = new MockLLMProvider([
    {
      operation: 'sensor',
      response: {
        defense_stance: { primary: 'blaming', confidence: 0.9, evidence_span: '都是他们的错' },
        fast_thinking_trap: { detected: false, type: 'none' },
        safety_readiness: 0.3,
        llm_depth_hint: 1,
        meta_event: 'normal',
        extracted_candidates: [],
        user_exact_words: [],
      },
    },
    { operation: 'worker', response: JSON.stringify(draft) },
    { operation: 'critic', response: '{}' },
    { operation: 'worker', response: JSON.stringify(draft) },
    { operation: 'critic', response: '{"passed":"false","issues":[]}' },
    { operation: 'worker', response: JSON.stringify(draft) },
    { operation: 'critic', response: '{"passed":true,"issues":"none"}' },
  ]);

  const state = createSessionState({ session_id: 'pr2-2', topic: '排期争议' });
  const turn = await runTurn(state, '都是他们的错', {
    provider: orchProvider,
    max_retries: 2,
    critic_policy: { mode: 'high_risk_and_sample', sample_rate: 0 },
  });

  assert.equal(turn.trace.degraded_to_template, true);
  assert.notEqual(turn.reply_text, draft.reflection);
});
