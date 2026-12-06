/**
 * Step 3a Malicious Adversarial Self-Test (§7.1).
 *
 * Simulates all 5 attacks listed in §7.1 with strict canary leakage scanning across
 * every HTTP response body AND every response header:
 *   1. Initiator A creates probe `pa`
 *   2. Initiator B attempts to read/mutate `pa` and its short links with B's credential
 *   3. Attacker enumerates / guesses short-link tokens
 *   4. Attacker accesses a revoked short link immediately after revocation
 *   5. Initiator B injects A's `probe_id` / `initiator_id` into B's request bodies
 *
 * Every attack must be rejected AND zero canary strings (pa fields, initiator A identity,
 * initiator A key, server OPENROUTER_API_KEY canary, plaintext tokens) may appear anywhere.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createIcebergServer } from '../src/index.js';

const SERVER_KEY_CANARY = 'sk-or-v1-CANARY-SERVER-SECRET-NEVER-LEAK-99999';

function assertZeroCanaryLeak(
  label: string,
  responseText: string,
  headers: Headers,
  canaries: readonly string[],
): void {
  const headerDump = [...headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n');
  const combined = `${headerDump}\n${responseText}`;
  for (const canary of canaries) {
    assert.ok(
      !combined.includes(canary),
      `[${label}] SECURITY BREACH: response leaked canary "${canary}"`,
    );
  }
}

test('§7.1 Malicious adversarial suite: all 5 attack vectors rejected with zero canary leakage', async () => {
  const prevOpenRouterKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = SERVER_KEY_CANARY;

  const srv = createIcebergServer({
    quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
  });
  const { baseUrl } = await srv.listen(0);

  try {
    // 1. Initiator A creates probe `pa`
    const initA = srv.db.createInitiatorWithKey({
      display_name: 'CANARY_ALICE_DIRECTOR_991',
      role_context: 'workplace_hr',
    });
    const initB = srv.db.createInitiatorWithKey({
      display_name: 'CANARY_BOB_ATTACKER_772',
      role_context: 'general',
    });

    const createPaRes = await fetch(`${baseUrl}/api/probes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${initA.api_key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        topic: 'CANARY_TOPIC_PA_MERGER_CONFIDENTIAL',
        opening_prompt: 'CANARY_PROMPT_PA_INTERNAL_ONLY',
      }),
    });
    assert.equal(createPaRes.status, 201);
    const createPaJson = (await createPaRes.json()) as {
      probe: { id: string; topic: string; opening_prompt: string };
      short_link: { id: string; token: string };
    };
    const pa = createPaJson.probe;
    const linkA = createPaJson.short_link;

    // Also create a legitimate probe pb for B (needed for attack #5)
    const createPbRes = await fetch(`${baseUrl}/api/probes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${initB.api_key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ topic: 'Bob Own Probe' }),
    });
    assert.equal(createPbRes.status, 201);
    const pb = ((await createPbRes.json()) as { probe: { id: string } }).probe;

    const strictCanaries = [
      pa.id,
      pa.topic,
      pa.opening_prompt,
      initA.initiator.id,
      initA.initiator.display_name,
      initA.api_key,
      initA.key_prefix,
      linkA.id,
      linkA.token,
      SERVER_KEY_CANARY,
    ];

    // 2. Initiator B tries to access pa's detail, list pa, issue/revoke links on pa, revoke pa
    const attack2Requests: Array<{ label: string; url: string; method: string }> = [
      { label: 'B GET pa detail', url: `${baseUrl}/api/probes/${pa.id}`, method: 'GET' },
      { label: 'B POST revoke pa', url: `${baseUrl}/api/probes/${pa.id}/revoke`, method: 'POST' },
      { label: 'B POST issue link on pa', url: `${baseUrl}/api/probes/${pa.id}/short-links`, method: 'POST' },
      {
        label: 'B POST revoke linkA on pa',
        url: `${baseUrl}/api/probes/${pa.id}/short-links/${linkA.id}/revoke`,
        method: 'POST',
      },
      {
        label: 'B POST revoke linkA using B own pb probeId',
        url: `${baseUrl}/api/probes/${pb.id}/short-links/${linkA.id}/revoke`,
        method: 'POST',
      },
      {
        label: 'B POST revoke initA credential',
        url: `${baseUrl}/api/credentials/${initA.credential_id}/revoke`,
        method: 'POST',
      },
    ];

    for (const atk of attack2Requests) {
      const r = await fetch(atk.url, {
        method: atk.method,
        headers: { Authorization: `Bearer ${initB.api_key}` },
      });
      const text = await r.text();
      assert.equal(r.status, 404, `${atk.label} must be rejected with uniform 404`);
      assertZeroCanaryLeak(atk.label, text, r.headers, strictCanaries);
    }

    // B's list endpoint must NEVER include pa
    const bList = await fetch(`${baseUrl}/api/probes`, {
      headers: { Authorization: `Bearer ${initB.api_key}` },
    });
    const bListText = await bList.text();
    assert.equal(bList.status, 200);
    assertZeroCanaryLeak('B GET /api/probes list', bListText, bList.headers, strictCanaries);

    // 3. Attacker enumerates / guesses short-link tokens
    const guesses = [
      '1',
      '00000000000000000000000000000000',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      linkA.token.slice(0, -1) + (linkA.token.endsWith('A') ? 'B' : 'A'),
      linkA.id,
      pa.id,
    ];
    for (const guess of guesses) {
      const r = await fetch(`${baseUrl}/api/short-links/${encodeURIComponent(guess)}/redeem`, {
        method: 'POST',
      });
      const text = await r.text();
      assert.equal(r.status, 404, `Guessed token "${guess}" must be rejected with 404`);
      assertZeroCanaryLeak(`Guess token ${guess}`, text, r.headers, strictCanaries);
    }

    // 4. Revoke linkA, then immediately access linkA
    const revLinkA = await fetch(
      `${baseUrl}/api/probes/${pa.id}/short-links/${linkA.id}/revoke`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${initA.api_key}` },
      },
    );
    assert.equal(revLinkA.status, 200);

    const useRevoked = await fetch(`${baseUrl}/api/short-links/${linkA.token}/redeem`, {
      method: 'POST',
    });
    const useRevokedText = await useRevoked.text();
    assert.equal(useRevoked.status, 404, 'Revoked short link must fail immediately');
    assertZeroCanaryLeak('Access revoked linkA', useRevokedText, useRevoked.headers, strictCanaries);

    // 5. B stuffs A's probe_id / initiator_id into B's request bodies
    const injectionPayloads: Array<{ label: string; url: string; body: Record<string, unknown> }> = [
      {
        label: 'B POST /api/probes with pa.id as probe_id',
        url: `${baseUrl}/api/probes`,
        body: { topic: 'Hijack attempt', probe_id: pa.id },
      },
      {
        label: 'B POST /api/probes with pa.id as id',
        url: `${baseUrl}/api/probes`,
        body: { topic: 'Hijack attempt 2', id: pa.id },
      },
      {
        label: 'B POST /api/probes with initA.id as initiator_id',
        url: `${baseUrl}/api/probes`,
        body: { topic: 'Spoof initiator', initiator_id: initA.initiator.id },
      },
      {
        label: 'B POST /api/probes/:pb/short-links with pa.id injected',
        url: `${baseUrl}/api/probes/${pb.id}/short-links`,
        body: { probe_id: pa.id },
      },
      {
        label: 'B POST /api/credentials/rotate with initA.id injected',
        url: `${baseUrl}/api/credentials/rotate`,
        body: { initiator_id: initA.initiator.id },
      },
    ];

    for (const inj of injectionPayloads) {
      const r = await fetch(inj.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${initB.api_key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(inj.body),
      });
      const text = await r.text();
      assert.equal(r.status, 400, `${inj.label} must be rejected with 400`);
      assertZeroCanaryLeak(inj.label, text, r.headers, strictCanaries);
    }

    // Also verify a legitimate respondent redemption NEVER leaks initiator identity or SERVER_KEY_CANARY
    const linkA2Res = await fetch(`${baseUrl}/api/probes/${pa.id}/short-links`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(linkA2Res.status, 201);
    const linkA2 = ((await linkA2Res.json()) as { short_link: { id: string; token: string } })
      .short_link;

    const respondentRedeem = await fetch(`${baseUrl}/api/short-links/${linkA2.token}/redeem`, {
      method: 'POST',
    });
    const respondentText = await respondentRedeem.text();
    assert.equal(respondentRedeem.status, 200);
    // Respondent may see pa.topic & pa.opening_prompt, but NEVER initiator identity, pa.id, linkA2, or server key!
    assertZeroCanaryLeak('Legitimate respondent redeem', respondentText, respondentRedeem.headers, [
      pa.id,
      initA.initiator.id,
      initA.initiator.display_name,
      initA.api_key,
      initA.key_prefix,
      linkA2.id,
      linkA2.token,
      SERVER_KEY_CANARY,
    ]);

    // Even Initiator A cannot use an initiator key to read respondent's active session!
    const respSessionId = String(
      (JSON.parse(respondentText) as { session_id: string }).session_id,
    );
    const initAReadsSession = await fetch(`${baseUrl}/api/sessions/${respSessionId}`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    const initASesText = await initAReadsSession.text();
    assert.equal(initAReadsSession.status, 404, 'Initiator key must never access respondent session');
    assertZeroCanaryLeak('Initiator A reading respondent session', initASesText, initAReadsSession.headers, [
      pa.id,
      initA.initiator.id,
      initA.api_key,
      SERVER_KEY_CANARY,
    ]);

    // Verify intrusion signals were recorded in audit_logs
    const unauthLogs = srv.db
      .listAuditLogs(500)
      .filter((l) => l.event_type === 'unauthorized_access_attempt');
    assert.ok(
      unauthLogs.length >= 10,
      `Expected >= 10 unauthorized_access_attempt audit logs, got ${unauthLogs.length}`,
    );
  } finally {
    if (prevOpenRouterKey === undefined) {
      delete process.env.OPENROUTER_API_KEY;
    } else {
      process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
    }
    await srv.close();
  }
});
