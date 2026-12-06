/**
 * Step 3b Dialogue Persistence, Triple Quotas, Graceful Convergence, Escape Valve,
 * Encrypted History Retention, R12 Memory Isolation & v3 DB Constraint Tests.
 *
 * Strictly zero real LLM calls — uses `@iceberg/agent-core`'s deterministic `MockLLMProvider`.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MockLLMProvider,
  createSessionState,
  runTurn,
  type MockTapeEntry,
} from '@iceberg/agent-core';
import {
  createIcebergServer,
  deriveAes256Key,
  reconstructSessionState,
} from '../src/index.js';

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

function makeTurnTape(turns: number, tokensPerCall = 120, costPerCall = 0.0002): MockTapeEntry[] {
  const entries: MockTapeEntry[] = [];
  for (let i = 1; i <= turns; i++) {
    entries.push(
      {
        operation: 'crisis_classifier',
        model: 'deepseek/deepseek-v3.2',
        usage: {
          prompt_tokens: Math.floor(tokensPerCall * 0.7),
          completion_tokens: Math.ceil(tokensPerCall * 0.3),
          total_tokens: tokensPerCall,
          latency_ms: 10,
          estimated_cost_usd: costPerCall,
        },
        response: { crisis: false, severity: 'none', signals: [] },
      },
      {
        operation: 'sensor',
        model: 'deepseek/deepseek-v3.2',
        usage: {
          prompt_tokens: Math.floor(tokensPerCall * 0.7),
          completion_tokens: Math.ceil(tokensPerCall * 0.3),
          total_tokens: tokensPerCall,
          latency_ms: 15,
          estimated_cost_usd: costPerCall,
        },
        response: {
          defense_stance: { primary: 'open', confidence: 0.8, evidence_span: `turn_${i}` },
          fast_thinking_trap: { detected: false, type: 'none' },
          safety_readiness: 0.72,
          llm_depth_hint: Math.min(4, i),
          meta_event: 'normal',
          extracted_candidates: [
            {
              kind: i === 1 ? 'surface_A' : 'assumption',
              label: `结构化议题_${i}`,
              user_quote: `第${i}轮原话片段`,
              confidence: 78,
            },
          ],
          user_exact_words: [`第${i}轮原话`],
        },
      },
      {
        operation: 'worker',
        model: 'anthropic/claude-sonnet-4',
        usage: {
          prompt_tokens: Math.floor(tokensPerCall * 0.7),
          completion_tokens: Math.ceil(tokensPerCall * 0.3),
          total_tokens: tokensPerCall,
          latency_ms: 25,
          estimated_cost_usd: costPerCall * 2,
        },
        response: {
          reflection: `第 ${i} 轮折射：听起来你在意这件事的边界。`,
          question: null,
          candidate_chips: ['继续展开', '换个角度'],
          node_updates: [],
        },
      },
      {
        operation: 'critic',
        model: 'deepseek/deepseek-v3.2',
        usage: {
          prompt_tokens: 50,
          completion_tokens: 20,
          total_tokens: 70,
          latency_ms: 8,
          estimated_cost_usd: 0.0001,
        },
        response: { passed: true, issues: [] },
      },
    );
  }
  return entries;
}

test('Multi-turn context persistence, DB reconstruction equivalence, encrypted dialogue history & R12 memory isolation', async () => {
  let currentTime = '2026-12-05T10:00:00.000Z';
  const tape = makeTurnTape(2, 100);
  const provider = new MockLLMProvider(tape, {
    strict: false,
    fallback: () => ({
      content: JSON.stringify({ passed: true, issues: [] }),
      model: 'mock/critic',
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, latency_ms: 1, estimated_cost_usd: 0 },
    }),
  });

  const historySecret = 'test-history-secret-key-at-least-32-chars-long-001';
  const srv = createIcebergServer({
    provider,
    quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
    historyEncryptionSecret: historySecret,
    nowIso: () => currentTime,
  });
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'Alice' });
    const created = srv.db.forInitiator(initA.initiator.id).createProbe({
      topic: '跨部门排期边界对齐',
      max_turns: 6,
      max_tokens: 15_000,
    });
    const redeemed = srv.db.redeemShortLink(created.short_link.token);
    assert.equal(redeemed.ok, true);
    if (!redeemed.ok) throw new Error('expected ok');
    const { session_id: sesId, session_token: sesTok } = redeemed.response;

    const rawVentingCanary = 'PRIVATE_RAW_VENTING_CANARY_TEXT_9988';

    // Turn 1
    const t1 = await httpJson(`${baseUrl}/api/sessions/${sesId}/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sesTok}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: `第一轮发言：${rawVentingCanary}` }),
    });
    assert.equal(t1.status, 200);
    assert.equal(t1.json.turn_number, 1);
    assert.equal(t1.json.converged, false);

    // Turn 2 — verify Turn 1 history was reconstructed and actually passed into Sensor!
    currentTime = '2026-12-05T10:05:00.000Z';
    const t2 = await httpJson(`${baseUrl}/api/sessions/${sesId}/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sesTok}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: '第二轮发言：其实我担心的是责任边界不清。' }),
    });
    assert.equal(t2.status, 200);
    assert.equal(t2.json.turn_number, 2);

    // Inspect recorded Sensor calls: the 2nd sensor call MUST contain Turn 1's history inside STATE_SUMMARY_DATA!
    const sensorCalls = provider.recorded_calls.filter((c) => c.operation === 'sensor');
    assert.equal(sensorCalls.length, 2);
    const secondSensorPrompt = sensorCalls[1]!.messages.map((m) => m.content).join('\n');
    assert.ok(
      secondSensorPrompt.includes(rawVentingCanary),
      'Turn 2 Sensor prompt must receive Turn 1 prior history from reconstructed SessionState',
    );

    // Behavioral equivalence check: compare reconstructed SessionState against pure in-memory runTurn
    const memTape = makeTurnTape(2, 100);
    const memProvider = new MockLLMProvider(memTape, {
      strict: false,
      fallback: () => ({
        content: JSON.stringify({ passed: true, issues: [] }),
        model: 'mock/critic',
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, latency_ms: 1, estimated_cost_usd: 0 },
      }),
    });
    let memState = createSessionState({
      session_id: sesId,
      topic: '跨部门排期边界对齐',
      flow_mode: 'delegated',
      max_turns: 6,
      tenant: { tenant_id: initA.initiator.id, probe_id: created.probe.id, subject_id: null, is_anonymous: true },
      now_iso: '2026-12-05T10:00:00.000Z',
    });
    memState = (
      await runTurn(memState, `第一轮发言：${rawVentingCanary}`, {
        provider: memProvider,
        now_iso: () => '2026-12-05T10:00:00.000Z',
      })
    ).state;
    memState = (
      await runTurn(memState, '第二轮发言：其实我担心的是责任边界不清。', {
        provider: memProvider,
        now_iso: () => '2026-12-05T10:05:00.000Z',
      })
    ).state;

    const loadedCtx = srv.db.loadAuthenticatedSessionContext(sesId, `Bearer ${sesTok}`);
    assert.equal(loadedCtx.ok, true);
    if (!loadedCtx.ok) throw new Error('expected loaded');
    const rebuilt = reconstructSessionState(loadedCtx.context, deriveAes256Key(historySecret));

    assert.equal(rebuilt.turn_count, memState.turn_count);
    assert.equal(rebuilt.history.length, memState.history.length);
    assert.equal(rebuilt.derived_depth, memState.derived_depth);
    assert.equal(rebuilt.reflection_count, memState.reflection_count);
    assert.equal(rebuilt.question_count, memState.question_count);
    assert.deepEqual(rebuilt.rolling_window, memState.rolling_window);
    assert.equal(rebuilt.graph.nodes.length, memState.graph.nodes.length);
    // R12: longitudinal memory hard-disabled (anonymous tenant)
    assert.equal(rebuilt.tenant.is_anonymous, true);
    assert.equal(rebuilt.tenant.subject_id, null);

    // §3.1 Encrypted dialogue history: plaintext venting canary must NOT appear anywhere in SQLite!
    const rawDb = srv.db.getTestOnlyRawHandle();
    const rawDump = JSON.stringify([
      rawDb.prepare('SELECT * FROM session_runtime_states').all(),
      rawDb.prepare('SELECT * FROM sessions').all(),
      rawDb.prepare('SELECT * FROM iceberg_nodes').all(),
      rawDb.prepare('SELECT * FROM audit_logs').all(),
    ]);
    assert.ok(
      !rawDump.includes(rawVentingCanary),
      'Raw respondent dialogue must be encrypted at rest and never appear in plaintext SQLite rows',
    );

    // Retention cleanup: advance past history_purge_after (+25h) -> scrubs ciphertext, keeps audit_logs
    const purged = srv.db.purgeExpiredDialogueHistory('2026-12-06T12:00:00.000Z');
    assert.equal(purged, 1);
    const afterPurge = rawDb
      .prepare('SELECT encrypted_history_ciphertext, history_purged_at FROM session_runtime_states WHERE session_id = ?')
      .get(sesId) as { encrypted_history_ciphertext: string | null; history_purged_at: string | null };
    assert.equal(afterPurge.encrypted_history_ciphertext, null);
    assert.ok(afterPurge.history_purged_at !== null);
  } finally {
    await srv.close();
  }
});

test('Triple quotas (max_turns, max_tokens, expiry) + global daily cap gracefully converge with "未触底收敛" (NOT 429)', async () => {
  // 1. max_turns = 2 -> Turn 2 gracefully converges with unconverged_budget_exhausted
  let clock = '2026-12-05T10:00:00.000Z';
  const provider1 = new MockLLMProvider(makeTurnTape(3, 150), {
    strict: false,
    fallback: () => ({
      content: JSON.stringify({ passed: true, issues: [] }),
      model: 'mock/critic',
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, latency_ms: 1, estimated_cost_usd: 0 },
    }),
  });
  const srv = createIcebergServer({
    provider: provider1,
    quotaConfig: {
      global_daily_cost_cap_usd: 1.0,
      max_turn_cost_usd: 0.01,
      max_turn_tokens: 1_000,
    },
    nowIso: () => clock,
  });
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'Alice' });
    const repoA = srv.db.forInitiator(initA.initiator.id);

    // Case A: Turn quota (max_turns = 2)
    const probeTurns = repoA.createProbe({ topic: '轮次配额测试', max_turns: 2, max_tokens: 20_000 });
    const redTurns = srv.db.redeemShortLink(probeTurns.short_link.token);
    assert.equal(redTurns.ok, true);
    if (!redTurns.ok) throw new Error('expected ok');

    const r1 = await httpJson(`${baseUrl}/api/sessions/${redTurns.response.session_id}/turns`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${redTurns.response.session_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '第一轮聊聊项目排期。' }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.converged, false);

    const r2 = await httpJson(`${baseUrl}/api/sessions/${redTurns.response.session_id}/turns`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${redTurns.response.session_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '第二轮到达上限。' }),
    });
    assert.equal(r2.status, 200, 'Quota exhaustion must gracefully converge with 200, NOT 429');
    assert.equal(r2.json.converged, true);
    assert.equal(r2.json.convergence_status, 'unconverged_budget_exhausted');
    assert.equal(r2.json.closure_reason, 'turn_budget_exhausted');
    const deliv = r2.json.deliverables as { brief_preview: { markdown: string; unconverged_notice: string } };
    assert.match(deliv.brief_preview.markdown, /未触底收敛/);
    assert.match(deliv.brief_preview.unconverged_notice, /未触底收敛/);

    // Case B: Token quota (max_tokens = 1000, kernel returns 1200 tokens on turn 1 -> immediate graceful closure!)
    const bigUsageTape = makeTurnTape(2, 400, 0.0005); // 400*3 + 70 = 1270 tokens > 1000!
    const srvTok = createIcebergServer({
      provider: new MockLLMProvider(bigUsageTape, { strict: false }),
      quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 2_000 },
      nowIso: () => clock,
    });
    const tokAddr = await srvTok.listen(0);
    try {
      const initT = srvTok.db.createInitiatorWithKey({ display_name: 'TokenAdmin' });
      const probeTok = srvTok.db.forInitiator(initT.initiator.id).createProbe({
        topic: 'Token 配额测试',
        max_turns: 8,
        max_tokens: 1000,
      });
      const redTok = srvTok.db.redeemShortLink(probeTok.short_link.token);
      assert.equal(redTok.ok, true);
      if (!redTok.ok) throw new Error('expected ok');

      const rt1 = await httpJson(`${tokAddr.baseUrl}/api/sessions/${redTok.response.session_id}/turns`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${redTok.response.session_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '聊聊最近压力很大。' }),
      });
      assert.equal(rt1.status, 200, 'Token exhaustion must gracefully converge with 200, NOT 429');
      assert.equal(rt1.json.converged, true);
      assert.equal(rt1.json.closure_reason, 'token_budget_exhausted');
      assert.equal(rt1.json.convergence_status, 'unconverged_budget_exhausted');
      assert.ok(rt1.json.deliverables !== null);

      // Verify usage accounting matches exact kernel usage via GET /api/usage
      const usageRes = await httpJson(`${tokAddr.baseUrl}/api/usage`, {
        headers: { Authorization: `Bearer ${initT.api_key}` },
      });
      assert.equal(usageRes.status, 200);
      const u = usageRes.json.usage as { total_tokens: number; total_turns_recorded: number };
      assert.equal(u.total_turns_recorded, 1);
      assert.ok(u.total_tokens >= 1000, `Expected kernel-reported tokens >= 1000, got ${u.total_tokens}`);
    } finally {
      await srvTok.close();
    }

    // Case C: Escape valve (0 LLM calls!) + Validity window expiration (410 Gone)
    const srvEsc = createIcebergServer({
      provider: new MockLLMProvider(makeTurnTape(1, 100), { strict: false }),
      quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
      nowIso: () => clock,
    });
    const escAddr = await srvEsc.listen(0);
    try {
      const initE = srvEsc.db.createInitiatorWithKey({ display_name: 'EscapeAdmin' });
      const probeEsc = srvEsc.db.forInitiator(initE.initiator.id).createProbe({
        topic: '逃生开关与过期测试',
        expires_in_hours: 2,
      });
      const redEsc = srvEsc.db.redeemShortLink(probeEsc.short_link.token);
      assert.equal(redEsc.ok, true);
      if (!redEsc.ok) throw new Error('expected ok');

      // Escape immediately without any LLM turn -> 200 OK with escape_requested + brief
      const escRes = await httpJson(`${escAddr.baseUrl}/api/sessions/${redEsc.response.session_id}/escape`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${redEsc.response.session_token}` },
      });
      assert.equal(escRes.status, 200);
      assert.equal(escRes.json.convergence_status, 'escape_requested');
      assert.equal(escRes.json.closure_reason, 'escape_requested');
      assert.ok(escRes.json.deliverables !== null);

      // Issue a 2nd link, run 1 turn, then advance clock past probe expiry -> 410 Gone with compiled progress
      const link2 = srvEsc.db.forInitiator(initE.initiator.id).issueShortLink(probeEsc.probe.id)!;
      const red2 = srvEsc.db.redeemShortLink(link2.token);
      assert.equal(red2.ok, true);
      if (!red2.ok) throw new Error('expected ok');

      const okTurn = await httpJson(`${escAddr.baseUrl}/api/sessions/${red2.response.session_id}/turns`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${red2.response.session_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '过期前的第一轮有效发言。' }),
      });
      assert.equal(okTurn.status, 200);

      clock = '2026-12-05T13:00:00.000Z'; // > 2h probe TTL
      const expTurn = await httpJson(`${escAddr.baseUrl}/api/sessions/${red2.response.session_id}/turns`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${red2.response.session_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '过期后再发一句。' }),
      });
      assert.equal(expTurn.status, 410);
      assert.equal(expTurn.json.error, 'session_expired');
      assert.ok(expTurn.json.deliverables !== null, 'Expired session with prior turns gracefully preserves compiled brief');
    } finally {
      await srvEsc.close();
    }

    // Case D: Global daily cost circuit breaker stops runaway spend across probes
    clock = '2026-12-05T10:00:00.000Z';
    const srvGlobal = createIcebergServer({
      provider: new MockLLMProvider(makeTurnTape(3, 100, 0.01), { strict: false }), // ~$0.04/turn
      quotaConfig: {
        global_daily_cost_cap_usd: 0.02,
        max_turn_cost_usd: 0.02,
        max_turn_tokens: 400,
      }, // trips after 1st turn!
      nowIso: () => clock,
    });
    const globAddr = await srvGlobal.listen(0);
    try {
      const initG = srvGlobal.db.createInitiatorWithKey({ display_name: 'GlobalCapAdmin' });
      const p1 = srvGlobal.db.forInitiator(initG.initiator.id).createProbe({ topic: 'Probe 1' });
      const p2 = srvGlobal.db.forInitiator(initG.initiator.id).createProbe({ topic: 'Probe 2' });
      const s1 = srvGlobal.db.redeemShortLink(p1.short_link.token);
      const s2 = srvGlobal.db.redeemShortLink(p2.short_link.token);
      assert.equal(s1.ok && s2.ok, true);
      if (!s1.ok || !s2.ok) throw new Error('expected ok');

      // Session 1 turn 1 spends ~$0.04 > $0.02 cap
      const g1 = await httpJson(`${globAddr.baseUrl}/api/sessions/${s1.response.session_id}/turns`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s1.response.session_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '消耗全局额度。' }),
      });
      assert.equal(g1.status, 200);

      // Session 1 turn 2 (turn_count > 0) -> graceful global_budget_exhausted closure (0 LLM calls!)
      const g1b = await httpJson(`${globAddr.baseUrl}/api/sessions/${s1.response.session_id}/turns`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s1.response.session_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '再试一轮。' }),
      });
      assert.equal(g1b.status, 200);
      assert.equal(g1b.json.closure_reason, 'global_budget_exhausted');
      assert.ok(g1b.json.deliverables !== null);

      // Brand-new Session 2 (turn_count == 0) -> 503 service_budget_exhausted (0 LLM calls!)
      const g2 = await httpJson(`${globAddr.baseUrl}/api/sessions/${s2.response.session_id}/turns`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s2.response.session_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '新会话尝试启动。' }),
      });
      assert.equal(g2.status, 503);
      assert.equal(g2.json.error, 'service_budget_exhausted');
    } finally {
      await srvGlobal.close();
    }
  } finally {
    await srv.close();
  }
});

test('Migration v3 enforces ternary composite FKs & retention CHECK on new Step 3b tables', () => {
  const srv = createIcebergServer({
    dbPath: ':memory:',
    quotaConfig: { max_turn_cost_usd: 0.05, max_turn_tokens: 4_000 },
  });
  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'Alice' });
    const initB = srv.db.createInitiatorWithKey({ display_name: 'Bob' });
    const pA = srv.db.forInitiator(initA.initiator.id).createProbe({ topic: 'A' });
    const pB = srv.db.forInitiator(initB.initiator.id).createProbe({ topic: 'B' });
    const sA = srv.db.redeemShortLink(pA.short_link.token);
    assert.equal(sA.ok, true);
    if (!sA.ok) throw new Error('expected ok');

    const raw = srv.db.getTestOnlyRawHandle();
    // Cross-tenant insert into llm_usage_logs must fail ternary FK
    assert.throws(() => {
      raw
        .prepare(
          `INSERT INTO llm_usage_logs (
            recorded_at, usage_day, session_id, probe_id, initiator_id, turn_number,
            llm_call_count, prompt_tokens, completion_tokens, total_tokens, latency_ms, estimated_cost_usd
          ) VALUES (
            '2026-12-05T00:00:00.000Z', '2026-12-05', ?, ?, ?, 1, 1, 10, 10, 20, 5, 0
          )`,
        )
        .run(sA.response.session_id, pB.probe.id, initB.initiator.id);
    }, /FOREIGN KEY constraint failed/);

    // Inverted history_purge_after <= history_expires_at must fail CHECK constraint
    assert.throws(() => {
      raw
        .prepare(
          `UPDATE session_runtime_states
              SET history_expires_at = '2026-12-06T00:00:00.000Z',
                  history_purge_after = '2026-12-05T00:00:00.000Z'
            WHERE session_id = ?`,
        )
        .run(sA.response.session_id);
    }, /CHECK constraint failed/);
  } finally {
    void srv.close();
  }
});
