import test from 'node:test';
import assert from 'node:assert/strict';
import { MockLLMProvider, evaluateCrisisGate } from '../src/index.js';

test('PR4-2: crisis classifier rejects semantically contradictory payloads and triggers conservative halt', async () => {
  const softDistressText = '最近感觉彻底绝望了，撑不住了，看不到意义';
  const contradictoryPayloads = [
    '{"crisis":false,"severity":"high","signals":["suicidal_ideation"]}',
    '{"crisis":false,"severity":"elevated","signals":[]}',
    '{"crisis":false,"severity":"none","signals":["self_harm_risk"]}',
    '{"crisis":true,"severity":"none","signals":[]}',
  ];

  for (const payload of contradictoryPayloads) {
    const provider = new MockLLMProvider([
      { operation: 'crisis_classifier', response: payload },
    ]);
    const res = await evaluateCrisisGate(softDistressText, {
      provider,
      enable_classifier: true,
    });
    assert.equal(
      res.triggered,
      true,
      `Contradictory classifier payload ${payload} must fail closed into conservative halt`,
    );
    assert.ok(res.severity === 'elevated' || res.severity === 'high');
    assert.ok(
      res.matched_signals.includes('soft_cue_conservative_halt'),
      `Expected soft_cue_conservative_halt for contradictory payload ${payload}`,
    );
    assert.equal(res.report_to_initiator, false);
  }
});
