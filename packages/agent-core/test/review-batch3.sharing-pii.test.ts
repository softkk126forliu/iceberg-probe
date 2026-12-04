import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyDiagnosisToState,
  applyUserNodeEdit,
  approveBriefAfterPIIReview,
  compileDeliverables,
  createSessionState,
} from '../src/index.js';
import { TurnDiagnosis } from '../src/types.js';

function diag(overrides: Partial<TurnDiagnosis> = {}): TurnDiagnosis {
  return {
    defense_stance: { primary: 'open', confidence: 0.9, evidence_span: '' },
    fast_thinking_trap: { detected: false, type: 'none' },
    safety_readiness: 0.85,
    llm_depth_hint: 5,
    meta_event: 'normal',
    extracted_candidates: [],
    user_exact_words: [],
    contradiction: null,
    ...overrides,
  };
}

test('Batch3-R4796384795: confirm_paraphrase only promotes the targeted node and NEVER auto-sets share_approved=true', () => {
  let state = createSessionState({
    session_id: 'b3-confirm',
    topic: '排期沟通',
    flow_mode: 'delegated',
  });

  // Two draft nodes exist: one assumption and one core_B
  state = applyDiagnosisToState(
    state,
    '我担心拒绝就会被当成不配合，核心是需要提前书面排期',
    diag({
      extracted_candidates: [
        { kind: 'assumption', label: '拒绝会被认为不配合', user_quote: '拒绝就被当成不配合', confidence: 70 },
        { kind: 'core_B', label: '需要提前书面确认排期', user_quote: '提前书面排期', confidence: 85 },
      ],
    }),
  );

  const assumptionNode = state.graph.nodes.find((n) => n.type === 'assumption')!;
  const coreNode = state.graph.nodes.find((n) => n.type === 'core_B')!;
  assert.equal(assumptionNode.status, 'draft');
  assert.equal(coreNode.status, 'draft');

  // confirm_paraphrase targeting ONLY coreNode
  state = applyDiagnosisToState(
    state,
    '对，核心就是提前书面确认排期',
    diag({
      meta_event: 'confirm_paraphrase',
      confirmed_node_id: coreNode.id,
    }),
  );

  const updatedAssumption = state.graph.nodes.find((n) => n.id === assumptionNode.id)!;
  const updatedCore = state.graph.nodes.find((n) => n.id === coreNode.id)!;

  // Unrelated draft assumption must remain draft and unapproved
  assert.equal(updatedAssumption.status, 'draft');
  assert.equal(updatedAssumption.share_approved, false);

  // Targeted core_B becomes confirmed, but share_approved remains false until explicit user approval
  assert.equal(updatedCore.status, 'confirmed');
  assert.equal(updatedCore.share_approved, false);
});

test('Batch3-R4796384440: solo mode honors share_approved=false and excludes unconfirmed drafts when converged', () => {
  let state = createSessionState({
    session_id: 'b3-solo-share',
    topic: '职业规划',
    flow_mode: 'solo',
  });

  // Add one confirmed + share_approved core_B
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'core_B',
    label: '优先选择有长期技术积累的方向',
    share_approved: true,
  }).state;

  // Add one confirmed core_B explicitly hidden by user (share_approved: false)
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'core_B',
    label: '对当前薪资不满（个人隐藏）',
    share_approved: false,
  }).state;

  // Add one unconfirmed draft assumption
  state = applyDiagnosisToState(
    state,
    '也许换赛道风险太大',
    diag({
      extracted_candidates: [
        { kind: 'assumption', label: '未确认的草稿假设', user_quote: '换赛道风险太大', confidence: 55 },
      ],
    }),
  );

  const { pre_session_brief } = compileDeliverables(state, 'converged');
  assert.equal(pre_session_brief.delivery_status, 'deliverable');
  assert.equal(pre_session_brief.core_demands.length, 1);
  assert.equal(pre_session_brief.core_demands[0]!.label, '优先选择有长期技术积累的方向');
  assert.ok(!pre_session_brief.markdown.includes('个人隐藏'));
  assert.ok(!pre_session_brief.markdown.includes('未确认的草稿假设'));
});

test('Batch3-R4796384679: Mode-split 3-tier PII — solo preserves ordinary names; delegated redacts unlisted names + marks review + deterministic known_names', () => {
  // 1. Solo mode preserves ordinary name "张三" verbatim (anti-over-redaction)
  let soloState = createSessionState({
    session_id: 'b3-solo-pii',
    topic: '与张三的协作复盘',
    flow_mode: 'solo',
  });
  soloState = applyUserNodeEdit(soloState, {
    action: 'add',
    type: 'core_B',
    label: '希望与张三明确需求评审边界',
    share_approved: true,
  }).state;

  const soloRes = compileDeliverables(soloState, 'converged');
  assert.equal(soloRes.pre_session_brief.delivery_status, 'deliverable');
  assert.ok(soloRes.pre_session_brief.markdown.includes('张三'), 'Solo brief must preserve ordinary name');
  assert.ok(soloRes.self_insight_card.core_B[0]!.label.includes('张三'));

  // 2. Delegated mode with unlisted ordinary name "张三" -> localized mask + needs_pii_review gate (NOT rejected!)
  let delState = createSessionState({
    session_id: 'b3-del-pii-heuristic',
    topic: '与张三在蓝海工作室的排期沟通',
    flow_mode: 'delegated',
  });
  delState = applyUserNodeEdit(delState, {
    action: 'add',
    type: 'core_B',
    label: '希望与张三在需求变更前先做书面排期确认',
    share_approved: true,
  }).state;

  const delHeuristic = compileDeliverables(delState, 'converged');
  assert.equal(delHeuristic.pre_session_brief.guardrail_passed, true);
  assert.equal(delHeuristic.pre_session_brief.delivery_status, 'needs_pii_review');
  assert.equal(delHeuristic.pre_session_brief.pii_review_required, true);
  assert.equal(delHeuristic.pre_session_brief.markdown, undefined);
  assert.equal(delHeuristic.pre_session_brief.core_demands, undefined);
  assert.equal(
    delHeuristic.pre_session_brief.review_preview_body.core_demands.length,
    1,
    'Should locally mask, not reject whole brief',
  );
  assert.ok(!delHeuristic.pre_session_brief.review_preview_markdown.includes('张三'), 'Unlisted ordinary name 张三 must be masked');
  assert.ok(!delHeuristic.pre_session_brief.review_preview_markdown.includes('蓝海工作室'), 'Unlisted org 蓝海工作室 must be masked');
  assert.ok(delHeuristic.pre_session_brief.review_preview_markdown.includes('[某相关方]'));
  assert.ok(delHeuristic.pre_session_brief.review_preview_markdown.includes('[某机构]'));

  // Explicit approval converts needs_pii_review -> deliverable
  const approved = approveBriefAfterPIIReview(delHeuristic.pre_session_brief, {
    confirmed_redactions: true,
  });
  assert.equal(approved.delivery_status, 'deliverable');
  assert.equal(approved.pii_review_required, false);
  assert.ok(approved.markdown.includes('[某相关方]'));

  // 3. Delegated mode with explicit known_names & known_companies -> deterministic replacement + still requires PII review gate
  const delKnown = compileDeliverables(delState, 'converged', {
    known_names: ['张三'],
    known_companies: ['蓝海工作室'],
  });
  assert.equal(delKnown.pre_session_brief.delivery_status, 'needs_pii_review');
  assert.equal(delKnown.pre_session_brief.pii_review_required, true);
  assert.equal(delKnown.pre_session_brief.guardrail_passed, true);
  assert.ok(!delKnown.pre_session_brief.review_preview_markdown.includes('张三'));
  assert.ok(!delKnown.pre_session_brief.review_preview_markdown.includes('蓝海工作室'));
  assert.equal(delKnown.pre_session_brief.core_demands, undefined);
  assert.equal(delKnown.pre_session_brief.review_preview_body.core_demands.length, 1);
  assert.ok(
    delKnown.pre_session_brief.pii_redactions.every((r) => r.source === 'known_list'),
    'Known names and companies must be deterministically replaced via Tier 1 known_list',
  );
  const delKnownApproved = approveBriefAfterPIIReview(delKnown.pre_session_brief);
  assert.equal(delKnownApproved.delivery_status, 'deliverable');
  assert.ok(!delKnownApproved.markdown.includes('张三'));
});
