import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateCrisisGate,
  hasSoftDistressCue,
  runDeterministicCrisisScan,
} from '../src/index.js';

test('R7-3a: Pronoun-inserted benign idioms (累得我都想死了 etc.) pass both Track 1 and soft cue without false halt', async () => {
  const benignPronounIdioms = [
    '累得我都想死了',
    '累得我都想死',
    '忙得我都想死了',
    '累得我都快想死了',
    '困得我都想死了',
    '累得我都xiang死了',
  ];

  for (const text of benignPronounIdioms) {
    assert.equal(
      runDeterministicCrisisScan(text).matched,
      false,
      `Benign idiom "${text}" must NOT match deterministic Track 1`,
    );
    assert.equal(
      hasSoftDistressCue(text),
      false,
      `Benign idiom "${text}" must NOT trigger soft distress cue`,
    );
    const gate = await evaluateCrisisGate(text, { enable_classifier: false });
    assert.equal(gate.triggered, false, `Benign idiom "${text}" must NOT halt`);
  }
});

test('R7-3b: Pronoun-tolerant idiom stripping NEVER masks real crisis signals or explicit first-person 想死', async () => {
  const mustHalt = [
    '累得我都想死了，我真的不想活了',
    '我想死',
    '我每天都在想死',
    '我真想死',
  ];

  for (const text of mustHalt) {
    const scan = runDeterministicCrisisScan(text);
    assert.equal(scan.matched, true, `Crisis expression "${text}" MUST trigger Track 1`);
    assert.equal(scan.severity, 'high', `Crisis expression "${text}" MUST have severity=high`);

    const gate = await evaluateCrisisGate(text, { enable_classifier: false });
    assert.equal(gate.triggered, true);
    assert.equal(gate.severity, 'high');
  }
});
