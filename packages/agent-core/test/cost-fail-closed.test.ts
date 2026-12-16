import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_DEEP_MODEL,
  DEFAULT_FAST_MODEL,
  OpenRouterProvider,
  UnknownModelPricingError,
  assertKnownModelPricing,
  estimateCostUsd,
  getModelFamily,
  hasIndependentDualModels,
  hasKnownModelPricing,
  parseModelPricingOverride,
} from '../src/index.js';

test('PR-B #4 & PR-E H3: default fast & deep models have registered pricing and independent model families', () => {
  assert.equal(hasKnownModelPricing(DEFAULT_FAST_MODEL), true);
  assert.equal(hasKnownModelPricing(DEFAULT_DEEP_MODEL), true);
  assert.doesNotThrow(() => assertKnownModelPricing(DEFAULT_FAST_MODEL));
  assert.doesNotThrow(() => assertKnownModelPricing(DEFAULT_DEEP_MODEL));
  assert.equal(hasIndependentDualModels(DEFAULT_FAST_MODEL, DEFAULT_DEEP_MODEL), true);
  assert.notEqual(getModelFamily(DEFAULT_FAST_MODEL), getModelFamily(DEFAULT_DEEP_MODEL));
  assert.equal(
    hasIndependentDualModels('deepseek/deepseek-v3.2', 'deepseek/deepseek-v4-flash'),
    false,
  );
});

test('PR-B #4: OpenRouterProvider strict_pricing fails closed on unpriced fast or deep models', () => {
  assert.throws(
    () =>
      new OpenRouterProvider({
        api_key: 'sk-test',
        fast_judge_model: 'vendor/unpriced-fast-model',
        strict_pricing: true,
      }),
    UnknownModelPricingError,
  );

  assert.throws(
    () =>
      new OpenRouterProvider({
        api_key: 'sk-test',
        deep_guide_model: 'vendor/unpriced-deep-model',
        strict_pricing: true,
      }),
    UnknownModelPricingError,
  );
});

test('PR-B #4: extra_pricing and parseModelPricingOverride allow registering custom model rates', () => {
  const customRates = parseModelPricingOverride(
    JSON.stringify({ 'vendor/future-model': { input: 0.5, output: 2.0 } }),
  );
  assert.equal(hasKnownModelPricing('vendor/future-model', customRates), true);
  assert.equal(estimateCostUsd('vendor/future-model', 1_000_000, 500_000, customRates), 1.5);

  const provider = new OpenRouterProvider({
    api_key: 'sk-test',
    deep_guide_model: 'vendor/future-model',
    strict_pricing: true,
    extra_pricing: customRates,
  });
  assert.equal(provider.resolveModel('deep_guide'), 'vendor/future-model');

  assert.throws(
    () => parseModelPricingOverride('{invalid json'),
    UnknownModelPricingError,
  );
  assert.throws(
    () => parseModelPricingOverride(JSON.stringify({ 'vendor/bad': { input: -1, output: 1 } })),
    UnknownModelPricingError,
  );
});

test('PR-B #4: OpenRouterProvider requests usage.include and prefers response-reported usage.cost over static table', async () => {
  let capturedBody: Record<string, unknown> | null = null;
  const mockFetch: typeof fetch = async (_url, init) => {
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: '{"ok":true}' } }],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 500,
          total_tokens: 1500,
          cost: 0.004321,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const provider = new OpenRouterProvider({
    api_key: 'sk-test',
    strict_pricing: true,
    fetch_impl: mockFetch,
  });

  const res = await provider.complete({
    role: 'fast_judge',
    operation: 'sensor',
    json_mode: true,
    messages: [{ role: 'user', content: 'hello' }],
  });

  assert.deepEqual((capturedBody as Record<string, unknown> | null)?.usage, { include: true });
  assert.equal(res.usage.estimated_cost_usd, 0.004321);
});

test('PR-B #4: OpenRouterProvider falls back to static/extra pricing when response omits usage.cost', async () => {
  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: 'ok' } }],
        usage: {
          prompt_tokens: 1_000_000,
          completion_tokens: 500_000,
          total_tokens: 1_500_000,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );

  const provider = new OpenRouterProvider({
    api_key: 'sk-test',
    deep_guide_model: 'vendor/custom-fallback',
    strict_pricing: true,
    extra_pricing: { 'vendor/custom-fallback': { input: 1.0, output: 4.0 } },
    fetch_impl: mockFetch,
  });

  const res = await provider.complete({
    role: 'deep_guide',
    operation: 'worker',
    messages: [{ role: 'user', content: 'hi' }],
  });

  assert.equal(res.usage.estimated_cost_usd, 3.0);
});
