import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenRouterProvider } from '../src/openrouter.js';

test('OpenRouterProvider disables reasoning on json_mode calls by default to prevent mid-JSON truncation', async () => {
  const capturedBodies: Array<Record<string, unknown>> = [];
  const provider = new OpenRouterProvider({
    api_key: 'sk-test-key',
    fetch_impl: async (_url, init) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  await provider.complete({
    role: 'deep_guide',
    operation: 'worker',
    json_mode: true,
    max_tokens: 1024,
    messages: [{ role: 'user', content: 'hi' }],
  });

  assert.equal(capturedBodies.length, 1);
  assert.deepEqual(capturedBodies[0]!.reasoning, { enabled: false });
  assert.deepEqual(capturedBodies[0]!.response_format, { type: 'json_object' });
});

test('OpenRouterProvider falls back without reasoning and expands max_tokens when a reasoning-only model rejects reasoning param (HTTP 400)', async () => {
  const capturedBodies: Array<Record<string, unknown>> = [];
  let callIndex = 0;

  const provider = new OpenRouterProvider({
    api_key: 'sk-test-key',
    fetch_impl: async (_url, init) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      callIndex += 1;
      if (callIndex === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'reasoning cannot be disabled for this model' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  const res = await provider.complete({
    role: 'fast_judge',
    operation: 'sensor',
    json_mode: true,
    max_tokens: 900,
    messages: [{ role: 'user', content: 'hi' }],
  });

  assert.equal(res.content, '{"ok":true}');
  assert.equal(capturedBodies.length, 2);
  assert.deepEqual(capturedBodies[0]!.reasoning, { enabled: false });
  assert.equal('reasoning' in capturedBodies[1]!, false);
  assert.equal(capturedBodies[1]!.max_tokens, 2700);
});
