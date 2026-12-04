import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyUserNodeEdit,
  approveBriefAfterPIIReview,
  compileDeliverables,
  createSessionState,
} from '../src/index.js';

test('PR4-3: delegated brief consumes heuristic_hit_count, masks unlisted 阿K/Kestrel, and blocks blind verbatim promotion without explicit confirmation', () => {
  let state = createSessionState({
    session_id: 'pr4-3',
    topic: '与张三和阿K在Kestrel的排期沟通',
    flow_mode: 'delegated',
  });
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'core_B',
    label: '希望张三和阿K在需求变更前先书面确认排期',
    share_approved: true,
  }).state;

  const { pre_session_brief } = compileDeliverables(state, 'converged', {
    known_names: ['张三'],
  });

  assert.equal(pre_session_brief.delivery_status, 'needs_pii_review');
  assert.equal(pre_session_brief.markdown, undefined);

  // 1. Unlisted nickname 阿K and org Kestrel must NOT appear in review_preview_markdown
  assert.ok(
    !pre_session_brief.review_preview_markdown.includes('阿K'),
    'Unlisted 阿K must not appear in review_preview_markdown',
  );
  assert.ok(
    !pre_session_brief.review_preview_markdown.includes('Kestrel'),
    'Unlisted Kestrel must not appear in review_preview_markdown',
  );
  assert.ok(!pre_session_brief.review_preview_markdown.includes('张三'));

  // 2. heuristic_hit_count must be consumed and exposed as unresolved_pii_count > 0
  const unresolvedCount = (pre_session_brief as { unresolved_pii_count?: number }).unresolved_pii_count ?? 0;
  assert.ok(unresolvedCount > 0, 'compileDeliverables must consume heuristic_hit_count');

  // 3. Blind approval without explicit review confirmation must fail closed (never promote preview verbatim)
  const blindApproved = approveBriefAfterPIIReview(pre_session_brief);
  assert.equal(blindApproved.delivery_status, 'deliverable');
  assert.ok(!blindApproved.markdown.includes('阿K'));
  assert.ok(!blindApproved.markdown.includes('Kestrel'));
  assert.ok(
    blindApproved.markdown.includes('安全降级模板'),
    'Calling approveBriefAfterPIIReview without explicit confirmation when unresolved PII exists must degrade fail-closed',
  );

  // 4. Explicit respondent confirmation releases the redacted brief
  const explicitlyApproved = approveBriefAfterPIIReview(pre_session_brief, {
    confirmed_redactions: true,
  });
  assert.equal(explicitlyApproved.delivery_status, 'deliverable');
  assert.ok(!explicitlyApproved.markdown.includes('阿K'));
  assert.ok(!explicitlyApproved.markdown.includes('Kestrel'));
  assert.ok(!explicitlyApproved.markdown.includes('张三'));
  assert.ok(explicitlyApproved.markdown.includes('[某相关方]'));
});
