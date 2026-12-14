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
import { OpenRouterProvider } from '@iceberg/agent-core';
import {
  InvalidEncryptionConfigError,
  InvalidQuotaConfigError,
  MigrationError,
  SERVER_EXIT_CODES,
  UnsupportedNodeRuntimeError,
  createIcebergServer,
  createRequestHandler,
  resolveCliDbPath,
  resolveHistoryEncryptionKey,
} from '../server/dist/src/index.js';
import { createWebStaticServer } from '../web/server.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const webDistDir = resolve(__dirname, '../web/dist');

/**
 * Zero-network deterministic mock provider for `LLM_MODE=mock` remote smoke testing.
 * Track-1 regex crisis circuit-breaker in `@iceberg/agent-core` still executes normally.
 */
function createRemoteDemoMockProvider() {
  return {
    name: 'vps-deterministic-mock',
    async complete(req) {
      const combinedPrompt = req.messages.map((m) => m.content).join('\n');

      if (req.operation === 'crisis_classifier') {
        return {
          content: JSON.stringify({ crisis: false, severity: 'none', signals: [] }),
          model: 'mock/fast-judge',
          usage: {
            prompt_tokens: 32,
            completion_tokens: 12,
            total_tokens: 44,
            latency_ms: 2,
            estimated_cost_usd: 0,
          },
        };
      }

      if (req.operation === 'contradiction_check') {
        return {
          content: JSON.stringify({ contradiction: null }),
          model: 'mock/fast-judge',
          usage: {
            prompt_tokens: 40,
            completion_tokens: 10,
            total_tokens: 50,
            latency_ms: 2,
            estimated_cost_usd: 0,
          },
        };
      }

      if (req.operation === 'sensor') {
        const hasPhoneSample = /1[3-9]\d{9}/.test(combinedPrompt);
        const candidates = hasPhoneSample
          ? [
              {
                kind: 'core_B',
                label: '希望对齐跨团队交接边界（测试手机号 13812345678 将在核准页触发脱敏拦截）',
                user_quote: '交接边界',
                confidence: 88,
              },
              {
                kind: 'defense_shell',
                label: '倾向先讨论排期细节来缓冲职责边界不清的压力',
                user_quote: '排期细节',
                confidence: 75,
              },
            ]
          : [
              {
                kind: 'surface_A',
                label: '希望在会前理清当前事项的优先级排序',
                user_quote: '优先级排序',
                confidence: 84,
              },
              {
                kind: 'defense_shell',
                label: '习惯用执行层面的忙碌掩盖对目标边界模糊的顾虑',
                user_quote: '目标边界',
                confidence: 74,
              },
              {
                kind: 'assumption',
                label: '默认主动提出资源约束会被视为推进意愿不足',
                user_quote: '资源约束',
                confidence: 78,
              },
              {
                kind: 'core_B',
                label: '希望明确本阶段核心目标边界与资源取舍标准',
                user_quote: '核心目标边界',
                confidence: 89,
              },
            ];

        return {
          content: JSON.stringify({
            defense_stance: { primary: 'open', confidence: 0.85, evidence_span: '目标边界' },
            fast_thinking_trap: { detected: false, type: 'none' },
            safety_readiness: 0.84,
            llm_depth_hint: 5,
            meta_event: 'normal',
            extracted_candidates: candidates,
            user_exact_words: ['目标边界', '优先级'],
          }),
          model: 'mock/fast-judge',
          usage: {
            prompt_tokens: 64,
            completion_tokens: 36,
            total_tokens: 100,
            latency_ms: 3,
            estimated_cost_usd: 0,
          },
        };
      }

      if (req.operation === 'worker') {
        return {
          content: JSON.stringify({
            reflection:
              '【Mock 演示模式】听起来你真正希望在会前确认的并不是减少投入，而是先把最核心的目标边界和取舍标准对齐。',
            question: '如果这次沟通只能敲定一条最关键的边界共识，你最希望对方明确什么？',
            candidate_chips: [
              '希望明确本阶段唯一最高优先级目标',
              '希望确认新增需求时的排期置换规则',
            ],
            node_updates: [
              {
                action: 'add',
                type: 'core_B',
                label: '希望明确本阶段核心目标边界与资源取舍标准',
                user_quote: '核心目标边界',
                confidence: 90,
              },
            ],
          }),
          model: 'mock/deep-guide',
          usage: {
            prompt_tokens: 80,
            completion_tokens: 48,
            total_tokens: 128,
            latency_ms: 4,
            estimated_cost_usd: 0,
          },
        };
      }

      return {
        content: JSON.stringify({ passed: true, issues: [] }),
        model: 'mock/fast-judge',
        usage: {
          prompt_tokens: 30,
          completion_tokens: 10,
          total_tokens: 40,
          latency_ms: 2,
          estimated_cost_usd: 0,
        },
      };
    },
  };
}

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
      }),
    };
  }

  if (effectiveMode === 'mock') {
    return {
      mode: 'mock',
      provider: createRemoteDemoMockProvider(),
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

  const { mode: llmMode, provider } = resolveLlmProvider();

  try {
    resolveHistoryEncryptionKey({
      dbPath,
      secret: process.env.ICEBERG_HISTORY_ENCRYPTION_SECRET,
    });

    if (isDefaultPath && dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }

    const iceberg = createIcebergServer({
      dbPath,
      publicBaseUrl,
      provider,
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
    if (err instanceof InvalidEncryptionConfigError || err instanceof InvalidQuotaConfigError) {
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
