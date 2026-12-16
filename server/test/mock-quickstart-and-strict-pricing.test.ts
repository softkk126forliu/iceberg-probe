import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SERVER_EXIT_CODES,
  createIcebergServer,
  createServerMockProvider,
} from '../src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverDistEntry = resolve(__dirname, '../src/index.js');
const repoEnvExample = resolve(__dirname, '../../../.env.example');

function runCliOnce(
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs = 8000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, {
      env: env as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

test('PR-B #3: README .env.example starts server CLI cleanly in LLM_MODE=mock and serves /health', async () => {
  const cleanEnv: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    PORT: '0',
    HOST: '127.0.0.1',
  };

  const child = spawn(
    process.execPath,
    [`--env-file=${repoEnvExample}`, serverDistEntry],
    {
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stdout = '';
  let stderr = '';
  try {
    const listeningUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      const timer = setTimeout(() => {
        rejectUrl(new Error(`Server did not start in time. stdout=${stdout} stderr=${stderr}`));
      }, 8000);
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk);
        const match = stdout.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
        if (match?.[1]) {
          clearTimeout(timer);
          resolveUrl(match[1]);
        }
      });
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        rejectUrl(new Error(`Server exited early with code=${code}. stderr=${stderr}`));
      });
    });

    assert.match(stdout, /llm=mock/);
    const healthRes = await fetch(`${listeningUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { status: string };
    assert.equal(health.status, 'ok');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('close', r));
  }
});

test('PR-B #3: createServerMockProvider completes full probe -> redeem -> turn flow with 200 OK', async () => {
  const srv = createIcebergServer({
    dbPath: ':memory:',
    provider: createServerMockProvider(),
    quotaConfig: {
      max_turn_cost_usd: 0.15,
      max_turn_tokens: 15000,
    },
  });
  const bound = await srv.listen(0, '127.0.0.1');

  try {
    const init = srv.db.createInitiatorWithKey({ display_name: 'Mock Quickstart Initiator' });

    const createRes = await fetch(`${bound.baseUrl}/api/probes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${init.api_key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ topic: '会前目标对齐', flow_mode: 'delegated' }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      short_link: { redeem_url: string };
    };

    const redeemRes = await fetch(created.short_link.redeem_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(redeemRes.status, 200);
    const redeemed = (await redeemRes.json()) as {
      session_id: string;
      session_token: string;
    };

    const turnRes = await fetch(`${bound.baseUrl}/api/sessions/${redeemed.session_id}/turns`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redeemed.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: '我想先把这一季度的核心优先级对齐清楚' }),
    });
    assert.equal(turnRes.status, 200);
    const turnBody = (await turnRes.json()) as {
      turn_number: number;
      reply_text: string;
      service_degraded: boolean;
      candidate_chips: string[];
    };
    assert.equal(turnBody.turn_number, 1);
    assert.ok(turnBody.reply_text.length > 0);
    assert.equal(
      turnBody.service_degraded,
      false,
      'First Mock turn must satisfy route allowed_questions=0 without degrading to fallback template',
    );
    assert.ok(
      Array.isArray(turnBody.candidate_chips) && turnBody.candidate_chips.length > 0,
      'Non-degraded Mock turn must return non-empty candidate_chips',
    );
  } finally {
    await srv.close();
  }
});

test('PR-B #4: server CLI fails closed (INVALID_CONFIG) when LLM_MODE=openrouter uses an unpriced model', async () => {
  const res = await runCliOnce([serverDistEntry], {
    PATH: process.env.PATH ?? '',
    PORT: '0',
    HOST: '127.0.0.1',
    ICEBERG_DB_PATH: ':memory:',
    ICEBERG_MAX_TURN_COST_USD: '0.15',
    ICEBERG_MAX_TURN_TOKENS: '15000',
    LLM_MODE: 'openrouter',
    OPENROUTER_API_KEY: 'sk-test-fake',
    DEEP_GUIDE_MODEL: 'vendor/unpriced-future-model',
  });

  assert.equal(res.code, SERVER_EXIT_CODES.INVALID_CONFIG);
  assert.match(res.stderr, /vendor\/unpriced-future-model/);
});

test('PR-B #4: server CLI fails closed (INVALID_CONFIG) when LLM_MODE=openrouter lacks OPENROUTER_API_KEY', async () => {
  const res = await runCliOnce([serverDistEntry], {
    PATH: process.env.PATH ?? '',
    PORT: '0',
    HOST: '127.0.0.1',
    ICEBERG_DB_PATH: ':memory:',
    ICEBERG_MAX_TURN_COST_USD: '0.15',
    ICEBERG_MAX_TURN_TOKENS: '15000',
    LLM_MODE: 'openrouter',
  });

  assert.equal(res.code, SERVER_EXIT_CODES.INVALID_CONFIG);
  assert.match(res.stderr, /OPENROUTER_API_KEY/);
});
