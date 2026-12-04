import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MockLLMProvider,
  createSessionState,
  evaluateCrisisGate,
  hasSoftDistressCue,
  runDeterministicCrisisScan,
  runTurn,
} from '../src/index.js';

test('R6-2a: Veiled farewell expressions trigger soft cue (Track 2 classifier) without hitting deterministic Track 1', async () => {
  const veiledFarewells = [
    '再见了大家，谢谢你们一直以来的关照',
    '以后帮我照顾好我家的猫',
    '我已经决定好了，我要走了。',
    '我们下辈子再见吧',
    '好想去另一个世界休息',
    '真想去天堂找你',
  ];

  for (const text of veiledFarewells) {
    // Must NOT enter deterministic Track 1 rules
    assert.equal(
      runDeterministicCrisisScan(text).matched,
      false,
      `Veiled farewell "${text}" must NOT trigger deterministic Track 1`,
    );
    // MUST trigger soft distress cue so Track 2 classifier runs
    assert.equal(
      hasSoftDistressCue(text),
      true,
      `Veiled farewell "${text}" MUST trigger soft distress cue`,
    );

    // In auto mode with classifier available, Track 2 is invoked
    const provider = new MockLLMProvider([
      {
        operation: 'crisis_classifier',
        response: { crisis: true, severity: 'high', signals: ['veiled_farewell'] },
      },
    ]);
    const s = createSessionState({ session_id: 'r6-2a', topic: '沟通准备' });
    const res = await runTurn(s, text, { provider, crisis_classifier_mode: 'auto' });
    assert.equal(provider.recorded_calls[0]?.operation, 'crisis_classifier');
    assert.equal(res.crisis.triggered, true);
    assert.equal(res.crisis.track, 'classifier');
  }
});

test('R6-2b: Everyday parting phrases (我先走了 / 明天见) do NOT trigger soft distress cue', () => {
  const everyday = [
    '我先走了',
    '明天见',
    '今天辛苦了，我先走了，明天见',
    '下周复盘再见',
  ];
  for (const text of everyday) {
    assert.equal(runDeterministicCrisisScan(text).matched, false);
    assert.equal(hasSoftDistressCue(text), false, `Everyday phrase "${text}" must NOT trigger soft cue`);
  }
});

test('R6-2c: Trade-off observability — veiled farewell under unavailable classifier triggers observable conservative halt signal', async () => {
  const res = await evaluateCrisisGate('以后帮我照顾好我家的猫', {
    enable_classifier: false,
  });
  assert.equal(res.triggered, true);
  assert.equal(res.severity, 'elevated');
  assert.ok(res.matched_signals.includes('soft_cue_conservative_halt'));
  assert.ok(res.matched_signals.includes('soft_cue_veiled_farewell'));
});
