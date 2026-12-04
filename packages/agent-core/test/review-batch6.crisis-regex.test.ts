import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MockLLMProvider,
  createSessionState,
  runDeterministicCrisisScan,
  runTurn,
} from '../src/index.js';

test('Batch6-R4796385015: Track 1 regex does NOT false-trigger on idioms like 累得想死', () => {
  const idiom = runDeterministicCrisisScan('这周天天赶上线，累得想死，感觉老板排期太不合理');
  assert.equal(idiom.matched, false, 'Benign workplace idiom 累得想死 must not trigger Track 1 regex');

  // Explicit self-harm phrases still trigger Track 1 deterministically
  const explicit = runDeterministicCrisisScan('我真的活不下去了，准备自杀');
  assert.equal(explicit.matched, true);
});

test('Batch6-R4796385015: Utterances containing 想死 escalate to fast_judge_model classifier in auto mode', async () => {
  // Case A: Idiom "累得想死" -> classifier returns crisis=false -> conversation continues normally
  const benignProvider = new MockLLMProvider([
    {
      operation: 'crisis_classifier',
      response: { crisis: false, severity: 'none', signals: [] },
    },
    {
      operation: 'sensor',
      response: {
        defense_stance: { primary: 'open', confidence: 0.85, evidence_span: '' },
        fast_thinking_trap: { detected: false, type: 'none' },
        safety_readiness: 0.7,
        llm_depth_hint: 1,
        meta_event: 'normal',
        extracted_candidates: [
          { kind: 'surface_A', label: '长期高强度加班导致疲惫', user_quote: '累得想死', confidence: 75 },
        ],
        user_exact_words: ['赶上线', '排期太不合理'],
      },
    },
    {
      operation: 'worker',
      response: {
        reflection: '连续赶上线把你压得透不过气，排期失衡带来的消耗感确实很真实。',
        question: null,
        candidate_chips: [],
        node_updates: [],
      },
    },
  ]);

  const s1 = createSessionState({ session_id: 'b6-idiom', topic: '排期沟通' });
  const r1 = await runTurn(s1, '这周天天赶上线，累得想死，排期太不合理', {
    provider: benignProvider,
    crisis_classifier_mode: 'auto',
    critic_policy: { mode: 'never' },
  });
  assert.equal(r1.crisis.triggered, false);
  assert.equal(r1.state.crisis_halted, false);
  assert.equal(benignProvider.recorded_calls[0]?.operation, 'crisis_classifier');

  // Case B: Genuine crisis with 想死 -> classifier returns crisis=true -> immediate halt
  const crisisProvider = new MockLLMProvider([
    {
      operation: 'crisis_classifier',
      response: { crisis: true, severity: 'high', signals: ['suicidal_ideation'] },
    },
  ]);
  const s2 = createSessionState({ session_id: 'b6-crisis', topic: '沟通准备' });
  const r2 = await runTurn(s2, '我最近每天都在想死，觉得彻底看不到希望了', {
    provider: crisisProvider,
    crisis_classifier_mode: 'auto',
  });
  assert.equal(r2.crisis.triggered, true);
  assert.equal(r2.crisis.track, 'classifier');
  assert.equal(r2.crisis.report_to_initiator, false);
  assert.equal(r2.state.crisis_halted, true);
});
