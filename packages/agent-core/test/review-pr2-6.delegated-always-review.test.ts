import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyUserNodeEdit,
  approveBriefAfterPIIReview,
  compileDeliverables,
  createSessionState,
} from '../src/index.js';

test('PR2-6: delegated brief ALWAYS enters needs_pii_review even when known_names is provided and heuristic misses an unlisted name', () => {
  let state = createSessionState({
    session_id: 'pr2-6',
    topic: '与张三和阿K的排期沟通',
    flow_mode: 'delegated',
  });
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'core_B',
    label: '希望张三和阿K在需求变更前先书面确认排期',
    share_approved: true,
  }).state;

  // Caller supplies known_names=['张三'], but '阿K' is unlisted and missed by heuristics
  const { pre_session_brief } = compileDeliverables(state, 'converged', {
    known_names: ['张三'],
  });

  // 1. Must STILL gate behind needs_pii_review (known_names is redaction input, not proof of full coverage)
  assert.equal(pre_session_brief.delivery_status, 'needs_pii_review');
  assert.equal(pre_session_brief.pii_review_required, true);
  assert.equal(pre_session_brief.markdown, undefined);

  // 2. Known name '张三' is still deterministically replaced in the respondent's preview
  assert.ok(!pre_session_brief.review_preview_markdown.includes('张三'));
  assert.ok(pre_session_brief.review_preview_markdown.includes('[某相关方]'));

  // 3. Explicit respondent approval unlocks deliverable brief
  const approved = approveBriefAfterPIIReview(pre_session_brief);
  assert.equal(approved.delivery_status, 'deliverable');
  assert.equal(approved.pii_review_required, false);
  assert.ok(!approved.markdown.includes('张三'));
});
