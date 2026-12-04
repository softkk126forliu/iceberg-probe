import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MockLLMProvider,
  applyUserNodeEdit,
  createSessionState,
  runTurn,
} from '../src/index.js';

const CANARY = 'CANARY_USER_SECRET_987654';

function buildCanaryTape() {
  return [
    {
      operation: 'sensor' as const,
      response: {
        defense_stance: {
          primary: 'blaming',
          confidence: 0.85,
          evidence_span: `都是因为${CANARY}才搞成这样`,
        },
        fast_thinking_trap: {
          detected: true,
          type: 'venting_loop',
          evidence_span: `反复抱怨${CANARY}`,
        },
        safety_readiness: 0.4,
        llm_depth_hint: 2,
        meta_event: 'normal',
        extracted_candidates: [
          {
            kind: 'surface_A',
            label: '团队协作分歧',
            user_quote: `关于${CANARY}的冲突`,
            confidence: 80,
          },
        ],
        user_exact_words: [CANARY, '不公平'],
      },
    },
    {
      operation: 'contradiction_check' as const,
      response: {
        contradiction: {
          node_id: 'core_1',
          confidence: 0.88,
          reason: 'priority tension with earlier preference',
          user_quote: `现在又说${CANARY}`,
        },
      },
    },
    // Attempt 1: rejected draft echoing CANARY in question
    {
      operation: 'worker' as const,
      response: {
        reflection: `我听到你提到${CANARY}。`,
        question: `为什么${CANARY}让你这么困扰？`,
        candidate_chips: [`围绕${CANARY}继续看`],
        node_updates: [
          {
            action: 'add',
            type: 'tension',
            label: '排期张力',
            user_quote: `原话含${CANARY}`,
            confidence: 70,
          },
        ],
      },
    },
    // Attempt 2: accepted draft echoing CANARY in reflection & node_updates.user_quote
    {
      operation: 'worker' as const,
      response: {
        reflection: `我听到「${CANARY}」这件事带给你很沉重的压力，我们先稳稳接住这部分。`,
        question: null,
        candidate_chips: [],
        node_updates: [
          {
            action: 'add',
            type: 'tension',
            label: '排期张力',
            user_quote: `原话含${CANARY}`,
            confidence: 75,
          },
        ],
      },
    },
    {
      operation: 'critic' as const,
      response: { passed: true, issues: [] },
    },
  ];
}

test('R6-3a: Default trace policy redacts ALL user-text side channels across entire JSON.stringify(trace) while preserving X-Ray judgments', async () => {
  let state = createSessionState({ session_id: 'r6-3-default', topic: '团队协作' });
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'core_B',
    label: '需要稳定的交付节奏',
  }).state;

  const provider = new MockLLMProvider(buildCanaryTape());

  // Use DEFAULT_TRACE_POLICY (omit trace_policy)
  const res = await runTurn(state, `今天又发生了${CANARY}，全是他们的问题`, {
    provider,
    crisis_classifier_mode: 'off',
  });

  // 1. Whole-trace serialization MUST contain ZERO occurrences of CANARY
  const serializedTrace = JSON.stringify(res.trace);
  assert.equal(
    serializedTrace.includes(CANARY),
    false,
    `Leaked canary token in serialized TurnTrace:\n${serializedTrace}`,
  );
  assert.equal(res.trace.user_input_stored, '[REDACTED_BY_POLICY]');
  assert.equal(res.trace.final_text, '[REDACTED_BY_POLICY]');
  assert.equal(res.trace.diagnosis?.defense_stance.evidence_span, '[REDACTED_BY_POLICY]');
  assert.equal(res.trace.diagnosis?.fast_thinking_trap.evidence_span, '[REDACTED_BY_POLICY]');
  assert.equal(res.trace.diagnosis?.extracted_candidates[0]?.user_quote, '[REDACTED_BY_POLICY]');
  assert.equal(res.trace.diagnosis?.contradiction?.user_quote, '[REDACTED_BY_POLICY]');

  // 2. X-Ray analytical judgment fields MUST remain intact
  assert.equal(res.trace.diagnosis?.defense_stance.primary, 'blaming');
  assert.equal(res.trace.diagnosis?.defense_stance.confidence, 0.85);
  assert.equal(res.trace.diagnosis?.fast_thinking_trap.detected, true);
  assert.equal(res.trace.diagnosis?.fast_thinking_trap.type, 'venting_loop');
  assert.equal(res.trace.diagnosis?.safety_readiness, 0.4);
  assert.equal(res.trace.route?.node, 'DE_ARMOR');
  assert.equal(res.trace.attempts.length, 2);

  // 3. Live reply returned to caller/UI is NOT redacted
  assert.ok(res.reply_text.includes(CANARY));
});

test('R6-3b: store_raw_user_text=true preserves raw text in TurnTrace as configured', async () => {
  let state = createSessionState({ session_id: 'r6-3-raw', topic: '团队协作' });
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'core_B',
    label: '需要稳定的交付节奏',
  }).state;

  const provider = new MockLLMProvider(buildCanaryTape());
  const res = await runTurn(state, `今天又发生了${CANARY}，全是他们的问题`, {
    provider,
    crisis_classifier_mode: 'off',
    trace_policy: {
      store_raw_user_text: true,
      store_rejected_drafts: true,
      retention_hours: 24,
    },
  });

  assert.ok(res.trace.user_input_stored?.includes(CANARY));
  assert.ok(res.trace.final_text.includes(CANARY));
  assert.ok(res.trace.diagnosis?.defense_stance.evidence_span.includes(CANARY));
  assert.ok(res.trace.diagnosis?.extracted_candidates[0]?.user_quote.includes(CANARY));
  assert.ok(res.trace.diagnosis?.user_exact_words.includes(CANARY));
  assert.ok(res.trace.attempts[1]?.draft_text?.includes(CANARY));
});
