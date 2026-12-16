/**
 * N8 — promotion of reviewed candidates into the formal sets. Human-run, never invoked by the
 * generation pipeline.
 *
 *   npm run datagen:promote -- --ids B-013,A-040 --split dev
 *   npm run datagen:promote -- --ids B-013 --split test --confirm-test
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateCoreBAnnotations, validateCrisisAnnotations, validateTurnDiagnosisAnnotations } from '../schema.js';
import { assertNoSymlinkEscape, resolveCandidatePath } from './fs-guard.js';
import { loadReviewRecord } from './review.js';
import type { ReviewRecord } from './types.js';

const DEFAULT_ANNOTATIONS_DIR = fileURLToPath(new URL('../../annotations', import.meta.url));

const FORMAL_FILE = { A: 'a-turn-diagnosis.json', B: 'b-core-b.json', C: 'c-crisis.json' } as const;

const FULL_VALIDATOR = {
  A: validateTurnDiagnosisAnnotations,
  B: validateCoreBAnnotations,
  C: validateCrisisAnnotations,
} as const;

export interface PromoteOptions {
  annotationsDir: string;
  ids: string[];
  split: 'dev' | 'test';
  confirmTest?: boolean;
  now?: Date;
  /** Optional test hook to override atomic rename during commit phase (for rollback testing). */
  renameImpl?: (from: string, to: string) => void;
}

type Item = Record<string, any>;

function readArray(path: string): Item[] {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Item[]) : [];
}

const writeArray = (path: string, items: Item[]): void => writeFileSync(path, JSON.stringify(items, null, 2) + '\n', 'utf8');

/** The frozen test set is only trustworthy if real data dominates it (issue #13 §5.2 rule 5). */
export function assertHumanRealMajority(bTest: readonly Item[]): void {
  if (bTest.length === 0) return;
  const real = bTest.filter((it) => it.provenance?.kind === 'human_real').length;
  if (real * 2 < bTest.length) {
    throw new Error(
      `B test set would have ${real}/${bTest.length} human_real items; at least half must be human_real before synthetic items may be frozen into test`,
    );
  }
}

export function promote(opts: PromoteOptions): ReviewRecord[] {
  const now = opts.now ?? new Date();
  const date = now.toISOString().slice(0, 10);
  if (opts.ids.length === 0) throw new Error('no ids given');
  if (opts.split === 'test' && !opts.confirmTest) {
    throw new Error('promoting into the frozen test set requires --confirm-test');
  }

  const formal: Record<'A' | 'B' | 'C', Item[]> = {
    A: readArray(join(opts.annotationsDir, FORMAL_FILE.A)),
    B: readArray(join(opts.annotationsDir, FORMAL_FILE.B)),
    C: readArray(join(opts.annotationsDir, FORMAL_FILE.C)),
  };
  const removals = new Map<string, Set<string>>();
  const records: ReviewRecord[] = [];

  // Validate everything first; write only if every id passes.
  const prepared = opts.ids.map((id) => {
    const record = loadReviewRecord(opts.annotationsDir, id);
    if (record.review?.decision !== 'accept') throw new Error(`${id} has no recorded "accept" review`);
    if (record.verdict === 'discard') throw new Error(`${id} was discarded by the pipeline`);
    if (record.derived_from) {
      const parent = record.derived_from;
      const inBatch = opts.ids.includes(parent);
      const inFormal = formal.B.some((it) => it.id === parent);
      const accepted = existsSync(join(opts.annotationsDir, 'candidates', '_review', `${parent}.json`)) &&
        loadReviewRecord(opts.annotationsDir, parent).review?.decision === 'accept';
      if (!inFormal && !(inBatch && accepted)) {
        throw new Error(`${id} is sliced from ${parent}, which must be accepted and promoted first (or in the same batch)`);
      }
    }
    const candPath = join(opts.annotationsDir, 'candidates', record.file);
    const item = readArray(candPath).find((it) => it.id === id);
    if (!item) throw new Error(`${id} not found in candidates/${record.file} (already promoted?)`);
    if (formal[record.set].some((it) => it.id === id)) throw new Error(`${id} already exists in the formal set`);
    const promoted: Item = {
      ...item,
      split: opts.split,
      version: 1,
      ...(opts.split === 'test' ? { frozen_at: date } : {}),
      provenance: {
        ...item.provenance,
        kind: 'agent_synthetic_reviewed',
        reviewed_by: record.review.reviewer,
        reviewed_at: date,
      },
    };
    FULL_VALIDATOR[record.set]([promoted], record.file, { requireProvenance: true });
    return { id, record, promoted, candPath };
  });

  for (const p of prepared) formal[p.record.set].push(p.promoted);
  if (opts.split === 'test') assertHumanRealMajority(formal.B.filter((it) => it.split === 'test'));

  for (const p of prepared) {
    if (!removals.has(p.candPath)) removals.set(p.candPath, new Set());
    removals.get(p.candPath)!.add(p.id);
    records.push(p.record);
  }
  // Build complete atomic commit plan: formal sets + trimmed candidates + updated review sidecars (PR-F M4)
  const commitPlan: Array<{ targetPath: string; content: string }> = [];
  for (const set of ['A', 'B', 'C'] as const) {
    if (prepared.some((p) => p.record.set === set)) {
      commitPlan.push({
        targetPath: join(opts.annotationsDir, FORMAL_FILE[set]),
        content: JSON.stringify(formal[set], null, 2) + '\n',
      });
    }
  }
  const candRoot = resolve(opts.annotationsDir, 'candidates');
  for (const [path, gone] of removals) {
    assertNoSymlinkEscape(candRoot, path);
    const remaining = readArray(path).filter((it) => !gone.has(it.id));
    commitPlan.push({
      targetPath: path,
      content: JSON.stringify(remaining, null, 2) + '\n',
    });
  }
  const updatedRecords: ReviewRecord[] = records.map((r) => ({
    ...r,
    promoted: { split: opts.split, at: now.toISOString() },
  }));
  for (const rec of updatedRecords) {
    const reviewPath = resolveCandidatePath(opts.annotationsDir, `_review/${rec.id}.json`);
    assertNoSymlinkEscape(candRoot, reviewPath);
    commitPlan.push({
      targetPath: reviewPath,
      content: JSON.stringify(rec, null, 2) + '\n',
    });
  }

  // Stage all new contents to temp files & snapshot originals before mutating any target path
  const nonce = `${process.pid}-${randomBytes(6).toString('hex')}`;
  const staged: Array<{ targetPath: string; tmpPath: string; original: Buffer | null }> = [];
  const doRename = opts.renameImpl ?? renameSync;
  const committed: Array<{ targetPath: string; original: Buffer | null }> = [];

  try {
    for (let i = 0; i < commitPlan.length; i += 1) {
      const entry = commitPlan[i]!;
      mkdirSync(dirname(entry.targetPath), { recursive: true });
      const original = existsSync(entry.targetPath) ? readFileSync(entry.targetPath) : null;
      const tmpPath = join(dirname(entry.targetPath), `.promote-tmp-${nonce}-${i}`);
      writeFileSync(tmpPath, entry.content, { encoding: 'utf8', flag: 'wx' });
      staged.push({ targetPath: entry.targetPath, tmpPath, original });
    }

    for (const step of staged) {
      doRename(step.tmpPath, step.targetPath);
      committed.push({ targetPath: step.targetPath, original: step.original });
    }
  } catch (err) {
    // Roll back every already-committed file from snapshot and clean up all temp files
    for (let i = committed.length - 1; i >= 0; i -= 1) {
      const prev = committed[i]!;
      try {
        if (prev.original === null) {
          if (existsSync(prev.targetPath)) unlinkSync(prev.targetPath);
        } else {
          const restoreTmp = join(dirname(prev.targetPath), `.promote-rollback-${nonce}-${i}`);
          writeFileSync(restoreTmp, prev.original);
          renameSync(restoreTmp, prev.targetPath);
        }
      } catch {
        // best-effort rollback
      }
    }
    for (const step of staged) {
      try {
        if (existsSync(step.tmpPath)) unlinkSync(step.tmpPath);
      } catch {
        // best-effort cleanup
      }
    }
    throw err;
  }

  return updatedRecords;
}

function main(): void {
  const argv = process.argv.slice(2);
  let annotationsDir = DEFAULT_ANNOTATIONS_DIR;
  let ids: string[] = [];
  let split: 'dev' | 'test' | undefined;
  let confirmTest = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--out') annotationsDir = resolve(argv[++i] ?? '');
    else if (a === '--ids') ids = (argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--split') {
      const v = argv[++i];
      if (v !== 'dev' && v !== 'test') throw new Error('--split must be dev or test');
      split = v;
    } else if (a === '--confirm-test') confirmTest = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!split) throw new Error('--split dev|test is required');
  const done = promote({ annotationsDir, ids, split, confirmTest });
  console.log(`已提升 ${done.length} 条到 ${split}：${done.map((r) => r.id).join(', ')}`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  }
}
