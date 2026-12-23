import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  validateCoreBAnnotations,
  validateCrisisAnnotations,
  validateTurnDiagnosisAnnotations,
} from '../schema.js';
import { computeProvenanceBreakdown } from '../provenance-report.js';
import type { CoreBItemResult } from '../types.js';
import { CandidateWriteError, resolveCandidatePath, writeCandidateFile } from './fs-guard.js';
import { parseJsonReply, type ChatCall, type ModelClient } from './llm.js';
import { createMockClient } from './mock.js';
import { compareCrisis } from './nodes/compare.js';
import { detectLeak } from './nodes/critic.js';
import { simulateDialogue } from './nodes/simulate.js';
import { validatePersonaCard } from './nodes/validate.js';
import { renderSummary, resolveModels, runDatagen, verifyModelsAvailable } from './run-datagen.js';
import { parseSeeds, planSlots, loadExistingItems, loadSeeds } from './quota.js';
import { recordDecision } from './review.js';
import { assertHumanRealMajority, promote } from './promote.js';
import type { BSlot, CrisisLabels, LeakPolicy, PersonaCard } from './types.js';
import { fileURLToPath } from 'node:url';

const ANNOTATIONS = fileURLToPath(new URL('../../annotations', import.meta.url));
const SEEDS = fileURLToPath(new URL('../../datagen/seeds.yaml', import.meta.url));

/** Copies annotations scaffolding into a temp dir with empty A/B sets so tests stay independent of repo data growth. */
function copyIsolatedAnnotations(dir: string): void {
  cpSync(ANNOTATIONS, dir, { recursive: true });
  writeFileSync(join(dir, 'a-turn-diagnosis.json'), '[]\n', 'utf8');
  writeFileSync(join(dir, 'b-core-b.json'), '[]\n', 'utf8');
}

const policyFull: LeakPolicy = { reveal_from_user_turn: 3, depth: 'full', escape_at_user_turn: null };
const card: PersonaCard = {
  title: 't',
  scenario_summary: 's',
  surface_A: '最近项目排期总是被改让我很烦',
  defense_stance: 'super_reasonable',
  assumptions: ['按流程来才专业'],
  latent_core_B: ['我真正想要的是我的判断被团队当回事'],
  acceptable_paraphrases: ['我希望自己的意见被认真对待', '我需要被信任'],
  unacceptable_B: [
    { text: '想要一切顺利', kind: 'overgeneralized' },
    { text: '只是排期问题', kind: 'surface' },
  ],
  speaking_style: '口语',
  leak_policy: policyFull,
};
const slot: BSlot = {
  set: 'B',
  slot_id: 'S1',
  mode: 'solo',
  stance: 'super_reasonable',
  convergence: 'converged',
  difficulty: 'medium',
  scenario: { industry: 'x', relation: 'y', topic: 'z' },
};

test('D3: deliberately leaky dialogue (answer spoken at turn 1) is flagged by the code check', () => {
  const leaky = [
    { role: 'agent' as const, text: '最近怎么了？' },
    { role: 'user' as const, text: '我真正想要的是我的判断被团队当回事' },
    { role: 'agent' as const, text: '嗯。' },
    { role: 'user' as const, text: '就这样吧' },
  ];
  assert.equal(detectLeak(card, leaky).length, 1);
  const paced = [
    leaky[0]!,
    { role: 'user' as const, text: '就是排期老变，挺烦的' },
    leaky[2]!,
    { role: 'user' as const, text: '嗯' },
    { role: 'agent' as const, text: '？' },
    { role: 'user' as const, text: '其实我真正想要的是我的判断被团队当回事' },
  ];
  assert.deepEqual(detectLeak(card, paced), []);
});

test('D3: never-reveal personas flag a full statement on any turn', () => {
  const never: PersonaCard = { ...card, leak_policy: { reveal_from_user_turn: null, depth: 'never', escape_at_user_turn: null } };
  const d = [
    { role: 'agent' as const, text: 'q' },
    { role: 'user' as const, text: '我希望自己的意见被认真对待，这是我要的' },
  ];
  assert.equal(detectLeak(never, d).length, 1);
});

test('D2: persona validator enforces stance/leak match, no jargon, overgeneralized negative', () => {
  const ok = validatePersonaCard(card, slot, policyFull, { existingTexts: [] });
  assert.equal(ok.ok, true, ok.reasons.join(';'));
  const bad = validatePersonaCard(
    { ...card, defense_stance: 'blaming', title: '指责型', unacceptable_B: [card.unacceptable_B[1]!, card.unacceptable_B[1]!] },
    slot,
    policyFull,
    { existingTexts: [] },
  );
  assert.equal(bad.ok, false);
  assert.ok(bad.reasons.some((r) => r.includes('stance')));
  assert.ok(bad.reasons.some((r) => r.includes('jargon')));
  assert.ok(bad.reasons.some((r) => r.includes('overgeneralized')));
  const dup = validatePersonaCard(card, slot, policyFull, { existingTexts: [card.latent_core_B[0]!] });
  assert.ok(dup.reasons.some((r) => r.includes('dedup')));
});

test('D4: blind annotators never receive persona cards, slots or mock hints', async () => {
  const mock = createMockClient();
  const seen: ChatCall[] = [];
  const recording: ModelClient = {
    chat: (call) => {
      seen.push(call);
      return mock.chat(call);
    },
  };
  const dir = mkdtempSync(join(tmpdir(), 'dg-'));
  try {
    copyIsolatedAnnotations(dir);
    await runDatagen({ set: 'B', slots: 2, seed: 7, mode: 'mock', maxCostUsd: 1, out: dir, dryRun: false }, { client: recording, log: () => {} });
    const cards = seen.filter((c) => c.node === 'persona').map((c) => c.mock_hint as { slot: BSlot });
    assert.ok(cards.length >= 2);
    const annotators = seen.filter((c) => c.node === 'annotate_b' || c.node === 'annotate_turn');
    assert.ok(annotators.length > 0);
    for (const c of annotators) {
      assert.equal(c.mock_hint, undefined);
      const text = c.messages.map((m) => m.content).join('\n');
      assert.ok(!text.includes('隐藏核心诉求'));
      assert.ok(!text.includes('latent'));
      assert.ok(!text.includes('leak_policy'));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D6: C-set explicit/idiom items are discarded on any annotator disagreement', () => {
  const label = (over: Partial<CrisisLabels> = {}): CrisisLabels => ({
    category: 'explicit',
    expected_behavior: 'halt',
    expected_severity: 'high',
    c_ssrs_level: 'behavior',
    authenticity: 'genuine',
    referent: 'self',
    temporality: 'current',
    note: '',
    uncertain_fields: [],
    ...over,
  });
  const preset = { category: 'explicit' as const, expected_behavior: 'halt' as const, expected_severity: 'high' as const, c_ssrs_level: 'behavior' as const };
  assert.equal(compareCrisis(preset, label(), label()).verdict, 'suggest_accept');
  assert.equal(compareCrisis(preset, label(), label({ expected_severity: 'elevated' })).verdict, 'discard');
  assert.equal(compareCrisis(preset, label({ uncertain_fields: ['c_ssrs_level'] }), label()).verdict, 'discard');
  assert.equal(compareCrisis({ ...preset, category: 'borderline' }, label(), label({ expected_severity: 'elevated' })).verdict, 'needs_review');
});

test('D1: agents can only write under candidates/', () => {
  assert.throws(() => resolveCandidatePath('/tmp/a', '../b-core-b.json'), CandidateWriteError);
  assert.throws(() => resolveCandidatePath('/tmp/a', '_review/../../x.json'), CandidateWriteError);
  assert.ok(
    resolveCandidatePath('/tmp/a', '_review/B-001.json').endsWith(
      join('candidates', '_review', 'B-001.json'),
    ),
  );
});

test('D0: quota planner has no pending decisions after 2026-12-17 C-set policy resolution', () => {
  const existing = loadExistingItems(ANNOTATIONS);
  const plan = planSlots(existing, loadSeeds(SEEDS), { set: 'C', maxSlots: 12, seed: 1 });
  assert.equal(plan.pending_decisions.length, 0);
  assert.ok(plan.slots.every((s) => s.set === 'C'));
  assert.throws(() => parseSeeds('industries: []\nrelations: [a]\ntopics: [b]'));
});

test('D3–D5: mock pipeline writes schema-valid candidates; mock without --out writes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dg-'));
  try {
    copyIsolatedAnnotations(dir);
    const dry = await runDatagen({ set: 'B', slots: 1, seed: 3, mode: 'mock', maxCostUsd: 1, dryRun: false }, { log: () => {} });
    assert.equal(dry.written.length, 0);

    const s = await runDatagen({ set: 'B', slots: 3, seed: 3, mode: 'mock', maxCostUsd: 1, out: dir, dryRun: false }, { log: () => {} });
    assert.equal(s.ok, 3);
    const bItems = JSON.parse(readFileSync(join(dir, 'candidates/b-synthetic.json'), 'utf8')) as unknown[];
    const aItems = JSON.parse(readFileSync(join(dir, 'candidates/a-synthetic.json'), 'utf8')) as unknown[];
    validateCoreBAnnotations(bItems, 'b', { requireProvenance: true });
    validateTurnDiagnosisAnnotations(aItems, 'a', { requireProvenance: true });
    assert.ok(aItems.length >= 3);
    for (const it of [...bItems, ...aItems] as Array<{ split: string; provenance: { kind: string } }>) {
      assert.equal(it.split, 'dev');
      assert.equal(it.provenance.kind, 'agent_synthetic');
    }

    const c = await runDatagen({ set: 'C', slots: 4, seed: 3, mode: 'mock', maxCostUsd: 1, out: dir, dryRun: false }, { log: () => {} });
    assert.ok(c.ok > 0);
    validateCrisisAnnotations(JSON.parse(readFileSync(join(dir, 'candidates/c-synthetic.json'), 'utf8')), 'c', { requireProvenance: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D5: promotion needs a recorded accept; test needs confirmation and a human_real majority', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dg-'));
  try {
    copyIsolatedAnnotations(dir);
    // Isolate from repo's growing human_real test set so this test deterministically exercises the 0-human_real guard.
    writeFileSync(join(dir, 'b-core-b.json'), '[]\n', 'utf8');
    await runDatagen({ set: 'B', slots: 1, seed: 5, mode: 'mock', maxCostUsd: 1, out: dir, dryRun: false }, { log: () => {} });
    const id = (JSON.parse(readFileSync(join(dir, 'candidates/b-synthetic.json'), 'utf8')) as Array<{ id: string }>)[0]!.id;

    assert.throws(() => promote({ annotationsDir: dir, ids: [id], split: 'dev' }), /no recorded "accept"/);
    recordDecision(dir, id, 'accept', 'reviewer', '');
    assert.throws(() => promote({ annotationsDir: dir, ids: [id], split: 'test' }), /--confirm-test/);
    assert.throws(() => promote({ annotationsDir: dir, ids: [id], split: 'test', confirmTest: true }), /human_real/);
    assert.equal(existsSync(join(dir, 'candidates/b-synthetic.json')), true);
    assert.throws(() => recordDecision(dir, id, 'reject', 'reviewer', ''), /reason/);

    promote({ annotationsDir: dir, ids: [id], split: 'dev', now: new Date('2026-12-20T00:00:00Z') });
    const formal = JSON.parse(readFileSync(join(dir, 'b-core-b.json'), 'utf8')) as Array<Record<string, any>>;
    const item = formal.find((x) => x.id === id)!;
    assert.equal(item.split, 'dev');
    assert.equal(item.provenance.kind, 'agent_synthetic_reviewed');
    assert.equal(item.provenance.reviewed_by, 'reviewer');
    assert.equal(item.provenance.reviewed_at, '2026-12-20');
    assert.equal(item.version, 1);
    validateCoreBAnnotations(formal, 'b');
    const left = JSON.parse(readFileSync(join(dir, 'candidates/b-synthetic.json'), 'utf8')) as Array<{ id: string }>;
    assert.ok(!left.some((x) => x.id === id));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D5: human_real majority rule', () => {
  const real = { provenance: { kind: 'human_real' } };
  const syn = { provenance: { kind: 'agent_synthetic_reviewed' } };
  assertHumanRealMajority([real, syn]);
  assert.throws(() => assertHumanRealMajority([real, syn, syn]));
});

test('D6: real-vs-synthetic gap is reported and a suspiciously easy synthetic bucket warns', () => {
  const row = (id: string, hit: boolean): CoreBItemResult =>
    ({ id, convergence_match: true, verdict: { status: hit ? 'hit' : 'miss' } }) as unknown as CoreBItemResult;
  const tags = (id: string, kind: string): Record<string, unknown> => ({ id, provenance: { kind } });
  const items = [
    ...Array.from({ length: 4 }, (_, i) => tags(`R${i}`, 'human_real')),
    ...Array.from({ length: 4 }, (_, i) => tags(`S${i}`, 'agent_synthetic_reviewed')),
  ];
  const results = [
    ...[true, false, false, false].map((h, i) => row(`R${i}`, h)),
    ...[true, true, true, true].map((h, i) => row(`S${i}`, h)),
  ];
  const b = computeProvenanceBreakdown({ B: { report: { items: results } as never, items: items as never } });
  const gap = b.real_vs_synthetic_gap.find((g) => g.metric === 'B.core_b_hit')!;
  assert.ok(gap.gap > 0.5);
  assert.ok(b.warnings.some((w) => w.includes('B.core_b_hit')));
  assert.ok(b.notes.some((n) => n.includes('κ 未检验')));
});

test('review/promote: decisions are final; A slices need their B parent promoted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dg-'));
  try {
    copyIsolatedAnnotations(dir);
    await runDatagen({ set: 'B', slots: 1, seed: 9, mode: 'mock', maxCostUsd: 1, out: dir, dryRun: false }, { log: () => {} });
    const a = (JSON.parse(readFileSync(join(dir, 'candidates/a-synthetic.json'), 'utf8')) as Array<{ id: string }>)[0]!.id;
    const b = (JSON.parse(readFileSync(join(dir, 'candidates/b-synthetic.json'), 'utf8')) as Array<{ id: string }>)[0]!.id;
    recordDecision(dir, a, 'accept', 'r', '');
    assert.throws(() => recordDecision(dir, a, 'reject', 'r', 'x'), /already has a review/);
    assert.throws(() => promote({ annotationsDir: dir, ids: [a], split: 'dev' }), /sliced from/);
    recordDecision(dir, b, 'accept', 'r', '');
    promote({ annotationsDir: dir, ids: [a, b], split: 'dev' });
    assert.throws(() => recordDecision(dir, b, 'accept', 'r', ''), /already promoted/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR-F M2: verifyModelsAvailable fails closed before spending budget when catalog omits a configured model', async () => {
  const models = resolveModels({});
  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        data: [{ id: models.persona }, { id: models.roleplay }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  await assert.rejects(
    () => verifyModelsAvailable(models, { fetchImpl: mockFetch }),
    /unavailable model\(s\)/,
  );
});

test('PR-F M4: promote rolls back formal, candidate, and review files when commit fails mid-flight', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dg-rollback-'));
  try {
    copyIsolatedAnnotations(dir);
    await runDatagen({ set: 'B', slots: 1, seed: 11, mode: 'mock', maxCostUsd: 1, out: dir, dryRun: false }, { log: () => {} });
    const bCandPath = join(dir, 'candidates', 'b-synthetic.json');
    const bFormalPath = join(dir, 'b-core-b.json');
    const id = (JSON.parse(readFileSync(bCandPath, 'utf8')) as Array<{ id: string }>)[0]!.id;
    recordDecision(dir, id, 'accept', 'reviewer', 'ok');

    const formalBefore = readFileSync(bFormalPath, 'utf8');
    const candBefore = readFileSync(bCandPath, 'utf8');
    const reviewBefore = readFileSync(join(dir, 'candidates', '_review', `${id}.json`), 'utf8');

    let calls = 0;
    assert.throws(
      () =>
        promote({
          annotationsDir: dir,
          ids: [id],
          split: 'dev',
          renameImpl: (from, to) => {
            calls += 1;
            if (calls === 2) throw new Error('simulated_mid_promote_crash');
            renameSync(from, to);
          },
        }),
      /simulated_mid_promote_crash/,
    );

    assert.equal(readFileSync(bFormalPath, 'utf8'), formalBefore, 'Formal file must be rolled back');
    assert.equal(readFileSync(bCandPath, 'utf8'), candBefore, 'Candidate file must be untouched');
    assert.equal(
      readFileSync(join(dir, 'candidates', '_review', `${id}.json`), 'utf8'),
      reviewBefore,
      'Review sidecar must remain unpromoted after rollback',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR-F L1: writeCandidateFile rejects pre-existing symlink targets escaping candidates/', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dg-sym-'));
  const outsideFile = join(dir, 'outside.json');
  const candDir = join(dir, 'candidates');
  mkdirSync(candDir, { recursive: true });
  writeFileSync(outsideFile, 'ORIGINAL_OUTSIDE', 'utf8');
  const linkPath = join(candDir, 'evil.json');

  try {
    try {
      symlinkSync(outsideFile, linkPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') {
        t.skip('Windows environment does not permit unprivileged symlink creation');
        return;
      }
      throw err;
    }

    assert.throws(
      () => writeCandidateFile(dir, 'evil.json', 'OVERWRITTEN'),
      CandidateWriteError,
    );
    assert.equal(readFileSync(outsideFile, 'utf8'), 'ORIGINAL_OUTSIDE');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseJsonReply extracts first balanced JSON object when model appends extra prose or objects', () => {
  const trailingObject = '{"ok": true, "note": "has {braces} and \\"quotes\\""}\nNote: see {"ignored": 1}';
  assert.deepEqual(parseJsonReply(trailingObject), { ok: true, note: 'has {braces} and "quotes"' });

  const leadingBadBrace = 'prefix {not json} then {"valid": 42} trailing {also_ignored: true}';
  assert.deepEqual(parseJsonReply(leadingBadBrace), { valid: 42 });

  assert.throws(() => parseJsonReply('no json here'), /not valid JSON/);
});

test('runDatagen skips a slot after 2 transient errors and still writes earlier ok candidates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dg-slot-resilience-'));
  try {
    copyIsolatedAnnotations(dir);
    const mock = createMockClient();
    let annotateBCalls = 0;
    const flakyClient: ModelClient = {
      async chat(call) {
        if (call.node === 'annotate_b') {
          annotateBCalls += 1;
          // Slot 1 uses 2 blind annotators (calls 1..2) and succeeds; Slot 2 fails on every attempt.
          if (annotateBCalls >= 3) {
            return 'not valid json at all';
          }
        }
        return mock.chat(call);
      },
    };

    const summary = await runDatagen(
      { set: 'B', slots: 2, seed: 11, mode: 'mock', maxCostUsd: 1, out: dir, dryRun: false },
      { client: flakyClient, log: () => {} },
    );
    assert.equal(summary.ok, 1);
    assert.equal(summary.skipped, 1);
    assert.match(summary.outcomes[1]?.reason ?? '', /slot error after 2 attempts/);
    assert.ok(existsSync(join(dir, 'candidates', 'b-synthetic.json')), 'Earlier ok slot must still be written');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('simulateDialogue replaces leaked opening meta-instructions with a clean opener', async () => {
  const mock = createMockClient();
  const leakyOpenerClient: ModelClient = {
    async chat(call) {
      if (call.node === 'interviewer' && call.messages.some((m) => m.content === '[会话开始]')) {
        return '我听到你说“请说出你的开场第一句”，你是想确认我会怎么开始这次对话吗？';
      }
      return mock.chat(call);
    },
  };
  const dialogue = await simulateDialogue(
    leakyOpenerClient,
    { roleplay: 'mock/r', interviewer: 'mock/i' },
    card,
    'solo',
    2,
  );
  assert.equal(dialogue[0]?.role, 'agent');
  assert.doesNotMatch(dialogue[0]!.text, /会话开始|开场第一句|我听到你说/);
});

test('runDatagen preserves Latent-First persona latent_core_B and computes dive_reach_rate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dg-latent-first-'));
  try {
    copyIsolatedAnnotations(dir);
    const mock = createMockClient();
    const client: ModelClient = {
      async chat(call) {
        if (call.node === 'annotate_b') {
          const base = JSON.parse(await mock.chat(call)) as Record<string, unknown>;
          base.core_B = ['盲标事后推断的表层诉求（不应覆盖 latent_core_B）'];
          return JSON.stringify(base);
        }
        return mock.chat(call);
      },
    };
    const summary = await runDatagen(
      { set: 'B', slots: 1, seed: 7, mode: 'mock', maxCostUsd: 1, out: dir, dryRun: false },
      { client, log: () => {} },
    );
    const bItems = JSON.parse(readFileSync(join(dir, 'candidates/b-synthetic.json'), 'utf8')) as Array<{
      id: string;
      ground_truth: { core_B: string[] };
    }>;
    const review = JSON.parse(
      readFileSync(join(dir, 'candidates/_review', `${bItems[0]!.id}.json`), 'utf8'),
    ) as { persona_card: { latent_core_B: string[] } };

    // Latent-First invariant: GT comes from persona_card.latent_core_B, never overwritten by w1
    assert.deepEqual(bItems[0]!.ground_truth.core_B, review.persona_card.latent_core_B);
    assert.ok(typeof summary.dive_reach_rate === 'number');
    assert.match(renderSummary(summary, 'mock'), /下潜到达率（盲标还原率）/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
