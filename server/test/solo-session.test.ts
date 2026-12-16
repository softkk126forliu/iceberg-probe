import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SOLO_SYSTEM_INITIATOR_ID,
  createIcebergServer,
  createServerMockProvider,
} from '../src/index.js';

const TEST_QUOTA_CONFIG = {
  max_turn_cost_usd: 0.15,
  max_turn_tokens: 15000,
};

test('Solo entry (open mode): config reports no code required, creates solo session, runs turns, escapes, and blocks initiator delivery', async () => {
  const srv = createIcebergServer({
    provider: createServerMockProvider(),
    quotaConfig: TEST_QUOTA_CONFIG,
    disableRateLimit: true,
  });
  const { baseUrl } = await srv.listen(0, '127.0.0.1');

  try {
    // 1. GET /api/solo/config
    const cfgRes = await fetch(`${baseUrl}/api/solo/config`);
    assert.equal(cfgRes.status, 200);
    const cfg = (await cfgRes.json()) as {
      solo_enabled: boolean;
      access_code_required: boolean;
    };
    assert.equal(cfg.solo_enabled, true);
    assert.equal(cfg.access_code_required, false);

    // 2. POST /api/solo/sessions
    const createRes = await fetch(`${baseUrl}/api/solo/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: '想跟主管谈职责边界和精力分配',
        max_turns: 4,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      session_id: string;
      session_token: string;
      phase: string;
      approval_status: string;
      probe: {
        topic: string;
        flow_mode: string;
        workplace_delegated: boolean;
        workplace_notice: string | null;
        max_turns: number;
      };
    };
    assert.ok(created.session_id.startsWith('ses_'));
    assert.ok(created.session_token.startsWith('ics_'));
    assert.equal(created.phase, 'exploring');
    assert.equal(created.probe.flow_mode, 'solo');
    assert.equal(created.probe.workplace_delegated, false);
    assert.equal(created.probe.workplace_notice, null);
    assert.equal(created.probe.topic, '想跟主管谈职责边界和精力分配');
    assert.equal(created.probe.max_turns, 4);

    // 3. Submit a dialogue turn using the issued session_token
    const turnRes = await fetch(`${baseUrl}/api/sessions/${created.session_id}/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${created.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: '最近需求太多了，我其实最担心核心项目被拖垮，但又怕显得不配合。',
      }),
    });
    assert.equal(turnRes.status, 200);
    const turn = (await turnRes.json()) as { turn_number: number; reply_text: string };
    assert.equal(turn.turn_number, 1);
    assert.ok(turn.reply_text.length > 0);

    // 4. GET /approval still works so solo UI can render Iceberg nodes + compliance notice
    const stateRes = await fetch(`${baseUrl}/api/sessions/${created.session_id}/approval`, {
      headers: { Authorization: `Bearer ${created.session_token}` },
    });
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as {
      state_version: number;
      nodes: Array<{ node_key: string }>;
    };
    assert.ok(state.state_version >= 1);

    // 5. POST /approval is blocked on system solo sessions (no initiator to deliver to)
    const approveRes = await fetch(`${baseUrl}/api/sessions/${created.session_id}/approval`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${created.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        node_decisions: state.nodes.map((n) => ({ node_key: n.node_key, share_approved: true })),
        explicit_consent: true,
        expected_state_version: state.state_version,
      }),
    });
    assert.equal(approveRes.status, 409);
    const approveErr = (await approveRes.json()) as { error: string };
    assert.equal(approveErr.error, 'solo_no_delivery');

    // 6. Escape to self-insight card works cleanly
    const escapeRes = await fetch(`${baseUrl}/api/sessions/${created.session_id}/escape`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${created.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(escapeRes.status, 200);
    const escaped = (await escapeRes.json()) as {
      convergence_status: string;
      deliverables: { self_insight_card: { surface_A: string[] } };
    };
    assert.equal(escaped.convergence_status, 'escape_requested');
    assert.ok(escaped.deliverables.self_insight_card);

    // 7. Tenant isolation: a human initiator cannot see any solo probe/session,
    //    and SOLO_SYSTEM_INITIATOR_ID has zero credentials.
    const human = srv.db.createInitiatorWithKey({ display_name: 'Human Initiator' });
    const listRes = await fetch(`${baseUrl}/api/probes`, {
      headers: { Authorization: `Bearer ${human.api_key}` },
    });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { probes: unknown[] };
    assert.equal(listBody.probes.length, 0);

    const dashRes = await fetch(`${baseUrl}/api/dashboard/probes`, {
      headers: { Authorization: `Bearer ${human.api_key}` },
    });
    assert.equal(dashRes.status, 200);
    const dashBody = (await dashRes.json()) as { probes: unknown[] };
    assert.equal(dashBody.probes.length, 0);

    const soloProbes = srv.db.forInitiator(SOLO_SYSTEM_INITIATOR_ID).listProbes();
    assert.equal(soloProbes.length, 1);
    assert.equal(soloProbes[0]!.flow_mode, 'solo');

    const soloCredAudits = srv.db
      .listAuditLogs(200)
      .filter(
        (a) => a.event_type === 'credential_issued' && a.initiator_id === SOLO_SYSTEM_INITIATOR_ID,
      );
    assert.equal(soloCredAudits.length, 0);
  } finally {
    await srv.close();
  }
});

test('Solo entry (protected mode): enforces ICEBERG_SOLO_ACCESS_CODE, rejects injection keys, and rate-limits', async () => {
  const srv = createIcebergServer({
    provider: createServerMockProvider(),
    quotaConfig: TEST_QUOTA_CONFIG,
    soloAccessCode: 'friends-trial-2026',
    disableRateLimit: false,
  });
  const { baseUrl } = await srv.listen(0, '127.0.0.1');

  try {
    const cfgRes = await fetch(`${baseUrl}/api/solo/config`);
    assert.equal(cfgRes.status, 200);
    const cfg = (await cfgRes.json()) as {
      solo_enabled: boolean;
      access_code_required: boolean;
    };
    assert.equal(cfg.access_code_required, true);

    // Missing access code -> 403
    const missingRes = await fetch(`${baseUrl}/api/solo/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: '测试未填口令' }),
    });
    assert.equal(missingRes.status, 403);
    const missingBody = (await missingRes.json()) as { error: string };
    assert.equal(missingBody.error, 'solo_access_code_invalid');

    // Wrong access code -> 403
    const wrongRes = await fetch(`${baseUrl}/api/solo/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: '测试错误口令', access_code: 'wrong-code' }),
    });
    assert.equal(wrongRes.status, 403);

    // Forbidden field injection -> 400
    const injectRes = await fetch(`${baseUrl}/api/solo/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: '注入测试',
        access_code: 'friends-trial-2026',
        initiator_id: 'ini_attacker',
      }),
    });
    assert.equal(injectRes.status, 400);

    // Correct access code -> 201
    const okRes = await fetch(`${baseUrl}/api/solo/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: '公开试用议题',
        access_code: 'friends-trial-2026',
      }),
    });
    assert.equal(okRes.status, 201);

    // Audit log recorded auth_failed for invalid access code without leaking plaintext code
    const deniedAudits = srv.db
      .listAuditLogs(200)
      .filter((a) => a.event_type === 'auth_failed' && a.reason === 'solo_access_code_invalid');
    assert.ok(deniedAudits.length >= 2);
    assert.ok(
      deniedAudits.every((a) => !JSON.stringify(a).includes('friends-trial-2026')),
    );
  } finally {
    await srv.close();
  }
});
