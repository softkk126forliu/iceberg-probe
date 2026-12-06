/**
 * App Shell Pure Static Server & Standalone Upstream E2E Harness (`app/e2e/static-server.mjs`, §10.3).
 *
 * Key architecture & security invariants:
 *  - `staticServer` (`APP_SHELL_PORT`, default 4187) serves ONLY `app/www/` with ZERO `/api/*` proxy
 *    (`/api/*` returns HTTP 404). Any working API call from the App shell MUST go through
 *    `window.Capacitor.Plugins.CapacitorHttp.request` -> `API_ORIGIN`.
 *  - `isSpaEntryRoute` matches `web/server.mjs` lines 223–229 verbatim:
 *    `/`, `/s/:token`, `/initiator`, `/initiator/<seg>+`, `/observer`, `/observer/`.
 *  - `upstreamApiServer` (`APP_SHELL_UPSTREAM_PORT`, default 4188) runs the real unmodified
 *    `@iceberg/server` (`createIcebergServer` + `createRequestHandler`) on a separate port,
 *    reachable ONLY by the Node-side fake CapacitorHttp bridge.
 *  - Explicitly configures `quotaConfig.{max_turn_cost_usd, max_turn_tokens}`
 *    (`E2E_APP_SHELL_MAX_TURN_COST_USD` / `E2E_APP_SHELL_MAX_TURN_TOKENS`, default `0.01 / 4000`):
 *    values MUST be >= mock provider single-turn worst-case spend (~240 tokens / $0.0005) and
 *    <= `global_daily_*_cap` ($5.0 / 2,000,000), otherwise either `[BUDGET_RESERVATION_OVERRUN]`
 *    alerts spam stderr or `createIcebergServer()` throws `InvalidQuotaConfigError` at startup.
 *  - `controlServer` (`APP_SHELL_CONTROL_PORT`, default 4189) provides fixture seeding endpoints.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIcebergServer, createRequestHandler } from '../../server/dist/src/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = fileURLToPath(new URL('.', import.meta.url));
const defaultWwwDir = resolve(__dirname, '..', 'www');

export const APP_SHELL_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export const APP_SHELL_SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': APP_SHELL_CSP,
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
});

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
});

function hasSuspiciousRawPath(rawPath) {
  if (!rawPath || !rawPath.startsWith('/')) return true;
  if (rawPath.startsWith('//')) return true;
  if (rawPath.includes('\0') || rawPath.includes('\\')) return true;
  if (/%(?:2e|2f|5c|00)/i.test(rawPath)) return true;
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(rawPath)) return true;
  return false;
}

function sendResponse(res, statusCode, contentType, bodyBuffer, isHead = false) {
  res.writeHead(statusCode, {
    ...APP_SHELL_SECURITY_HEADERS,
    'Content-Type': contentType,
    'Content-Length': bodyBuffer.byteLength,
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
  });
  if (isHead) {
    res.end();
  } else {
    res.end(bodyBuffer);
  }
}

function sendJsonError(res, statusCode, error, isHead = false) {
  const buf = Buffer.from(JSON.stringify({ error }), 'utf8');
  sendResponse(res, statusCode, 'application/json; charset=utf-8', buf, isHead);
}

/**
 * Create the pure static server for `app/www/` (NO `/api/*` reverse proxy).
 */
export function createAppShellStaticServer(options = {}) {
  const configuredWww = options.wwwDir ?? defaultWwwDir;

  return createServer((req, res) => {
    const rawUrl = req.url || '/';
    const qIdx = rawUrl.indexOf('?');
    const hIdx = rawUrl.indexOf('#');
    const cutIdx = qIdx === -1 ? hIdx : hIdx === -1 ? qIdx : Math.min(qIdx, hIdx);
    const rawPathname = cutIdx === -1 ? rawUrl : rawUrl.slice(0, cutIdx);

    if (hasSuspiciousRawPath(rawPathname)) {
      sendJsonError(res, 400, 'invalid_path');
      return;
    }

    let decodedPathname;
    try {
      decodedPathname = decodeURIComponent(rawPathname);
    } catch {
      sendJsonError(res, 400, 'malformed_uri');
      return;
    }

    if (hasSuspiciousRawPath(decodedPathname)) {
      sendJsonError(res, 400, 'invalid_path');
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    const isHead = method === 'HEAD';
    if (method !== 'GET' && !isHead) {
      sendJsonError(res, 405, 'method_not_allowed');
      return;
    }

    if (decodedPathname === '/__shell_health') {
      const buf = Buffer.from(JSON.stringify({ ok: true }), 'utf8');
      sendResponse(res, 200, 'application/json; charset=utf-8', buf, isHead);
      return;
    }

    // Explicitly NO `/api/*` proxy in the App shell static server (§2.1, §10.3)
    if (decodedPathname === '/api' || decodedPathname.startsWith('/api/')) {
      sendJsonError(res, 404, 'no_web_proxy_in_capacitor_shell', isHead);
      return;
    }

    if (!existsSync(configuredWww)) {
      sendJsonError(res, 500, 'www_not_synced', isHead);
      return;
    }

    let realWwwRoot;
    try {
      realWwwRoot = realpathSync(configuredWww);
    } catch {
      sendJsonError(res, 500, 'www_not_synced', isHead);
      return;
    }

    // §10.3: SPA entry fallback MUST match `web/server.mjs` `isSpaEntryRoute` verbatim
    const isSpaEntryRoute =
      decodedPathname === '/' ||
      /^\/s\/[^/]+\/?$/.test(decodedPathname) ||
      decodedPathname === '/initiator' ||
      /^\/initiator(?:\/[A-Za-z0-9_-]+)+\/?$/.test(decodedPathname) ||
      decodedPathname === '/observer' ||
      decodedPathname === '/observer/';

    const relativeTarget = isSpaEntryRoute
      ? 'index.html'
      : decodedPathname.replace(/^\/+/, '');

    if (!relativeTarget || relativeTarget.startsWith('/') || /^[A-Za-z]:/.test(relativeTarget)) {
      sendJsonError(res, 400, 'invalid_path', isHead);
      return;
    }

    const candidate = resolve(realWwwRoot, relativeTarget);
    if (candidate !== realWwwRoot && !candidate.startsWith(realWwwRoot + sep)) {
      sendJsonError(res, 400, 'invalid_path', isHead);
      return;
    }

    if (!existsSync(candidate)) {
      sendJsonError(res, 404, 'not_found', isHead);
      return;
    }

    let realTarget;
    try {
      realTarget = realpathSync(candidate);
    } catch {
      sendJsonError(res, 404, 'not_found', isHead);
      return;
    }

    if (!realTarget.startsWith(realWwwRoot + sep)) {
      sendJsonError(res, 404, 'not_found', isHead);
      return;
    }

    let st;
    try {
      st = statSync(realTarget);
    } catch {
      sendJsonError(res, 404, 'not_found', isHead);
      return;
    }

    if (!st.isFile()) {
      sendJsonError(res, 404, 'not_found', isHead);
      return;
    }

    const content = readFileSync(realTarget);
    const mime = MIME_TYPES[extname(realTarget).toLowerCase()] || 'application/octet-stream';
    sendResponse(res, 200, mime, content, isHead);
  });
}

function makeAppShellMockLlmProvider() {
  return {
    name: 'app-shell-e2e-mock',
    async complete(req) {
      if (req.operation === 'crisis_classifier') {
        return {
          content: JSON.stringify({ crisis: false, severity: 'none', signals: [] }),
          model: 'mock/crisis-classifier',
          usage: {
            prompt_tokens: 20,
            completion_tokens: 10,
            total_tokens: 30,
            latency_ms: 2,
            estimated_cost_usd: 0.0001,
          },
        };
      }

      if (req.operation === 'sensor') {
        return {
          content: JSON.stringify({
            defense_stance: { primary: 'open', confidence: 0.85, evidence_span: '目标边界' },
            fast_thinking_trap: { detected: false, type: 'none' },
            safety_readiness: 0.85,
            llm_depth_hint: 5,
            meta_event: 'normal',
            extracted_candidates: [
              {
                kind: 'surface_A',
                label: '希望对齐本周任务排期优先级',
                user_quote: '任务排期',
                confidence: 84,
              },
              {
                kind: 'defense_shell',
                label: '倾向先强调客观工期压力避免直接否定需求',
                user_quote: '工期压力',
                confidence: 74,
              },
              {
                kind: 'assumption',
                label: '担心提出延期会被视为配合度不高',
                user_quote: '担心延期',
                confidence: 78,
              },
              {
                kind: 'core_B',
                label: '希望明确阶段核心交付边界与资源取舍原则',
                user_quote: '交付边界',
                confidence: 90,
              },
            ],
            user_exact_words: ['交付边界', '资源取舍'],
          }),
          model: 'mock/fast-sensor',
          usage: {
            prompt_tokens: 50,
            completion_tokens: 25,
            total_tokens: 75,
            latency_ms: 3,
            estimated_cost_usd: 0.0001,
          },
        };
      }

      if (req.operation === 'worker') {
        return {
          content: JSON.stringify({
            reflection: '听起来你最希望先把阶段核心交付边界和资源取舍原则说清楚。',
            question: null,
            candidate_chips: ['是的，先把核心交付边界对齐', '我也想确认后续资源安排'],
            node_updates: [
              {
                action: 'add',
                type: 'core_B',
                label: '希望明确阶段核心交付边界与资源取舍原则',
                user_quote: '交付边界',
                confidence: 90,
              },
            ],
          }),
          model: 'mock/deep-worker',
          usage: {
            prompt_tokens: 70,
            completion_tokens: 35,
            total_tokens: 105,
            latency_ms: 4,
            estimated_cost_usd: 0.0002,
          },
        };
      }

      return {
        content: JSON.stringify({ passed: true, issues: [] }),
        model: 'mock/fast-critic',
        usage: {
          prompt_tokens: 20,
          completion_tokens: 10,
          total_tokens: 30,
          latency_ms: 2,
          estimated_cost_usd: 0.0001,
        },
      };
    },
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === __filename;
if (isMain) {
  const staticPort = Number(process.env.E2E_APP_SHELL_PORT || 4187);
  const upstreamPort = Number(process.env.E2E_APP_SHELL_UPSTREAM_PORT || 4188);
  const controlPort = Number(process.env.E2E_APP_SHELL_CONTROL_PORT || 4189);
  const publicApiOrigin =
    process.env.ICEBERG_API_ORIGIN || 'https://api.iceberg-probe.example';
  const maxTurnCostUsd = Number(process.env.E2E_APP_SHELL_MAX_TURN_COST_USD || 0.01);
  const maxTurnTokens = Number(process.env.E2E_APP_SHELL_MAX_TURN_TOKENS || 4000);

  const iceberg = createIcebergServer({
    dbPath: ':memory:',
    publicBaseUrl: publicApiOrigin,
    provider: makeAppShellMockLlmProvider(),
    quotaConfig: {
      max_turn_cost_usd: maxTurnCostUsd,
      max_turn_tokens: maxTurnTokens,
    },
  });

  const apiHandler = createRequestHandler(iceberg.db, {
    publicBaseUrl: publicApiOrigin,
    dialogueService: iceberg.dialogueService,
    approvalService: iceberg.approvalService,
  });

  const upstreamServer = createServer(async (req, res) => {
    await apiHandler(req, res);
  });

  const staticServer = createAppShellStaticServer({ wwwDir: defaultWwwDir });

  const controlServer = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${controlPort}`);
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
        display_name: body.display_name || 'AppShell Initiator',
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
      const init =
        body.initiator_id && body.initiator_api_key
          ? {
              initiator: { id: body.initiator_id },
              api_key: body.initiator_api_key,
            }
          : iceberg.db.createInitiatorWithKey({
              display_name: body.initiator_name || 'AppShell Initiator',
              role_context: body.workplace_delegated ? 'workplace_manager' : 'coach',
            });

      const created = iceberg.db.forInitiator(init.initiator.id).createProbe({
        topic: body.topic || '季度交付边界一对一沟通摸底',
        opening_prompt:
          body.opening_prompt || '你好，先聊聊这次沟通前你最想对齐的一件事。',
        flow_mode: 'delegated',
        workplace_delegated: Boolean(body.workplace_delegated),
        max_turns: typeof body.max_turns === 'number' ? body.max_turns : 2,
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
        }),
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  upstreamServer.listen(upstreamPort, '127.0.0.1', () => {
    controlServer.listen(controlPort, '127.0.0.1', () => {
      staticServer.listen(staticPort, '127.0.0.1', () => {
        process.stdout.write(
          `[app-shell-e2e] static=http://127.0.0.1:${staticPort} upstream=http://127.0.0.1:${upstreamPort} control=http://127.0.0.1:${controlPort}\n`,
        );
      });
    });
  });

  const shutdown = () => {
    staticServer.close();
    controlServer.close();
    upstreamServer.close();
    void iceberg.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
