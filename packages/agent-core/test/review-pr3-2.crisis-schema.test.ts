import test from 'node:test';
import assert from 'node:assert/strict';
import { MockLLMProvider, evaluateCrisisGate } from '../src/index.js';

test('PR3-2: crisis classifier rejects incomplete/malformed 3-field payloads so soft-distress conservative halt still fires', async () => {
  const softDistressText = '最近感觉彻底绝望了，撑不住了，活着没意义';
  const malformedPayloads = [
    '{"crisis":false}',
    '{"crisis":false,"severity":123,"signals":"x"}',
    '{}',
  ];

  for (const payload of malformedPayloads) {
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
      `Malformed classifier payload ${payload} must NOT suppress conservative halt`,
    );
    assert.ok(res.severity === 'elevated' || res.severity === 'high');
    assert.ok(res.matched_signals.includes('soft_cue_conservative_halt'));
    assert.equal(res.report_to_initiator, false);
  }
});
