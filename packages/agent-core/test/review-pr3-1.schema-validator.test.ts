import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MockLLMProvider,
  createSessionState,
  runSensor,
  runWorker,
} from '../src/index.js';
import { RouteDecision, TurnDiagnosis } from '../src/types.js';

function baseDiagnosis(): TurnDiagnosis {
  return {
    defense_stance: { primary: 'open', confidence: 0.9, evidence_span: '' },
    fast_thinking_trap: { detected: false, type: 'none' },
    safety_readiness: 0.8,
    llm_depth_hint: 2,
    meta_event: 'normal',
    extracted_candidates: [],
    user_exact_words: [],
    contradiction: null,
  };
}

function baseRoute(): RouteDecision {
  return {
    node: 'MIRROR_PROBE',
    allowed_questions: 0,
    reason: 'test',
    matched_rule: 'TEST',
    miti_rq_ratio: 2.0,
    fallback_used: false,
  };
}

test('PR3-1a: sensor rejects partial JSON missing required fields instead of silently defaulting', async () => {
  // Missing meta_event, extracted_candidates, user_exact_words, llm_depth_hint
  const provider = new MockLLMProvider([
    {
      operation: 'sensor',
      response: JSON.stringify({
        defense_stance: { primary: 'open', confidence: 0.9, evidence_span: '' },
        fast_thinking_trap: { detected: false, type: 'none' },
        safety_readiness: 0.8,
      }),
    },
  ]);

  const state = createSessionState({ session_id: 'pr3-1a', topic: '复盘' });
  const res = await runSensor(state, '我有点犹豫', provider);
  assert.equal(
    res.diagnosis.degraded,
    true,
    'Sensor must degrade instead of silently defaulting missing required schema fields',
  );
});

test('PR3-1b: workers reject partial WorkerOutput missing required fields (question/candidate_chips/node_updates)', async () => {
  const provider = new MockLLMProvider([
    {
      operation: 'worker',
      // Missing question, candidate_chips, node_updates — previously defaulted silently!
      response: JSON.stringify({
        reflection: '听起来你很纠结。',
      }),
    },
  ]);

  const state = createSessionState({ session_id: 'pr3-1b', topic: '复盘' });
  const res = await runWorker(state, '我有点犹豫', baseDiagnosis(), baseRoute(), provider);
  assert.equal(
    res.output,
    null,
    'Worker must reject output missing required schema fields rather than silently defaulting',
  );
  assert.ok(res.parse_error && res.parse_error.length > 0);
});
