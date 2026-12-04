import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyUserNodeEdit,
  approveBriefAfterPIIReview,
  compileDeliverables,
  createSessionState,
} from '../src/index.js';

test('PR4-5: needs_pii_review withholds all 4 structured body fields (core_demands/assumptions/tensions/communication_notes) in addition to markdown', () => {
  let state = createSessionState({
    session_id: 'pr4-5',
    topic: '排期沟通',
    flow_mode: 'delegated',
  });
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'core_B',
    label: '建立变更前书面排期机制',
    share_approved: true,
  }).state;
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'assumption',
    label: '担心拒绝会被当成不配合',
    share_approved: true,
  }).state;
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'tension',
    label: '交付速度与质量之间的张力',
    share_approved: true,
  }).state;
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'defense_shell',
    label: '沟通节奏偏紧绷',
    share_approved: true,
  }).state;

  const { pre_session_brief } = compileDeliverables(state, 'converged');
  assert.equal(pre_session_brief.delivery_status, 'needs_pii_review');

  // Runtime check: none of the 4 structured body fields or markdown may exist on needs_pii_review
  const raw = pre_session_brief as unknown as Record<string, unknown>;
  for (const field of [
    'markdown',
    'core_demands',
    'background_assumptions',
    'unresolved_tensions',
    'communication_notes',
  ]) {
    assert.equal(raw[field], undefined, `Field "${field}" must be withheld (undefined) during needs_pii_review`);
    assert.equal(field in raw, false, `Field "${field}" must not be present on needs_pii_review object`);
  }

  // After explicit approval, all 4 structured fields and markdown become available on deliverable
  const approved = approveBriefAfterPIIReview(pre_session_brief, {
    confirmed_redactions: true,
  });
  assert.equal(approved.delivery_status, 'deliverable');
  assert.equal(approved.core_demands.length, 1);
  assert.equal(approved.background_assumptions.length, 1);
  assert.equal(approved.unresolved_tensions.length, 1);
  assert.equal(approved.communication_notes.length, 1);
  assert.ok(approved.markdown.length > 0);
});
