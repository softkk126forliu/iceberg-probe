import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  ServerDatabase,
  SessionDialogueService,
  createIcebergServer,
  createRequestHandler,
} from '../src/index.js';

function startRawHandler(
  handler: ReturnType<typeof createRequestHandler>,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolveStart, rejectStart) => {
    const httpServer = createServer((req, res) => {
      void handler(req, res);
    });
    httpServer.once('error', rejectStart);
    httpServer.listen(0, '127.0.0.1', () => {
      const addr = httpServer.address() as AddressInfo;
      resolveStart({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((resolveClose, rejectClose) => {
            httpServer.close((err) => (err ? rejectClose(err) : resolveClose()));
          }),
      });
    });
  });
}

test('PR-C #2: runRetentionSweep physically purges expired sessions and probes while preserving audit_logs', () => {
  const startIso = '2026-12-01T00:00:00.000Z';
  const db = new ServerDatabase(':memory:', { nowIso: () => startIso });
  try {
    const init = db.createInitiatorWithKey({ display_name: 'Retention Owner' });
    const repo = db.forInitiator(init.initiator.id);
    const created = repo.createProbe({
      topic: '留存清理测试',
      expires_in_hours: 12,
      retention_days: 2,
    });

    const redeemed = db.redeemShortLink(created.short_link.token);
    assert.equal(redeemed.ok, true);

    db.appendAuditLog({
      event_type: 'probe_created',
      outcome: 'success',
      initiator_id: init.initiator.id,
      probe_id: created.probe.id,
      source_ip: '127.0.0.1',
      user_agent: 'test',
    });

    // Before purge_after: nothing should be deleted
    const earlySweep = db.runRetentionSweep('2026-12-02T00:00:00.000Z');
    assert.equal(earlySweep.purged_sessions, 0);
    assert.equal(earlySweep.purged_probes, 0);

    // After purge_after (+5 days): session, short_links, and probe are physically removed
    const lateSweep = db.runRetentionSweep('2026-12-06T00:00:00.000Z');
    assert.equal(lateSweep.purged_sessions, 1);
    assert.equal(lateSweep.purged_probes, 1);

    const raw = db.getTestOnlyRawHandle();
    const probeCount = (raw.prepare('SELECT COUNT(*) AS c FROM probes').get() as { c: number }).c;
    const sessionCount = (raw.prepare('SELECT COUNT(*) AS c FROM sessions').get() as { c: number }).c;
    const linkCount = (raw.prepare('SELECT COUNT(*) AS c FROM short_links').get() as { c: number }).c;
    const auditCount = (raw.prepare('SELECT COUNT(*) AS c FROM audit_logs').get() as { c: number }).c;

    assert.equal(probeCount, 0);
    assert.equal(sessionCount, 0);
    assert.equal(linkCount, 0);
    assert.ok(auditCount >= 1, 'Append-only audit_logs must remain intact');
  } finally {
    db.close();
  }
});

test('PR-C #6: probe retention_days governs approved brief delivery retention and compliance disclosure', async () => {
  const fixedNow = '2026-12-10T00:00:00.000Z';
  const srv = createIcebergServer({
    dbPath: ':memory:',
    nowIso: () => fixedNow,
    deliveryRetentionDays: 30,
    retentionSweepIntervalMs: 0,
    quotaConfig: {
      max_turn_cost_usd: 0.15,
      max_turn_tokens: 15000,
    },
  });
  const bound = await srv.listen(0, '127.0.0.1');

  try {
    const init = srv.db.createInitiatorWithKey({ display_name: 'Short Retention Initiator' });
    const createRes = await fetch(`${bound.baseUrl}/api/probes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${init.api_key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        topic: '2 天交付留存验证',
        expires_in_hours: 12,
        retention_days: 2,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      short_link: { redeem_url: string };
    };

    const redeemRes = await fetch(created.short_link.redeem_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(redeemRes.status, 200);
    const redeemed = (await redeemRes.json()) as {
      session_id: string;
      session_token: string;
    };

    const approvalStateRes = await fetch(
      `${bound.baseUrl}/api/sessions/${redeemed.session_id}/approval`,
      {
        headers: { Authorization: `Bearer ${redeemed.session_token}` },
      },
    );
    assert.equal(approvalStateRes.status, 200);
    const approvalState = (await approvalStateRes.json()) as {
      compliance_notice: { delivery_retention_days: number };
      state_version: number;
    };
    assert.equal(
      approvalState.compliance_notice.delivery_retention_days,
      2,
      'Compliance disclosure must reflect probe retention_days (2) rather than fixed 30 days',
    );

    const submitRes = await fetch(
      `${bound.baseUrl}/api/sessions/${redeemed.session_id}/approval`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${redeemed.session_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          node_decisions: [],
          explicit_consent: true,
          confirm_pii_redactions: true,
          expected_state_version: approvalState.state_version,
        }),
      },
    );
    assert.equal(submitRes.status, 200);

    const row = srv.db
      .getTestOnlyRawHandle()
      .prepare('SELECT expires_at FROM approved_brief_deliveries WHERE session_id = ?')
      .get(redeemed.session_id) as { expires_at: string } | undefined;
    assert.ok(row, 'Delivery row must be persisted');
    assert.equal(
      row.expires_at,
      '2026-12-12T00:00:00.000Z',
      'Delivery expires_at must match probe 2-day retention window',
    );
  } finally {
    await srv.close();
  }
});

test('PR-C #5: pre-route rate limiter blocks short-link brute force, ignores forged X-Forwarded-For by default, and caps audit rows', async () => {
  const db = new ServerDatabase(':memory:');
  const handler = createRequestHandler(db, {
    dialogueService: new SessionDialogueService(db, {
      quotaConfig: { max_turn_cost_usd: 0.15, max_turn_tokens: 15000 },
    }),
    trustProxy: false,
    rateLimit: {
      shortLinkRedeem: { windowMs: 60_000, maxCount: 2 },
    },
  });
  const srv = await startRawHandler(handler);

  try {
    const r1 = await fetch(`${srv.baseUrl}/api/short-links/bad-token-1/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
      body: '{}',
    });
    const r2 = await fetch(`${srv.baseUrl}/api/short-links/bad-token-2/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.11' },
      body: '{}',
    });
    const r3 = await fetch(`${srv.baseUrl}/api/short-links/bad-token-3/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.12' },
      body: '{}',
    });

    assert.equal(r1.status, 404);
    assert.equal(r2.status, 404);
    assert.equal(r3.status, 429);
    assert.ok(Number(r3.headers.get('retry-after')) >= 1);

    const rows = db
      .getTestOnlyRawHandle()
      .prepare('SELECT source_ip, event_type FROM audit_logs')
      .all() as Array<{ source_ip: string; event_type: string }>;
    assert.equal(rows.length, 2, '429-blocked request must NOT write to audit_logs');
    for (const row of rows) {
      assert.ok(
        !row.source_ip.startsWith('203.0.113.'),
        `Forged X-Forwarded-For must be ignored when trustProxy=false (got ${row.source_ip})`,
      );
    }
  } finally {
    await srv.close();
    db.close();
  }
});

test('PR-C #5: anonymous failed-auth audit writes are throttled per IP even when under HTTP rate limit', async () => {
  const db = new ServerDatabase(':memory:');
  const handler = createRequestHandler(db, {
    dialogueService: new SessionDialogueService(db, {
      quotaConfig: { max_turn_cost_usd: 0.15, max_turn_tokens: 15000 },
    }),
    trustProxy: true,
    disableRateLimit: true,
    anonymousAuditThrottle: { windowMs: 60_000, maxCount: 2 },
  });
  const srv = await startRawHandler(handler);

  try {
    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${srv.baseUrl}/api/probes`, {
        headers: {
          Authorization: 'Bearer icb_invalid_attempt',
          'X-Forwarded-For': '198.51.100.42',
        },
      });
      assert.equal(res.status, 401);
    }

    const rows = db
      .getTestOnlyRawHandle()
      .prepare("SELECT source_ip FROM audit_logs WHERE event_type = 'auth_failed'")
      .all() as Array<{ source_ip: string }>;
    assert.equal(rows.length, 2, 'Anonymous auth_failed audit writes must be capped per IP window');
    assert.equal(rows[0]?.source_ip, '198.51.100.42');
  } finally {
    await srv.close();
    db.close();
  }
});
