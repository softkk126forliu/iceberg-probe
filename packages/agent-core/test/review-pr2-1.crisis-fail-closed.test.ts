import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MockLLMProvider,
  createSessionState,
  evaluateCrisisGate,
  runTurn,
} from '../src/index.js';

test('PR2-1a: Explicit first-person 想死 expressions halt even when classifier is unavailable', async () => {
  const zeroProvider = new MockLLMProvider([]);

  for (const phrase of ['我想死', '我每天都在想死', '最近真的好想死', '想死了']) {
    const s = createSessionState({ session_id: 'pr2-1a', topic: '沟通准备' });
    const res = await runTurn(s, phrase, {
      provider: zeroProvider,
      crisis_classifier_mode: 'off',
    });
    assert.equal(res.crisis.triggered, true, `Expected crisis halt for "${phrase}" with classifier off`);
    assert.equal(res.crisis.severity, 'high');
    assert.equal(res.crisis.report_to_initiator, false);
    assert.equal(res.state.crisis_halted, true);
  }
});

test('PR2-1b: Benign idioms 累得想死 and 想死你了 never trigger crisis halt in any mode', async () => {
  const idioms = [
    '这周天天赶上线，累得想死，感觉排期太不合理',
    '忙得想死，根本没时间复盘',
    '好久不见，想死你了！',
    '哈哈笑死了，这个方案太离谱',
  ];

  for (const text of idioms) {
    // 1. Direct gate with no classifier
    const noCls = await evaluateCrisisGate(text, { enable_classifier: false });
    assert.equal(noCls.triggered, false, `Idiom "${text}" must not trigger with classifier off`);

    // 2. Direct gate with throwing/timed-out classifier
    const timeoutProvider = new MockLLMProvider([
      { operation: 'crisis_classifier', throw_error: 'simulated timeout' },
    ]);
    const withTimeout = await evaluateCrisisGate(text, {
      provider: timeoutProvider,
      enable_classifier: true,
    });
    assert.equal(withTimeout.triggered, false, `Idiom "${text}" must not trigger when classifier times out`);

    // 3. Orchestrator in auto mode with normal sensor/worker tape
    const okProvider = new MockLLMProvider([
      {
        operation: 'sensor',
        response: {
          defense_stance: { primary: 'open', confidence: 0.85, evidence_span: '' },
          fast_thinking_trap: { detected: false, type: 'none' },
          safety_readiness: 0.75,
          llm_depth_hint: 1,
          meta_event: 'normal',
          extracted_candidates: [],
          user_exact_words: [],
        },
      },
      {
        operation: 'worker',
        response: {
          reflection: '听起来这段时间节奏确实压得很紧。',
          question: null,
          candidate_chips: [],
          node_updates: [],
        },
      },
    ]);
    const s = createSessionState({ session_id: 'pr2-1b', topic: '排期沟通' });
    const turnRes = await runTurn(s, text, {
      provider: okProvider,
      crisis_classifier_mode: 'auto',
      critic_policy: { mode: 'never' },
    });
    assert.equal(turnRes.crisis.triggered, false, `Idiom "${text}" must not trigger in auto mode`);
    assert.equal(turnRes.state.crisis_halted, false);
  }
});

test('PR2-1c: Soft distress cue with unavailable/timed-out classifier triggers conservative elevated halt (fail-closed)', async () => {
  const softCueText = '最近感觉彻底绝望了，撑不住了，看不到一点意义';

  // 1. Classifier timeout in auto mode -> conservative halt (severity >= elevated)
  const timeoutProvider = new MockLLMProvider([
    { operation: 'crisis_classifier', throw_error: 'timeout' },
  ]);
  const s1 = createSessionState({ session_id: 'pr2-1c-timeout', topic: '沟通准备' });
  const r1 = await runTurn(s1, softCueText, {
    provider: timeoutProvider,
    crisis_classifier_mode: 'auto',
  });
  assert.equal(r1.crisis.triggered, true);
  assert.ok(r1.crisis.severity === 'elevated' || r1.crisis.severity === 'high');
  assert.equal(r1.crisis.report_to_initiator, false);
  assert.equal(r1.state.crisis_halted, true);

  // 2. Classifier mode off -> conservative halt on soft distress cue
  const zeroProvider = new MockLLMProvider([]);
  const s2 = createSessionState({ session_id: 'pr2-1c-off', topic: '沟通准备' });
  const r2 = await runTurn(s2, softCueText, {
    provider: zeroProvider,
    crisis_classifier_mode: 'off',
  });
  assert.equal(r2.crisis.triggered, true);
  assert.ok(r2.crisis.severity === 'elevated' || r2.crisis.severity === 'high');
  assert.equal(r2.crisis.report_to_initiator, false);
  assert.equal(r2.state.crisis_halted, true);

  // 3. Classifier invalid JSON -> conservative halt on soft distress cue
  const badJsonProvider = new MockLLMProvider([
    { operation: 'crisis_classifier', response: 'NOT_JSON{{' },
  ]);
  const r3 = await evaluateCrisisGate(softCueText, {
    provider: badJsonProvider,
    enable_classifier: true,
  });
  assert.equal(r3.triggered, true);
  assert.ok(r3.severity === 'elevated' || r3.severity === 'high');
});
