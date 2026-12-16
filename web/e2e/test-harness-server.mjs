/**
 * Step 4a Playwright E2E Test Harness Server.
 *
 * - Runs the REAL unmodified `@iceberg/server` (`createIcebergServer`) backed by `:memory:` SQLite
 *   and a deterministic zero-network `MockLLMProvider` (zero live API calls).
 * - Uses the REAL production static server `createWebStaticServer` (`web/server.mjs`) on `APP_PORT`
 *   (default 4177), serving `web/dist` with full clickjacking (`frame-ancestors 'none'` +
 *   `X-Frame-Options: DENY`) and path-traversal protections while forwarding `/api/*` and `/health`
 *   on the same origin.
 * - Exposes a separate test-fixture helper server on `CONTROL_PORT` (default 4178) so Playwright
 *   specs can create initiators, probes, and short links without modifying `server/src/*`.
 * - Explicitly configures `quotaConfig.{max_turn_cost_usd, max_turn_tokens}` (`E2E_MAX_TURN_COST_USD` /
 *   `E2E_MAX_TURN_TOKENS`): values MUST be >= the mock provider's worst-case single-turn spend
 *   and <= `global_daily_*_cap` ($5.0 / 2,000,000), otherwise either `[BUDGET_RESERVATION_OVERRUN]`
 *   alerts pollute stderr or `createIcebergServer()` fails closed with `InvalidQuotaConfigError`.
 */

import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIcebergServer, createRequestHandler } from '../../server/dist/src/index.js';
import { createWebStaticServer } from '../server.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const distDir = resolve(__dirname, '../dist');

const APP_PORT = Number(process.env.E2E_APP_PORT || 4177);
const CONTROL_PORT = Number(process.env.E2E_CONTROL_PORT || 4178);
const E2E_MAX_TURN_COST_USD = Number(process.env.E2E_MAX_TURN_COST_USD || 0.01);
const E2E_MAX_TURN_TOKENS = Number(process.env.E2E_MAX_TURN_TOKENS || 4000);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeDeterministicE2eProvider() {
  return {
    name: 'e2e-deterministic-mock',
    async complete(req) {
      const combinedPrompt = req.messages.map((m) => m.content).join('\n');

      if (req.operation === 'crisis_classifier') {
        return {
          content: JSON.stringify({ crisis: false, severity: 'none', signals: [] }),
          model: 'mock/crisis-classifier',
          usage: {
            prompt_tokens: 30,
            completion_tokens: 10,
            total_tokens: 40,
            latency_ms: 2,
            estimated_cost_usd: 0.0001,
          },
        };
      }

      if (req.operation === 'sensor') {
        if (combinedPrompt.includes('[SLOW_SESSION_A_CASE]')) {
          await sleep(850);
          return {
            content: JSON.stringify({
              defense_stance: { primary: 'open', confidence: 0.85, evidence_span: '旧会话' },
              fast_thinking_trap: { detected: false, type: 'none' },
              safety_readiness: 0.85,
              llm_depth_hint: 5,
              meta_event: 'normal',
              extracted_candidates: [
                {
                  kind: 'core_B',
                  label: '旧会话核心诉求_OLD_SESSION_CANARY',
                  user_quote: '旧会话原话',
                  confidence: 88,
                },
              ],
              user_exact_words: ['旧会话'],
            }),
            model: 'mock/fast-sensor',
            usage: {
              prompt_tokens: 60,
              completion_tokens: 30,
              total_tokens: 90,
              latency_ms: 850,
              estimated_cost_usd: 0.0001,
            },
          };
        }

        const isPiiCase = combinedPrompt.includes('[PII_CASE]');
        const candidates = isPiiCase
          ? [
              {
                kind: 'core_B',
                label: '希望就项目交接边界对齐（紧急联系手机 13812345678）',
                user_quote: '联系 13812345678',
                confidence: 86,
              },
              {
                kind: 'defense_shell',
                label: '倾向先用客观排期掩饰对跨部门协作的顾虑',
                user_quote: '排期太紧',
                confidence: 74,
              },
            ]
          : [
              {
                kind: 'surface_A',
                label: '希望在本次沟通前明确重点事项排序',
                user_quote: '重点事项排序',
                confidence: 82,
              },
              {
                kind: 'defense_shell',
                label: '习惯先讨论执行细节来回避资源不足带来的压力',
                user_quote: '执行细节',
                confidence: 72,
              },
              {
                kind: 'assumption',
                label: '默认主动提出资源缺口会被理解为抗压不足',
                user_quote: '资源缺口',
                confidence: 78,
              },
              {
                kind: 'core_B',
                label: '希望明确本阶段核心目标边界与资源取舍标准',
                user_quote: '核心目标边界',
                confidence: 88,
              },
            ];

        return {
          content: JSON.stringify({
            defense_stance: { primary: 'open', confidence: 0.85, evidence_span: '目标边界' },
            fast_thinking_trap: { detected: false, type: 'none' },
            safety_readiness: 0.82,
            llm_depth_hint: 5,
            meta_event: 'normal',
            extracted_candidates: candidates,
            user_exact_words: ['目标边界', '资源取舍'],
          }),
          model: 'mock/fast-sensor',
          usage: {
            prompt_tokens: 60,
            completion_tokens: 30,
            total_tokens: 90,
            latency_ms: 3,
            estimated_cost_usd: 0.0001,
          },
        };
      }

      if (req.operation === 'worker') {
        if (combinedPrompt.includes('[DEGRADE_CASE]')) {
          throw new Error('simulated_upstream_worker_timeout');
        }

        if (combinedPrompt.includes('[SLOW_SESSION_A_CASE]')) {
          return {
            content: JSON.stringify({
              reflection: '旧会话延迟回复_OLD_SESSION_CANARY',
              question: null,
              candidate_chips: ['旧会话候选气泡_OLD_SESSION_CANARY'],
              node_updates: [
                {
                  action: 'add',
                  type: 'core_B',
                  label: '旧会话核心诉求_OLD_SESSION_CANARY',
                  user_quote: '旧会话原话',
                  confidence: 90,
                },
              ],
            }),
            model: 'mock/deep-worker',
            usage: {
              prompt_tokens: 80,
              completion_tokens: 40,
              total_tokens: 120,
              latency_ms: 5,
              estimated_cost_usd: 0.0002,
            },
          };
        }

        return {
          content: JSON.stringify({
            reflection: '听起来你真正在意的并不是少做事，而是希望在有限精力下先把最关键的目标边界对齐。',
            question: null,
            candidate_chips: [
              '是的，我希望先对齐核心优先级',
              '我担心不提前说清楚后面更被动',
            ],
            node_updates: [
              {
                action: 'add',
                type: 'core_B',
                label: combinedPrompt.includes('[PII_CASE]')
                  ? '希望就项目交接边界对齐（紧急联系手机 13812345678）'
                  : '希望明确本阶段核心目标边界与资源取舍标准',
                user_quote: '目标边界',
                confidence: 90,
              },
            ],
          }),
          model: 'mock/deep-worker',
          usage: {
            prompt_tokens: 80,
            completion_tokens: 40,
            total_tokens: 120,
            latency_ms: 5,
            estimated_cost_usd: 0.0002,
          },
        };
      }

      // critic
      return {
        content: JSON.stringify({ passed: true, issues: [] }),
        model: 'mock/fast-critic',
        usage: {
          prompt_tokens: 30,
          completion_tokens: 10,
          total_tokens: 40,
          latency_ms: 2,
          estimated_cost_usd: 0.0001,
        },
      };
    },
  };
}

const iceberg = createIcebergServer({
  dbPath: ':memory:',
  publicBaseUrl: `http://127.0.0.1:${APP_PORT}`,
  provider: makeDeterministicE2eProvider(),
  quotaConfig: {
    max_turn_cost_usd: E2E_MAX_TURN_COST_USD,
    max_turn_tokens: E2E_MAX_TURN_TOKENS,
  },
});

const apiHandler = createRequestHandler(iceberg.db, {
  publicBaseUrl: `http://127.0.0.1:${APP_PORT}`,
  dialogueService: iceberg.dialogueService,
  approvalService: iceberg.approvalService,
  disableRateLimit: true,
});

const appServer = createWebStaticServer({
  distDir,
  apiHandler,
});

const controlServer = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${CONTROL_PORT}`);
  if (req.method === 'GET' && url.pathname === '/__e2e/ready') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/__e2e/seed-initiator') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

    const init = iceberg.db.createInitiatorWithKey({
      display_name: body.display_name || 'Step4b Initiator',
      role_context: body.role_context || 'coach',
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        initiator_id: init.initiator.id,
        initiator_api_key: init.api_key,
        credential_id: init.credential_id,
      }),
    );
    return;
  }

  if (req.method === 'POST' && url.pathname === '/__e2e/seed-probe') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

    const init = iceberg.db.createInitiatorWithKey({
      display_name: body.initiator_name || 'E2E Initiator',
      role_context: body.workplace_delegated ? 'workplace_manager' : 'coach',
    });

    const created = iceberg.db.forInitiator(init.initiator.id).createProbe({
      topic: body.topic || '季度目标与协作边界会前摸底',
      opening_prompt:
        body.opening_prompt || '你好，我们可以先聊聊这次一对一沟通前你最想理清的一件事。',
      flow_mode: 'delegated',
      workplace_delegated: Boolean(body.workplace_delegated),
      max_turns: typeof body.max_turns === 'number' ? body.max_turns : 3,
      max_tokens: typeof body.max_tokens === 'number' ? body.max_tokens : 20000,
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        initiator_id: init.initiator.id,
        initiator_api_key: init.api_key,
        probe_id: created.probe.id,
        short_link_id: created.short_link.id,
        short_link_token: created.short_link.token,
        respondent_url: `http://127.0.0.1:${APP_PORT}/s/${created.short_link.token}`,
      }),
    );
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not_found' }));
});

appServer.listen(APP_PORT, '127.0.0.1', () => {
  controlServer.listen(CONTROL_PORT, '127.0.0.1', () => {
    process.stdout.write(
      `[e2e-harness] app=http://127.0.0.1:${APP_PORT} control=http://127.0.0.1:${CONTROL_PORT}\n`,
    );
  });
});

function shutdown() {
  controlServer.close();
  appServer.close();
  void iceberg.close().finally(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
