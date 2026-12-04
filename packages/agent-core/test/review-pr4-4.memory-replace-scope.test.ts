import test from 'node:test';
import assert from 'node:assert/strict';
import {
  InMemoryMemoryStore,
  applyUserNodeEdit,
  createSessionState,
} from '../src/index.js';
import { TenantScope } from '../src/types.js';

test('PR4-4: Renaming a node in Session B replaces only Session B fact and does NOT delete Session A fact with the old label', async () => {
  const store = new InMemoryMemoryStore();
  const tenant: TenantScope = {
    tenant_id: 'org_1',
    probe_id: 'probe_1',
    subject_id: 'user_1',
    is_anonymous: false,
  };

  // Session A confirms core_B = "旧"
  let sessionA = createSessionState({ session_id: 'session_A', topic: '晋升准备', tenant });
  sessionA = applyUserNodeEdit(sessionA, {
    action: 'add',
    type: 'core_B',
    label: '旧',
  }).state;
  await store.saveConfirmedFacts(tenant, 'session_A', sessionA.graph, '2026-12-04T10:00:00.000Z');

  // Session B creates core_B = "旧" then renames it to "新"
  let sessionB = createSessionState({ session_id: 'session_B', topic: '复盘沟通', tenant });
  sessionB = applyUserNodeEdit(sessionB, {
    action: 'add',
    type: 'core_B',
    label: '旧',
  }).state;
  const nodeBId = sessionB.graph.nodes[0]!.id;
  sessionB = applyUserNodeEdit(sessionB, {
    action: 'update',
    node_id: nodeBId,
    label: '新',
  }).state;
  await store.saveConfirmedFacts(tenant, 'session_B', sessionB.graph, '2026-12-04T11:00:00.000Z');

  // Session A's fact "旧" MUST still exist alongside Session B's "新"
  const facts = await store.queryFacts(tenant);
  assert.equal(facts.length, 2, 'Session A fact must NOT be deleted when Session B renames a same-labeled node');
  assert.ok(facts.some((f) => f.source_session_id === 'session_A' && f.label === '旧'));
  assert.ok(facts.some((f) => f.source_session_id === 'session_B' && f.label === '新'));
});
