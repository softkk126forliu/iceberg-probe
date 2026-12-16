import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ServerDatabase,
  SessionDialogueService,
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

test('PR-E H1: trusted proxy isolates rate-limit buckets per X-Iceberg-Client-IP and blocks spoofed X-Forwarded-For', async () => {
  const db = new ServerDatabase(':memory:');
  const handler = createRequestHandler(db, {
    dialogueService: new SessionDialogueService(db, {
      quotaConfig: { max_turn_cost_usd: 0.15, max_turn_tokens: 15_000 },
    }),
    trustProxy: true,
    rateLimit: {
      shortLinkRedeem: { windowMs: 60_000, maxCount: 2 },
    },
  });
  const srv = await startRawHandler(handler);

  try {
    // Client A sends 3 requests while spoofing different X-Forwarded-For values
    const a1 = await fetch(`${srv.baseUrl}/api/short-links/bad-a1/redeem`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Iceberg-Client-IP': '198.51.100.1',
        'X-Forwarded-For': '203.0.113.1',
      },
      body: '{}',
    });
    const a2 = await fetch(`${srv.baseUrl}/api/short-links/bad-a2/redeem`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Iceberg-Client-IP': '198.51.100.1',
        'X-Forwarded-For': '203.0.113.2',
      },
      body: '{}',
    });
    const a3 = await fetch(`${srv.baseUrl}/api/short-links/bad-a3/redeem`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Iceberg-Client-IP': '198.51.100.1',
        'X-Forwarded-For': '203.0.113.3',
      },
      body: '{}',
    });

    assert.equal(a1.status, 404);
    assert.equal(a2.status, 404);
    assert.equal(a3.status, 429, 'Client A must be rate-limited despite spoofing X-Forwarded-For');

    // Client B behind the same Caddy proxy must still have its own independent bucket
    const b1 = await fetch(`${srv.baseUrl}/api/short-links/bad-b1/redeem`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Iceberg-Client-IP': '198.51.100.2',
      },
      body: '{}',
    });
    const b2 = await fetch(`${srv.baseUrl}/api/short-links/bad-b2/redeem`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Iceberg-Client-IP': '198.51.100.2',
      },
      body: '{}',
    });
    assert.equal(b1.status, 404, 'Client B must NOT share Client A rate-limit bucket');
    assert.equal(b2.status, 404, 'Client B must have its own full quota');

    const auditIps = (
      db
        .getTestOnlyRawHandle()
        .prepare('SELECT source_ip FROM audit_logs')
        .all() as Array<{ source_ip: string }>
    ).map((r) => r.source_ip);

    assert.deepEqual(auditIps, [
      '198.51.100.1',
      '198.51.100.1',
      '198.51.100.2',
      '198.51.100.2',
    ]);
  } finally {
    await srv.close();
    db.close();
  }
});

test('PR-E H2: persistent WAL SQLite enables secure_delete and wipes plaintext canary bytes on retention sweep', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iceberg-secure-delete-'));
  const dbPath = join(dir, 'secure-test.sqlite');
  const canary = 'CANARY_PLAINTEXT_SENSITIVE_PROBE_9988776655';

  const db = new ServerDatabase(dbPath, {
    nowIso: () => '2026-12-01T00:00:00.000Z',
  });

  try {
    const secureDeleteRow = db
      .getTestOnlyRawHandle()
      .prepare('PRAGMA secure_delete')
      .get() as { secure_delete: number };
    assert.equal(secureDeleteRow.secure_delete, 1, 'PRAGMA secure_delete must be ON');

    const init = db.createInitiatorWithKey({ display_name: 'Secure Delete Owner' });
    const created = db.forInitiator(init.initiator.id).createProbe({
      topic: canary,
      expires_in_hours: 12,
      retention_days: 2,
    });
    const redeemed = db.redeemShortLink(created.short_link.token);
    assert.equal(redeemed.ok, true);

    const readCombinedDiskBytes = (): Buffer => {
      const parts: Buffer[] = [];
      for (const path of [dbPath, `${dbPath}-wal`]) {
        if (existsSync(path)) {
          parts.push(readFileSync(path));
        }
      }
      return Buffer.concat(parts);
    };

    assert.equal(
      readCombinedDiskBytes().includes(Buffer.from(canary, 'utf8')),
      true,
      'Sanity check: canary must exist on disk before purge',
    );

    const sweep = db.runRetentionSweep('2026-12-10T00:00:00.000Z');
    assert.equal(sweep.purged_sessions, 1);
    assert.equal(sweep.purged_probes, 1);

    assert.equal(
      readCombinedDiskBytes().includes(Buffer.from(canary, 'utf8')),
      false,
      'Canary plaintext bytes must be zeroed from both SQLite main file and WAL after sweep',
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
