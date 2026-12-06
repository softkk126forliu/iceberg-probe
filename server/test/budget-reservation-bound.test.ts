/**
 * Step 3b Global Budget Reservation Upper-Bound Invariant Tests (§3.2).
 *
 * Covers:
 *  - T1: Deterministic DB-layer regression proving a cheap 3-call turn ($0.003 / 300 tokens)
 *        NEVER lowers subsequent reservations below the declared worst-case bound ($0.004 / 400 tokens).
 *  - T2: Fail-closed validation on `createIcebergServer`, `assertValidQuotaConfig`,
 *        `db.reserveGlobalBudget`, and CLI entrypoint env vars (`ICEBERG_MAX_TURN_COST_USD` / `ICEBERG_MAX_TURN_TOKENS`).
 *  - T3: Post-turn overrun structured warning (`console.error`) without disrupting unconditional
 *        `llm_usage_logs` persistence or reservation settlement (#4 contract).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  InvalidQuotaConfigError,
  SERVER_EXIT_CODES,
  ServerDatabase,
  createIcebergServer,
  type QuotaConfig,
  type ReserveGlobalBudgetInput,
} from '../src/index.js';

const SERVER_ENTRY_JS = resolve(
  fileURLToPath(new URL('../src/index.js', import.meta.url)),
);

test('T1: cheap prior turn ($0.003 / 300) never shrinks subsequent reservation below worst-case bound ($0.004 / 400)', () => {
  // Why the legacy `MAX(observed)` reservation broke the zero-overspend invariant in PR #11 CI:
  //   1. Turn 0 (a 3-call turn without Critic or degraded) settles $0.003 / 300 tokens.
  //   2. Legacy logic saw `actualTurns = 1 > 0` and set `reserveCost = MAX(observed) = 0.003`
  //      and `reserveTokens = MAX(observed) = 300`.
  //   3. Against `cost_cap = 0.01` / `token_cap = 1000`, legacy logic admitted TWO concurrent
  //      follow-up turns (`0.003 + 0.003 = 0.006 <= 0.01`, then `0.003 + 0.003 + 0.003 = 0.009 <= 0.01`;
  //      tokens: `300 + 300 + 300 = 900 <= 1000`).
  //   4. Both admitted turns then executed full 4-call paths ($0.004 / 400 tokens each), landing at:
  //        daily cost   = 0.003 + 0.004 + 0.004 = 0.011 > 0.01  (exact CI failure!)
  //        daily tokens = 300   + 400   + 400   = 1100  > 1000
  //
  // With explicit upper-bound reservations (`max_turn_cost_usd = 0.004`, `max_turn_tokens = 400`):
  //   `0.003 + 0.004 = 0.007 <= 0.01` (1st admitted), `0.003 + 0.004 + 0.004 = 0.011 > 0.01` (remaining 9 rejected),
  //   guaranteeing final daily spend = $0.007 / 700 tokens <= cap.

  const USAGE_DAY = '2026-12-06';
  const FIXED_NOW = `${USAGE_DAY}T09:00:00.000Z`;
  const COST_CAP = 0.01;
  const TOKEN_CAP = 1_000;
  const MAX_TURN_COST = 0.004;
  const MAX_TURN_TOKENS = 400;
  const EPS = 1e-12;

  const db = new ServerDatabase(':memory:', {
    nowIso: () => FIXED_NOW,
    autoMigrate: true,
  });

  try {
    const init = db.createInitiatorWithKey({ display_name: 'T1Admin' });
    const repo = db.forInitiator(init.initiator.id);

    const createBoundSession = (label: string) => {
      const created = repo.createProbe({ topic: label });
      const redeemed = db.redeemShortLink(created.short_link.token);
      assert.equal(redeemed.ok, true);
      if (!redeemed.ok) throw new Error('expected redeem ok');
      return {
        probe_id: created.probe.id,
        session_id: redeemed.response.session_id,
      };
    };

    // 1. Cheap initial turn ($0.003 / 300 tokens, e.g. 3 LLM calls without Critic)
    const s0 = createBoundSession('Cheap Turn 0');
    const r0 = db.reserveGlobalBudget({
      session_id: s0.session_id,
      probe_id: s0.probe_id,
      initiator_id: init.initiator.id,
      cost_cap_usd: COST_CAP,
      token_cap: TOKEN_CAP,
      max_turn_cost_usd: MAX_TURN_COST,
      max_turn_tokens: MAX_TURN_TOKENS,
    });
    assert.equal(r0.reserved, true);
    if (!r0.reserved) throw new Error('expected r0 reserved');

    db.recordLlmUsage({
      session_id: s0.session_id,
      probe_id: s0.probe_id,
      initiator_id: init.initiator.id,
      turn_number: 1,
      is_crisis_session: false,
      reservation_id: r0.reservation_id,
      usage: {
        model_fast: 'mock/fast',
        model_deep: 'mock/deep',
        llm_call_count: 3,
        prompt_tokens: 210,
        completion_tokens: 90,
        total_tokens: 300,
        latency_ms: 12,
        estimated_cost_usd: 0.003,
        degraded_to_template: false,
      },
    });

    // 2. 10 sequential reservation attempts on the same usage_day BEFORE settlement
    const burstSessions = Array.from({ length: 10 }, (_, idx) =>
      createBoundSession(`Burst Turn ${idx + 1}`),
    );

    const results = burstSessions.map((ses) => ({
      ses,
      res: db.reserveGlobalBudget({
        session_id: ses.session_id,
        probe_id: ses.probe_id,
        initiator_id: init.initiator.id,
        cost_cap_usd: COST_CAP,
        token_cap: TOKEN_CAP,
        max_turn_cost_usd: MAX_TURN_COST,
        max_turn_tokens: MAX_TURN_TOKENS,
      }),
    }));

    const admitted = results.filter(
      (
        item,
      ): item is {
        ses: { probe_id: string; session_id: string };
        res: Extract<(typeof item)['res'], { reserved: true }>;
      } => item.res.reserved,
    );
    const rejected = results.filter(
      (
        item,
      ): item is {
        ses: { probe_id: string; session_id: string };
        res: Extract<(typeof item)['res'], { reserved: false }>;
      } => !item.res.reserved,
    );

    // Settle full 4-call spend ($0.004 / 400 tokens) for every admitted reservation first so
    // any over-admission immediately manifests as concrete daily overspend (0.011 / 1100).
    for (const item of admitted) {
      db.recordLlmUsage({
        session_id: item.ses.session_id,
        probe_id: item.ses.probe_id,
        initiator_id: init.initiator.id,
        turn_number: 1,
        is_crisis_session: false,
        reservation_id: item.res.reservation_id,
        usage: {
          model_fast: 'mock/fast',
          model_deep: 'mock/deep',
          llm_call_count: 4,
          prompt_tokens: 280,
          completion_tokens: 120,
          total_tokens: 400,
          latency_ms: 16,
          estimated_cost_usd: 0.004,
          degraded_to_template: false,
        },
      });
    }

    const daily = db.getGlobalDailyUsage(USAGE_DAY);

    // Zero-overspend hard assertions
    assert.ok(
      daily.estimated_cost_usd <= COST_CAP + EPS,
      `Daily cost overspent: actual=${daily.estimated_cost_usd} > cap=${COST_CAP} (tokens=${daily.total_tokens} vs cap=${TOKEN_CAP}, admitted=${admitted.length})`,
    );
    assert.ok(
      daily.total_tokens <= TOKEN_CAP,
      `Daily tokens overspent: actual=${daily.total_tokens} > cap=${TOKEN_CAP}`,
    );

    // Exact admission count & rejection reasons
    assert.equal(admitted.length, 1, 'Strictly 1 follow-up reservation may be admitted');
    assert.equal(rejected.length, 9, 'Remaining 9 reservations must be rejected');
    for (const rej of rejected) {
      assert.equal(rej.res.reason, 'global_daily_cost_cap');
    }

    // Exact accounting & zero lingering active reservations
    assert.ok(
      Math.abs(daily.estimated_cost_usd - 0.007) < EPS,
      `Expected daily cost 0.007, got ${daily.estimated_cost_usd}`,
    );
    assert.equal(daily.total_tokens, 700);

    const activeRow = db
      .getTestOnlyRawHandle()
      .prepare("SELECT COUNT(*) AS cnt FROM global_budget_reservations WHERE status = 'active'")
      .get() as { cnt: number };
    assert.equal(activeRow.cnt, 0);
  } finally {
    db.close();
  }
});

test('T2: fail-closed validation on createIcebergServer, db.reserveGlobalBudget, and CLI env vars', () => {
  // 1. Missing max_turn_cost_usd / max_turn_tokens in createIcebergServer -> InvalidQuotaConfigError
  assert.throws(
    () => createIcebergServer({ dbPath: ':memory:' }),
    InvalidQuotaConfigError,
  );
  assert.throws(
    () =>
      createIcebergServer({
        dbPath: ':memory:',
        quotaConfig: { max_turn_cost_usd: 0.01 } as Partial<QuotaConfig>,
      }),
    InvalidQuotaConfigError,
  );
  assert.throws(
    () =>
      createIcebergServer({
        dbPath: ':memory:',
        quotaConfig: { max_turn_tokens: 400 } as Partial<QuotaConfig>,
      }),
    InvalidQuotaConfigError,
  );

  // 2. Zero, negative, NaN, Infinity, non-integer tokens, and > cap in createIcebergServer
  const invalidConfigs: Array<Partial<QuotaConfig>> = [
    { max_turn_cost_usd: 0, max_turn_tokens: 400 },
    { max_turn_cost_usd: -0.001, max_turn_tokens: 400 },
    { max_turn_cost_usd: Number.NaN, max_turn_tokens: 400 },
    { max_turn_cost_usd: Number.POSITIVE_INFINITY, max_turn_tokens: 400 },
    { max_turn_cost_usd: 0.01, max_turn_tokens: 0 },
    { max_turn_cost_usd: 0.01, max_turn_tokens: -10 },
    { max_turn_cost_usd: 0.01, max_turn_tokens: 400.5 },
    { max_turn_cost_usd: 0.01, max_turn_tokens: Number.NaN },
    { max_turn_cost_usd: 0.01, max_turn_tokens: Number.POSITIVE_INFINITY },
    // Exceeding global daily caps -> rejected at startup (prevents silent permanent deadlock)
    {
      global_daily_cost_cap_usd: 0.05,
      max_turn_cost_usd: 0.0501,
      max_turn_tokens: 400,
    },
    {
      global_daily_token_cap: 1_000,
      max_turn_cost_usd: 0.01,
      max_turn_tokens: 1_001,
    },
  ];

  for (const badCfg of invalidConfigs) {
    assert.throws(
      () => createIcebergServer({ dbPath: ':memory:', quotaConfig: badCfg }),
      InvalidQuotaConfigError,
      `Expected InvalidQuotaConfigError for quotaConfig=${JSON.stringify(badCfg)}`,
    );
  }

  // 3. Direct db.reserveGlobalBudget() with invalid bounds -> throws BEFORE BEGIN IMMEDIATE (0 active rows)
  const db = new ServerDatabase(':memory:', {
    nowIso: () => '2026-12-06T10:00:00.000Z',
    autoMigrate: true,
  });
  try {
    const init = db.createInitiatorWithKey({ display_name: 'T2Admin' });
    const probe = db.forInitiator(init.initiator.id).createProbe({ topic: 'T2 Direct DB' });
    const red = db.redeemShortLink(probe.short_link.token);
    assert.equal(red.ok, true);
    if (!red.ok) throw new Error('expected redeem ok');

    const baseInput: ReserveGlobalBudgetInput = {
      session_id: red.response.session_id,
      probe_id: probe.probe.id,
      initiator_id: init.initiator.id,
      cost_cap_usd: 0.05,
      token_cap: 1_000,
      max_turn_cost_usd: 0.01,
      max_turn_tokens: 400,
    };

    const invalidDirectInputs: ReserveGlobalBudgetInput[] = [
      { ...baseInput, max_turn_cost_usd: 0 },
      { ...baseInput, max_turn_cost_usd: -0.01 },
      { ...baseInput, max_turn_cost_usd: Number.NaN },
      { ...baseInput, max_turn_cost_usd: Number.POSITIVE_INFINITY },
      { ...baseInput, max_turn_cost_usd: 0.06 },
      { ...baseInput, max_turn_tokens: 0 },
      { ...baseInput, max_turn_tokens: -1 },
      { ...baseInput, max_turn_tokens: 12.5 },
      { ...baseInput, max_turn_tokens: 1_001 },
    ];

    for (const bad of invalidDirectInputs) {
      assert.throws(() => db.reserveGlobalBudget(bad), InvalidQuotaConfigError);
    }

    const activeRow = db
      .getTestOnlyRawHandle()
      .prepare("SELECT COUNT(*) AS cnt FROM global_budget_reservations WHERE status = 'active'")
      .get() as { cnt: number };
    assert.equal(activeRow.cnt, 0, 'Invalid reserveGlobalBudget calls must leave 0 active reservations');
  } finally {
    db.close();
  }

  // 4. CLI main() missing ICEBERG_MAX_TURN_COST_USD / ICEBERG_MAX_TURN_TOKENS -> INVALID_CONFIG (3)
  const cleanEnv = { ...process.env };
  delete cleanEnv.ICEBERG_MAX_TURN_COST_USD;
  delete cleanEnv.ICEBERG_MAX_TURN_TOKENS;

  let exitMissingCost = 0;
  let stderrMissingCost = '';
  try {
    execFileSync(process.execPath, [SERVER_ENTRY_JS], {
      env: { ...cleanEnv, ICEBERG_DB_PATH: ':memory:', PORT: '0' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const e = err as { status?: number; stderr?: string };
    exitMissingCost = e.status ?? -1;
    stderrMissingCost = e.stderr ?? '';
  }
  assert.equal(exitMissingCost, SERVER_EXIT_CODES.INVALID_CONFIG);
  assert.match(stderrMissingCost, /ICEBERG_MAX_TURN_COST_USD/);

  let exitExceedCap = 0;
  let stderrExceedCap = '';
  try {
    execFileSync(process.execPath, [SERVER_ENTRY_JS], {
      env: {
        ...cleanEnv,
        ICEBERG_DB_PATH: ':memory:',
        ICEBERG_GLOBAL_DAILY_COST_CAP_USD: '0.02',
        ICEBERG_MAX_TURN_COST_USD: '0.05',
        ICEBERG_MAX_TURN_TOKENS: '400',
        PORT: '0',
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const e = err as { status?: number; stderr?: string };
    exitExceedCap = e.status ?? -1;
    stderrExceedCap = e.stderr ?? '';
  }
  assert.equal(exitExceedCap, SERVER_EXIT_CODES.INVALID_CONFIG);
  assert.match(stderrExceedCap, /\[INVALID CONFIG\]/);
});

test('T3: post-turn overrun emits structured console.error alert without rolling back usage or settlement', () => {
  const db = new ServerDatabase(':memory:', {
    nowIso: () => '2026-12-06T11:30:00.000Z',
    autoMigrate: true,
  });

  const capturedErrors: string[] = [];
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    capturedErrors.push(args.map((a) => String(a)).join(' '));
  };

  try {
    const init = db.createInitiatorWithKey({ display_name: 'T3Admin' });
    const probe = db.forInitiator(init.initiator.id).createProbe({ topic: 'T3 Overrun Alert' });
    const red = db.redeemShortLink(probe.short_link.token);
    assert.equal(red.ok, true);
    if (!red.ok) throw new Error('expected redeem ok');

    const resv = db.reserveGlobalBudget({
      session_id: red.response.session_id,
      probe_id: probe.probe.id,
      initiator_id: init.initiator.id,
      cost_cap_usd: 0.05,
      token_cap: 5_000,
      max_turn_cost_usd: 0.004,
      max_turn_tokens: 400,
    });
    assert.equal(resv.reserved, true);
    if (!resv.reserved) throw new Error('expected reserved');

    // Record actual spend ($0.009 / 900 tokens) exceeding reserved bound ($0.004 / 400 tokens)
    const recorded = db.recordLlmUsage({
      session_id: red.response.session_id,
      probe_id: probe.probe.id,
      initiator_id: init.initiator.id,
      turn_number: 1,
      is_crisis_session: false,
      reservation_id: resv.reservation_id,
      usage: {
        model_fast: 'mock/fast',
        model_deep: 'mock/deep',
        llm_call_count: 6,
        prompt_tokens: 600,
        completion_tokens: 300,
        total_tokens: 900,
        latency_ms: 40,
        estimated_cost_usd: 0.009,
        degraded_to_template: false,
      },
    });

    assert.ok(recorded.usage_log_id > 0);
    assert.equal(recorded.new_tokens_used, 900);

    const raw = db.getTestOnlyRawHandle();
    const logRow = raw
      .prepare('SELECT total_tokens, estimated_cost_usd FROM llm_usage_logs WHERE id = ?')
      .get(recorded.usage_log_id) as { total_tokens: number; estimated_cost_usd: number } | undefined;
    assert.ok(logRow);
    assert.equal(logRow.total_tokens, 900);
    assert.ok(Math.abs(logRow.estimated_cost_usd - 0.009) < 1e-12);

    const resRow = raw
      .prepare('SELECT status FROM global_budget_reservations WHERE id = ?')
      .get(resv.reservation_id) as { status: string } | undefined;
    assert.equal(resRow?.status, 'settled');

    const sesRow = raw
      .prepare('SELECT tokens_used FROM sessions WHERE id = ?')
      .get(red.response.session_id) as { tokens_used: number } | undefined;
    assert.equal(sesRow?.tokens_used, 900);

    assert.equal(capturedErrors.length, 1);
    const alertLine = capturedErrors[0]!;
    assert.match(alertLine, /\[BUDGET_RESERVATION_OVERRUN\]/);
    assert.ok(alertLine.includes(red.response.session_id));
    assert.ok(alertLine.includes(resv.reservation_id));
    assert.ok(alertLine.includes('2026-12-06'));
    assert.ok(alertLine.includes('0.004'));
    assert.ok(alertLine.includes('0.009'));
    assert.ok(alertLine.includes('400'));
    assert.ok(alertLine.includes('900'));
  } finally {
    console.error = origConsoleError;
    db.close();
  }
});

test('T4: in-flight reservation admitted before UTC midnight (23:59 D) blocks over-admission on D+1 (00:00:30)', () => {
  // Why filtering `global_budget_reservations` by `usage_day = ?` broke the invariant across UTC midnight:
  //   1. R1 is admitted at `2026-12-05T23:59:00.000Z` (`usage_day = '2026-12-05'`, `expires_at = 00:04:00Z`).
  //   2. At `2026-12-06T00:00:30.000Z`, R1 is STILL active in-flight, and when it finishes `recordLlmUsage()`
  //      records its spend onto `usage_day = '2026-12-06'` (settlement day).
  //   3. With tight caps `cost_cap = 0.006`, `token_cap = 600` and bounds `0.004 / 400`
  //      (note: `0.01 / 1000` would NOT catch 2 turns because `0.008 <= 0.01`):
  //      - Legacy `WHERE usage_day = ?` saw `activeReservedCost = 0` on `2026-12-06` and erroneously
  //        admitted R2 (`0 + 0 + 0.004 = 0.004 <= 0.006`). Both R1 and R2 then settled onto `2026-12-06`,
  //        landing at `0.004 + 0.004 = 0.008 > 0.006` and `400 + 400 = 800 > 600`!
  //      - Fixed `WHERE status = 'active' AND expires_at > ?` counts R1 in `activeReservedCost` (`0.004`),
  //        so R2 sees `0 + 0.004 + 0.004 = 0.008 > 0.006` -> rejected (`global_daily_cost_cap`).

  const COST_CAP = 0.006;
  const TOKEN_CAP = 600;
  const MAX_TURN_COST = 0.004;
  const MAX_TURN_TOKENS = 400;
  const TTL_SECONDS = 300;
  const EPS = 1e-12;

  let clock = '2026-12-05T23:59:00.000Z';
  const db = new ServerDatabase(':memory:', {
    nowIso: () => clock,
    autoMigrate: true,
  });

  try {
    const init = db.createInitiatorWithKey({ display_name: 'T4CrossDayAdmin' });
    const repo = db.forInitiator(init.initiator.id);

    const p1 = repo.createProbe({ topic: 'Day D Late Turn' });
    const s1 = db.redeemShortLink(p1.short_link.token);
    assert.equal(s1.ok, true);
    if (!s1.ok) throw new Error('expected s1 redeem ok');

    const p2 = repo.createProbe({ topic: 'Day D+1 Early Turn' });
    const s2 = db.redeemShortLink(p2.short_link.token);
    assert.equal(s2.ok, true);
    if (!s2.ok) throw new Error('expected s2 redeem ok');

    // 1. 23:59:00Z on Day D -> R1 admitted
    const r1 = db.reserveGlobalBudget({
      session_id: s1.response.session_id,
      probe_id: p1.probe.id,
      initiator_id: init.initiator.id,
      cost_cap_usd: COST_CAP,
      token_cap: TOKEN_CAP,
      max_turn_cost_usd: MAX_TURN_COST,
      max_turn_tokens: MAX_TURN_TOKENS,
      ttl_seconds: TTL_SECONDS,
    });
    assert.equal(r1.reserved, true);
    if (!r1.reserved) throw new Error('expected r1 reserved');

    // 2. 00:00:30Z on Day D+1 (R1 still active, expires at 00:04:00Z) -> second reservation attempt
    clock = '2026-12-06T00:00:30.000Z';
    const r2 = db.reserveGlobalBudget({
      session_id: s2.response.session_id,
      probe_id: p2.probe.id,
      initiator_id: init.initiator.id,
      cost_cap_usd: COST_CAP,
      token_cap: TOKEN_CAP,
      max_turn_cost_usd: MAX_TURN_COST,
      max_turn_tokens: MAX_TURN_TOKENS,
      ttl_seconds: TTL_SECONDS,
    });

    // 3. R1 settles on D+1 (and if buggy code also admitted R2, settle R2 on D+1 too so overspend 0.008 / 800 is concrete)
    clock = '2026-12-06T00:00:45.000Z';
    db.recordLlmUsage({
      session_id: s1.response.session_id,
      probe_id: p1.probe.id,
      initiator_id: init.initiator.id,
      turn_number: 1,
      is_crisis_session: false,
      reservation_id: r1.reservation_id,
      usage: {
        model_fast: 'mock/fast',
        model_deep: 'mock/deep',
        llm_call_count: 4,
        prompt_tokens: 280,
        completion_tokens: 120,
        total_tokens: 400,
        latency_ms: 15,
        estimated_cost_usd: 0.004,
        degraded_to_template: false,
      },
    });

    if (r2.reserved) {
      db.recordLlmUsage({
        session_id: s2.response.session_id,
        probe_id: p2.probe.id,
        initiator_id: init.initiator.id,
        turn_number: 1,
        is_crisis_session: false,
        reservation_id: r2.reservation_id,
        usage: {
          model_fast: 'mock/fast',
          model_deep: 'mock/deep',
          llm_call_count: 4,
          prompt_tokens: 280,
          completion_tokens: 120,
          total_tokens: 400,
          latency_ms: 15,
          estimated_cost_usd: 0.004,
          degraded_to_template: false,
        },
      });
    }

    // 4. Assert D+1 ledger strictly respects cap and R2 was rejected with global_daily_cost_cap
    const dPlus1 = db.getGlobalDailyUsage('2026-12-06');
    assert.ok(
      dPlus1.estimated_cost_usd <= COST_CAP + EPS,
      `Cross-day boundary overspent on 2026-12-06: actual=${dPlus1.estimated_cost_usd} > cap=${COST_CAP} (tokens=${dPlus1.total_tokens} vs cap=${TOKEN_CAP})`,
    );
    assert.ok(
      dPlus1.total_tokens <= TOKEN_CAP,
      `Cross-day boundary tokens overspent on 2026-12-06: actual=${dPlus1.total_tokens} > cap=${TOKEN_CAP}`,
    );

    assert.equal(r2.reserved, false, 'D+1 admission must see active D reservation and reject R2');
    if (r2.reserved) throw new Error('expected r2 rejected');
    assert.equal(r2.reason, 'global_daily_cost_cap');

    assert.ok(
      Math.abs(dPlus1.estimated_cost_usd - 0.004) < EPS,
      `Expected D+1 cost 0.004, got ${dPlus1.estimated_cost_usd}`,
    );
    assert.equal(dPlus1.total_tokens, 400);

    const activeRow = db
      .getTestOnlyRawHandle()
      .prepare("SELECT COUNT(*) AS cnt FROM global_budget_reservations WHERE status = 'active'")
      .get() as { cnt: number };
    assert.equal(activeRow.cnt, 0);
  } finally {
    db.close();
  }
});
