import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MockLLMProvider,
  applyUserNodeEdit,
  approveBriefAfterPIIReview,
  checkBriefGuardrails,
  compileDeliverables,
  createSessionState,
  runEscapeToBrief,
  runTurn,
} from '../src/index.js';
import { ConvergenceStatus, PreSessionBrief } from '../src/types.js';

test('PR3-3a: delegated brief that fails second-pass guardrail MUST still stay gated behind needs_pii_review (never deliverable)', () => {
  let state = createSessionState({
    session_id: 'pr3-3a',
    topic: '会谈准备',
    flow_mode: 'delegated',
  });
  // Triggers second-pass brief guardrail failure ("你其实在逃避" survives basic sanitization)
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'core_B',
    label: '对方说你其实在逃避，联系方式 0086-138-0013-8000',
    share_approved: true,
  }).state;

  const { pre_session_brief } = compileDeliverables(state, 'converged');
  assert.equal(
    pre_session_brief.delivery_status,
    'needs_pii_review',
    'Guardrail fallback in delegated mode MUST NOT bypass needs_pii_review gate',
  );
  assert.equal(pre_session_brief.pii_review_required, true);
  assert.equal(pre_session_brief.markdown, undefined);
  assert.equal(pre_session_brief.guardrail_passed, true);
  assert.equal(checkBriefGuardrails(pre_session_brief.review_preview_markdown).passed, true);
  assert.ok(!pre_session_brief.review_preview_markdown.includes('你其实在逃避'));
});

test('PR3-3b: Invariant — across ALL brief-producing paths in delegated mode, deliverable is ONLY reachable via approveBriefAfterPIIReview', async () => {
  const producedBriefs: Array<{ label: string; brief: PreSessionBrief }> = [];

  // Path 1: compileDeliverables across all convergence statuses, known_names, heuristic hit/miss, and forced guardrail failure
  const statuses: ConvergenceStatus[] = [
    'converged',
    'unconverged_budget_exhausted',
    'escape_requested',
  ];

  for (const status of statuses) {
    let sClean = createSessionState({
      session_id: `inv-clean-${status}`,
      topic: '排期对齐',
      flow_mode: 'delegated',
    });
    sClean = applyUserNodeEdit(sClean, {
      action: 'add',
      type: 'core_B',
      label: '明确变更前书面排期',
      share_approved: true,
    }).state;
    producedBriefs.push({
      label: `compileDeliverables(clean, ${status})`,
      brief: compileDeliverables(sClean, status).pre_session_brief,
    });
    producedBriefs.push({
      label: `compileDeliverables(clean+known_names, ${status})`,
      brief: compileDeliverables(sClean, status, {
        known_names: ['张三'],
        known_companies: ['星辰科技'],
      }).pre_session_brief,
    });

    let sFail = createSessionState({
      session_id: `inv-fail-${status}`,
      topic: '排期对齐',
      flow_mode: 'delegated',
    });
    sFail = applyUserNodeEdit(sFail, {
      action: 'add',
      type: 'core_B',
      label: '你其实在逃避沟通',
      share_approved: true,
    }).state;
    producedBriefs.push({
      label: `compileDeliverables(guardrail_fallback, ${status})`,
      brief: compileDeliverables(sFail, status).pre_session_brief,
    });
  }

  // Path 2: runEscapeToBrief
  let sEsc = createSessionState({
    session_id: 'inv-esc',
    topic: '会谈准备',
    flow_mode: 'delegated',
  });
  sEsc = applyUserNodeEdit(sEsc, {
    action: 'add',
    type: 'core_B',
    label: '对齐目标与资源',
    share_approved: true,
  }).state;
  const escRes = await runEscapeToBrief(sEsc);
  producedBriefs.push({
    label: 'runEscapeToBrief',
    brief: escRes.deliverables.pre_session_brief,
  });

  // Path 3: runTurn reaching CONVERGE_BRIEF
  let sTurn = createSessionState({
    session_id: 'inv-turn',
    topic: '会谈准备',
    flow_mode: 'delegated',
    max_turns: 1,
  });
  sTurn = applyUserNodeEdit(sTurn, {
    action: 'add',
    type: 'core_B',
    label: '对齐目标与资源',
    share_approved: true,
  }).state;
  const provider = new MockLLMProvider([
    {
      operation: 'sensor',
      response: {
        defense_stance: { primary: 'open', confidence: 0.9, evidence_span: '' },
        fast_thinking_trap: { detected: false, type: 'none' },
        safety_readiness: 0.9,
        llm_depth_hint: 6,
        meta_event: 'normal',
        extracted_candidates: [],
        user_exact_words: [],
      },
    },
    { operation: 'contradiction_check', response: { contradiction: null } },
    {
      operation: 'worker',
      match_route: 'CONVERGE_BRIEF',
      response: {
        reflection: '已整理简报草稿，请核准。',
        question: null,
        candidate_chips: [],
        node_updates: [],
      },
    },
    { operation: 'critic', match_route: 'CONVERGE_BRIEF', response: { passed: true, issues: [] } },
  ]);
  const turnRes = await runTurn(sTurn, '确认无误', { provider });
  assert.ok(turnRes.deliverables);
  producedBriefs.push({
    label: 'runTurn(CONVERGE_BRIEF)',
    brief: turnRes.deliverables.pre_session_brief,
  });

  // Assert invariant across ALL paths
  for (const { label, brief } of producedBriefs) {
    assert.equal(
      brief.delivery_status,
      'needs_pii_review',
      `Invariant violated on ${label}: delegated brief returned ${brief.delivery_status} without approveBriefAfterPIIReview`,
    );
    assert.equal(brief.markdown, undefined);

    const approved = approveBriefAfterPIIReview(brief);
    assert.equal(approved.delivery_status, 'deliverable');
    assert.equal(approved.pii_review_required, false);
    assert.ok(approved.markdown.length > 0);
  }
});
