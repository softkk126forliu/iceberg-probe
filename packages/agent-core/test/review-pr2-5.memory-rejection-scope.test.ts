import test from 'node:test';
import assert from 'node:assert/strict';
import {
  InMemoryMemoryStore,
  applyUserNodeEdit,
  createSessionState,
} from '../src/index.js';
import { TenantScope } from '../src/types.js';

test('PR2-5: Rejecting a same-labeled node in Session B does NOT delete Session A confirmed fact', async () => {
  const store = new InMemoryMemoryStore();
  const tenant: TenantScope = {
    tenant_id: 'org_1',
    probe_id: 'probe_1',
    subject_id: 'user_1',
    is_anonymous: false,
  };

  // Session A confirms core_B = "怕做不好"
  let sessionA = createSessionState({ session_id: 'session_A', topic: '晋升准备', tenant });
  sessionA = applyUserNodeEdit(sessionA, {
    action: 'add',
    type: 'core_B',
    label: '怕做不好',
  }).state;
  await store.saveConfirmedFacts(tenant, 'session_A', sessionA.graph, '2026-12-04T10:00:00.000Z');

  // Session B creates a same-labeled core_B = "怕做不好" and then rejects it
  let sessionB = createSessionState({ session_id: 'session_B', topic: '复盘沟通', tenant });
  sessionB = applyUserNodeEdit(sessionB, {
    action: 'add',
    type: 'core_B',
    label: '怕做不好',
  }).state;
  const nodeBId = sessionB.graph.nodes[0]!.id;
  sessionB = applyUserNodeEdit(sessionB, {
    action: 'reject',
    node_id: nodeBId,
  }).state;
  await store.saveConfirmedFacts(tenant, 'session_B', sessionB.graph, '2026-12-04T11:00:00.000Z');

  // Session A's confirmed fact MUST still be preserved!
  const facts = await store.queryFacts(tenant);
  assert.equal(facts.length, 1, 'Session A fact must survive Session B rejection of same label');
  assert.equal(facts[0]!.source_session_id, 'session_A');
  assert.equal(facts[0]!.label, '怕做不好');
});
