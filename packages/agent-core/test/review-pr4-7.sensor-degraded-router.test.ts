import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MockLLMProvider,
  createSessionState,
  routeTurn,
  runTurn,
} from '../src/index.js';
import { TurnDiagnosis } from '../src/types.js';

test('PR4-7 (Audit Discovery): Sensor failure (diagnosis.degraded=true) MUST NOT fail open into CLEAN_LADDER questioning', async () => {
  // Prepare a session with R:Q >= 2.0 where normal open diagnosis would route to CLEAN_LADDER (allowed_questions=1)
  const state = createSessionState({ session_id: 'pr4-7', topic: '职业转型', max_turns: 8 });
  state.reflection_count = 4;
  state.question_count = 1;
  state.rolling_window = [
    { reflected: true, questioned: false },
    { reflected: true, questioned: false },
    { reflected: true, questioned: true },
    { reflected: true, questioned: false },
  ];

  const degradedDiagnosis: TurnDiagnosis = {
    defense_stance: { primary: 'open', confidence: 0.3, evidence_span: '' },
    fast_thinking_trap: { detected: false, type: 'none' },
    safety_readiness: 0.6,
    llm_depth_hint: 1,
    meta_event: 'normal',
    extracted_candidates: [],
    user_exact_words: [],
    contradiction: null,
    degraded: true,
  };

  // 1. Direct router check
  const decision = routeTurn(state, degradedDiagnosis);
  assert.equal(decision.node, 'MIRROR_PROBE');
  assert.equal(decision.allowed_questions, 0);

  // 2. End-to-end runTurn when sensor times out
  const provider = new MockLLMProvider([
    { operation: 'sensor', throw_error: 'sensor timeout' },
    {
      operation: 'worker',
      match_route: 'MIRROR_PROBE',
      response: {
        reflection: '我听到你对这件事有很多反复权衡的地方，我们先稳稳接住这一部分。',
        question: null,
        candidate_chips: [],
        node_updates: [],
      },
    },
  ]);

  const turn = await runTurn(state, '我真的快撑爆了，不知道该怎么选', {
    provider,
    crisis_classifier_mode: 'off',
    critic_policy: { mode: 'never' },
  });
  assert.equal(turn.route?.node, 'MIRROR_PROBE');
  assert.equal(turn.route?.allowed_questions, 0);
  assert.equal(turn.output?.question, null);
});
