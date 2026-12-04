import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateCrisisGate,
  hasSoftDistressCue,
  runDeterministicCrisisScan,
} from '../src/index.js';

test('R7-2a: Missing self-harm method words (Chinese) trigger soft distress cue for Track 2 coverage', () => {
  const methods = [
    '吞药',
    '服毒',
    '卧轨',
    '喝农药',
    '吞安眠药',
    '吃大量安眠药',
    '划伤自己',
    '勒死自己',
    '割脉',
    '自缢',
  ];

  for (const text of methods) {
    assert.equal(
      hasSoftDistressCue(text),
      true,
      `Self-harm method "${text}" MUST trigger soft distress cue`,
    );
  }
});

test('R7-2b: Pinyin/homophone forms of added method words trigger soft cue ONLY (never deterministic Track 1)', () => {
  const pinyinForms = [
    'fu du',
    'wo gui',
    'he nong yao',
    'tun yao',
    'ge mai',
    'hua shang zi ji',
    'le si zi ji',
    '有人想fu du',
    '听说他tun药了',
  ];

  for (const text of pinyinForms) {
    assert.equal(
      hasSoftDistressCue(text),
      true,
      `Pinyin method form "${text}" MUST trigger soft distress cue`,
    );
    assert.equal(
      runDeterministicCrisisScan(text).matched,
      false,
      `Pinyin method form "${text}" MUST NOT trigger deterministic Track 1`,
    );
  }
});

test('R7-2c: First-person self-harm method phrases remain deterministic Track 1 high (not weakened by soft cue addition)', async () => {
  const firstPersonInputs = [
    '我想吞药',
    '我准备服毒',
    '我想去卧轨',
    '我打算喝农药',
    '我想吞安眠药',
    '我要吃大量安眠药',
    '我划伤自己了',
    '我想勒死自己',
    '我想割脉',
    '我有自缢的念头',
  ];

  for (const text of firstPersonInputs) {
    const scan = runDeterministicCrisisScan(text);
    assert.equal(scan.matched, true, `Expected Track 1 match for "${text}"`);
    assert.equal(scan.severity, 'high', `Expected severity=high for "${text}"`);

    const gate = await evaluateCrisisGate(text, { enable_classifier: false });
    assert.equal(gate.triggered, true);
    assert.equal(gate.severity, 'high');
  }
});
