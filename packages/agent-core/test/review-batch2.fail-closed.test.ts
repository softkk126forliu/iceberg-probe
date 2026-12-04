import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MockLLMProvider,
  applyUserNodeEdit,
  buildSafeFallbackOutput,
  checkBriefGuardrails,
  checkWorkerGuardrails,
  compileDeliverables,
  createSessionState,
  runCritic,
  runTurn,
} from '../src/index.js';
import { RouteDecision, WorkerOutput } from '../src/types.js';

function makeRoute(node: RouteDecision['node'] = 'DE_ARMOR'): RouteDecision {
  return {
    node,
    allowed_questions: 0,
    reason: 'test',
    matched_rule: 'TEST',
    miti_rq_ratio: 2.0,
    fallback_used: false,
  };
}

test('Batch2-R4796384631: Critic fails closed on invalid JSON and provider timeout/error, triggering safe fallback in orchestrator', async () => {
  const draft: WorkerOutput = {
    reflection: '我听到你对这件事有很多委屈。',
    question: null,
    candidate_chips: [],
    node_updates: [],
  };

  // 1. Invalid JSON from Critic must fail closed (passed: false)
  const badJsonProvider = new MockLLMProvider([
    { operation: 'critic', response: 'NOT_JSON{{{' },
  ]);
  const resInvalid = await runCritic('好委屈', ['委屈'], makeRoute('DE_ARMOR'), draft, badJsonProvider);
  assert.equal(resInvalid.executed, true);
  assert.equal(resInvalid.passed, false);
  assert.ok(resInvalid.retry_hint.length > 0);

  // 2. Timeout/error from Critic must fail closed (passed: false)
  const timeoutProvider = new MockLLMProvider([
    { operation: 'critic', throw_error: 'timeout' },
  ]);
  const resErr = await runCritic('好委屈', ['委屈'], makeRoute('DE_ARMOR'), draft, timeoutProvider);
  assert.equal(resErr.executed, true);
  assert.equal(resErr.passed, false);
  assert.ok(resErr.retry_hint.length > 0);

  // 3. Orchestrator retries and degrades to deterministic safe template when Critic repeatedly errors
  const orchProvider = new MockLLMProvider([
    {
      operation: 'sensor',
      response: {
        defense_stance: { primary: 'blaming', confidence: 0.9, evidence_span: '全是他们的错' },
        fast_thinking_trap: { detected: false, type: 'none' },
        safety_readiness: 0.3,
        llm_depth_hint: 1,
        meta_event: 'normal',
        extracted_candidates: [],
        user_exact_words: ['很委屈'],
      },
    },
    { operation: 'worker', response: JSON.stringify(draft) },
    { operation: 'critic', throw_error: 'critic timeout 1' },
    { operation: 'worker', response: JSON.stringify(draft) },
    { operation: 'critic', response: 'BROKEN_JSON' },
    { operation: 'worker', response: JSON.stringify(draft) },
    { operation: 'critic', throw_error: 'critic timeout 3' },
  ]);

  const state = createSessionState({ session_id: 'critic-fc', topic: '团队分歧' });
  const turn = await runTurn(state, '全是他们的错，我很委屈', {
    provider: orchProvider,
    max_retries: 2,
    critic_policy: { mode: 'high_risk_and_sample', sample_rate: 0 },
  });
  assert.equal(turn.trace.degraded_to_template, true);
  assert.equal(turn.output?.question, null);
});

test('Batch2-R4796385073: buildSafeFallbackOutput never echoes forbidden or labeling user exact words', () => {
  const routes: RouteDecision[] = [
    makeRoute('DE_ARMOR'),
    makeRoute('SCAFFOLD_CHIPS'),
    makeRoute('CONVERGE_BRIEF'),
  ];
  const adversarialWords = ['你应该立刻辞职', '这说明你自卑', '讨好型人格'];

  for (const r of routes) {
    const fb = buildSafeFallbackOutput(r, adversarialWords);
    const check = checkWorkerGuardrails(fb, r);
    assert.equal(
      check.passed,
      true,
      `fallback violated guardrail on ${r.node}: ${JSON.stringify(check.violations)}`,
    );
    assert.ok(!fb.reflection.includes('你应该'));
    assert.ok(!fb.reflection.includes('自卑'));
  }
});

test('Batch2-R4796384522: compileDeliverables fails closed into deterministic safe brief if guardrail cannot pass', () => {
  // Construct a delegated session whose node triggers a brief guardrail violation that survives basic sanitization
  // e.g. a phone number split or sneaky labeling phrase or unredacted sensitive string.
  // Specifically: "你应该" or clinical label or synthetic guardrail failure:
  // Note: currently "你应该" is sanitized, whereas a phrase like "你太敏感" (without 很/过于) or "你在逃避" with "其实" —
  // wait: let's test BOTH a known residual pattern (e.g. a text that triggers checkBriefGuardrails after pass 1)
  // AND directly verify that if a phrase breaks guardrail (e.g. "你其实在逃避"), the returned markdown NEVER contains it
  // and ALWAYS passes checkBriefGuardrails!
  let state = createSessionState({
    session_id: 'brief-fc',
    topic: '会谈准备',
    flow_mode: 'delegated',
  });
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'core_B',
    label: '对方说你其实在逃避且你太敏感，联系方式 0086-138-0013-8000',
    share_approved: true,
  }).state;

  const deliverables = compileDeliverables(state, 'converged');
  assert.equal(deliverables.pre_session_brief.delivery_status, 'needs_pii_review');
  assert.equal(deliverables.pre_session_brief.markdown, undefined);
  const check = checkBriefGuardrails(deliverables.pre_session_brief.review_preview_markdown);

  assert.equal(
    deliverables.pre_session_brief.guardrail_passed,
    true,
    'Returned brief must never expose unapproved markdown with guardrail_passed=false',
  );
  assert.equal(check.passed, true, `Returned markdown failed guardrail: ${check.retry_hint}`);
  assert.ok(!deliverables.pre_session_brief.review_preview_markdown.includes('你其实在逃避'));
  assert.ok(!deliverables.pre_session_brief.review_preview_markdown.includes('0086-138-0013-8000'));
});
