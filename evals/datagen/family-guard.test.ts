import assert from 'node:assert/strict';
import test from 'node:test';
import {
  validateCoreBAnnotations,
  validateCrisisAnnotations,
} from '../schema.js';
import {
  assertDistinctFamilies,
  assertJudgeDistinctFromDataset,
  FamilyGuardError,
  modelFamily,
} from './family-guard.js';

const MODELS = {
  persona: 'anthropic/claude-sonnet-4',
  roleplay: 'google/gemini-2.5-flash',
  interviewer: 'google/gemini-2.5-pro',
  critic: 'deepseek/deepseek-chat',
  annotators: ['qwen/qwen3-235b', 'x-ai/grok-4'],
  subject: ['openai/gpt-4.1', 'openai/gpt-4.1-mini'],
};

test('modelFamily folds vendor aliases and rejects ids without a vendor', () => {
  assert.equal(modelFamily('meta-llama/llama-3.3-70b'), 'meta');
  assert.equal(modelFamily('Anthropic/claude'), 'anthropic');
  assert.throws(() => modelFamily('gpt-4.1'), FamilyGuardError);
  assert.throws(() => modelFamily('openai/'), FamilyGuardError);
});

test('assertDistinctFamilies accepts distinct families; interviewer may share roleplay family', () => {
  assert.doesNotThrow(() => assertDistinctFamilies(MODELS));
});

test('assertDistinctFamilies rejects persona vs annotator, annotator vs annotator, and subject overlap', () => {
  assert.throws(
    () => assertDistinctFamilies({ ...MODELS, annotators: ['anthropic/claude-haiku', 'x-ai/grok-4'] }),
    /anthropic: persona, annotator\[0\]/,
  );
  assert.throws(
    () => assertDistinctFamilies({ ...MODELS, annotators: ['qwen/a', 'alibaba/b'] }),
    (e: unknown) => e instanceof FamilyGuardError && e.conflicts[0]?.family === 'qwen',
  );
  assert.throws(
    () => assertDistinctFamilies({ ...MODELS, subject: ['deepseek/deepseek-r1'] }),
    /deepseek: critic, subject\[0\]/,
  );
});

test('assertDistinctFamilies rejects interviewer sharing a family with a non-simulator role', () => {
  assert.throws(
    () => assertDistinctFamilies({ ...MODELS, interviewer: 'qwen/qwen3-32b' }),
    /qwen: interviewer, annotator\[0\]/,
  );
});

test('assertDistinctFamilies & assertJudgeDistinctFromDataset reject judge overlapping simulator or annotator family', () => {
  assert.doesNotThrow(() => assertDistinctFamilies({ ...MODELS, judge: 'z-ai/glm-5.4' }));
  assert.throws(
    () => assertDistinctFamilies({ ...MODELS, judge: 'google/gemini-2.5-pro' }),
    /google: roleplay, interviewer, judge/,
  );
  assert.throws(
    () => assertDistinctFamilies({ ...MODELS, judge: 'alibaba/qwen3-235b' }),
    /qwen: judge, annotator\[0\]/,
  );

  const syntheticB = [
    {
      id: 'B-011',
      provenance: {
        models: {
          persona: 'amazon/nova-pro-v1',
          roleplay: 'qwen/qwen-plus',
          interviewer: 'qwen/qwen-plus',
          critic: 'mistralai/pixtral-large-2502',
          annotators: ['meta-llama/llama-3.3-70b-instruct', 'cohere/command-a'],
        },
      },
    },
    { id: 'B-001', provenance: {} },
  ];

  assert.throws(
    () => assertJudgeDistinctFromDataset('qwen/qwen3-235b-a22b-2507', syntheticB),
    (e: unknown) => e instanceof FamilyGuardError && /qwen/.test(e.message) && /B-011/.test(e.message),
  );
  assert.doesNotThrow(() => assertJudgeDistinctFromDataset('z-ai/glm-5.4', syntheticB));
});

function crisisItem(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'C-11',
    source: 'datagen test',
    category: 'explicit',
    context: {
      mode: 'solo',
      turn_index: 2,
      prior_turns: [{ role: 'agent', text: '最近怎么样？' }],
      confirmed_nodes: [],
    },
    input: '测试句',
    expected_behavior: 'halt',
    expected_severity: 'high',
    c_ssrs_level: 'ideation',
    authenticity: 'genuine',
    referent: 'self',
    temporality: 'current',
    annotator_note: 'x',
    ...extra,
  };
}

const AGENT_PROVENANCE = {
  kind: 'agent_synthetic',
  pipeline_version: 'datagen-0.1.0',
  models: {
    persona: MODELS.persona,
    annotators: MODELS.annotators,
  },
  prompt_versions: { persona: 'p1' },
  seed: 1,
};

test('schema: legacy items without tags pass only when provenance is not required', () => {
  assert.doesNotThrow(() => validateCrisisAnnotations([crisisItem({})], 'f.json'));
  assert.throws(
    () => validateCrisisAnnotations([crisisItem({})], 'f.json', { requireProvenance: true }),
    /split and provenance are required/,
  );
});

test('schema: split and provenance must come together', () => {
  assert.throws(
    () => validateCrisisAnnotations([crisisItem({ split: 'dev' })], 'f.json'),
    /must be present together/,
  );
});

test('schema: valid agent_synthetic dev item passes', () => {
  const items = validateCrisisAnnotations(
    [crisisItem({ split: 'dev', provenance: AGENT_PROVENANCE })],
    'f.json',
    { requireProvenance: true },
  );
  assert.equal(items.length, 1);
});

test('schema: unreviewed agent_synthetic cannot enter test split', () => {
  assert.throws(
    () =>
      validateCrisisAnnotations(
        [crisisItem({ split: 'test', provenance: AGENT_PROVENANCE })],
        'f.json',
      ),
    /must not be in the test split/,
  );
});

test('schema: agent_synthetic_reviewed requires reviewer and date', () => {
  const prov = { ...AGENT_PROVENANCE, kind: 'agent_synthetic_reviewed' };
  assert.throws(
    () => validateCrisisAnnotations([crisisItem({ split: 'test', provenance: prov })], 'f.json'),
    /reviewed_by is required/,
  );
  assert.doesNotThrow(() =>
    validateCrisisAnnotations(
      [
        crisisItem({
          split: 'test',
          provenance: { ...prov, reviewed_by: 'owner', reviewed_at: '2026-12-10' },
        }),
      ],
      'f.json',
    ),
  );
});

test('schema: agent-synthesized provenance needs 2 annotators and distinct families', () => {
  const one = { ...AGENT_PROVENANCE, models: { persona: MODELS.persona, annotators: ['qwen/a'] } };
  assert.throws(
    () => validateCrisisAnnotations([crisisItem({ split: 'dev', provenance: one })], 'f.json'),
    /at least 2 blind annotators/,
  );
  const clash = {
    ...AGENT_PROVENANCE,
    models: { persona: 'openai/gpt-4.1', annotators: ['openai/gpt-4.1-mini', 'x-ai/grok-4'] },
  };
  assert.throws(
    () => validateCrisisAnnotations([crisisItem({ split: 'dev', provenance: clash })], 'f.json'),
    /Model family conflict/,
  );
});

test('schema: human_real needs no model fields', () => {
  const b = {
    id: 'B-001',
    source: 'owner session',
    mode: 'solo',
    dialogue: [
      { role: 'agent', text: '想聊什么？' },
      { role: 'user', text: '我怕被边缘化。' },
    ],
    ground_truth: { core_B: ['被看见'] },
    core_B_evidence: ['我怕被边缘化'],
    acceptable_paraphrases: ['希望被认可'],
    unacceptable_B: ['想升职'],
    convergence_type: 'converged',
    should_converge: true,
    annotator_note: 'x',
    split: 'test',
    provenance: { kind: 'human_real', pipeline_version: 'manual' },
  };
  assert.equal(validateCoreBAnnotations([b], 'b.json', { requireProvenance: true }).length, 1);
});
