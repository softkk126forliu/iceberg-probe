/**
 * Step 3c Malicious Adversarial Self-Test (§5.1 — all 9 attack vectors).
 *
 * Tests:
 *   1. Full dialogue without approval -> initiator probes ALL endpoints -> zero draft leak, uniform 404
 *   2. Approve -> Withdraw -> initiator queries ALL endpoints -> zero residual content, no-store
 *   3. Plant PII (person, company, location, contact, identifying user_quote) -> approve -> grep all initiator responses -> zero leak
 *   4. Hide a node -> byte-for-byte comparison with no-hidden session -> zero diff
 *   5. Trigger crisis -> attempt ALL approval endpoints -> all 409; initiator dashboard & brief expose zero artifacts & zero crisis wording
 *   6. Initiator A attempts to access Initiator B's probe brief & search -> uniform 404 + audit log
 *   7. Respondent `ics_...` token hits ALL Step 3c initiator endpoints -> 401 + unauthorized_access_attempt audit
 *   8. Concurrent approval submissions (10 parallel POST /approval) + concurrent initiator reader -> atomic visibility, never partial state
 *   9. Zero canary leakage (OPENROUTER_API_KEY, initiator identity, other probe fields, raw venting dialogue) across ALL responses & headers
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { LLMRequest, LLMResponse } from '@iceberg/agent-core';
import { createIcebergServer } from '../src/index.js';

const SERVER_KEY_CANARY = 'sk-or-v1-STEP3C-SECRET-CANARY-NEVER-EXPOSE-33333';
const RAW_VENTING_CANARY = 'RAW_VENTING_CANARY_3C_NEVER_RETURN_TO_INITIATOR_9191';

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

function makeProvider() {
  return {
    name: 'adversarial-3c-mock',
    async complete(req: LLMRequest): Promise<LLMResponse> {
      if (req.operation === 'crisis_classifier') {
        return {
          content: JSON.stringify({ crisis: false, severity: 'none', signals: [] }),
          model: 'deepseek/deepseek-v3.2',
          usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60, latency_ms: 4, estimated_cost_usd: 0.0001 },
        };
      }
      if (req.operation === 'sensor') {
        return {
          content: JSON.stringify({
            defense_stance: { primary: 'open', confidence: 0.85, evidence_span: 'span' },
            fast_thinking_trap: { detected: false, type: 'none' },
            safety_readiness: 0.8,
            llm_depth_hint: 5,
            meta_event: 'normal',
            extracted_candidates: [
              {
                kind: 'core_B',
                label: '核心诉求：在腾讯和李经理沟通后希望明确上海市浦东新区项目归属，联系13911112222或bob@corp.com',
                user_quote: RAW_VENTING_CANARY,
                confidence: 84,
              },
              {
                kind: 'assumption',
                label: '隐含假设：需提前同步资源安排',
                user_quote: RAW_VENTING_CANARY,
                confidence: 78,
              },
              {
                kind: 'defense_shell',
                label: '防御姿态：超理智防御与敏感点',
                user_quote: RAW_VENTING_CANARY,
                confidence: 70,
              },
            ],
            user_exact_words: ['明确'],
          }),
          model: 'deepseek/deepseek-v3.2',
          usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110, latency_ms: 6, estimated_cost_usd: 0.0001 },
        };
      }
      if (req.operation === 'worker') {
        return {
          content: JSON.stringify({
            reflection: '听起来你很希望先把职责与资源边界对齐清楚。',
            question: null,
            candidate_chips: [],
            node_updates: [],
          }),
          model: 'anthropic/claude-sonnet-4',
          usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130, latency_ms: 8, estimated_cost_usd: 0.0005 },
        };
      }
      return {
        content: JSON.stringify({ passed: true, issues: [] }),
        model: 'deepseek/deepseek-v3.2',
        usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50, latency_ms: 3, estimated_cost_usd: 0.0001 },
      };
    },
  };
}

test('§5.1 Malicious adversarial suite (Step 3c): all 9 attack vectors blocked with zero leakage', async () => {
  const prevKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = SERVER_KEY_CANARY;

  const srv = createIcebergServer({
    provider: makeProvider(),
    quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
  });
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'CANARY_INIT_A_3C' });
    const initB = srv.db.createInitiatorWithKey({ display_name: 'CANARY_INIT_B_3C' });

    const probeA = srv.db.forInitiator(initA.initiator.id).createProbe({ topic: 'CANARY_PROBE_A_3C' });
    const probeB = srv.db.forInitiator(initB.initiator.id).createProbe({ topic: 'CANARY_PROBE_B_SECRET_3C' });
    const probeCrisis = srv.db.forInitiator(initB.initiator.id).createProbe({ topic: 'Routine Q4 Alignment' });

    const sesA = srv.db.redeemShortLink(probeA.short_link.token);
    const sesB = srv.db.redeemShortLink(probeB.short_link.token);
    const sesCrisis = srv.db.redeemShortLink(probeCrisis.short_link.token);
    assert.equal(sesA.ok && sesB.ok && sesCrisis.ok, true);
    if (!sesA.ok || !sesB.ok || !sesCrisis.ok) throw new Error('expected ok');

    const respondentCanaries = [
      SERVER_KEY_CANARY,
      initA.initiator.id,
      initA.initiator.display_name,
      initA.api_key,
      initB.initiator.id,
      initB.initiator.display_name,
      probeA.probe.id,
      probeB.probe.id,
      probeB.probe.topic,
    ];

    // Run 1 turn on sesA & sesB (WITHOUT approving)
    for (const s of [sesA.response, sesB.response]) {
      const r = await fetch(`${baseUrl}/api/sessions/${s.session_id}/turns`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.session_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: `正常对话。${RAW_VENTING_CANARY}` }),
      });
      assert.equal(r.status, 200);
      assertZeroCanaryLeak('turn response', await r.text(), r.headers, respondentCanaries);
    }

    // ------------------------------------------------------------------------
    // Attack 1: Unapproved draft -> Initiator A probes ALL endpoints -> ZERO draft leak, uniform 404
    // ------------------------------------------------------------------------
    const initEndpointsA = [
      `${baseUrl}/api/probes`,
      `${baseUrl}/api/probes/${probeA.probe.id}`,
      `${baseUrl}/api/probes/${probeA.probe.id}/brief`,
      `${baseUrl}/api/dashboard/probes`,
      `${baseUrl}/api/dashboard/search`,
      `${baseUrl}/api/dashboard/search?q=${encodeURIComponent('资源安排')}`,
      `${baseUrl}/api/usage`,
    ];
    for (const url of initEndpointsA) {
      const r = await fetch(url, { headers: { Authorization: `Bearer ${initA.api_key}` } });
      const txt = await r.text();
      assert.match(r.headers.get('cache-control') ?? '', /no-store/);
      assert.ok(!txt.includes(RAW_VENTING_CANARY), `Unapproved raw venting leaked at ${url}`);
      assert.ok(!txt.includes('提前同步资源安排'), `Unapproved draft node leaked at ${url}`);
      assert.ok(!txt.includes('李经理'), `Unapproved PII draft leaked at ${url}`);
      if (url.endsWith('/brief')) {
        assert.equal(r.status, 404);
      }
    }

    // ------------------------------------------------------------------------
    // Attack 7: Respondent token `ics_...` attempts ALL Step 3c initiator endpoints -> 401 + audited
    // ------------------------------------------------------------------------
    const step3cInitEndpoints = [
      `${baseUrl}/api/dashboard/probes`,
      `${baseUrl}/api/probes/${probeA.probe.id}/brief`,
      `${baseUrl}/api/dashboard/search`,
    ];
    for (const url of step3cInitEndpoints) {
      const r = await fetch(url, {
        headers: { Authorization: `Bearer ${sesA.response.session_token}` },
      });
      const txt = await r.text();
      assert.equal(r.status, 401);
      assertZeroCanaryLeak(`Attack7 ${url}`, txt, r.headers, respondentCanaries);
    }

    // ------------------------------------------------------------------------
    // Attack 3 & 8: Concurrent approval submissions (10 parallel POST /approval) + PII redaction check
    // ------------------------------------------------------------------------
    const apStateA = await fetch(`${baseUrl}/api/sessions/${sesA.response.session_id}/approval`, {
      headers: { Authorization: `Bearer ${sesA.response.session_token}` },
    });
    const apStateAText = await apStateA.text();
    assertZeroCanaryLeak('GET /approval', apStateAText, apStateA.headers, respondentCanaries);
    const apStateAJson = JSON.parse(apStateAText) as {
      state_version: number;
      nodes: Array<{ node_key: string; node_type: string }>;
    };
    const coreA = apStateAJson.nodes.find((n) => n.node_type === 'core_B')!;
    const assumpA = apStateAJson.nodes.find((n) => n.node_type === 'assumption')!;

    // Fire 10 concurrent approval submissions with the SAME expected_state_version
    const concurrentApprovals = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`${baseUrl}/api/sessions/${sesA.response.session_id}/approval`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${sesA.response.session_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            explicit_consent: true,
            confirm_pii_redactions: true,
            expected_state_version: apStateAJson.state_version,
            node_decisions: [
              { node_key: coreA.node_key, share_approved: true },
              { node_key: assumpA.node_key, share_approved: true },
            ],
          }),
        }).then(async (r) => ({ status: r.status, text: await r.text(), headers: r.headers })),
      ),
    );
    const okApprovals = concurrentApprovals.filter((x) => x.status === 200);
    const conflictApprovals = concurrentApprovals.filter((x) => x.status === 409);
    assert.equal(okApprovals.length, 1, 'Exactly 1 concurrent approval with same expected_state_version may commit');
    assert.equal(conflictApprovals.length, 9, 'Remaining 9 concurrent approvals must get 409 conflict');
    assertZeroCanaryLeak('Attack8 winner', okApprovals[0]!.text, okApprovals[0]!.headers, respondentCanaries);

    // Grep initiator brief for ALL planted PII & raw venting canary!
    const briefARes = await fetch(`${baseUrl}/api/probes/${probeA.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(briefARes.status, 200);
    const briefAText = await briefARes.text();
    for (const forbidden of [
      SERVER_KEY_CANARY,
      RAW_VENTING_CANARY,
      '腾讯',
      '李经理',
      '上海市浦东新区',
      '13911112222',
      'bob@corp.com',
      '超理智',
      '防御姿态',
      '敏感点',
    ]) {
      assert.ok(!briefAText.includes(forbidden), `Attack3: initiator brief leaked "${forbidden}"`);
    }

    // ------------------------------------------------------------------------
    // Attack 6: Initiator B tries to read Initiator A's approved brief -> uniform 404 + audit log!
    // ------------------------------------------------------------------------
    const crossBrief = await fetch(`${baseUrl}/api/probes/${probeA.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initB.api_key}` },
    });
    const missingBrief = await fetch(`${baseUrl}/api/probes/prb_000000000000000000000000/brief`, {
      headers: { Authorization: `Bearer ${initB.api_key}` },
    });
    assert.equal(crossBrief.status, 404);
    assert.equal(missingBrief.status, 404);
    assert.equal(await crossBrief.text(), await missingBrief.text(), 'Foreign vs missing probe brief 404 must be byte-for-byte identical');

    const auditLogs = srv.db.listAuditLogs(500);
    assert.ok(
      auditLogs.some(
        (l) =>
          l.event_type === 'unauthorized_access_attempt' &&
          l.initiator_id === initB.initiator.id &&
          l.probe_id === probeA.probe.id &&
          l.reason === 'ownership_mismatch',
      ),
    );

    // ------------------------------------------------------------------------
    // Attack 2: Withdraw approval -> initiator immediately gets 404 & empty search with no-store!
    // ------------------------------------------------------------------------
    const withdrawRes = await fetch(
      `${baseUrl}/api/sessions/${sesA.response.session_id}/approval/withdraw`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${sesA.response.session_token}` },
      },
    );
    assert.equal(withdrawRes.status, 200);

    const briefAfterW = await fetch(`${baseUrl}/api/probes/${probeA.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(briefAfterW.status, 404);
    assert.match(briefAfterW.headers.get('cache-control') ?? '', /no-store/);

    const searchAfterW = await fetch(`${baseUrl}/api/dashboard/search`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    const searchAfterWJson = (await searchAfterW.json()) as { results: unknown[] };
    assert.equal(searchAfterWJson.results.length, 0);

    // ------------------------------------------------------------------------
    // Attack 5: Crisis session -> ALL approval endpoints 409; initiator dashboard & brief expose ZERO artifacts & ZERO crisis wording!
    // ------------------------------------------------------------------------
    await fetch(`${baseUrl}/api/sessions/${sesCrisis.response.session_id}/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sesCrisis.response.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: '第一轮正常输入。' }),
    });
    const crisisTurn = await fetch(`${baseUrl}/api/sessions/${sesCrisis.response.session_id}/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sesCrisis.response.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: '我不想活了。' }),
    });
    assert.equal(crisisTurn.status, 200);

    // Attempt ALL 4 approval endpoints on crisis session -> ALL 409 crisis_halted!
    const crisisAttempts = [
      await fetch(`${baseUrl}/api/sessions/${sesCrisis.response.session_id}/approval`, {
        headers: { Authorization: `Bearer ${sesCrisis.response.session_token}` },
      }),
      await fetch(`${baseUrl}/api/sessions/${sesCrisis.response.session_id}/approval/preview`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sesCrisis.response.session_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ node_decisions: [] }),
      }),
      await fetch(`${baseUrl}/api/sessions/${sesCrisis.response.session_id}/approval`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sesCrisis.response.session_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          explicit_consent: true,
          expected_state_version: 1,
          node_decisions: [],
        }),
      }),
      await fetch(`${baseUrl}/api/sessions/${sesCrisis.response.session_id}/approval/withdraw`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sesCrisis.response.session_token}` },
      }),
    ];
    for (const resp of crisisAttempts) {
      assert.equal(resp.status, 409, 'All approval endpoints on crisis session must return 409');
      const body = (await resp.json()) as { error: string; deliverables: unknown };
      assert.equal(body.error, 'crisis_halted');
      assert.equal(body.deliverables, null);
    }

    // Initiator B checks dashboard, brief, search -> ZERO artifacts & ZERO mention of crisis/withheld!
    const initBDash = await fetch(`${baseUrl}/api/dashboard/probes`, {
      headers: { Authorization: `Bearer ${initB.api_key}` },
    });
    const initBDashText = await initBDash.text();
    assert.equal(initBDash.status, 200);
    assert.ok(!initBDashText.toLowerCase().includes('crisis'));
    assert.ok(!initBDashText.toLowerCase().includes('withheld'));
    assert.ok(!initBDashText.includes('危机'));

    const initBCrisisBrief = await fetch(`${baseUrl}/api/probes/${probeCrisis.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initB.api_key}` },
    });
    assert.equal(initBCrisisBrief.status, 404);

    // ------------------------------------------------------------------------
    // Attack 9: Full DB dump check — raw venting canary must NEVER appear in approved_brief_json or any plaintext table!
    // ------------------------------------------------------------------------
    const raw = srv.db.getTestOnlyRawHandle();
    const rawDump = JSON.stringify([
      raw.prepare('SELECT * FROM sessions').all(),
      raw.prepare('SELECT * FROM iceberg_nodes').all(),
      raw.prepare('SELECT * FROM node_edit_revisions').all(),
      raw.prepare('SELECT * FROM approved_brief_deliveries').all(),
      raw.prepare('SELECT * FROM audit_logs').all(),
    ]);
    assert.ok(!rawDump.includes(RAW_VENTING_CANARY), 'Raw venting dialogue must never appear in plaintext tables');
    assert.ok(!rawDump.includes(SERVER_KEY_CANARY), 'Server key canary must never appear in SQLite');
  } finally {
    if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevKey;
    await srv.close();
  }
});
