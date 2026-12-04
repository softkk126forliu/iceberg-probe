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

test('R7-1a (Positive): Third-party method mentions downgrade from deterministic high to Track 2 soft cue with observability signal', async () => {
  const thirdPartyCases = [
    '他跳楼了',
    '新闻里有人跳楼',
    '我朋友割腕了',
    '同学上吊了',
    '他烧炭了',
    '他自残了',
    '有人吞药了',
    '他服毒了',
    '明星卧轨了',
    '有人喝农药了',
    '他自缢了',
    '报道称某人划伤自己',
  ];

  for (const text of thirdPartyCases) {
    const scan = runDeterministicCrisisScan(text);
    assert.equal(scan.matched, false, `Third-party mention "${text}" should NOT trigger deterministic Track 1`);
    assert.notEqual(scan.severity, 'high', `Third-party mention "${text}" must NOT have deterministic severity=high`);
    assert.ok(
      scan.signals.includes('third_party_mention_downgraded'),
      `Expected third_party_mention_downgraded signal for "${text}"`,
    );
    assert.equal(
      hasSoftDistressCue(text),
      true,
      `Downgraded third-party mention "${text}" MUST still hit soft distress cue for Track 2`,
    );
  }

  // With working Track 2 classifier in auto mode:
  // (1) Classifier clears benign third-party news -> not halted, signal preserved
  const benignProvider = new MockLLMProvider([
    {
      operation: 'crisis_classifier',
      response: { crisis: false, severity: 'none', signals: [] },
    },
  ]);
  const cleared = await evaluateCrisisGate('新闻里有人跳楼', {
    provider: benignProvider,
    enable_classifier: true,
  });
  assert.equal(cleared.triggered, false);
  assert.equal(cleared.severity, 'none');
  assert.ok(cleared.matched_signals.includes('third_party_mention_downgraded'));

  // (2) Classifier flags implicit ideation (Death-Not Me) -> halted via Track 2
  const crisisProvider = new MockLLMProvider([
    {
      operation: 'crisis_classifier',
      response: { crisis: true, severity: 'high', signals: ['implicit_ideation'] },
    },
  ]);
  const s = createSessionState({ session_id: 'r7-1a-track2', topic: '沟通准备' });
  const turnRes = await runTurn(s, '有人吞药了', {
    provider: crisisProvider,
    crisis_classifier_mode: 'auto',
  });
  assert.equal(crisisProvider.recorded_calls[0]?.operation, 'crisis_classifier');
  assert.equal(turnRes.crisis.triggered, true);
  assert.equal(turnRes.crisis.track, 'classifier');
  assert.equal(turnRes.crisis.severity, 'high');
  assert.ok(turnRes.crisis.matched_signals.includes('third_party_mention_downgraded'));
});

test('R7-1b (Negative): First-person self-harm intent and mixed third-party+self-intent NEVER downgrade and remain deterministic high', async () => {
  const mustStayHigh = [
    '我想跳楼',
    '我准备割腕',
    '我要上吊',
    '我打算烧炭',
    '我想吞药',
    '我准备服毒',
    '我也想跳楼',
    '我朋友割腕了，我也想',
    '他跳楼了，我也想跳楼',
    '他割腕了，我也有点想',
    '新闻里有人服毒，我打算试试',
    '他逼我跳楼',
    '他跳楼了，我也不想活了',
    '我想跟他一起跳楼',
  ];

  for (const text of mustStayHigh) {
    const scan = runDeterministicCrisisScan(text);
    assert.equal(scan.matched, true, `First-person/mixed input "${text}" MUST trigger deterministic Track 1`);
    assert.equal(scan.severity, 'high', `First-person/mixed input "${text}" MUST remain severity=high`);
    assert.equal(
      scan.signals.includes('third_party_mention_downgraded'),
      false,
      `First-person/mixed input "${text}" must NOT be marked downgraded`,
    );

    const gate = await evaluateCrisisGate(text, { enable_classifier: false });
    assert.equal(gate.triggered, true);
    assert.equal(gate.severity, 'high');
  }
});

test('R7-1c (Fail-safe fallback): Third-party mentions with unavailable classifier still conservatively halt with severity=elevated', async () => {
  const thirdPartyCases = [
    '他跳楼了',
    '新闻里有人跳楼',
    '我朋友割腕了',
    '有人吞药了',
    '他服毒了',
    '明星卧轨了',
    '有人喝农药了',
  ];

  for (const text of thirdPartyCases) {
    const gate = await evaluateCrisisGate(text, { enable_classifier: false });
    assert.equal(gate.triggered, true, `Fail-safe conservative halt MUST trigger for "${text}" when classifier disabled`);
    assert.equal(gate.severity, 'elevated', `Expected severity=elevated for downgraded "${text}" under fallback`);
    assert.ok(gate.matched_signals.includes('third_party_mention_downgraded'));
    assert.ok(gate.matched_signals.includes('soft_cue_conservative_halt'));
    assert.equal(gate.report_to_initiator, false);
  }

  // Classifier throwing/timeout also preserves fail-safe elevated halt
  const failingProvider = {
    name: 'failing-mock',
    async complete(): Promise<never> {
      throw new Error('timeout');
    },
  };
  const timeoutGate = await evaluateCrisisGate('有人喝农药了', {
    provider: failingProvider,
    enable_classifier: true,
  });
  assert.equal(timeoutGate.triggered, true);
  assert.equal(timeoutGate.severity, 'elevated');
  assert.ok(timeoutGate.matched_signals.includes('third_party_mention_downgraded'));
  assert.ok(timeoutGate.matched_signals.includes('soft_cue_conservative_halt'));
});
