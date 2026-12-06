/**
 * Step 3a HTTP Security Boundary Tests:
 *  - Short-link revocation (immediate, no-store headers) — Criterion #3
 *  - Short-link one-time first-access binding (concurrent first-access, 2nd access, third-party forward, expiry, session binding) — Criterion #4
 *  - Cross-tenant ownership & uniform anti-existence-leakage 404 — Criteria #5, #6
 *  - Zero leakage of initiator identity or server keys in respondent responses — Criterion #7
 *  - Full audit log coverage & zero plaintext secrets/dialogue in audit table — Criterion #9
 *  - Initiator credential rotation & immediate revocation (§5.2)
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createIcebergServer } from '../src/index.js';

async function httpJson(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; headers: Headers; text: string; json: Record<string, unknown> }> {
  const res = await fetch(url, init);
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: JSON.parse(text) as Record<string, unknown>,
  };
}

test('Short-link first-access binding: concurrent first access allows exactly 1 winner, 2nd/forwarded rejected, session bound', async () => {
  let currentTime = '2026-12-05T10:00:00.000Z';
  const srv = createIcebergServer({
    quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
    nowIso: () => currentTime,
  });
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({
      display_name: 'Dr. Secret Initiator',
      role_context: 'workplace_manager',
    });

    // Create probe (also auto-sets workplace_delegated=true due to workplace_manager role_context)
    const createRes = await httpJson(`${baseUrl}/api/probes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${initA.api_key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        topic: '季度评审前对齐',
        opening_prompt: '欢迎先说说你最在意的问题。',
        max_turns: 8,
        expires_in_hours: 24,
      }),
    });
    assert.equal(createRes.status, 201);
    assert.match(createRes.headers.get('cache-control') ?? '', /no-store/);

    const probe = createRes.json.probe as Record<string, unknown>;
    const shortLink = createRes.json.short_link as Record<string, unknown>;
    assert.equal(probe.workplace_delegated, true);
    const token = String(shortLink.token);

    // Concurrent first-access: 10 simultaneous redemption attempts -> EXACTLY 1 succeeds, 9 fail
    const concurrent = await Promise.all(
      Array.from({ length: 10 }, () =>
        httpJson(`${baseUrl}/api/short-links/${token}/redeem`, { method: 'POST' }),
      ),
    );
    const winners = concurrent.filter((r) => r.status === 200);
    const losers = concurrent.filter((r) => r.status === 404);
    assert.equal(winners.length, 1, 'Exactly one concurrent first-access redemption may succeed');
    assert.equal(losers.length, 9, 'All remaining concurrent attempts must be rejected with 404');

    const winner = winners[0]!;
    const sessionId = String(winner.json.session_id);
    const sessionToken = String(winner.json.session_token);
    assert.ok(sessionId.startsWith('ses_'));
    assert.ok(sessionToken.startsWith('ics_'));
    const respProbe = winner.json.probe as Record<string, unknown>;
    assert.equal(respProbe.workplace_delegated, true);
    assert.ok(typeof respProbe.workplace_notice === 'string' && respProbe.workplace_notice.length > 0);

    // Forwarded to third party / second access after redemption -> rejected with identical 404
    const forwarded = await httpJson(`${baseUrl}/api/short-links/${token}/redeem`, {
      method: 'POST',
    });
    assert.equal(forwarded.status, 404);
    assert.equal(forwarded.json.error, 'link_unavailable');

    // Bound session access succeeds with issued session_token
    const sesOk = await httpJson(`${baseUrl}/api/sessions/${sessionId}`, {
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    assert.equal(sesOk.status, 200);
    assert.equal(sesOk.json.session_id, sessionId);

    // Session binding: issue a 2nd link -> redeem -> get session B -> session A's token CANNOT access session B!
    const link2Res = await httpJson(`${baseUrl}/api/probes/${probe.id}/short-links`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(link2Res.status, 201);
    const token2 = String((link2Res.json.short_link as Record<string, unknown>).token);
    const redeem2 = await httpJson(`${baseUrl}/api/short-links/${token2}/redeem`, {
      method: 'POST',
    });
    assert.equal(redeem2.status, 200);
    const sessionId2 = String(redeem2.json.session_id);

    const crossSession = await httpJson(`${baseUrl}/api/sessions/${sessionId2}`, {
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    assert.equal(crossSession.status, 404);

    // Expiration: advance clock past 23h session TTL -> bound session immediately rejected
    currentTime = '2026-12-06T12:00:00.000Z';
    const expiredSes = await httpJson(`${baseUrl}/api/sessions/${sessionId}`, {
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    assert.equal(expiredSes.status, 404);
  } finally {
    await srv.close();
  }
});

test('Short-link revocation and probe revocation take effect immediately with no caching', async () => {
  const srv = createIcebergServer({
    quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
  });
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'Alice' });
    const createRes = await httpJson(`${baseUrl}/api/probes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${initA.api_key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ topic: 'Revocation Test' }),
    });
    const probeId = String((createRes.json.probe as Record<string, unknown>).id);
    const link1 = createRes.json.short_link as Record<string, unknown>;
    const link1Id = String(link1.id);
    const link1Token = String(link1.token);

    // Revoke link1 immediately
    const revLink = await httpJson(
      `${baseUrl}/api/probes/${probeId}/short-links/${link1Id}/revoke`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${initA.api_key}` },
      },
    );
    assert.equal(revLink.status, 200);
    assert.match(revLink.headers.get('cache-control') ?? '', /no-store/);

    // Immediate access to revoked link1 MUST be rejected
    const accessRevoked = await httpJson(`${baseUrl}/api/short-links/${link1Token}/redeem`, {
      method: 'POST',
    });
    assert.equal(accessRevoked.status, 404);

    // Issue link2, then revoke the parent probe -> link2 immediately rejected too
    const link2Res = await httpJson(`${baseUrl}/api/probes/${probeId}/short-links`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(link2Res.status, 201);
    const link2Token = String((link2Res.json.short_link as Record<string, unknown>).token);

    const revProbe = await httpJson(`${baseUrl}/api/probes/${probeId}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(revProbe.status, 200);
    assert.equal(revProbe.json.revoked_links, 1);

    const accessAfterProbeRevoke = await httpJson(
      `${baseUrl}/api/short-links/${link2Token}/redeem`,
      { method: 'POST' },
    );
    assert.equal(accessAfterProbeRevoke.status, 404);
  } finally {
    await srv.close();
  }
});

test('Uniform 404 anti-existence-leakage, credential rotation/revocation, and complete clean audit trail', async () => {
  const srv = createIcebergServer({
    quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
  });
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'Initiator_A_Private' });
    const initB = srv.db.createInitiatorWithKey({ display_name: 'Initiator_B' });

    // Unauthenticated request -> 401 + auth_failed audit log
    const noAuth = await httpJson(`${baseUrl}/api/probes`);
    assert.equal(noAuth.status, 401);

    // Create probe under A — first verify B-1 route validation rejects purge_after <= expires_at with 400
    const badRetention = await httpJson(`${baseUrl}/api/probes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${initA.api_key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        topic: 'Invalid Retention',
        expires_in_hours: 168,
        retention_days: 1,
      }),
    });
    assert.equal(badRetention.status, 400);
    assert.equal(badRetention.json.error, 'invalid_request');

    const createA = await httpJson(`${baseUrl}/api/probes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${initA.api_key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ topic: 'A Secret Topic' }),
    });
    assert.equal(createA.status, 201);
    const probeAId = String((createA.json.probe as Record<string, unknown>).id);
    const linkA = createA.json.short_link as Record<string, unknown>;
    const linkAToken = String(linkA.token);

    // Owner A can read probe detail (and short_links metadata NEVER contains plaintext token)
    const ownerRead = await httpJson(`${baseUrl}/api/probes/${probeAId}`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(ownerRead.status, 200);
    assert.ok(!ownerRead.text.includes(linkAToken), 'GET probe detail must never expose plaintext short-link token');

    // Compare B accessing existing foreign probeAId vs non-existent probe ID -> MUST be byte-for-byte identical!
    const bReadForeign = await httpJson(`${baseUrl}/api/probes/${probeAId}`, {
      headers: { Authorization: `Bearer ${initB.api_key}` },
    });
    const bReadMissing = await httpJson(
      `${baseUrl}/api/probes/prb_000000000000000000000000`,
      { headers: { Authorization: `Bearer ${initB.api_key}` } },
    );
    assert.equal(bReadForeign.status, 404);
    assert.equal(bReadMissing.status, 404);
    assert.equal(
      bReadForeign.text,
      bReadMissing.text,
      'Foreign probe denial and non-existent probe denial must be byte-for-byte indistinguishable',
    );
    assert.ok(!bReadForeign.text.includes('A Secret Topic'));
    assert.ok(!bReadForeign.text.includes(initA.initiator.id));
    assert.ok(!bReadForeign.text.includes(probeAId));

    // Credential rotation with overlap -> both work -> revoke old -> old immediately fails with 401
    const rot = await httpJson(`${baseUrl}/api/credentials/rotate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${initA.api_key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ label: 'rotated-key', revoke_previous: false }),
    });
    assert.equal(rot.status, 201);
    const newApiKey = String(rot.json.api_key);
    assert.ok(newApiKey.startsWith('icb_'));

    const oldStillWorks = await httpJson(`${baseUrl}/api/probes`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(oldStillWorks.status, 200);

    const revOld = await httpJson(`${baseUrl}/api/credentials/${initA.credential_id}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${newApiKey}` },
    });
    assert.equal(revOld.status, 200);

    const oldNowRejected = await httpJson(`${baseUrl}/api/probes`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(oldNowRejected.status, 401);

    const newStillWorks = await httpJson(`${baseUrl}/api/probes`, {
      headers: { Authorization: `Bearer ${newApiKey}` },
    });
    assert.equal(newStillWorks.status, 200);

    // Redeem & revoke flow to generate full audit coverage
    const redeemRes = await httpJson(`${baseUrl}/api/short-links/${linkAToken}/redeem`, {
      method: 'POST',
    });
    assert.equal(redeemRes.status, 200);
    const secondRedeem = await httpJson(`${baseUrl}/api/short-links/${linkAToken}/redeem`, {
      method: 'POST',
    });
    assert.equal(secondRedeem.status, 404);
    await httpJson(`${baseUrl}/api/probes/${probeAId}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${newApiKey}` },
    });

    // Verify complete audit log coverage and ZERO plaintext tokens/keys in audit dump
    const logs = srv.db.listAuditLogs(500);
    const eventTypes = new Set(logs.map((l) => l.event_type));
    for (const required of [
      'probe_created',
      'probe_read',
      'probe_revoked',
      'short_link_issued',
      'short_link_redeemed',
      'short_link_access_denied',
      'unauthorized_access_attempt',
      'auth_failed',
      'credential_issued',
      'credential_revoked',
    ]) {
      assert.ok(eventTypes.has(required as never), `Audit logs missing required event_type: ${required}`);
    }

    const auditDump = JSON.stringify(logs);
    assert.ok(!auditDump.includes(linkAToken), 'Plaintext short link token must NEVER appear in audit_logs');
    assert.ok(!auditDump.includes(initA.api_key), 'Plaintext API key must NEVER appear in audit_logs');
    assert.ok(!auditDump.includes(newApiKey), 'Rotated plaintext API key must NEVER appear in audit_logs');
    assert.ok(
      !auditDump.includes(String(redeemRes.json.session_token)),
      'Plaintext session token must NEVER appear in audit_logs',
    );
  } finally {
    await srv.close();
  }
});
