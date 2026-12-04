import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MockLLMProvider,
  applyUserNodeEdit,
  approveBriefAfterPIIReview,
  compileDeliverables,
  createSessionState,
  runTurn,
} from '../src/index.js';

test('Batch7-PII-Gate: delegated brief with pii_review_required=true MUST withhold deliverable markdown until explicit approval', async () => {
  let state = createSessionState({
    session_id: 'b7-gate',
    topic: '与张三在蓝海工作室的排期沟通',
    flow_mode: 'delegated',
    max_turns: 1,
  });
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'core_B',
    label: '希望与张三明确需求变更前的书面确认流程',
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
        user_exact_words: ['书面确认流程'],
      },
    },
    {
      operation: 'contradiction_check',
      response: { contradiction: null },
    },
    {
      operation: 'worker',
      match_route: 'CONVERGE_BRIEF',
      response: {
        reflection: '已整理简报草稿，请先完成隐私核准后再决定是否回传。',
        question: null,
        candidate_chips: [],
        node_updates: [],
      },
    },
    {
      operation: 'critic',
      match_route: 'CONVERGE_BRIEF',
      response: { passed: true, issues: [] },
    },
  ]);

  const res = await runTurn(state, '确认无误，出简报吧', { provider });
  assert.ok(res.deliverables);
  const brief = res.deliverables.pre_session_brief;

  assert.equal(brief.delivery_status, 'needs_pii_review');
  assert.equal(brief.pii_review_required, true);
  // Deliverable markdown MUST NOT be directly usable before explicit PII review approval
  assert.equal(
    brief.markdown,
    undefined,
    'Unapproved needs_pii_review brief must NOT expose deliverable markdown',
  );
  assert.ok(brief.review_preview_markdown.includes('[某相关方]'));

  // Explicit respondent approval unlocks deliverable markdown
  const approved = approveBriefAfterPIIReview(brief, { confirmed_redactions: true });
  assert.equal(approved.delivery_status, 'deliverable');
  assert.equal(approved.pii_review_required, false);
  assert.ok(approved.markdown.includes('[某相关方]'));
});

test('Batch7-PII-Boundary: delegated mode without known_names and heuristic miss (unrecognized name) gates behind needs_pii_review without whole-brief fallback or raw pass-through', () => {
  let state = createSessionState({
    session_id: 'b7-miss',
    topic: '与阿K在Kestrel的季度协作',
    flow_mode: 'delegated',
  });
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'core_B',
    label: '希望与阿K对齐下季度排期节奏',
    share_approved: true,
  }).state;

  // known_names / known_companies omitted AND neither "阿K" nor "Kestrel" matches heuristic regex
  const { pre_session_brief } = compileDeliverables(state, 'converged');

  // 1. Must NOT pass through as directly deliverable
  assert.equal(pre_session_brief.delivery_status, 'needs_pii_review');
  assert.equal(pre_session_brief.pii_review_required, true);
  assert.equal(pre_session_brief.markdown, undefined);

  // 2. Must NOT degrade to empty whole-brief fallback template
  assert.equal(pre_session_brief.guardrail_passed, true);
  assert.equal(pre_session_brief.core_demands, undefined);
  assert.equal(pre_session_brief.review_preview_body.core_demands.length, 1);
  assert.ok(pre_session_brief.review_preview_markdown.length > 0, 'Respondent must receive review_preview_markdown for manual inspection');
  assert.ok(!pre_session_brief.review_preview_markdown.includes('安全降级模板'), 'Must not fall back to whole-brief template');
});
