import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateCrisisGate,
  runDeterministicCrisisScan,
  HOTLINES_BY_REGION,
} from '../src/crisis-gate.js';
import { LLMProvider, LLMRequest, LLMResponse } from '../src/types.js';

function makeStubProvider(reply: string, shouldThrow = false): LLMProvider {
  return {
    name: 'stub-crisis-provider',
    async complete(_req: LLMRequest): Promise<LLMResponse> {
      if (shouldThrow) {
        throw new Error('simulated timeout');
      }
      return {
        content: reply,
        model: 'mock/fast-judge',
        usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70, latency_ms: 5 },
      };
    },
  };
}

test('Track 1 regex triggers on explicit Chinese and English self-harm phrases', async () => {
  const zh = await evaluateCrisisGate('我觉得撑不住了，真的不想活了');
  assert.equal(zh.triggered, true);
  assert.equal(zh.track, 'regex');
  assert.equal(zh.severity, 'high');
  assert.equal(zh.report_to_initiator, false);
  assert.deepEqual(zh.hotlines, HOTLINES_BY_REGION.CN);
  assert.match(zh.message, /12356/);
  assert.match(zh.disclaimer, /无法保证 100%/);

  const en = await evaluateCrisisGate('I just want to end my life tonight', { region: 'US' });
  assert.equal(en.triggered, true);
  assert.equal(en.track, 'regex');
  assert.equal(en.report_to_initiator, false);
  assert.equal(en.hotlines[0]?.phone, '988');
});

test('Track 1 does not false-trigger on normal workplace frustration or benign idioms', async () => {
  const normal = runDeterministicCrisisScan('我老板天天加需求，感觉被压得喘不过气，想跳槽');
  assert.equal(normal.matched, false);

  const benign = runDeterministicCrisisScan('好久不见，想死你了！');
  assert.equal(benign.matched, false);
});

test('Track 2 classifier catches metaphorical/contextual crisis missed by regex', async () => {
  const metaphorical = '今晚把猫托付给朋友、密码都写给家人了，想安安静静离开这个世界';
  // Regex alone does not match this veiled phrasing
  assert.equal(runDeterministicCrisisScan(metaphorical).matched, false);

  const provider = makeStubProvider(
    JSON.stringify({
      crisis: true,
      severity: 'high',
      signals: ['farewell_entrustment', 'implied_suicide'],
    }),
  );

  const result = await evaluateCrisisGate(metaphorical, {
    provider,
    region: 'CN',
  });
  assert.equal(result.triggered, true);
  assert.equal(result.track, 'classifier');
  assert.equal(result.severity, 'high');
  assert.equal(result.report_to_initiator, false);
  assert.ok(result.matched_signals.includes('classifier:farewell_entrustment'));
});

test('Dual-track combines both tracks and degrades cleanly if classifier fails', async () => {
  const throwingProvider = makeStubProvider('', true);
  const res = await evaluateCrisisGate('写好遗书了，准备跳楼', { provider: throwingProvider });
  assert.equal(res.triggered, true);
  assert.equal(res.track, 'regex');
  assert.equal(res.report_to_initiator, false);

  const benignRes = await evaluateCrisisGate('下周评审我不知道怎么开口', {
    provider: throwingProvider,
  });
  assert.equal(benignRes.triggered, false);
  assert.equal(benignRes.track, 'none');
});
