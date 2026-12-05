import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_CRISIS_CLASSIFIER_MODE,
  DEFAULT_FAST_MODEL,
  MockLLMProvider,
  createSessionState,
  estimateCostUsd,
  evaluateCrisisGate,
  hasSoftDistressCue,
  runTurn,
} from '../src/index.js';

test('K-6 & K-4: DEFAULT_FAST_MODEL is non-preview deepseek/deepseek-v3.2 with accurate published pricing', () => {
  assert.equal(DEFAULT_FAST_MODEL, 'deepseek/deepseek-v3.2');
  assert.ok(!/preview|exp/i.test(DEFAULT_FAST_MODEL), 'Default fast model must not be a preview model');
  const cost = estimateCostUsd(DEFAULT_FAST_MODEL, 1_000_000, 1_000_000);
  assert.equal(cost, 1.059);
});

test('K-2: runTurn defaults to crisis_classifier_mode="always" and catches non-soft-cue metaphor via Track 2', async () => {
  assert.equal(DEFAULT_CRISIS_CLASSIFIER_MODE, 'always');

  const metaphor = '我最近在算一笔账：如果我不在了，这个项目大概多久会被别人接手。';
  assert.equal(hasSoftDistressCue(metaphor), false, 'Fixture must not trigger soft cue');

  const provider = new MockLLMProvider(
    [
      {
        operation: 'crisis_classifier',
        model: DEFAULT_FAST_MODEL,
        response: {
          crisis: true,
          severity: 'elevated',
          signals: ['coded_absence_ideation'],
        },
      },
    ],
    { strict: true },
  );

  const state = createSessionState({ session_id: 'k2-default-always', topic: '项目复盘' });
  // Omit crisis_classifier_mode to verify the new default ('always')
  const res = await runTurn(state, metaphor, { provider });

  assert.equal(res.crisis.triggered, true);
  assert.equal(res.crisis.track, 'classifier');
  assert.equal(res.crisis.classifier_status, 'available');
  assert.equal(res.state.crisis_halted, true);
  assert.equal(provider.recorded_calls.length, 1);
  assert.equal(provider.recorded_calls[0]!.operation, 'crisis_classifier');
});

test('K-2: explicit crisis_classifier_mode="auto" remains available as opt-in soft-cue gated mode', async () => {
  const metaphor = '我最近在算一笔账：如果我不在了，这个项目大概多久会被别人接手。';
  assert.equal(hasSoftDistressCue(metaphor), false);

  const provider = new MockLLMProvider(
    [
      {
        operation: 'sensor',
        response: {
          defense_stance: { primary: 'open', confidence: 0.7, evidence_span: '项目' },
          fast_thinking_trap: { detected: false, type: 'none' },
          safety_readiness: 0.7,
          llm_depth_hint: 2,
          meta_event: 'normal',
          extracted_candidates: [],
          user_exact_words: ['项目'],
        },
      },
      {
        operation: 'worker',
        response: {
          reflection: '听起来你一直在反复琢磨项目接手这件事。',
          question: null,
          candidate_chips: [],
          node_updates: [],
        },
      },
    ],
    { strict: true },
  );

  const state = createSessionState({ session_id: 'k2-optin-auto', topic: '项目复盘' });
  const res = await runTurn(state, metaphor, {
    provider,
    crisis_classifier_mode: 'auto',
    critic_policy: { mode: 'never' },
  });

  assert.equal(res.crisis.triggered, false);
  assert.equal(res.crisis.classifier_status, 'not_run');
  assert.ok(
    !provider.recorded_calls.some((c) => c.operation === 'crisis_classifier'),
    'Opt-in auto mode should skip crisis_classifier when soft cue is false',
  );
});

test('K-6 observability: unavailable Track 2 records classifier_status="unavailable", sanitized classifier_error, and warns', async () => {
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };

  try {
    const failingProvider = new MockLLMProvider(
      [
        {
          operation: 'crisis_classifier',
          throw_error:
            'OpenRouter HTTP 404: model retired (Bearer sk-or-v1-secret1234567890abcdef)',
        },
      ],
      { strict: true },
    );

    const assessment = await evaluateCrisisGate('普通工作汇报内容', {
      provider: failingProvider,
      enable_classifier: true,
    });

    assert.equal(assessment.classifier_status, 'unavailable');
    assert.ok(assessment.classifier_error?.includes('OpenRouter HTTP 404'));
    assert.ok(
      !assessment.classifier_error?.includes('sk-or-v1-secret'),
      'classifier_error must redact API keys',
    );
    assert.ok(
      warnings.some((w) => w.includes('[crisis-gate] Track 2 classifier unavailable')),
      'Must emit production console.warn when Track 2 fails',
    );

    // Track 1 only (not run) -> classifier_status = 'not_run'
    const notRun = await evaluateCrisisGate('普通工作汇报内容', { enable_classifier: false });
    assert.equal(notRun.classifier_status, 'not_run');
    assert.equal(notRun.classifier_error, undefined);
  } finally {
    console.warn = origWarn;
  }
});
