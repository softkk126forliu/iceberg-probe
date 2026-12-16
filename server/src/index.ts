/**
 * Iceberg Probe Step 3a Server Entrypoint.
 *
 * Exports `createIcebergServer()` for programmatic usage and deterministic HTTP testing,
 * and starts listening when invoked directly via `node dist/src/index.js`.
 */

import { mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OpenRouterProvider,
  UnknownModelPricingError,
  type CrisisClassifierMode,
  type LLMProvider,
} from '@iceberg/agent-core';
import { SessionApprovalService } from './approval.js';
import { createServerMockProvider } from './mock-provider.js';
import {
  InvalidEncryptionConfigError,
  resolveHistoryEncryptionKey,
} from './crypto.js';
import {
  MigrationError,
  ServerDatabase,
  UnsupportedNodeRuntimeError,
} from './db.js';
import {
  DEFAULT_QUOTA_CONFIG,
  InvalidQuotaConfigError,
  SessionTurnLock,
  assertValidQuotaConfig,
} from './quota.js';
import { createRequestHandler } from './routes.js';
import { SessionDialogueService } from './session.js';
import { SERVER_EXIT_CODES, type QuotaConfig } from './types.js';

export * from './types.js';
export * from './crypto.js';
export * from './db.js';
export * from './quota.js';
export * from './rate-limit.js';
export * from './session.js';
export * from './delivery.js';
export * from './approval.js';
export * from './mock-provider.js';
export * from './routes.js';

export const DEFAULT_RETENTION_SWEEP_INTERVAL_MS = 10 * 60 * 1000;

export interface CreateServerOptions {
  dbPath?: string;
  publicBaseUrl?: string;
  nowIso?: () => string;
  provider?: LLMProvider;
  quotaConfig?: Partial<QuotaConfig>;
  historyEncryptionSecret?: string;
  crisisClassifierMode?: CrisisClassifierMode;
  deliveryRetentionDays?: number;
  /** Periodic retention sweep interval in ms (default 10m; set 0 to disable periodic timer). */
  retentionSweepIntervalMs?: number;
  /** Trust X-Forwarded-For header only when behind a trusted reverse proxy (default false / env ICEBERG_TRUST_PROXY=true). */
  trustProxy?: boolean;
  /** Optional access code required by `POST /api/solo/sessions` when exposed publicly. */
  soloAccessCode?: string;
  /** Disable rate limiting only when explicitly requested in high-volume unit tests. */
  disableRateLimit?: boolean;
}

export interface IcebergServerHandle {
  db: ServerDatabase;
  dialogueService: SessionDialogueService;
  approvalService: SessionApprovalService;
  httpServer: Server;
  runRetentionSweep: (nowOverride?: string) => ReturnType<ServerDatabase['runRetentionSweep']>;
  listen: (port?: number, host?: string) => Promise<{ host: string; port: number; baseUrl: string }>;
  close: () => Promise<void>;
}

export function createIcebergServer(options: CreateServerOptions = {}): IcebergServerHandle {
  const effectiveDbPath = options.dbPath ?? ':memory:';
  // Enforce deployment encryption key contract BEFORE opening persistent SQLite files (#6),
  // and share the single resolved 32-byte key across dialogue + approval services (critical for :memory:).
  const sharedEncryptionKey = resolveHistoryEncryptionKey({
    dbPath: effectiveDbPath,
    secret: options.historyEncryptionSecret,
  });

  // §2.6: Fail-closed quota upper-bound validation BEFORE opening persistent SQLite files.
  const resolvedQuotaConfig: Partial<QuotaConfig> = {
    ...DEFAULT_QUOTA_CONFIG,
    ...options.quotaConfig,
  };
  assertValidQuotaConfig(resolvedQuotaConfig);

  const db = new ServerDatabase(effectiveDbPath, {
    nowIso: options.nowIso,
    autoMigrate: true,
  });

  const sharedTurnLock = new SessionTurnLock();

  const dialogueService = new SessionDialogueService(db, {
    provider: options.provider,
    quotaConfig: resolvedQuotaConfig,
    historyEncryptionKey: sharedEncryptionKey,
    crisisClassifierMode: options.crisisClassifierMode,
    sharedTurnLock,
    nowIso: options.nowIso,
  });

  const approvalService = new SessionApprovalService(db, {
    historyEncryptionKey: sharedEncryptionKey,
    historyRetentionHours: resolvedQuotaConfig.history_retention_hours,
    deliveryRetentionDays: options.deliveryRetentionDays,
    leaseTtlSeconds: resolvedQuotaConfig.lease_ttl_seconds,
    sharedTurnLock,
    nowIso: options.nowIso,
  });

  let dynamicBaseUrl = options.publicBaseUrl ?? 'http://127.0.0.1:8787';
  const trustProxy =
    options.trustProxy ?? process.env.ICEBERG_TRUST_PROXY?.trim().toLowerCase() === 'true';
  const handler = createRequestHandler(db, {
    get publicBaseUrl() {
      return dynamicBaseUrl;
    },
    dialogueService,
    approvalService,
    soloAccessCode: options.soloAccessCode,
    trustProxy,
    disableRateLimit: options.disableRateLimit,
  });

  const httpServer = createServer((req, res) => {
    void handler(req, res);
  });

  const envSweepRaw = process.env.ICEBERG_RETENTION_SWEEP_INTERVAL_MS?.trim();
  const envSweepMs =
    envSweepRaw !== undefined && envSweepRaw !== '' ? Number.parseInt(envSweepRaw, 10) : undefined;
  const sweepIntervalMs =
    options.retentionSweepIntervalMs ??
    (envSweepMs !== undefined && Number.isFinite(envSweepMs) && envSweepMs >= 0
      ? envSweepMs
      : DEFAULT_RETENTION_SWEEP_INTERVAL_MS);

  const executeSweep = (nowOverride?: string) => {
    const summary = db.runRetentionSweep(nowOverride);
    const totalPurged =
      summary.purged_histories +
      summary.purged_deliveries +
      summary.purged_sessions +
      summary.purged_probes;
    if (totalPurged > 0) {
      console.log(
        `[iceberg-retention] swept histories=${summary.purged_histories} deliveries=${summary.purged_deliveries} sessions=${summary.purged_sessions} probes=${summary.purged_probes}`,
      );
    }
    return summary;
  };

  // Run an initial retention sweep immediately on startup so expired data is cleaned promptly.
  executeSweep();

  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  if (sweepIntervalMs > 0) {
    sweepTimer = setInterval(() => {
      try {
        executeSweep();
      } catch (err) {
        console.error(
          `[iceberg-retention] periodic sweep failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }, sweepIntervalMs);
    sweepTimer.unref();
  }

  const stopSweepTimer = () => {
    if (sweepTimer !== null) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  };

  return {
    db,
    dialogueService,
    approvalService,
    httpServer,
    runRetentionSweep: executeSweep,
    listen(port = 8787, host = '127.0.0.1') {
      return new Promise((resolveListen, rejectListen) => {
        httpServer.once('error', rejectListen);
        httpServer.listen(port, host, () => {
          httpServer.off('error', rejectListen);
          const addr = httpServer.address() as AddressInfo;
          const baseUrl = `http://${host}:${addr.port}`;
          if (!options.publicBaseUrl) {
            dynamicBaseUrl = baseUrl;
          }
          resolveListen({ host, port: addr.port, baseUrl });
        });
      });
    },
    close() {
      stopSweepTimer();
      return new Promise((resolveClose, rejectClose) => {
        if (!httpServer.listening) {
          db.close();
          resolveClose();
          return;
        }
        httpServer.close((err) => {
          db.close();
          if (err) rejectClose(err);
          else resolveClose();
        });
      });
    },
  };
}

export const DEFAULT_PERSISTENT_DB_PATH = './data/iceberg.sqlite';

export function resolveCliDbPath(
  envValue: string | undefined = process.env.ICEBERG_DB_PATH,
  cwd: string = process.cwd(),
): { dbPath: string; isDefaultPath: boolean } {
  const trimmed = envValue?.trim();
  if (!trimmed) {
    return { dbPath: resolve(cwd, DEFAULT_PERSISTENT_DB_PATH), isDefaultPath: true };
  }
  if (trimmed === ':memory:') {
    return { dbPath: ':memory:', isDefaultPath: false };
  }
  return { dbPath: resolve(cwd, trimmed), isDefaultPath: false };
}

async function main(): Promise<void> {
  const portRaw = process.env.PORT ?? '8787';
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`[INVALID CONFIG] Invalid PORT "${portRaw}" (expected integer 0..65535)`);
    process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
  }
  const host = process.env.HOST?.trim() || '127.0.0.1';
  const { dbPath, isDefaultPath } = resolveCliDbPath(process.env.ICEBERG_DB_PATH);
  const publicBaseUrl = process.env.ICEBERG_PUBLIC_BASE_URL?.trim();
  const rawLlmMode = process.env.LLM_MODE?.trim().toLowerCase() ?? '';
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  let provider: LLMProvider | undefined;
  let llmModeLabel = 'unconfigured';

  const globalDailyCapRaw = process.env.ICEBERG_GLOBAL_DAILY_COST_CAP_USD?.trim();
  const globalDailyCap = globalDailyCapRaw ? Number(globalDailyCapRaw) : undefined;
  if (globalDailyCap !== undefined && (!Number.isFinite(globalDailyCap) || globalDailyCap <= 0)) {
    console.error(`[INVALID CONFIG] Invalid ICEBERG_GLOBAL_DAILY_COST_CAP_USD "${globalDailyCapRaw}"`);
    process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
  }

  try {
    if (rawLlmMode === 'mock') {
      provider = createServerMockProvider();
      llmModeLabel = 'mock';
    } else if (rawLlmMode === 'openrouter' || (rawLlmMode === '' && apiKey)) {
      if (!apiKey) {
        console.error(
          '[INVALID CONFIG] LLM_MODE=openrouter requires OPENROUTER_API_KEY to be set',
        );
        process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
      }
      provider = new OpenRouterProvider({
        api_key: apiKey,
        strict_pricing: true,
      });
      llmModeLabel = 'openrouter';
    } else if (rawLlmMode !== '') {
      console.error(
        `[INVALID CONFIG] Unsupported LLM_MODE "${rawLlmMode}" (expected "mock" or "openrouter")`,
      );
      process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
    }

    // Validate history encryption secret BEFORE creating directories or opening persistent SQLite (#6).
    resolveHistoryEncryptionKey({
      dbPath,
      secret: process.env.ICEBERG_HISTORY_ENCRYPTION_SECRET,
    });

    const maxTurnCostRaw = process.env.ICEBERG_MAX_TURN_COST_USD?.trim();
    if (!maxTurnCostRaw) {
      console.error(
        '[INVALID CONFIG] Missing required environment variable ICEBERG_MAX_TURN_COST_USD',
      );
      process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
    }
    const maxTurnCostUsd = Number(maxTurnCostRaw);
    if (!Number.isFinite(maxTurnCostUsd) || maxTurnCostUsd <= 0) {
      console.error(
        `[INVALID CONFIG] Invalid ICEBERG_MAX_TURN_COST_USD "${maxTurnCostRaw}" (expected finite number > 0)`,
      );
      process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
    }

    const maxTurnTokensRaw = process.env.ICEBERG_MAX_TURN_TOKENS?.trim();
    if (!maxTurnTokensRaw) {
      console.error(
        '[INVALID CONFIG] Missing required environment variable ICEBERG_MAX_TURN_TOKENS',
      );
      process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
    }
    const maxTurnTokens = Number(maxTurnTokensRaw);
    if (!Number.isInteger(maxTurnTokens) || maxTurnTokens <= 0) {
      console.error(
        `[INVALID CONFIG] Invalid ICEBERG_MAX_TURN_TOKENS "${maxTurnTokensRaw}" (expected positive integer)`,
      );
      process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
    }

    // Auto-create parent directory for the default persistent path (`./data/iceberg.sqlite`).
    // Explicit invalid paths (e.g. `/nonexistent-dir/db.sqlite`) are NOT auto-mkdir'd so
    // filesystem/permission errors surface cleanly as RUNTIME_ERROR (exit code 1).
    if (isDefaultPath) {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    const soloAccessCode = process.env.ICEBERG_SOLO_ACCESS_CODE?.trim() || undefined;
    const server = createIcebergServer({
      dbPath,
      publicBaseUrl,
      provider,
      soloAccessCode,
      quotaConfig: {
        ...(globalDailyCap !== undefined ? { global_daily_cost_cap_usd: globalDailyCap } : {}),
        max_turn_cost_usd: maxTurnCostUsd,
        max_turn_tokens: maxTurnTokens,
      },
      historyEncryptionSecret: process.env.ICEBERG_HISTORY_ENCRYPTION_SECRET,
    });
    const bound = await server.listen(port, host);
    console.log(
      `[iceberg-server] Step 3b listening on ${bound.baseUrl} (db=${dbPath}, schema=v${server.db.schemaVersion()}, llm=${llmModeLabel})`,
    );

    const shutdown = () => {
      void server.close().then(() => process.exit(SERVER_EXIT_CODES.OK));
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (err) {
    if (
      err instanceof InvalidEncryptionConfigError ||
      err instanceof InvalidQuotaConfigError ||
      err instanceof UnknownModelPricingError
    ) {
      console.error(`[INVALID CONFIG] ${err.message}`);
      process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
    }
    if (err instanceof UnsupportedNodeRuntimeError) {
      console.error(`[UNSUPPORTED NODE] ${err.message}`);
      process.exit(SERVER_EXIT_CODES.UNSUPPORTED_NODE_VERSION);
    }
    if (err instanceof MigrationError) {
      console.error(`[MIGRATION FAILED] ${err.message}`);
      process.exit(SERVER_EXIT_CODES.MIGRATION_FAILED);
    }
    console.error(`[RUNTIME ERROR] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(SERVER_EXIT_CODES.RUNTIME_ERROR);
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  void main();
}
