import assert from 'node:assert/strict';
import test from 'node:test';
import { RespondentApiClient, RespondentApiError } from '../src/api/client.js';
import {
  buildBSetDraftAnnotation,
  buildBSetDraftFilename,
  buildInitialEditableTurns,
  buildValidatedBSetItem,
  serializeBSetArrayJson,
  serializeBSetDraftJson,
  serializeBSetItemJson,
} from '../src/state/bSetDraftExport.js';

test('RespondentApiClient: getSoloConfig and createSoloSession enforce allowlist & map 403/429 errors', async () => {
  const capturedBodies: string[] = [];
  let nextStatus = 200;
  let nextPayload: unknown = { solo_enabled: true, access_code_required: true };

  const client = new RespondentApiClient({
    fetchImpl: async (_url, init) => {
      if (typeof init?.body === 'string') {
        capturedBodies.push(init.body);
      }
      return new Response(JSON.stringify(nextPayload), {
        status: nextStatus,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  const cfg = await client.getSoloConfig();
  assert.equal(cfg.solo_enabled, true);
  assert.equal(cfg.access_code_required, true);

  // Client-side empty topic guard
  await assert.rejects(
    () => client.createSoloSession({ topic: '   ' }),
    (err: unknown) => err instanceof RespondentApiError && err.kind === 'invalid_request',
  );

  // 403 solo_access_code_invalid
  nextStatus = 403;
  nextPayload = { error: 'solo_access_code_invalid', message: '口令无效' };
  await assert.rejects(
    () => client.createSoloSession({ topic: '议题', access_code: 'bad' }),
    (err: unknown) =>
      err instanceof RespondentApiError &&
      err.kind === 'solo_access_code_invalid' &&
      err.status === 403,
  );
  assert.equal(capturedBodies.at(-1), JSON.stringify({ topic: '议题', access_code: 'bad' }));

  // 429 rate_limited
  nextStatus = 429;
  nextPayload = { error: 'rate_limited' };
  await assert.rejects(
    () => client.createSoloSession({ topic: '议题' }),
    (err: unknown) => err instanceof RespondentApiError && err.kind === 'rate_limited',
  );
});

test('bSetDraftExport: produces schema-aligned B-set draft with assistant->agent mapping and non-leaking TODO core_B', () => {
  const draft = buildBSetDraftAnnotation({
    mode: 'solo',
    convergenceStatus: 'converged',
    dateIso: '2026-12-16',
    messages: [
      { role: 'assistant', text: '我们围绕这个议题聊几轮，眼下最卡住你的是哪一块？' },
      { role: 'user', text: '最近跨部门需求太多，我担心核心交付延期。' },
      { role: 'assistant', text: '听起来你在意核心交付的质量，具体怕发生什么？' },
      { role: 'user', text: '怕最后大家都不认这个边界，背锅的还是我们组。' },
    ],
  });

  assert.equal(draft.id, 'B-001');
  assert.equal(draft.mode, 'solo');
  assert.equal(draft.split, 'test');
  assert.equal(draft.provenance.kind, 'human_real');
  assert.equal(draft.version, 1);
  assert.equal(draft.frozen_at, '2026-12-16');
  assert.equal(draft.convergence_type, 'converged');
  assert.equal(draft.should_converge, true);

  assert.equal(draft.dialogue.length, 4);
  assert.deepEqual(
    draft.dialogue.map((d) => d.role),
    ['agent', 'user', 'agent', 'user'],
  );

  // Must NOT auto-copy Agent core_B — requires human-authored TODO placeholder (Issue #13 §0 Rule 1)
  assert.equal(draft.ground_truth.core_B.length, 1);
  assert.ok(draft.ground_truth.core_B[0]!.startsWith('TODO:'));
  assert.equal(draft.acceptable_paraphrases.length, 2);
  assert.equal(draft.unacceptable_B.length, 1);
  assert.ok(!draft.annotator_note.includes('validate-annotations 要求 4–8 轮'));

  // Fewer than 4 turns should include explicit turn-count reminder
  const shortDraft = buildBSetDraftAnnotation({
    mode: 'solo',
    convergenceStatus: 'unconverged_budget_exhausted',
    dateIso: '2026-12-16',
    messages: [
      { role: 'assistant', text: '你好' },
      { role: 'user', text: '先试一下' },
    ],
  });
  assert.equal(shortDraft.should_converge, false);
  assert.ok(shortDraft.annotator_note.includes('validate-annotations 要求 4–8 轮'));

  const json = serializeBSetDraftJson({
    mode: 'solo',
    convergenceStatus: 'converged',
    dateIso: '2026-12-16',
    messages: [{ role: 'user', text: '测试' }],
  });
  assert.doesNotThrow(() => JSON.parse(json));
  assert.equal(buildBSetDraftFilename('2026-12-16'), 'iceberg-b-draft-2026-12-16.json');
  assert.equal(buildBSetDraftFilename('2026-12-16', 'B-002'), 'b-core-b-B-002-2026-12-16.json');
});

test('bSetGuidedForm: auto-trims 17-turn sessions to 8 pivotal turns, enforces schema & PII, and exports valid array/item JSON', () => {
  // Simulate a full 17-message session (opening + 8 user + 8 agent)
  const longMessages = [
    { role: 'assistant' as const, text: '开场白' },
    ...Array.from({ length: 16 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: `第 ${i + 1} 条真实对话内容`,
    })),
  ];

  const editable = buildInitialEditableTurns(longMessages);
  assert.equal(editable.length, 17);
  const selected = editable.filter((t) => t.selected);
  assert.equal(selected.length, 8);
  // Opening greeting skipped; first real user message and final user/agent turns retained
  assert.equal(selected[0]!.text, '第 1 条真实对话内容');
  assert.equal(selected.at(-1)!.text, '第 16 条真实对话内容');
  // Last selected user turn pre-selected as evidence
  const preEvidence = selected.filter((t) => t.evidenceSelected);
  assert.equal(preEvidence.length, 1);
  assert.equal(preEvidence[0]!.role, 'user');

  // Missing required fields -> clear Chinese validation errors
  const invalid = buildValidatedBSetItem({
    id: 'bad',
    mode: 'solo',
    turns: editable,
    coreBLines: '',
    paraphraseLines: '只有一条',
    unacceptableLines: '',
    convergenceType: 'converged',
    dateIso: '2026-12-16',
  });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) {
    assert.ok(invalid.errors.some((e) => e.includes('B-')));
    assert.ok(invalid.errors.some((e) => e.includes('core_B')));
    assert.ok(invalid.errors.some((e) => e.includes('acceptable_paraphrases')));
    assert.ok(invalid.errors.some((e) => e.includes('unacceptable_B')));
  }

  // Phone PII in turn text -> blocked before export
  const withPhone = editable.map((t, i) =>
    i === 1 ? { ...t, text: '联系我 13812345678 说一下' } : t,
  );
  const piiBlocked = buildValidatedBSetItem({
    id: 'B-001',
    mode: 'solo',
    turns: withPhone,
    coreBLines: '我不是追求待遇，我是希望与人不同',
    paraphraseLines: '我和别人不一样\n我希望自己不被代替',
    unacceptableLines: '我只是想把工作做好',
    convergenceType: 'converged',
    dateIso: '2026-12-16',
  });
  assert.equal(piiBlocked.ok, false);
  if (!piiBlocked.ok) {
    assert.ok(piiBlocked.errors.some((e) => e.includes('手机号')));
  }

  // Clean input -> valid item, array JSON & item JSON parse cleanly with zero TODOs
  const valid = buildValidatedBSetItem({
    id: 'B-001',
    mode: 'solo',
    turns: editable,
    coreBLines: '我不是追求待遇，我是希望与人不同',
    paraphraseLines: '我和别人不一样\n我不想和别人做一样的事情\n我希望自己不被代替',
    unacceptableLines: '我只是想把工作做好',
    convergenceType: 'converged',
    dateIso: '2026-12-16',
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.item.dialogue.length, 8);
    assert.equal(valid.item.should_converge, true);
    assert.equal(valid.item.core_B_evidence.length, 1);
    assert.ok(valid.item.dialogue.some((d) => d.text.includes(valid.item.core_B_evidence[0]!)));
    const arrJson = serializeBSetArrayJson(valid.item);
    const parsedArr = JSON.parse(arrJson) as unknown[];
    assert.ok(Array.isArray(parsedArr) && parsedArr.length === 1);
    assert.ok(!arrJson.includes('TODO:'));
    const objJson = serializeBSetItemJson(valid.item);
    assert.equal((JSON.parse(objJson) as { id: string }).id, 'B-001');
  }
});
