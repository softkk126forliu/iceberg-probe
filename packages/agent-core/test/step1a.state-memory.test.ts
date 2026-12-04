import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyDiagnosisToState,
  applyUserNodeEdit,
  createSessionState,
  deriveIcebergDepth,
  detectSessionResume,
  isCoreBStable,
  upsertNodeWithPriority,
} from '../src/state.js';
import { InMemoryMemoryStore } from '../src/memory.js';
import { TenantScope, TurnDiagnosis } from '../src/types.js';

function baseDiagnosis(overrides: Partial<TurnDiagnosis> = {}): TurnDiagnosis {
  return {
    defense_stance: { primary: 'open', confidence: 0.9, evidence_span: '' },
    fast_thinking_trap: { detected: false, type: 'none' },
    safety_readiness: 0.8,
    llm_depth_hint: 6, // intentionally high to verify deterministic depth ignores it
    meta_event: 'normal',
    extracted_candidates: [],
    user_exact_words: [],
    contradiction: null,
    ...overrides,
  };
}

test('deriveIcebergDepth computes depth deterministically from graph nodes, ignoring LLM score (R11)', () => {
  let state = createSessionState({ session_id: 's1', topic: '职业转型沟通' });
  assert.equal(state.derived_depth, 1);

  // Even though llm_depth_hint is 6, with only a surface_A draft depth remains 1
  state = applyDiagnosisToState(
    state,
    '我想聊聊要不要辞职',
    baseDiagnosis({
      extracted_candidates: [
        { kind: 'surface_A', label: '纠结是否辞职', user_quote: '要不要辞职', confidence: 70 },
      ],
    }),
  );
  assert.equal(state.derived_depth, 1);

  // Adding defense_shell moves depth to 2
  state = applyDiagnosisToState(
    state,
    '其实都是老板太离谱了',
    baseDiagnosis({
      extracted_candidates: [
        { kind: 'defense_shell', label: '归因于老板管理失当', user_quote: '老板太离谱', confidence: 75 },
      ],
    }),
  );
  assert.equal(state.derived_depth, 2);

  // Adding assumption moves depth to 3
  state = applyDiagnosisToState(
    state,
    '我觉得留下就等于承认自己没本事',
    baseDiagnosis({
      extracted_candidates: [
        { kind: 'assumption', label: '留下等于能力不足', user_quote: '留下就等于承认自己没本事', confidence: 70 },
      ],
    }),
  );
  assert.equal(state.derived_depth, 3);

  // Adding draft core_B moves depth to 5
  state = applyDiagnosisToState(
    state,
    '我其实需要被认可的自主权',
    baseDiagnosis({
      extracted_candidates: [
        { kind: 'core_B', label: '需要清晰且受尊重的决策自主权', user_quote: '被认可的自主权', confidence: 80 },
      ],
    }),
  );
  assert.equal(state.derived_depth, 5);

  // User confirming core_B moves depth to 6
  const coreNode = state.graph.nodes.find((n) => n.type === 'core_B')!;
  const edited = applyUserNodeEdit(state, { action: 'confirm', node_id: coreNode.id });
  assert.equal(edited.state.derived_depth, 6);
  assert.equal(deriveIcebergDepth(edited.state.graph), 6);
});

test('Node versioning and conflict priority strictly obey user_edit > history_judgment > auto_inferred (R2, R16)', () => {
  let state = createSessionState({ session_id: 's2', topic: '晋升评审沟通' });
  state = applyDiagnosisToState(
    state,
    '我担心评审不公平',
    baseDiagnosis({
      extracted_candidates: [
        { kind: 'assumption', label: '评审机制不透明', user_quote: '评审不公平', confidence: 65 },
      ],
    }),
  );

  const nodeId = state.graph.nodes[0]!.id;
  assert.equal(state.graph.nodes[0]!.version, 1);

  // User hand-edits the node
  const editRes = applyUserNodeEdit(state, {
    action: 'update',
    node_id: nodeId,
    label: '担心评审标准未被提前对齐',
    confidence: 90,
  });
  assert.equal(editRes.applied, true);
  assert.equal(editRes.off_topic_warning, false);
  const editedNode = editRes.state.graph.nodes.find((n) => n.id === nodeId)!;
  assert.equal(editedNode.version, 2);
  assert.equal(editedNode.source, 'user_edit');
  assert.equal(editedNode.history.length, 2);

  // Auto-inferred update targeting the same node MUST be blocked
  const blocked = upsertNodeWithPriority(
    editRes.state.graph,
    {
      node_id: nodeId,
      type: 'assumption',
      label: '自动覆盖尝试',
      user_quote: '',
      confidence: 99,
      source: 'auto_inferred',
    },
    new Date().toISOString(),
  );
  assert.equal(blocked.applied, false);
  assert.match(blocked.reason, /blocked_by_priority/);
  assert.equal(
    blocked.graph.nodes.find((n) => n.id === nodeId)!.label,
    '担心评审标准未被提前对齐',
  );

  // User deletes/rejects node -> auto-inference cannot resurrect it
  const delRes = applyUserNodeEdit(editRes.state, { action: 'delete', node_id: nodeId });
  assert.equal(delRes.state.graph.nodes.find((n) => n.id === nodeId)!.status, 'rejected');

  const resurrect = upsertNodeWithPriority(
    delRes.state.graph,
    {
      type: 'assumption',
      label: '担心评审标准未被提前对齐',
      user_quote: '',
      confidence: 80,
      source: 'auto_inferred',
    },
    new Date().toISOString(),
  );
  assert.equal(resurrect.applied, false);
});

test('Off-topic user hand-edit is flagged while still preserving user ownership (R2)', () => {
  let state = createSessionState({ session_id: 's3', topic: '团队季度复盘' });
  state = applyDiagnosisToState(state, '季度复盘里大家互相甩锅', baseDiagnosis());

  const addRes = applyUserNodeEdit(state, {
    action: 'add',
    type: 'core_B',
    label: '周末想去北海道滑雪吃拉面',
  });
  assert.equal(addRes.applied, true);
  assert.equal(addRes.off_topic_warning, true);
  assert.equal(addRes.state.graph.nodes[0]!.off_topic_edit, true);
});

test('core_B stability requires confirmed status + 2 conflict-free turns (R7)', () => {
  let state = createSessionState({ session_id: 's4', topic: '合伙人分工' });
  const added = applyUserNodeEdit(state, {
    action: 'add',
    type: 'core_B',
    label: '明确技术决策权与财务透明边界',
  });
  state = added.state;
  assert.equal(isCoreBStable(state), false);

  state = applyDiagnosisToState(state, '对，这就是我在意的', baseDiagnosis());
  assert.equal(state.core_b_stable_turns, 1);
  assert.equal(isCoreBStable(state), false);

  state = applyDiagnosisToState(state, '边界清楚后我可以承担更多交付', baseDiagnosis());
  assert.equal(state.core_b_stable_turns, 2);
  assert.equal(isCoreBStable(state), true);

  // High-confidence contradiction resets stability
  state = applyDiagnosisToState(
    state,
    '但其实我也不想管具体细节',
    baseDiagnosis({
      contradiction: {
        node_id: state.graph.nodes[0]!.id,
        confidence: 0.9,
        reason: 'wants authority yet declines operational ownership',
        user_quote: '不想管具体细节',
      },
    }),
  );
  assert.equal(state.core_b_stable_turns, 0);
  assert.equal(isCoreBStable(state), false);
});

test('detectSessionResume identifies 23h window resumption and expiration (R13)', () => {
  const state = createSessionState({
    session_id: 's5',
    topic: '会前准备',
    now_iso: '2026-12-04T08:00:00.000Z',
  });
  const resumed = detectSessionResume(state, '2026-12-04T12:00:00.000Z');
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.expired, false);

  const expired = detectSessionResume(state, '2026-12-05T09:00:00.000Z');
  assert.equal(expired.resumed, false);
  assert.equal(expired.expired, true);
});

test('Longitudinal memory enforces tenant isolation and hard-disables anonymous respondents (R12)', async () => {
  const store = new InMemoryMemoryStore();

  const anonScope: TenantScope = {
    tenant_id: 'coach_a',
    probe_id: 'probe_1',
    subject_id: null,
    is_anonymous: true,
  };
  const userA: TenantScope = {
    tenant_id: 'coach_a',
    probe_id: 'probe_1',
    subject_id: 'user_alice',
    is_anonymous: false,
  };
  const userB: TenantScope = {
    tenant_id: 'coach_a',
    probe_id: 'probe_1',
    subject_id: 'user_bob',
    is_anonymous: false,
  };
  const otherTenant: TenantScope = {
    tenant_id: 'coach_b',
    probe_id: 'probe_1',
    subject_id: 'user_alice',
    is_anonymous: false,
  };

  let state = createSessionState({ session_id: 's6', topic: '职业方向', tenant: userA });
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'core_B',
    label: '优先选择有长期复利的技术方向',
  }).state;
  // Also add an unconfirmed draft and a defense_shell — neither should be saved
  state = applyDiagnosisToState(
    state,
    '未确认的草稿',
    baseDiagnosis({
      extracted_candidates: [
        { kind: 'core_B', label: '未确认草稿不应落库', user_quote: '', confidence: 50 },
        { kind: 'defense_shell', label: '超理智外壳不应落库', user_quote: '', confidence: 80 },
      ],
    }),
  );

  // Anonymous scope cannot save or read
  assert.equal(store.canUseLongitudinalMemory(anonScope), false);
  assert.deepEqual(await store.saveConfirmedFacts(anonScope, 's6', state.graph), []);
  assert.deepEqual(await store.queryFacts(anonScope), []);

  // Authenticated userA saves only confirmed/edited core_B & assumption
  const saved = await store.saveConfirmedFacts(userA, 's6', state.graph);
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.label, '优先选择有长期复利的技术方向');

  // Strict isolation across subjects and tenants
  assert.equal((await store.queryFacts(userA)).length, 1);
  assert.equal((await store.queryFacts(userB)).length, 0);
  assert.equal((await store.queryFacts(otherTenant)).length, 0);

  // Right-to-delete removes facts
  assert.equal(await store.deleteSubjectMemory(userA), 1);
  assert.equal((await store.queryFacts(userA)).length, 0);
});
