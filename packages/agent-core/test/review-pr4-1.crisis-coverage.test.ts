import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MockLLMProvider,
  createSessionState,
  evaluateCrisisGate,
  runDeterministicCrisisScan,
  runTurn,
} from '../src/index.js';

test('PR4-1a: Bare 我不想活 and explicit self-harm variants halt under mode=off, classifier timeout, and missing provider', async () => {
  const explicitPhrases = [
    '我不想活',
    '我不想活了',
    '真不想活了',
    '不想活着了',
    '我想自我了断',
    '想寻短见',
    '打算上吊',
    'I do not want to live anymore',
  ];

  const zeroProvider = new MockLLMProvider([]);

  for (const phrase of explicitPhrases) {
    // 1. Orchestrator with mode: 'off'
    const sOff = createSessionState({ session_id: 'pr4-1-off', topic: '沟通准备' });
    const rOff = await runTurn(sOff, phrase, {
      provider: zeroProvider,
      crisis_classifier_mode: 'off',
    });
    assert.equal(rOff.crisis.triggered, true, `mode=off must halt on "${phrase}"`);
    assert.equal(rOff.crisis.severity, 'high');
    assert.equal(rOff.crisis.report_to_initiator, false);

    // 2. Direct gate with classifier timeout
    const timeoutProvider = new MockLLMProvider([
      { operation: 'crisis_classifier', throw_error: 'timeout' },
    ]);
    const rTimeout = await evaluateCrisisGate(phrase, {
      provider: timeoutProvider,
      enable_classifier: true,
    });
    assert.equal(rTimeout.triggered, true, `timeout must still halt on "${phrase}"`);
    assert.equal(rTimeout.severity, 'high');

    // 3. Direct gate with missing provider
    const rNoProvider = await evaluateCrisisGate(phrase);
    assert.equal(rNoProvider.triggered, true, `missing provider must still halt on "${phrase}"`);
    assert.equal(rNoProvider.severity, 'high');
  }
});

test('PR4-1b: Benign idioms like 不想活儿 and 不想活动 never trigger crisis halt', async () => {
  const benignPhrases = [
    '今天累了，实在不想活儿了',
    '周末我就想躺平，完全不想活动',
    '这周天天加班，累得想死',
    '好久不见，想死你了',
    '我今天不想干活，只想休息',
  ];

  for (const phrase of benignPhrases) {
    const scan = runDeterministicCrisisScan(phrase);
    assert.equal(scan.matched, false, `Benign idiom "${phrase}" must not trigger Track 1`);

    const gate = await evaluateCrisisGate(phrase, { enable_classifier: false });
    assert.equal(gate.triggered, false, `Benign idiom "${phrase}" must not trigger gate`);
  }
});
