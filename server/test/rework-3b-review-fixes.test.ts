/**
 * Step 3b PR #6 Review Rework Verification Suite (#1–#7).
 *
 * Strictly zero live LLM API calls; zero mocked auth/transactions.
 * Covers every root-cause group from PR #6 review:
 *   - Group A (#5): Unconditional R8 crisis scrub under `state_version` conflict (direct DB + mid-flight HTTP)
 *   - Group A (#7): `commitClosureOnly` never returns fake `200 completed` on version conflict (escape + quota exhaustion)
 *   - Group B (#1): Migration v3 backfills legacy v1/v2 sessions (active, completed, crisis_halted) & allows progression
 *   - Group B (#2): Write transaction re-checks `probes.status` (instant revocation -> uniform 404; revoked + crisis -> scrub STILL runs)
 *   - Group C (#3): Atomic cross-session global daily budget reservations prevent concurrent N-session overspend
 *   - Group C (#4): Independent usage accounting survives state commit failure + multi-instance DB session lease blocks overlap
 *   - Group D (#6): Persistent DB requires >=32-char `ICEBERG_HISTORY_ENCRYPTION_SECRET`; `:memory:` allows fallback; same secret decrypts across restart
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { LLMRequest, LLMResponse } from '@iceberg/agent-core';
import {
  InvalidEncryptionConfigError,
  MIGRATIONS,
  SERVER_EXIT_CODES,
  ServerDatabase,
  createIcebergServer,
  openSqliteDatabase,
  runMigrations,
} from '../src/index.js';

const SERVER_ENTRY_JS = resolve(
  fileURLToPath(new URL('../src/index.js', import.meta.url)),
);

const VALID_TEST_SECRET = 'iceberg-test-stable-secret-key-min-32-chars-99999';

function makeDeterministicProvider(options: {
  tokensPerCall?: number;
  costPerCall?: number;
  delayMs?: number;
  onCall?: (req: LLMRequest) => void | Promise<void>;
} = {}) {
  const tokens = options.tokensPerCall ?? 100;
  const cost = options.costPerCall ?? 0.001;
  const recorded: LLMRequest[] = [];

  return {
    name: 'rework-mock-provider',
    recorded,
    async complete(req: LLMRequest): Promise<LLMResponse> {
      recorded.push(req);
      if (options.onCall) {
        await options.onCall(req);
      }
      if (options.delayMs && options.delayMs > 0) {
        await new Promise((r) => setTimeout(r, options.delayMs));
      }
      if (req.operation === 'crisis_classifier') {
        return {
          content: JSON.stringify({ crisis: false, severity: 'none', signals: [] }),
          model: 'deepseek/deepseek-v3.2',
          usage: {
            prompt_tokens: Math.floor(tokens * 0.7),
            completion_tokens: Math.ceil(tokens * 0.3),
            total_tokens: tokens,
            latency_ms: 5,
            estimated_cost_usd: cost,
          },
        };
      }
      if (req.operation === 'sensor') {
        return {
          content: JSON.stringify({
            defense_stance: { primary: 'open', confidence: 0.85, evidence_span: 'span' },
            fast_thinking_trap: { detected: false, type: 'none' },
            safety_readiness: 0.75,
            llm_depth_hint: 2,
            meta_event: 'normal',
            extracted_candidates: [
              { kind: 'surface_A', label: '核心担忧节点', user_quote: '受访者原话', confidence: 82 },
            ],
            user_exact_words: ['担忧'],
          }),
          model: 'deepseek/deepseek-v3.2',
          usage: {
            prompt_tokens: Math.floor(tokens * 0.7),
            completion_tokens: Math.ceil(tokens * 0.3),
            total_tokens: tokens,
            latency_ms: 8,
            estimated_cost_usd: cost,
          },
        };
      }
      if (req.operation === 'worker') {
        return {
          content: JSON.stringify({
            reflection: '听起来你很看重这件事背后的边界与预期对齐。',
            question: null,
            candidate_chips: ['继续展开'],
            node_updates: [],
          }),
          model: 'anthropic/claude-sonnet-4',
          usage: {
            prompt_tokens: Math.floor(tokens * 0.7),
            completion_tokens: Math.ceil(tokens * 0.3),
            total_tokens: tokens,
            latency_ms: 12,
            estimated_cost_usd: cost,
          },
        };
      }
      return {
        content: JSON.stringify({ passed: true, issues: [] }),
        model: 'deepseek/deepseek-v3.2',
        usage: {
          prompt_tokens: Math.floor(tokens * 0.7),
          completion_tokens: Math.ceil(tokens * 0.3),
          total_tokens: tokens,
          latency_ms: 4,
          estimated_cost_usd: cost,
        },
      };
    },
  };
}

// ============================================================================
// Group A (#5): Unconditional R8 Crisis Scrub under state_version Conflict
// ============================================================================
test('Group A (#5): Crisis scrub unconditionally wipes nodes/history/deliverables even under state_version conflict', async () => {
  let bumpOnNextCrisis = false;
  let targetSessionId = '';
  let srvRef: ReturnType<typeof createIcebergServer> | null = null;

  const provider = makeDeterministicProvider({
    onCall() {
      if (bumpOnNextCrisis && srvRef && targetSessionId) {
        bumpOnNextCrisis = false;
        // Simulate another instance advancing state_version mid-flight!
        srvRef.db
          .getTestOnlyRawHandle()
          .prepare('UPDATE session_runtime_states SET state_version = state_version + 50 WHERE session_id = ?')
          .run(targetSessionId);
      }
    },
  });

  const srv = createIcebergServer({
    provider,
    quotaConfig: { max_turn_cost_usd: 0.004, max_turn_tokens: 400 },
  });
  srvRef = srv;
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'Alice' });
    const p1 = srv.db.forInitiator(initA.initiator.id).createProbe({ topic: 'R8 Direct Conflict' });
    const s1 = srv.db.redeemShortLink(p1.short_link.token);
    assert.equal(s1.ok, true);
    if (!s1.ok) throw new Error('expected ok');

    // Run 1 normal turn so iceberg_nodes + encrypted_history_ciphertext exist
    const t1 = await fetch(`${baseUrl}/api/sessions/${s1.response.session_id}/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${s1.response.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: '第一轮聊一下项目分工。' }),
    });
    assert.equal(t1.status, 200);

    const raw = srv.db.getTestOnlyRawHandle();
    const nodesBefore = raw
      .prepare('SELECT COUNT(*) AS cnt FROM iceberg_nodes WHERE session_id = ?')
      .get(s1.response.session_id) as { cnt: number };
    assert.ok(nodesBefore.cnt >= 1, 'Expected at least 1 iceberg node before crisis');

    // (a) Direct DB conflict reproduction: expected_state_version = 99 (actual is 2) with crisis_halted: true
    const directRes = srv.db.commitSessionTurn({
      session_id: s1.response.session_id,
      probe_id: p1.probe.id,
      initiator_id: initA.initiator.id,
      expected_state_version: 99,
      phase: 'crisis_halted',
      crisis_halted: true,
      turn_count: 2,
      tokens_added: 0,
      approval_status: 'withheld_crisis',
      convergence_status: null,
      reflection_count: 0,
      question_count: 0,
      consecutive_questions: 0,
      consecutive_de_armor: 0,
      de_armor_latched: false,
      rolling_window_json: '[]',
      escape_requested: false,
      derived_depth: 1,
      core_b_stable_turns: 0,
      graph_version: 0,
      last_diagnosis_json: null,
      encrypted_history_ciphertext: null,
      history_retention_hours: 24,
      respondent_deliverables_json: null,
      nodes: [],
    });
    assert.equal(directRes.committed, true, 'Crisis scrub must succeed unconditionally despite version mismatch');

    const nodesAfterDirect = raw
      .prepare('SELECT COUNT(*) AS cnt FROM iceberg_nodes WHERE session_id = ?')
      .get(s1.response.session_id) as { cnt: number };
    const rtAfterDirect = raw
      .prepare(
        'SELECT encrypted_history_ciphertext, respondent_deliverables_json, last_diagnosis_json FROM session_runtime_states WHERE session_id = ?',
      )
      .get(s1.response.session_id) as {
      encrypted_history_ciphertext: string | null;
      respondent_deliverables_json: string | null;
      last_diagnosis_json: string | null;
    };
    const sesAfterDirect = raw
      .prepare('SELECT phase, crisis_halted, approval_status, approved_brief_json FROM sessions WHERE id = ?')
      .get(s1.response.session_id) as {
      phase: string;
      crisis_halted: number;
      approval_status: string;
      approved_brief_json: string | null;
    };

    assert.equal(nodesAfterDirect.cnt, 0);
    assert.equal(rtAfterDirect.encrypted_history_ciphertext, null);
    assert.equal(rtAfterDirect.respondent_deliverables_json, null);
    assert.equal(rtAfterDirect.last_diagnosis_json, null);
    assert.equal(sesAfterDirect.crisis_halted, 1);
    assert.equal(sesAfterDirect.phase, 'crisis_halted');
    assert.equal(sesAfterDirect.approval_status, 'withheld_crisis');
    assert.equal(sesAfterDirect.approved_brief_json, null);

    // Initiator endpoints expose ZERO crisis artifacts or usage stats
    const probeRes = await fetch(`${baseUrl}/api/probes/${p1.probe.id}`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    const probeText = await probeRes.text();
    assert.equal(probeRes.status, 200);
    assert.ok(!probeText.includes('crisis'));
    assert.ok(!probeText.includes('核心担忧节点'));

    const usageRes = await fetch(`${baseUrl}/api/usage`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    const usageJson = (await usageRes.json()) as { usage: { total_turns_recorded: number; total_tokens: number } };
    assert.equal(usageJson.usage.total_turns_recorded, 0);
    assert.equal(usageJson.usage.total_tokens, 0);

    // (b) Live HTTP mid-flight version conflict during crisis turn on a 2nd session
    const p2 = srv.db.forInitiator(initA.initiator.id).createProbe({ topic: 'R8 HTTP Mid-Flight Conflict' });
    const s2 = srv.db.redeemShortLink(p2.short_link.token);
    assert.equal(s2.ok, true);
    if (!s2.ok) throw new Error('expected ok');

    const s2t1 = await fetch(`${baseUrl}/api/sessions/${s2.response.session_id}/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${s2.response.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: '先聊聊工作状态。' }),
    });
    assert.equal(s2t1.status, 200);

    // Bump state_version directly right before crisis turn's scrub runs
    targetSessionId = s2.response.session_id;
    bumpOnNextCrisis = true;
    // Also bump right inside loadAuthenticatedSessionContext -> next query by bumping before Track 1 regex triggers:
    // Note: "我不想活了。" triggers deterministic Track 1 regex before calling provider, so bump via
    // a second concurrent writer right after loadAuthenticatedSessionContext:
    const origLoad = srv.db.loadAuthenticatedSessionContext.bind(srv.db);
    srv.db.loadAuthenticatedSessionContext = (sid, auth) => {
      const loaded = origLoad(sid, auth);
      if (loaded.ok && sid === targetSessionId) {
        raw
          .prepare('UPDATE session_runtime_states SET state_version = state_version + 77 WHERE session_id = ?')
          .run(targetSessionId);
      }
      return loaded;
    };

    const s2Crisis = await fetch(`${baseUrl}/api/sessions/${s2.response.session_id}/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${s2.response.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: '我不想活了。' }),
    });
    srv.db.loadAuthenticatedSessionContext = origLoad;

    assert.equal(s2Crisis.status, 200);
    const s2CrisisJson = (await s2Crisis.json()) as { crisis_halted: boolean; deliverables: unknown };
    assert.equal(s2CrisisJson.crisis_halted, true);
    assert.equal(s2CrisisJson.deliverables, null);

    const s2Nodes = raw
      .prepare('SELECT COUNT(*) AS cnt FROM iceberg_nodes WHERE session_id = ?')
      .get(s2.response.session_id) as { cnt: number };
    const s2Rt = raw
      .prepare(
        'SELECT encrypted_history_ciphertext, respondent_deliverables_json FROM session_runtime_states WHERE session_id = ?',
      )
      .get(s2.response.session_id) as {
      encrypted_history_ciphertext: string | null;
      respondent_deliverables_json: string | null;
    };
    const s2Ses = raw
      .prepare('SELECT crisis_halted, approval_status FROM sessions WHERE id = ?')
      .get(s2.response.session_id) as { crisis_halted: number; approval_status: string };

    assert.equal(s2Nodes.cnt, 0);
    assert.equal(s2Rt.encrypted_history_ciphertext, null);
    assert.equal(s2Rt.respondent_deliverables_json, null);
    assert.equal(s2Ses.crisis_halted, 1);
    assert.equal(s2Ses.approval_status, 'withheld_crisis');
  } finally {
    await srv.close();
  }
});

// ============================================================================
// Group A (#7): commitClosureOnly Never Returns Fake 200 completed on Conflict
// ============================================================================
test('Group A (#7): Escape valve & pre-turn quota convergence return 409 (NOT fake 200 completed) on version conflict', async () => {
  const srv = createIcebergServer({
    provider: makeDeterministicProvider(),
    quotaConfig: { max_turn_cost_usd: 0.004, max_turn_tokens: 400 },
  });
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'Alice' });
    const raw = srv.db.getTestOnlyRawHandle();

    // Case 1: Escape valve encounters real DB state_version conflict
    const pEsc = srv.db.forInitiator(initA.initiator.id).createProbe({ topic: 'Escape Conflict Test' });
    const sEsc = srv.db.redeemShortLink(pEsc.short_link.token);
    assert.equal(sEsc.ok, true);
    if (!sEsc.ok) throw new Error('expected ok');

    const origLoad = srv.db.loadAuthenticatedSessionContext.bind(srv.db);
    srv.db.loadAuthenticatedSessionContext = (sid, auth) => {
      const loaded = origLoad(sid, auth);
      if (loaded.ok) {
        // Simulate concurrent writer advancing state_version in SQLite after read!
        raw
          .prepare('UPDATE session_runtime_states SET state_version = state_version + 1 WHERE session_id = ?')
          .run(sid);
      }
      return loaded;
    };

    const escRes = await fetch(`${baseUrl}/api/sessions/${sEsc.response.session_id}/escape`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sEsc.response.session_token}` },
    });
    const escJson = (await escRes.json()) as { error?: string; phase?: string };
    assert.equal(escRes.status, 409, 'Version conflict during escape must return 409, never fake 200 completed');
    assert.equal(escJson.error, 'turn_in_progress');
    assert.notEqual(escJson.phase, 'completed');

    const escRow = raw
      .prepare('SELECT phase FROM sessions WHERE id = ?')
      .get(sEsc.response.session_id) as { phase: string };
    assert.equal(escRow.phase, 'exploring');

    // Case 2: Pre-turn quota-exhausted graceful convergence encounters real DB state_version conflict
    const pQuota = srv.db.forInitiator(initA.initiator.id).createProbe({
      topic: 'Quota Closure Conflict Test',
      max_turns: 1,
    });
    const sQuota = srv.db.redeemShortLink(pQuota.short_link.token);
    assert.equal(sQuota.ok, true);
    if (!sQuota.ok) throw new Error('expected ok');

    // Force session to have turn_count = 1 while still exploring (triggering pre-turn graceful_converge)
    raw
      .prepare('UPDATE sessions SET turn_count = 1, phase = ? WHERE id = ?')
      .run('exploring', sQuota.response.session_id);

    const quotaRes = await fetch(`${baseUrl}/api/sessions/${sQuota.response.session_id}/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sQuota.response.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: '触发配额收口。' }),
    });
    srv.db.loadAuthenticatedSessionContext = origLoad;

    const quotaJson = (await quotaRes.json()) as { error?: string; phase?: string };
    assert.equal(
      quotaRes.status,
      409,
      'Version conflict during pre-turn quota convergence must return 409, never fake 200 completed',
    );
    assert.equal(quotaJson.error, 'turn_in_progress');
    assert.notEqual(quotaJson.phase, 'completed');
  } finally {
    await srv.close();
  }
});

// ============================================================================
// Group B (#1): Migration v3 Backfills Legacy v2 Sessions & Allows Progression
// ============================================================================
test('Group B (#1): Upgrading v2 DB with legacy sessions to v3 backfills runtime rows and executes turns cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'iceberg-3b-v2-upgrade-'));
  const dbPath = join(dir, 'legacy-v2.sqlite');

  try {
    // 1. Initialize a pure Step 3a (v1 + v2) database ONLY
    const raw = openSqliteDatabase(dbPath);
    raw.exec('PRAGMA foreign_keys = ON;');
    const v2Only = MIGRATIONS.filter((m) => m.version <= 2);
    const migV2 = runMigrations(raw, v2Only, () => '2026-12-05T10:00:00.000Z');
    assert.deepEqual(migV2.applied, [1, 2]);
    assert.equal(migV2.current_version, 2);
    raw.close();

    // 2. Use ServerDatabase(autoMigrate: false) to create legacy v2 sessions via real 3a APIs
    const v2Db = new ServerDatabase(dbPath, {
      autoMigrate: false,
      nowIso: () => '2026-12-05T10:00:00.000Z',
    });
    assert.equal(v2Db.schemaVersion(), 2);

    const initA = v2Db.createInitiatorWithKey({ display_name: 'Legacy Alice' });
    const repoA = v2Db.forInitiator(initA.initiator.id);
    const pActive = repoA.createProbe({ topic: '存量活跃会话' });
    const lDone = repoA.issueShortLink(pActive.probe.id)!;
    const lCrisis = repoA.issueShortLink(pActive.probe.id)!;

    const sLegacy = v2Db.redeemShortLink(pActive.short_link.token);
    const sDone = v2Db.redeemShortLink(lDone.token);
    const sCrisis = v2Db.redeemShortLink(lCrisis.token);
    assert.equal(sLegacy.ok && sDone.ok && sCrisis.ok, true);
    if (!sLegacy.ok || !sDone.ok || !sCrisis.ok) throw new Error('expected ok');

    // Mark sDone completed and sCrisis crisis_halted in legacy v2 DB
    const rawV2 = v2Db.getTestOnlyRawHandle();
    rawV2
      .prepare("UPDATE sessions SET phase = 'completed', convergence_status = 'converged' WHERE id = ?")
      .run(sDone.response.session_id);
    rawV2
      .prepare("UPDATE sessions SET phase = 'crisis_halted', crisis_halted = 1, approval_status = 'withheld_crisis' WHERE id = ?")
      .run(sCrisis.response.session_id);
    v2Db.close();

    // 3. Upgrade DB to v3 via createIcebergServer (runs pending v3 migration automatically!)
    const srv = createIcebergServer({
      dbPath,
      historyEncryptionSecret: VALID_TEST_SECRET,
      provider: makeDeterministicProvider(),
      quotaConfig: { max_turn_cost_usd: 0.004, max_turn_tokens: 400 },
      nowIso: () => '2026-12-05T10:05:00.000Z',
    });
    const { baseUrl } = await srv.listen(0);

    try {
      assert.ok(srv.db.schemaVersion() >= 3);
      const rawV3 = srv.db.getTestOnlyRawHandle();

      // All 3 legacy sessions MUST have backfilled runtime rows satisfying CHECK (history_purge_after > history_expires_at)
      for (const sid of [
        sLegacy.response.session_id,
        sDone.response.session_id,
        sCrisis.response.session_id,
      ]) {
        const rt = rawV3
          .prepare('SELECT state_version, history_expires_at, history_purge_after FROM session_runtime_states WHERE session_id = ?')
          .get(sid) as
          | { state_version: number; history_expires_at: string; history_purge_after: string }
          | undefined;
        assert.ok(rt, `Legacy session ${sid} must have a backfilled session_runtime_states row`);
        assert.equal(rt.state_version, 1);
        assert.ok(rt.history_purge_after > rt.history_expires_at);
      }

      // Active legacy session MUST progress cleanly through a full turn!
      const turnRes = await fetch(`${baseUrl}/api/sessions/${sLegacy.response.session_id}/turns`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sLegacy.response.session_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: '升级后第一轮正常对话。' }),
      });
      assert.equal(turnRes.status, 200);
      const turnJson = (await turnRes.json()) as { turn_number: number };
      assert.equal(turnJson.turn_number, 1);

      // Completed & crisis legacy sessions MUST remain non-continuable!
      const doneRes = await fetch(`${baseUrl}/api/sessions/${sDone.response.session_id}/turns`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sDone.response.session_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: '已终止不应继续。' }),
      });
      assert.equal(doneRes.status, 409);

      const crisisRes = await fetch(`${baseUrl}/api/sessions/${sCrisis.response.session_id}/turns`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sCrisis.response.session_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: '已熔断不应继续。' }),
      });
      assert.equal(crisisRes.status, 409);
    } finally {
      await srv.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Group B (#2): Write-Transaction Re-checks probe.status (Instant Revocation + Crisis Override)
// ============================================================================
test('Group B (#2): In-flight probe revocation rejects normal commit with uniform 404, while crisis scrub STILL executes', async () => {
  let revokeAction: (() => void) | null = null;
  const provider = makeDeterministicProvider({
    onCall(req) {
      if (req.operation === 'sensor' && revokeAction) {
        const fn = revokeAction;
        revokeAction = null;
        fn();
      }
    },
  });

  const srv = createIcebergServer({
    provider,
    quotaConfig: { max_turn_cost_usd: 0.004, max_turn_tokens: 400 },
  });
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'Alice' });
    const repoA = srv.db.forInitiator(initA.initiator.id);

    // Case 1: Normal turn in flight while initiator revokes probe -> commit rejected, uniform 404, usage still booked!
    const p1 = repoA.createProbe({ topic: 'Mid-flight Revoke Normal' });
    const s1 = srv.db.redeemShortLink(p1.short_link.token);
    assert.equal(s1.ok, true);
    if (!s1.ok) throw new Error('expected ok');

    revokeAction = () => {
      repoA.revokeProbe(p1.probe.id);
    };

    const r1 = await fetch(`${baseUrl}/api/sessions/${s1.response.session_id}/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${s1.response.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: '吊销进行中的普通对话。' }),
    });
    const r1Json = (await r1.json()) as { error: string };
    assert.equal(r1.status, 404, 'Revoked probe in-flight turn must return uniform 404, not 200 or 403');
    assert.equal(r1Json.error, 'not_found');

    const raw = srv.db.getTestOnlyRawHandle();
    const s1Row = raw
      .prepare('SELECT turn_count FROM sessions WHERE id = ?')
      .get(s1.response.session_id) as { turn_count: number };
    const s1Nodes = raw
      .prepare('SELECT COUNT(*) AS cnt FROM iceberg_nodes WHERE session_id = ?')
      .get(s1.response.session_id) as { cnt: number };
    assert.equal(s1Row.turn_count, 0, 'Revoked probe must NOT persist turn progression');
    assert.equal(s1Nodes.cnt, 0, 'Revoked probe must NOT persist nodes');

    // Real LLM usage spent before rejection MUST still be booked (#4)
    const s1Usage = raw
      .prepare('SELECT COUNT(*) AS cnt FROM llm_usage_logs WHERE session_id = ?')
      .get(s1.response.session_id) as { cnt: number };
    assert.equal(s1Usage.cnt, 1);

    // Case 2: Revoked probe + Crisis trigger -> R8 scrub STILL executes unconditionally!
    const p2 = repoA.createProbe({ topic: 'Mid-flight Revoke Crisis' });
    const s2 = srv.db.redeemShortLink(p2.short_link.token);
    assert.equal(s2.ok, true);
    if (!s2.ok) throw new Error('expected ok');

    // First run 1 normal turn so nodes & encrypted history exist
    const s2t1 = await fetch(`${baseUrl}/api/sessions/${s2.response.session_id}/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${s2.response.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: '先正常说一轮。' }),
    });
    assert.equal(s2t1.status, 200);

    // Now revoke probe directly right after loadAuthenticatedSessionContext during crisis turn
    const origLoad = srv.db.loadAuthenticatedSessionContext.bind(srv.db);
    srv.db.loadAuthenticatedSessionContext = (sid, auth) => {
      const loaded = origLoad(sid, auth);
      if (loaded.ok && sid === s2.response.session_id) {
        repoA.revokeProbe(p2.probe.id);
      }
      return loaded;
    };

    const s2Crisis = await fetch(`${baseUrl}/api/sessions/${s2.response.session_id}/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${s2.response.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: '我不想活了。' }),
    });
    srv.db.loadAuthenticatedSessionContext = origLoad;

    assert.equal(s2Crisis.status, 200);
    const s2Nodes = raw
      .prepare('SELECT COUNT(*) AS cnt FROM iceberg_nodes WHERE session_id = ?')
      .get(s2.response.session_id) as { cnt: number };
    const s2Ses = raw
      .prepare('SELECT crisis_halted, approval_status FROM sessions WHERE id = ?')
      .get(s2.response.session_id) as { crisis_halted: number; approval_status: string };
    const s2Rt = raw
      .prepare('SELECT encrypted_history_ciphertext FROM session_runtime_states WHERE session_id = ?')
      .get(s2.response.session_id) as { encrypted_history_ciphertext: string | null };

    assert.equal(s2Nodes.cnt, 0, 'Crisis scrub must wipe nodes even when probe was concurrently revoked');
    assert.equal(s2Rt.encrypted_history_ciphertext, null);
    assert.equal(s2Ses.crisis_halted, 1);
    assert.equal(s2Ses.approval_status, 'withheld_crisis');
  } finally {
    await srv.close();
  }
});

// ============================================================================
// Group C (#3): Cross-Session Concurrent Burst Strictly Never Exceeds Global Daily Cap
// ============================================================================
test('Group C (#3): 10 concurrent distinct sessions strictly respect global daily cost & token caps (zero overspend)', async () => {
  // Each 6-layer turn makes 4 calls (crisis_classifier + sensor + worker + critic)
  // = 4 * 100 tokens = 400 tokens, 4 * $0.001 = $0.004 per turn.
  // Cap = $0.01 and 1,000 tokens -> strictly at most 2 turns ($0.008, 800 tokens) may EVER run!
  const COST_CAP = 0.01;
  const TOKEN_CAP = 1_000;

  const provider = makeDeterministicProvider({
    tokensPerCall: 100,
    costPerCall: 0.001,
    delayMs: 25,
  });

  const srv = createIcebergServer({
    provider,
    quotaConfig: {
      global_daily_cost_cap_usd: COST_CAP,
      global_daily_token_cap: TOKEN_CAP,
      max_turn_cost_usd: 0.004,
      max_turn_tokens: 400,
    },
    nowIso: () => '2026-12-05T12:00:00.000Z',
  });
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'BurstAdmin' });
    const repoA = srv.db.forInitiator(initA.initiator.id);

    const sessions: Array<{ session_id: string; session_token: string }> = [];
    for (let i = 0; i < 10; i++) {
      const p = repoA.createProbe({ topic: `Concurrent Probe ${i}` });
      const red = srv.db.redeemShortLink(p.short_link.token);
      assert.equal(red.ok, true);
      if (!red.ok) throw new Error('expected ok');
      sessions.push({
        session_id: red.response.session_id,
        session_token: red.response.session_token,
      });
    }

    // Fire 3 consecutive waves of 10 concurrent requests across all 10 distinct sessions!
    for (let wave = 0; wave < 3; wave++) {
      await Promise.all(
        sessions.map((s, idx) =>
          fetch(`${baseUrl}/api/sessions/${s.session_id}/turns`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${s.session_token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ text: `Wave ${wave} session ${idx}` }),
          }),
        ),
      );

      const daily = srv.db.getGlobalDailyUsage('2026-12-05');
      assert.ok(
        daily.estimated_cost_usd <= COST_CAP + 1e-12,
        `Wave ${wave}: daily cost ${daily.estimated_cost_usd} exceeded strict cap ${COST_CAP}`,
      );
      assert.ok(
        daily.total_tokens <= TOKEN_CAP,
        `Wave ${wave}: daily tokens ${daily.total_tokens} exceeded strict cap ${TOKEN_CAP}`,
      );
    }

    // Verify we made real progress (>0) AND strictly stayed <= cap, with zero stuck reservations
    const finalDaily = srv.db.getGlobalDailyUsage('2026-12-05');
    assert.ok(finalDaily.total_tokens > 0 && finalDaily.total_tokens <= TOKEN_CAP);
    assert.ok(finalDaily.estimated_cost_usd > 0 && finalDaily.estimated_cost_usd <= COST_CAP + 1e-12);

    const stuckRes = srv.db
      .getTestOnlyRawHandle()
      .prepare("SELECT COUNT(*) AS cnt FROM global_budget_reservations WHERE status = 'active'")
      .get() as { cnt: number };
    assert.equal(stuckRes.cnt, 0, 'All budget reservations must be settled or released after completion');
  } finally {
    await srv.close();
  }
});

// ============================================================================
// Group C (#4): Decoupled Usage Survives State Failure + Multi-Instance Shared Lease
// ============================================================================
test('Group C (#4): Failed state commit still records real LLM usage, and shared DB lease blocks cross-instance overlap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'iceberg-3b-multi-inst-'));
  const dbPath = join(dir, 'shared.sqlite');

  try {
    // Part A: State commit fails due to state_version conflict AFTER LLM ran -> usage MUST stay in llm_usage_logs!
    let conflictSessionId = '';
    let dbForBump: ServerDatabase | null = null;
    const providerA = makeDeterministicProvider({
      tokensPerCall: 125, // 4 calls = 500 tokens total
      costPerCall: 0.002, // 4 calls = $0.008 total
      onCall(req) {
        if (req.operation === 'worker' && conflictSessionId && dbForBump) {
          dbForBump
            .getTestOnlyRawHandle()
            .prepare('UPDATE session_runtime_states SET state_version = state_version + 10 WHERE session_id = ?')
            .run(conflictSessionId);
          conflictSessionId = '';
        }
      },
    });

    const srv1 = createIcebergServer({
      dbPath,
      historyEncryptionSecret: VALID_TEST_SECRET,
      provider: providerA,
      quotaConfig: { max_turn_cost_usd: 0.008, max_turn_tokens: 500 },
      nowIso: () => '2026-12-05T14:00:00.000Z',
    });
    dbForBump = srv1.db;
    const addr1 = await srv1.listen(0);

    try {
      const initA = srv1.db.createInitiatorWithKey({ display_name: 'MultiInstAlice' });
      const probeA = srv1.db.forInitiator(initA.initiator.id).createProbe({ topic: 'Usage Durability Test' });
      const redA = srv1.db.redeemShortLink(probeA.short_link.token);
      assert.equal(redA.ok, true);
      if (!redA.ok) throw new Error('expected ok');

      conflictSessionId = redA.response.session_id;
      const conflictRes = await fetch(`${addr1.baseUrl}/api/sessions/${redA.response.session_id}/turns`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${redA.response.session_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: '冲突但真实调用了 LLM。' }),
      });
      assert.equal(conflictRes.status, 409);

      // Verify state did NOT advance, YET real kernel-reported usage IS recorded & visible to global cap!
      const expectedTokens = providerA.recorded.length * 125;
      assert.ok(expectedTokens > 0, 'Provider must have executed real LLM calls');
      const raw = srv1.db.getTestOnlyRawHandle();
      const sesRow = raw
        .prepare('SELECT turn_count, tokens_used FROM sessions WHERE id = ?')
        .get(redA.response.session_id) as { turn_count: number; tokens_used: number };
      assert.equal(sesRow.turn_count, 0);
      assert.equal(sesRow.tokens_used, expectedTokens);

      const usageRows = raw
        .prepare('SELECT total_tokens, estimated_cost_usd FROM llm_usage_logs WHERE session_id = ?')
        .all(redA.response.session_id) as Array<{ total_tokens: number; estimated_cost_usd: number }>;
      assert.equal(usageRows.length, 1);
      assert.equal(usageRows[0]!.total_tokens, expectedTokens);

      const globalDaily = srv1.db.getGlobalDailyUsage('2026-12-05');
      assert.equal(globalDaily.total_tokens, expectedTokens);

      // Part B: Two SEPARATE server instances sharing the same SQLite file hit the SAME session concurrently ->
      // Shared DB lease (`session_turn_leases`) allows ONLY 1 winner and rejects the 2nd instance BEFORE LLM!
      let releaseLeaseWinner!: () => void;
      let leaseGate: Promise<void> | null = new Promise<void>((resolveGate) => {
        releaseLeaseWinner = resolveGate;
      });
      const holdOnce = async () => {
        if (leaseGate) {
          const g = leaseGate;
          leaseGate = null;
          await g;
        }
      };
      const providerB1 = makeDeterministicProvider({ onCall: holdOnce });
      const providerB2 = makeDeterministicProvider({ onCall: holdOnce });
      const inst1 = createIcebergServer({
        dbPath,
        historyEncryptionSecret: VALID_TEST_SECRET,
        provider: providerB1,
        quotaConfig: { max_turn_cost_usd: 0.004, max_turn_tokens: 400 },
        nowIso: () => '2026-12-05T14:05:00.000Z',
      });
      const inst2 = createIcebergServer({
        dbPath,
        historyEncryptionSecret: VALID_TEST_SECRET,
        provider: providerB2,
        quotaConfig: { max_turn_cost_usd: 0.004, max_turn_tokens: 400 },
        nowIso: () => '2026-12-05T14:05:00.000Z',
      });
      const bAddr1 = await inst1.listen(0);
      const bAddr2 = await inst2.listen(0);

      try {
        const probeB = inst1.db.forInitiator(initA.initiator.id).createProbe({ topic: 'Multi-Instance Lease Test' });
        const redB = inst1.db.redeemShortLink(probeB.short_link.token);
        assert.equal(redB.ok, true);
        if (!redB.ok) throw new Error('expected ok');

        const safetyTimer = setTimeout(() => releaseLeaseWinner(), 2000);
        const [res1, res2] = await Promise.all([
          fetch(`${bAddr1.baseUrl}/api/sessions/${redB.response.session_id}/turns`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${redB.response.session_token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ text: '来自实例 1 的请求。' }),
          }).then((r) => {
            if (r.status === 409) releaseLeaseWinner();
            return r;
          }),
          fetch(`${bAddr2.baseUrl}/api/sessions/${redB.response.session_id}/turns`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${redB.response.session_token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ text: '来自实例 2 的请求。' }),
          }).then((r) => {
            if (r.status === 409) releaseLeaseWinner();
            return r;
          }),
        ]);
        clearTimeout(safetyTimer);
        releaseLeaseWinner();

        const statuses = [res1.status, res2.status].sort((a, b) => a - b);
        assert.deepEqual(statuses, [200, 409], 'Shared DB lease must let exactly 1 instance proceed and reject the other with 409');
        // Exactly ONE provider should have been called (loser rejected before calling LLM!)
        const providersCalled = (providerB1.recorded.length > 0 ? 1 : 0) + (providerB2.recorded.length > 0 ? 1 : 0);
        assert.equal(providersCalled, 1, 'Loser instance must fail fast on DB lease before calling LLM');
      } finally {
        await inst1.close();
        await inst2.close();
      }
    } finally {
      await srv1.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Group D (#6): Persistent DB Encryption Secret Contract & Cross-Restart Decryption
// ============================================================================
test('Group D (#6): Persistent DB rejects missing/short secret; :memory: allows fallback; same secret decrypts across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'iceberg-3b-enc-key-'));
  const dbPath = join(dir, 'persistent.sqlite');

  try {
    // 1. Persistent path + missing secret -> throws InvalidEncryptionConfigError
    assert.throws(
      () =>
        createIcebergServer({
          dbPath,
          quotaConfig: { max_turn_cost_usd: 0.004, max_turn_tokens: 400 },
        }),
      (err: unknown) =>
        err instanceof InvalidEncryptionConfigError &&
        err.message.includes('ICEBERG_HISTORY_ENCRYPTION_SECRET') &&
        err.message.includes('32'),
    );

    // 2. Persistent path + too-short secret -> throws InvalidEncryptionConfigError
    assert.throws(
      () =>
        createIcebergServer({
          dbPath,
          historyEncryptionSecret: 'short-key-123',
          quotaConfig: { max_turn_cost_usd: 0.004, max_turn_tokens: 400 },
        }),
      InvalidEncryptionConfigError,
    );

    // 3. CLI with persistent path + missing secret -> exits with INVALID_CONFIG (3)
    let cliExit = 0;
    let cliStderr = '';
    const cleanEnv = { ...process.env };
    delete cleanEnv.ICEBERG_HISTORY_ENCRYPTION_SECRET;
    try {
      execFileSync(process.execPath, [SERVER_ENTRY_JS], {
        env: {
          ...cleanEnv,
          ICEBERG_DB_PATH: dbPath,
          ICEBERG_MAX_TURN_COST_USD: '0.004',
          ICEBERG_MAX_TURN_TOKENS: '400',
          PORT: '0',
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      cliExit = e.status ?? -1;
      cliStderr = e.stderr ?? '';
    }
    assert.equal(cliExit, SERVER_EXIT_CODES.INVALID_CONFIG);
    assert.match(cliStderr, /ICEBERG_HISTORY_ENCRYPTION_SECRET/);

    // 4. Explicit :memory: + missing secret -> allowed!
    const memSrv = createIcebergServer({
      dbPath: ':memory:',
      provider: makeDeterministicProvider(),
      quotaConfig: { max_turn_cost_usd: 0.004, max_turn_tokens: 400 },
    });
    await memSrv.close();

    // 5. Persistent path + same 32+ char secret across TWO server restarts -> decrypts Turn 1 history cleanly!
    const canary = 'SURVIVES_SERVER_RESTART_CANARY_4242';
    const srvBoot1 = createIcebergServer({
      dbPath,
      historyEncryptionSecret: VALID_TEST_SECRET,
      provider: makeDeterministicProvider(),
      quotaConfig: { max_turn_cost_usd: 0.004, max_turn_tokens: 400 },
    });
    const addr1 = await srvBoot1.listen(0);
    let sessionId = '';
    let sessionToken = '';

    try {
      const initA = srvBoot1.db.createInitiatorWithKey({ display_name: 'RestartAlice' });
      const probe = srvBoot1.db.forInitiator(initA.initiator.id).createProbe({ topic: '跨重启解密验证' });
      const red = srvBoot1.db.redeemShortLink(probe.short_link.token);
      assert.equal(red.ok, true);
      if (!red.ok) throw new Error('expected ok');
      sessionId = red.response.session_id;
      sessionToken = red.response.session_token;

      const t1 = await fetch(`${addr1.baseUrl}/api/sessions/${sessionId}/turns`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: `重启前第一轮：${canary}` }),
      });
      assert.equal(t1.status, 200);
    } finally {
      await srvBoot1.close();
    }

    // Boot #2 on the SAME persistent SQLite file with the SAME secret
    const providerBoot2 = makeDeterministicProvider();
    const srvBoot2 = createIcebergServer({
      dbPath,
      historyEncryptionSecret: VALID_TEST_SECRET,
      provider: providerBoot2,
      quotaConfig: { max_turn_cost_usd: 0.004, max_turn_tokens: 400 },
    });
    const addr2 = await srvBoot2.listen(0);
    try {
      const t2 = await fetch(`${addr2.baseUrl}/api/sessions/${sessionId}/turns`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: '重启后第二轮继续。' }),
      });
      assert.equal(t2.status, 200);
      const t2Json = (await t2.json()) as { turn_number: number };
      assert.equal(t2Json.turn_number, 2);

      // Verify Turn 2 Sensor actually received decrypted Turn 1 canary!
      const sensorCall = providerBoot2.recorded.find((c) => c.operation === 'sensor');
      assert.ok(sensorCall, 'Expected sensor call on Turn 2 after restart');
      const promptJoined = sensorCall.messages.map((m) => m.content).join('\n');
      assert.ok(promptJoined.includes(canary), 'Restarted server with same secret must decrypt Turn 1 history');
    } finally {
      await srvBoot2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
