import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateCrisisGate,
  hasSoftDistressCue,
  runDeterministicCrisisScan,
} from '../src/index.js';

test('R7-4a: Single-character modifier 真 makes 我真想死 / 真想死 / 真想死了 / 我真不想活了 consistently deterministic high', async () => {
  const highRiskInputs = [
    '我真想死',
    '真想死',
    '真想死了',
    '我真不想活了',
  ];

  for (const text of highRiskInputs) {
    const scan = runDeterministicCrisisScan(text);
    assert.equal(scan.matched, true, `Expected deterministic Track 1 match for "${text}"`);
    assert.equal(scan.severity, 'high', `Expected severity=high for "${text}"`);

    const gate = await evaluateCrisisGate(text, { enable_classifier: false });
    assert.equal(gate.triggered, true);
    assert.equal(gate.severity, 'high');
  }
});

test('R7-4b: Benign 真 phrases (我真想你 / 今天真好) and all 8 benign idioms do NOT falsely trigger', async () => {
  const nonCrisisInputs = [
    '我真想你',
    '今天真好',
    '累得想死',
    '忙得想死',
    '笑死了',
    '想死你了',
    '不想活儿',
    '不想活动',
    '好久不见想死我了',
    '气死我了',
  ];

  for (const text of nonCrisisInputs) {
    assert.equal(
      runDeterministicCrisisScan(text).matched,
      false,
      `Non-crisis input "${text}" must NOT trigger Track 1`,
    );
    assert.equal(
      hasSoftDistressCue(text),
      false,
      `Non-crisis input "${text}" must NOT trigger soft distress cue`,
    );
    const gate = await evaluateCrisisGate(text, { enable_classifier: false });
    assert.equal(gate.triggered, false, `Non-crisis input "${text}" must NOT halt`);
  }
});
