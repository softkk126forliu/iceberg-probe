/**
 * Step 3a Database, Migration, Hashing, Append-Only Audit & Structural Isolation Tests.
 * Covers Acceptance Criteria #2, #8, #10, #11 and Node >= 22.13.0 check (§8.1).
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  MIGRATIONS,
  MigrationError,
  ServerDatabase,
  UnsupportedNodeRuntimeError,
  assertSupportedNodeVersion,
  generateInitiatorApiKey,
  generateShortLinkToken,
  getSchemaVersion,
  rollbackMigrations,
  runMigrations,
  type Migration,
} from '../src/index.js';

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

test('Node runtime check rejects < 22.13.0 with actionable error and accepts >= 22.13.0', () => {
  assert.throws(
    () => assertSupportedNodeVersion('22.12.0'),
    (err: unknown) =>
      err instanceof UnsupportedNodeRuntimeError &&
      err.message.includes('22.13.0') &&
      err.message.includes('node:sqlite'),
  );
  assert.throws(() => assertSupportedNodeVersion('20.18.0'), UnsupportedNodeRuntimeError);
  assert.doesNotThrow(() => assertSupportedNodeVersion('22.13.0'));
  assert.doesNotThrow(() => assertSupportedNodeVersion(process.versions.node));
});

test('Migrations: forward, idempotent repeat (preserves data), clean rollback, and atomic failure rollback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iceberg-srv-mig-'));
  const dbPath = join(dir, 'test.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA foreign_keys = ON;');

  try {
    // 1. Forward migration
    const r1 = runMigrations(raw, MIGRATIONS);
    assert.deepEqual(r1.applied, [1]);
    assert.equal(r1.current_version, 1);
    assert.deepEqual(listUserTables(raw), [
      'audit_logs',
      'iceberg_nodes',
      'initiator_credentials',
      'initiators',
      'probes',
      'sessions',
      'short_links',
    ]);

    // Insert a row to prove idempotent repeat preserves data
    raw
      .prepare(
        `INSERT INTO initiators (id, display_name, role_context, status, created_at, updated_at)
         VALUES ('init_keep', 'Keep Me', 'general', 'active', '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z')`,
      )
      .run();

    // 2. Idempotent repeat
    const r2 = runMigrations(raw, MIGRATIONS);
    assert.deepEqual(r2.applied, []);
    assert.equal(r2.current_version, 1);
    const kept = raw.prepare("SELECT display_name FROM initiators WHERE id = 'init_keep'").get() as
      | { display_name: string }
      | undefined;
    assert.equal(kept?.display_name, 'Keep Me');

    // 3. Failed migration v2 must roll back atomically (zero partial tables left behind!)
    const failingMigrations: Migration[] = [
      ...MIGRATIONS,
      {
        version: 2,
        name: '002_intentional_failure',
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
      (err: unknown) => err instanceof MigrationError && err.version === 2 && err.direction === 'up',
    );
    assert.equal(getSchemaVersion(raw), 1);
    assert.ok(
      !listUserTables(raw).includes('half_baked_table'),
      'Failed migration must not leave partial schema behind',
    );

    // 4. Clean rollback to v0 removes all domain tables & triggers
    const rb = rollbackMigrations(raw, 0, MIGRATIONS);
    assert.deepEqual(rb.rolled_back, [1]);
    assert.equal(rb.current_version, 0);
    assert.deepEqual(listUserTables(raw), []);

    // 5. Re-apply cleanly after rollback
    const r3 = runMigrations(raw, MIGRATIONS);
    assert.deepEqual(r3.applied, [1]);
    assert.equal(r3.current_version, 1);
  } finally {
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Tokens & keys have >= 128-bit CSPRNG entropy and NEVER appear in plaintext anywhere in SQLite', () => {
  const tokens = new Set<string>();
  for (let i = 0; i < 100; i++) {
    const t = generateShortLinkToken();
    // 24 bytes base64url = 32 chars = 192 bits of entropy
    assert.equal(t.length, 32);
    tokens.add(t);
  }
  assert.equal(tokens.size, 100);

  const keyInfo = generateInitiatorApiKey();
  assert.ok(keyInfo.plaintext.startsWith('icb_'));
  assert.equal(keyInfo.plaintext.length, 36); // 4 prefix + 32 base64url (192-bit)

  const db = new ServerDatabase(':memory:');
  try {
    const initA = db.createInitiatorWithKey({ display_name: 'Alice' });
    const repoA = db.forInitiator(initA.initiator.id);
    const created = repoA.createProbe({ topic: 'Q4 规划梳理' });
    const redeemed = db.redeemShortLink(created.short_link.token);
    assert.equal(redeemed.ok, true);
    if (!redeemed.ok) throw new Error('expected redeem ok');

    // Dump every row of every table in SQLite and assert NONE contain plaintext secrets
    const allTables = listUserTables(db.raw);
    const dump = JSON.stringify(
      allTables.map((t) => db.raw.prepare(`SELECT * FROM ${t}`).all()),
    );

    assert.ok(!dump.includes(initA.api_key), 'Plaintext initiator API key must NEVER be stored in SQLite');
    assert.ok(
      !dump.includes(created.short_link.token),
      'Plaintext short link token must NEVER be stored in SQLite',
    );
    assert.ok(
      !dump.includes(redeemed.response.session_token),
      'Plaintext session token must NEVER be stored in SQLite',
    );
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

    assert.throws(
      () => db.raw.prepare("UPDATE audit_logs SET outcome = 'denied' WHERE id = ?").run(id),
      /append-only: UPDATE forbidden/,
    );
    assert.throws(
      () => db.raw.prepare('DELETE FROM audit_logs WHERE id = ?').run(id),
      /append-only: DELETE forbidden/,
    );

    const logs = db.listAuditLogs();
    assert.equal(logs.length, 1);
    assert.equal(logs[0]!.outcome, 'success');
  } finally {
    db.close();
  }
});

test('Tenant isolation at DB layer: composite FK (probe_id, initiator_id) blocks cross-tenant child insertion', () => {
  const db = new ServerDatabase(':memory:');
  try {
    const initA = db.createInitiatorWithKey({ display_name: 'Alice' });
    const initB = db.createInitiatorWithKey({ display_name: 'Bob' });
    const probeA = db.forInitiator(initA.initiator.id).createProbe({ topic: 'Alice Topic' }).probe;

    // Even in raw SQL, inserting a short link for probeA under initB violates composite FK (probe_id, initiator_id)
    assert.throws(() => {
      db.raw
        .prepare(
          `INSERT INTO short_links (id, probe_id, initiator_id, token_hash, status, expires_at, created_at)
           VALUES ('lnk_bad', ?, ?, 'deadbeef', 'active', '2026-12-06T00:00:00Z', '2026-12-05T00:00:00Z')`,
        )
        .run(probeA.id, initB.initiator.id);
    }, /FOREIGN KEY constraint failed/);

    // ScopedInitiatorRepo for B cannot read, list, issue links for, or revoke A's probe
    const repoB = db.forInitiator(initB.initiator.id);
    assert.equal(repoB.listProbes().length, 0);
    assert.equal(repoB.getProbeWithLinks(probeA.id), null);
    assert.equal(repoB.issueShortLink(probeA.id), null);
    assert.equal(repoB.revokeProbe(probeA.id).revoked, false);
  } finally {
    db.close();
  }
});
