import test from 'node:test';
import assert from 'node:assert/strict';
import {
  InMemoryMemoryStore,
  applyDiagnosisToState,
  applyUserNodeEdit,
  createSessionState,
  upsertNodeWithPriority,
} from '../src/index.js';
import { TenantScope, TurnDiagnosis } from '../src/types.js';

function diag(overrides: Partial<TurnDiagnosis> = {}): TurnDiagnosis {
  return {
    defense_stance: { primary: 'open', confidence: 0.9, evidence_span: '' },
    fast_thinking_trap: { detected: false, type: 'none' },
    safety_readiness: 0.8,
    llm_depth_hint: 3,
    meta_event: 'normal',
    extracted_candidates: [],
    user_exact_words: [],
    contradiction: null,
    ...overrides,
  };
}

test('Batch4-R4796385322: Stale auto-inference with pre-rename label does not duplicate a user-edited node', () => {
  let state = createSessionState({ session_id: 'b4-rename', topic: '晋升评审' });

  // Turn 1: auto-inferred draft node
  state = applyDiagnosisToState(
    state,
    '我感觉评审机制不透明',
    diag({
      extracted_candidates: [
        { kind: 'assumption', label: '评审机制不透明', user_quote: '评审机制不透明', confidence: 70 },
      ],
    }),
  );
  assert.equal(state.graph.nodes.length, 1);
  const nodeId = state.graph.nodes[0]!.id;

  // User renames the node
  state = applyUserNodeEdit(state, {
    action: 'update',
    node_id: nodeId,
    label: '担心晋升标准未被提前书面沟通',
    confidence: 90,
  }).state;
  assert.equal(state.graph.nodes.length, 1);

  // Turn 2: stale auto-inference proposes the OLD label without passing node_id
  const res = upsertNodeWithPriority(
    state.graph,
    {
      type: 'assumption',
      label: '评审机制不透明',
      user_quote: '机制不透明',
      confidence: 80,
      source: 'auto_inferred',
    },
    new Date().toISOString(),
  );

  assert.equal(res.applied, false);
  assert.equal(res.node_id, nodeId);
  assert.equal(res.graph.nodes.length, 1, 'Must NOT create a duplicate node for a prior revision alias');
  assert.equal(res.graph.nodes[0]!.label, '担心晋升标准未被提前书面沟通');
});

test('Batch4-R4796385140: Longitudinal memory reconciles renamed facts and removes rejected facts instead of leaving stale labels', async () => {
  const store = new InMemoryMemoryStore();
  const tenant: TenantScope = {
    tenant_id: 'org_1',
    probe_id: 'probe_1',
    subject_id: 'user_1',
    is_anonymous: false,
  };

  let state = createSessionState({ session_id: 'b4-mem', topic: '职业方向', tenant });
  state = applyUserNodeEdit(state, {
    action: 'add',
    type: 'core_B',
    label: '旧诉求：想要更高的职级头衔',
  }).state;
  const nodeId = state.graph.nodes[0]!.id;

  // Initial save
  await store.saveConfirmedFacts(tenant, 'b4-mem', state.graph, '2026-12-04T10:00:00.000Z');
  let facts = await store.queryFacts(tenant);
  assert.equal(facts.length, 1);
  assert.equal(facts[0]!.label, '旧诉求：想要更高的职级头衔');

  // User renames the core_B node and saves again -> old label MUST be replaced, not kept alongside
  state = applyUserNodeEdit(state, {
    action: 'update',
    node_id: nodeId,
    label: '新诉求：拥有独立的技术架构决策权',
  }).state;
  await store.saveConfirmedFacts(tenant, 'b4-mem', state.graph, '2026-12-04T11:00:00.000Z');
  facts = await store.queryFacts(tenant);
  assert.equal(facts.length, 1, 'Renamed fact must replace old label, not duplicate');
  assert.equal(facts[0]!.label, '新诉求：拥有独立的技术架构决策权');

  // User rejects/deletes the node and saves -> fact must be tombstoned/removed from queryFacts
  state = applyUserNodeEdit(state, {
    action: 'delete',
    node_id: nodeId,
  }).state;
  await store.saveConfirmedFacts(tenant, 'b4-mem', state.graph, '2026-12-04T12:00:00.000Z');
  facts = await store.queryFacts(tenant);
  assert.equal(facts.length, 0, 'Rejected node fact must be removed from longitudinal memory');
});
