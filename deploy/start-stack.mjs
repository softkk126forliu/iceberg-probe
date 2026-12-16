/**
 * Unified VPS Production / Remote-Testing Stack Entrypoint.
 *
 * Mounts `@iceberg/server` API routes in-process onto `@iceberg/web` static server
 * (`createWebStaticServer`) so a single Node.js 22 LTS container serves:
 *  - Mobile-first Respondent & Initiator SPA (`/`, `/s/:token`, `/initiator`, `/observer`)
 *  - Tenant-isolated SQLite API (`/api/*`, `/health`) with strict CSP & clickjacking headers
 *
 * Supports two explicit LLM modes:
 *  - `LLM_MODE=openrouter`: Real dual-model inference via OpenRouter (`OPENROUTER_API_KEY` required)
 *  - `LLM_MODE=mock`: Zero-cost deterministic mock inference for remote UI/E2E flow verification
 */

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OpenRouterProvider, UnknownModelPricingError } from '@iceberg/agent-core';
import {
  InvalidEncryptionConfigError,
  InvalidQuotaConfigError,
  MigrationError,
  SERVER_EXIT_CODES,
  UnsupportedNodeRuntimeError,
  createIcebergServer,
  createRequestHandler,
  createServerMockProvider,
  resolveCliDbPath,
  resolveHistoryEncryptionKey,
} from '../server/dist/src/index.js';
import { createWebStaticServer } from '../web/server.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const webDistDir = resolve(__dirname, '../web/dist');

function resolveLlmProvider() {
  const rawMode = (process.env.LLM_MODE ?? '').trim().toLowerCase();
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  const effectiveMode = rawMode || (apiKey ? 'openrouter' : 'mock');

  if (effectiveMode === 'openrouter') {
    if (!apiKey) {
      console.error(
        '[INVALID CONFIG] LLM_MODE=openrouter requires OPENROUTER_API_KEY to be set. ' +
          'Set OPENROUTER_API_KEY in .env.vps, or set LLM_MODE=mock for zero-cost flow testing.',
      );
      process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
    }
    return {
      mode: 'openrouter',
      provider: new OpenRouterProvider({
        api_key: apiKey,
        base_url: process.env.OPENROUTER_BASE_URL?.trim() || undefined,
        fast_judge_model: process.env.FAST_JUDGE_MODEL?.trim() || undefined,
        deep_guide_model: process.env.DEEP_GUIDE_MODEL?.trim() || undefined,
        strict_pricing: true,
      }),
    };
  }

  if (effectiveMode === 'mock') {
    return {
      mode: 'mock',
      provider: createServerMockProvider(),
    };
  }

  console.error(
    `[INVALID CONFIG] Unsupported LLM_MODE "${rawMode}" (expected "openrouter" or "mock")`,
  );
  process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
}

async function main() {
  const portRaw = process.env.PORT ?? '4173';
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[INVALID CONFIG] Invalid PORT "${portRaw}" (expected integer 1..65535)`);
    process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
  }

  const host = process.env.HOST?.trim() || '0.0.0.0';
  const { dbPath, isDefaultPath } = resolveCliDbPath(
    process.env.ICEBERG_DB_PATH || '/data/iceberg.sqlite',
  );
  const publicBaseUrl = (
    process.env.ICEBERG_PUBLIC_BASE_URL?.trim() || `http://127.0.0.1:${port}`
  ).replace(/\/+$/, '');

  const globalDailyCapRaw = process.env.ICEBERG_GLOBAL_DAILY_COST_CAP_USD?.trim();
  const globalDailyCap = globalDailyCapRaw ? Number(globalDailyCapRaw) : undefined;
  if (globalDailyCap !== undefined && (!Number.isFinite(globalDailyCap) || globalDailyCap <= 0)) {
    console.error(
      `[INVALID CONFIG] Invalid ICEBERG_GLOBAL_DAILY_COST_CAP_USD "${globalDailyCapRaw}"`,
    );
    process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
  }

  const maxTurnCostRaw = process.env.ICEBERG_MAX_TURN_COST_USD?.trim() || '0.15';
  const maxTurnCostUsd = Number(maxTurnCostRaw);
  if (!Number.isFinite(maxTurnCostUsd) || maxTurnCostUsd <= 0) {
    console.error(
      `[INVALID CONFIG] Invalid ICEBERG_MAX_TURN_COST_USD "${maxTurnCostRaw}" (expected finite number > 0)`,
    );
    process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
  }

  const maxTurnTokensRaw = process.env.ICEBERG_MAX_TURN_TOKENS?.trim() || '15000';
  const maxTurnTokens = Number(maxTurnTokensRaw);
  if (!Number.isInteger(maxTurnTokens) || maxTurnTokens <= 0) {
    console.error(
      `[INVALID CONFIG] Invalid ICEBERG_MAX_TURN_TOKENS "${maxTurnTokensRaw}" (expected positive integer)`,
    );
    process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
  }

  try {
    const { mode: llmMode, provider } = resolveLlmProvider();

    resolveHistoryEncryptionKey({
      dbPath,
      secret: process.env.ICEBERG_HISTORY_ENCRYPTION_SECRET,
    });

    if (isDefaultPath && dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }

    const trustProxy = process.env.ICEBERG_TRUST_PROXY?.trim().toLowerCase() === 'true';
    const soloAccessCode = process.env.ICEBERG_SOLO_ACCESS_CODE?.trim() || undefined;

    const iceberg = createIcebergServer({
      dbPath,
      publicBaseUrl,
      provider,
      soloAccessCode,
      trustProxy,
      quotaConfig: {
        ...(globalDailyCap !== undefined ? { global_daily_cost_cap_usd: globalDailyCap } : {}),
        max_turn_cost_usd: maxTurnCostUsd,
        max_turn_tokens: maxTurnTokens,
      },
      historyEncryptionSecret: process.env.ICEBERG_HISTORY_ENCRYPTION_SECRET,
    });

    const apiHandler = createRequestHandler(iceberg.db, {
      publicBaseUrl,
      dialogueService: iceberg.dialogueService,
      approvalService: iceberg.approvalService,
      soloAccessCode,
      trustProxy,
    });

    const webServer = createWebStaticServer({
      distDir: webDistDir,
      apiHandler,
    });

    await new Promise((resolveListen, rejectListen) => {
      webServer.once('error', rejectListen);
      webServer.listen(port, host, () => {
        webServer.off('error', rejectListen);
        resolveListen();
      });
    });

    console.log(
      `[iceberg-stack] listening on http://${host}:${port} (public=${publicBaseUrl}, db=${dbPath}, schema=v${iceberg.db.schemaVersion()}, llm=${llmMode})`,
    );

    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      webServer.close(() => {
        void iceberg.close().then(() => process.exit(SERVER_EXIT_CODES.OK));
      });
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

void main();
