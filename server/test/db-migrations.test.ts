/**
 * Step 3a Database, Migration (v1 + v2), Ternary Tenant FKs, Retention CHECK,
 * Node Version Gate & Error Classification Tests.
 * Covers Acceptance Criteria #2, #8, #10, #11 plus PR #5 Review Fixes A-1..C-2.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DomainStateError,
  MIGRATIONS,
  MigrationError,
  SERVER_EXIT_CODES,
  ServerDatabase,
  UnsupportedNodeRuntimeError,
  assertSupportedNodeVersion,
  generateInitiatorApiKey,
  generateShortLinkToken,
  getSchemaVersion,
  openSqliteDatabase,
  resolveCliDbPath,
  rollbackMigrations,
  runMigrations,
  type Migration,
} from '../src/index.js';

const SERVER_ENTRY_JS = resolve(
  fileURLToPath(new URL('../src/index.js', import.meta.url)),
);

function listUserTables(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations'
        ORDER BY name ASC`,
    )
    .all() as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

test('C-1: Node runtime version gate enforces exact >=22.13.0 <23.0.0 contract (lower AND upper bound)', () => {
  assert.throws(
    () => assertSupportedNodeVersion('22.12.0'),
    (err: unknown) =>
      err instanceof UnsupportedNodeRuntimeError &&
      err.message.includes('>=22.13.0 <23.0.0'),
  );
  assert.throws(() => assertSupportedNodeVersion('20.18.0'), UnsupportedNodeRuntimeError);
  assert.throws(() => assertSupportedNodeVersion('23.0.0'), UnsupportedNodeRuntimeError);
  assert.throws(() => assertSupportedNodeVersion('23.4.0'), UnsupportedNodeRuntimeError);
  assert.throws(() => assertSupportedNodeVersion('24.0.0'), UnsupportedNodeRuntimeError);
  assert.doesNotThrow(() => assertSupportedNodeVersion('22.13.0'));
  assert.doesNotThrow(() => assertSupportedNodeVersion(process.versions.node));
});

test('C-2: openSqliteDatabase separates node:sqlite load errors from filesystem/DB open errors (exit code 1, not 2)', () => {
  const badPath = '/nonexistent-dir-iceberg-9999/db.sqlite';
  assert.throws(
    () => openSqliteDatabase(badPath),
    (err: unknown) => !(err instanceof UnsupportedNodeRuntimeError),
    'Filesystem/open failure must NOT be disguised as UnsupportedNodeRuntimeError',
  );

  let exitCode = 0;
  let stderr = '';
  try {
    execFileSync(process.execPath, [SERVER_ENTRY_JS], {
      env: {
        ...process.env,
        ICEBERG_DB_PATH: badPath,
        ICEBERG_HISTORY_ENCRYPTION_SECRET: 'test-valid-32-char-secret-for-c2-error-check-0001',
        ICEBERG_MAX_TURN_COST_USD: '0.05',
        ICEBERG_MAX_TURN_TOKENS: '4000',
        PORT: '0',
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const e = err as { status?: number; stderr?: string };
    exitCode = e.status ?? -1;
    stderr = e.stderr ?? '';
  }
  assert.equal(exitCode, SERVER_EXIT_CODES.RUNTIME_ERROR);
  assert.match(stderr, /\[RUNTIME ERROR\]/);
  assert.doesNotMatch(stderr, /\[UNSUPPORTED NODE\]/);
});

test('Migrations v1, v2, v3 & v4: forward, idempotent repeat, dirty v1 rejection, v4->v1->v0 rollback, and atomic failure rollback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iceberg-srv-mig-'));
  const dbPath = join(dir, 'test.sqlite');
  const raw = openSqliteDatabase(dbPath);
  raw.exec('PRAGMA foreign_keys = ON;');

  try {
    // 1. Forward migrations (v1 + v2 + v3 + v4)
    const r1 = runMigrations(raw, MIGRATIONS);
    assert.deepEqual(r1.applied, [1, 2, 3, 4]);
    assert.equal(r1.current_version, 4);
    assert.deepEqual(listUserTables(raw), [
      'approved_brief_deliveries',
      'audit_logs',
      'global_budget_reservations',
      'iceberg_nodes',
      'initiator_credentials',
      'initiators',
      'llm_usage_logs',
      'node_edit_revisions',
      'probes',
      'session_runtime_states',
      'session_turn_leases',
      'sessions',
      'short_links',
    ]);

    // Insert valid data to prove idempotent repeat and v4->v1 rollback preserve data
    raw
      .prepare(
        `INSERT INTO initiators (id, display_name, role_context, status, created_at, updated_at)
         VALUES ('init_keep', 'Keep Me', 'general', 'active', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')`,
      )
      .run();

    // 2. Idempotent repeat
    const r2 = runMigrations(raw, MIGRATIONS);
    assert.deepEqual(r2.applied, []);
    assert.equal(r2.current_version, 4);
    const kept = raw.prepare("SELECT display_name FROM initiators WHERE id = 'init_keep'").get() as
      | { display_name: string }
      | undefined;
    assert.equal(kept?.display_name, 'Keep Me');

    // 3. Failed migration v5 rolls back atomically (zero partial tables left behind)
    const failingMigrations: Migration[] = [
      ...MIGRATIONS,
      {
        version: 5,
        name: '005_intentional_failure',
        up(db) {
          db.exec('CREATE TABLE half_baked_table (id TEXT PRIMARY KEY);');
          db.exec('INSERT INTO non_existent_table VALUES (1);');
        },
        down(db) {
          db.exec('DROP TABLE IF EXISTS half_baked_table;');
        },
      },
    ];
    assert.throws(
      () => runMigrations(raw, failingMigrations),
      (err: unknown) => err instanceof MigrationError && err.version === 5 && err.direction === 'up',
    );
    assert.equal(getSchemaVersion(raw), 4);
    assert.ok(!listUserTables(raw).includes('half_baked_table'));

    // 4. Clean rollback v4 -> v1 preserves data, then dirty v1 row blocks v1 -> v2 upgrade!
    const rb1 = rollbackMigrations(raw, 1, MIGRATIONS);
    assert.deepEqual(rb1.rolled_back, [4, 3, 2]);
    assert.equal(rb1.current_version, 1);

    // Insert a legacy v1 row violating B-1 (purge_after < expires_at)
    raw
      .prepare(
        `INSERT INTO probes (
          id, initiator_id, topic, opening_prompt, flow_mode, workplace_delegated,
          status, max_turns, max_tokens, expires_at, purge_after, created_at, updated_at
        ) VALUES (
          'prb_dirty', 'init_keep', 'Dirty Legacy', '', 'delegated', 0,
          'active', 8, 20000, '2026-12-12T00:00:00.000Z', '2026-12-06T00:00:00.000Z',
          '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
        )`,
      )
      .run();

    // Upgrading dirty v1 -> v2 MUST fail and roll back cleanly without dropping or mutating legacy rows
    assert.throws(
      () => runMigrations(raw, MIGRATIONS),
      (err: unknown) => err instanceof MigrationError && err.version === 2 && err.direction === 'up',
    );
    assert.equal(getSchemaVersion(raw), 1);
    const stillThere = raw.prepare("SELECT id FROM probes WHERE id = 'prb_dirty'").get() as
      | { id: string }
      | undefined;
    assert.equal(stillThere?.id, 'prb_dirty');

    // Clean rollback v1 -> v0 removes all domain tables & triggers
    const rb0 = rollbackMigrations(raw, 0, MIGRATIONS);
    assert.deepEqual(rb0.rolled_back, [1]);
    assert.equal(rb0.current_version, 0);
    assert.deepEqual(listUserTables(raw), []);

    // Re-apply cleanly from v0 -> v4
    const r3 = runMigrations(raw, MIGRATIONS);
    assert.deepEqual(r3.applied, [1, 2, 3, 4]);
    assert.equal(r3.current_version, 4);
  } finally {
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Tokens & keys have >= 128-bit CSPRNG entropy and NEVER appear in plaintext anywhere in SQLite', () => {
  const tokens = new Set<string>();
  for (let i = 0; i < 100; i++) {
    const t = generateShortLinkToken();
    assert.equal(t.length, 32); // 192 bits base64url
    tokens.add(t);
  }
  assert.equal(tokens.size, 100);

  const keyInfo = generateInitiatorApiKey();
  assert.ok(keyInfo.plaintext.startsWith('icb_'));
  assert.equal(keyInfo.plaintext.length, 36);

  const db = new ServerDatabase(':memory:');
  try {
    // A-3: verify raw handle is NOT exposed as a public property
    assert.equal('raw' in db, false, 'ServerDatabase must not expose public raw property');

    const initA = db.createInitiatorWithKey({ display_name: 'Alice' });
    const repoA = db.forInitiator(initA.initiator.id);
    const created = repoA.createProbe({ topic: 'Q4 规划梳理' });
    const redeemed = db.redeemShortLink(created.short_link.token);
    assert.equal(redeemed.ok, true);
    if (!redeemed.ok) throw new Error('expected redeem ok');

    const rawHandle = db.getTestOnlyRawHandle();
    const allTables = listUserTables(rawHandle);
    const dump = JSON.stringify(
      allTables.map((t) => rawHandle.prepare(`SELECT * FROM ${t}`).all()),
    );

    assert.ok(!dump.includes(initA.api_key));
    assert.ok(!dump.includes(created.short_link.token));
    assert.ok(!dump.includes(redeemed.response.session_token));
  } finally {
    db.close();
  }
});

test('Audit logs are strictly append-only (UPDATE and DELETE blocked by SQLite triggers)', () => {
  const db = new ServerDatabase(':memory:');
  try {
    const id = db.appendAuditLog({
      event_type: 'probe_created',
      outcome: 'success',
      initiator_id: 'init_test',
      probe_id: 'prb_test',
      source_ip: '127.0.0.1',
    });

    const rawHandle = db.getTestOnlyRawHandle();
    assert.throws(
      () => rawHandle.prepare("UPDATE audit_logs SET outcome = 'denied' WHERE id = ?").run(id),
      /append-only: UPDATE forbidden/,
    );
    assert.throws(
      () => rawHandle.prepare('DELETE FROM audit_logs WHERE id = ?').run(id),
      /append-only: DELETE forbidden/,
    );

    const logs = db.listAuditLogs();
    assert.equal(logs.length, 1);
    assert.equal(logs[0]!.outcome, 'success');
  } finally {
    db.close();
  }
});

test('A-1 & A-2: DB ternary composite FKs block cross-tenant AND same-tenant cross-probe sessions & iceberg_nodes (with CASCADE preserved)', () => {
  const db = new ServerDatabase(':memory:', {
    nowIso: () => '2026-12-05T00:00:00.000Z',
  });
  try {
    const initA = db.createInitiatorWithKey({ display_name: 'Alice' });
    const initB = db.createInitiatorWithKey({ display_name: 'Bob' });
    const repoA = db.forInitiator(initA.initiator.id);
    const repoB = db.forInitiator(initB.initiator.id);

    const createdA1 = repoA.createProbe({ topic: 'Alice Probe 1' });
    const createdA2 = repoA.createProbe({ topic: 'Alice Probe 2' });
    const createdB1 = repoB.createProbe({ topic: 'Bob Probe 1' });

    const redeemedA1 = db.redeemShortLink(createdA1.short_link.token);
    assert.equal(redeemedA1.ok, true);
    if (!redeemedA1.ok) throw new Error('expected redeem ok');
    const sessionA1Id = redeemedA1.response.session_id;

    const rawHandle = db.getTestOnlyRawHandle();

    // A-1 (1): Cross-tenant session — Bob's probe + Alice's short_link_id -> MUST fail FK!
    assert.throws(() => {
      rawHandle
        .prepare(
          `INSERT INTO sessions (
            id, probe_id, initiator_id, short_link_id, session_token_hash,
            expires_at, purge_after, created_at, updated_at
          ) VALUES (
            'ses_bad_xtenant', ?, ?, ?, 'hash_xtenant',
            '2026-12-05T23:00:00.000Z', '2027-01-04T00:00:00.000Z',
            '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
          )`,
        )
        .run(createdB1.probe.id, initB.initiator.id, createdA1.short_link.id);
    }, /FOREIGN KEY constraint failed/);

    // A-1 (2): Same-tenant cross-probe session — Alice's probe A1 + Alice's probe A2's short_link_id -> MUST fail ternary FK!
    assert.throws(() => {
      rawHandle
        .prepare(
          `INSERT INTO sessions (
            id, probe_id, initiator_id, short_link_id, session_token_hash,
            expires_at, purge_after, created_at, updated_at
          ) VALUES (
            'ses_bad_xprobe', ?, ?, ?, 'hash_xprobe',
            '2026-12-05T23:00:00.000Z', '2027-01-04T00:00:00.000Z',
            '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
          )`,
        )
        .run(createdA1.probe.id, initA.initiator.id, createdA2.short_link.id);
    }, /FOREIGN KEY constraint failed/);

    // A-2 (1): Cross-tenant iceberg_node — Alice's session + Bob's (probe_id, initiator_id) -> MUST fail ternary FK!
    assert.throws(() => {
      rawHandle
        .prepare(
          `INSERT INTO iceberg_nodes (
            id, session_id, probe_id, initiator_id, node_key, node_type, label, created_at, updated_at
          ) VALUES (
            'nod_bad_xtenant', ?, ?, ?, 'core_1', 'core_B', 'Cross tenant node',
            '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
          )`,
        )
        .run(sessionA1Id, createdB1.probe.id, initB.initiator.id);
    }, /FOREIGN KEY constraint failed/);

    // A-2 (2): Same-tenant cross-probe iceberg_node — Alice's session A1 + Alice's probe A2 -> MUST fail ternary FK!
    assert.throws(() => {
      rawHandle
        .prepare(
          `INSERT INTO iceberg_nodes (
            id, session_id, probe_id, initiator_id, node_key, node_type, label, created_at, updated_at
          ) VALUES (
            'nod_bad_xprobe', ?, ?, ?, 'core_1', 'core_B', 'Cross probe node',
            '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
          )`,
        )
        .run(sessionA1Id, createdA2.probe.id, initA.initiator.id);
    }, /FOREIGN KEY constraint failed/);

    // Valid iceberg_node succeeds AND ON DELETE CASCADE deletes it when parent session is deleted
    rawHandle
      .prepare(
        `INSERT INTO iceberg_nodes (
          id, session_id, probe_id, initiator_id, node_key, node_type, label, created_at, updated_at
        ) VALUES (
          'nod_ok_1', ?, ?, ?, 'core_1', 'core_B', 'Valid Node',
          '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
        )`,
      )
      .run(sessionA1Id, createdA1.probe.id, initA.initiator.id);

    rawHandle.prepare('DELETE FROM sessions WHERE id = ?').run(sessionA1Id);
    const remainingNodes = rawHandle
      .prepare("SELECT id FROM iceberg_nodes WHERE id = 'nod_ok_1'")
      .all();
    assert.equal(remainingNodes.length, 0, 'ON DELETE CASCADE on ternary FK must delete child nodes');
  } finally {
    db.close();
  }
});

test('B-1: purge_after > expires_at enforced in ScopedInitiatorRepo AND SQLite CHECK constraint', () => {
  const db = new ServerDatabase(':memory:', {
    nowIso: () => '2026-12-05T00:00:00.000Z',
  });
  try {
    const initA = db.createInitiatorWithKey({ display_name: 'Alice' });
    const repoA = db.forInitiator(initA.initiator.id);

    // Repo layer rejects inverted window (168h > 1 day) and equal window (24h == 1 day)
    assert.throws(
      () => repoA.createProbe({ topic: 'Inverted', expires_in_hours: 168, retention_days: 1 }),
      (err: unknown) => err instanceof DomainStateError && err.code === 'invalid_retention_window',
    );
    assert.throws(
      () => repoA.createProbe({ topic: 'Equal', expires_in_hours: 24, retention_days: 1 }),
      (err: unknown) => err instanceof DomainStateError && err.code === 'invalid_retention_window',
    );

    // DB layer CHECK constraint rejects raw SQL insert with purge_after <= expires_at
    const rawHandle = db.getTestOnlyRawHandle();
    assert.throws(() => {
      rawHandle
        .prepare(
          `INSERT INTO probes (
            id, initiator_id, topic, opening_prompt, flow_mode, workplace_delegated,
            status, max_turns, max_tokens, expires_at, purge_after, created_at, updated_at
          ) VALUES (
            'prb_bad_check', ?, 'Raw Bad Retention', '', 'delegated', 0,
            'active', 8, 20000, '2026-12-12T00:00:00.000Z', '2026-12-06T00:00:00.000Z',
            '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
          )`,
        )
        .run(initA.initiator.id);
    }, /CHECK constraint failed/);
  } finally {
    db.close();
  }
});

test('B-3: CLI defaults to persistent SQLite file (./data/iceberg.sqlite) and persists state across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iceberg-srv-persist-'));
  try {
    const resolvedDefault = resolveCliDbPath(undefined, dir);
    assert.equal(resolvedDefault.isDefaultPath, true);
    assert.equal(resolvedDefault.dbPath, join(dir, 'data', 'iceberg.sqlite'));
    assert.notEqual(resolvedDefault.dbPath, ':memory:');

    const dbPath = join(dir, 'persisted.sqlite');
    const db1 = new ServerDatabase(dbPath);
    const init = db1.createInitiatorWithKey({ display_name: 'Persistent Alice' });
    const created = db1.forInitiator(init.initiator.id).createProbe({ topic: 'Survives Restart' });
    db1.appendAuditLog({
      event_type: 'probe_created',
      outcome: 'success',
      initiator_id: init.initiator.id,
      probe_id: created.probe.id,
    });
    db1.close();

    // Re-open from disk (simulated server restart)
    const db2 = new ServerDatabase(dbPath);
    try {
      const probes = db2.forInitiator(init.initiator.id).listProbes();
      assert.equal(probes.length, 1);
      assert.equal(probes[0]!.topic, 'Survives Restart');
      const auth = db2.authenticateInitiatorBearer(`Bearer ${init.api_key}`);
      assert.equal(auth.ok, true);
      assert.equal(db2.listAuditLogs().length, 1);
    } finally {
      db2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
