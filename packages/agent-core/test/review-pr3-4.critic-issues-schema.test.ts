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

const sampleDraft: WorkerOutput = {
  reflection: '我听到你对这件事有很多顾虑。',
  question: null,
  candidate_chips: [],
  node_updates: [],
};

test('PR3-4: Critic fails closed on malformed issues elements (null, unknown type, missing/invalid severity) while allowing omitted explanation', async () => {
  const invalidPayloads = [
    '{"passed":true,"issues":[null]}',
    '{"passed":true,"issues":[{"type":"unknown","severity":"high"}]}',
    '{"passed":true,"issues":[{"type":"leading_words"}]}',
    '{"passed":true,"issues":[{"type":"leading_words","severity":"medium"}]}',
  ];

  for (const payload of invalidPayloads) {
    const provider = new MockLLMProvider([{ operation: 'critic', response: payload }]);
    const res = await runCritic('有顾虑', ['顾虑'], makeRoute(), sampleDraft, provider);
    assert.equal(res.executed, true);
    assert.equal(
      res.passed,
      false,
      `Malformed issues element in ${payload} must fail closed (passed=false)`,
    );
  }

  // Valid enum type + valid severity 'low' + omitted explanation -> allowed, defaults explanation to '' and passes
  const omittedExplanationProvider = new MockLLMProvider([
    {
      operation: 'critic',
      response: '{"passed":true,"issues":[{"type":"leading_words","severity":"low"}]}',
    },
  ]);
  const okRes = await runCritic(
    '有顾虑',
    ['顾虑'],
    makeRoute(),
    sampleDraft,
    omittedExplanationProvider,
  );
  assert.equal(okRes.executed, true);
  assert.equal(okRes.passed, true);
  assert.equal(okRes.issues.length, 1);
  assert.equal(okRes.issues[0]?.type, 'leading_words');
  assert.equal(okRes.issues[0]?.severity, 'low');
  assert.equal(okRes.issues[0]?.explanation, '');
});

test('PR4-6: orchestrator runTurn rejects worker draft when Critic returns malformed issues elements (null / unknown type / missing severity)', async () => {
  const provider = new MockLLMProvider([
    {
      operation: 'sensor',
      response: {
        defense_stance: { primary: 'blaming', confidence: 0.9, evidence_span: '全是他们的错' },
        fast_thinking_trap: { detected: false, type: 'none' },
        safety_readiness: 0.3,
        llm_depth_hint: 1,
        meta_event: 'normal',
        extracted_candidates: [],
        user_exact_words: [],
      },
    },
    { operation: 'worker', response: JSON.stringify(sampleDraft) },
    { operation: 'critic', response: '{"passed":true,"issues":[null]}' },
    { operation: 'worker', response: JSON.stringify(sampleDraft) },
    { operation: 'critic', response: '{"passed":true,"issues":[{"type":"unknown","severity":"high"}]}' },
    { operation: 'worker', response: JSON.stringify(sampleDraft) },
    { operation: 'critic', response: '{"passed":true,"issues":[{"type":"leading_words"}]}' },
  ]);

  const state = createSessionState({ session_id: 'pr4-6', topic: '排期争议' });
  const res = await runTurn(state, '全是他们的错', {
    provider,
    max_retries: 2,
    critic_policy: { mode: 'high_risk_and_sample', sample_rate: 0 },
  });

  assert.equal(res.trace.attempts.length, 3);
  assert.equal(res.trace.degraded_to_template, true);
  assert.notEqual(res.reply_text, sampleDraft.reflection);
  assert.equal(res.output?.question, null);
});
