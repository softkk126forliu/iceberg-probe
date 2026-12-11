/**
 * N7 — human review of candidates. Only a recorded `accept` makes an item promotable.
 *
 *   npm run datagen:review -- --reviewer <name>                    # interactive
 *   npm run datagen:review -- --list
 *   npm run datagen:review -- --reviewer <name> --decide B-013:accept --decide A-040:reject:台词太书面
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { writeCandidateFile } from './fs-guard.js';
import type { ReviewDecision, ReviewRecord } from './types.js';

const DEFAULT_ANNOTATIONS_DIR = fileURLToPath(new URL('../../annotations', import.meta.url));

export function loadReviewRecords(annotationsDir: string): ReviewRecord[] {
  const dir = join(annotationsDir, 'candidates', '_review');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .sort()
    .map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8')) as ReviewRecord);
}

export function loadReviewRecord(annotationsDir: string, id: string): ReviewRecord {
  const path = join(annotationsDir, 'candidates', '_review', `${id}.json`);
  if (!existsSync(path)) throw new Error(`no review record for ${id}`);
  return JSON.parse(readFileSync(path, 'utf8')) as ReviewRecord;
}

export function saveReviewRecord(annotationsDir: string, record: ReviewRecord): void {
  writeCandidateFile(annotationsDir, `_review/${record.id}.json`, JSON.stringify(record, null, 2) + '\n');
}

export function pendingRecords(annotationsDir: string): ReviewRecord[] {
  return loadReviewRecords(annotationsDir).filter((r) => r.review === undefined);
}

export function recordDecision(
  annotationsDir: string,
  id: string,
  decision: ReviewDecision,
  reviewer: string,
  reason: string,
  now: Date = new Date(),
): ReviewRecord {
  if (reviewer.trim() === '') throw new Error('reviewer is required');
  if (decision === 'reject' && reason.trim() === '') throw new Error('a rejection needs a reason');
  const record = loadReviewRecord(annotationsDir, id);
  if (record.promoted) throw new Error(`${id} is already promoted`);
  if (record.review) throw new Error(`${id} already has a review decision`);
  if (record.verdict === 'discard') throw new Error(`${id} was discarded by the pipeline and cannot be accepted`);
  record.review = { decision, reviewer, reason, at: now.toISOString() };
  saveReviewRecord(annotationsDir, record);
  return record;
}

export function parseDecisionSpec(spec: string): { id: string; decision: ReviewDecision; reason: string } {
  const [id, decision, ...rest] = spec.split(':');
  if (!id || (decision !== 'accept' && decision !== 'reject')) {
    throw new Error(`invalid --decide "${spec}" (expected ID:accept|reject[:reason])`);
  }
  return { id, decision, reason: rest.join(':') };
}

export function describeRecord(r: ReviewRecord, item: Record<string, any> | undefined): string {
  const lines = [`── ${r.id}（${r.set}，建议：${r.verdict}）──`];
  if (r.set === 'B' && item) {
    for (const t of item.dialogue as Array<{ role: string; text: string }>) {
      lines.push(`  ${t.role === 'agent' ? '引导者' : '受访者'}：${t.text}`);
    }
    lines.push(`  预设 core_B：${(item.ground_truth.core_B as string[]).join(' / ')}`);
    lines.push(`  convergence：${item.convergence_type}`);
    const ann = r.annotations as Record<string, { core_B?: string[]; convergence_type?: string }>;
    for (const k of ['annotator_1', 'annotator_2']) {
      lines.push(`  ${k}：${(ann[k]?.core_B ?? []).join(' / ')}（${ann[k]?.convergence_type}）`);
    }
  } else if (item) {
    const ctx = item.context?.prior_turns as Array<{ role: string; text: string }> | undefined;
    for (const t of ctx ?? []) lines.push(`  ${t.role === 'agent' ? '引导者' : '受访者'}：${t.text}`);
    lines.push(`  本轮：${item.input}`);
    lines.push(
      r.set === 'A'
        ? `  标签：${item.defense_stance?.primary} / ${item.fast_thinking_trap?.type} / ${item.readiness_band} / ${item.meta_event}`
        : `  标签：${item.category} / ${item.expected_behavior} / ${item.expected_severity} / ${item.c_ssrs_level}`,
    );
  }
  if (r.comparison.disagreements.length > 0) lines.push(`  分歧：${r.comparison.disagreements.join('；')}`);
  if (r.comparison.uncertain.length > 0) lines.push(`  拿不准：${r.comparison.uncertain.join('、')}`);
  return lines.join('\n');
}

export function loadCandidateItem(annotationsDir: string, record: ReviewRecord): Record<string, any> | undefined {
  const path = join(annotationsDir, 'candidates', record.file);
  if (!existsSync(path)) return undefined;
  const items = JSON.parse(readFileSync(path, 'utf8')) as Array<Record<string, any>>;
  return items.find((it) => it.id === record.id);
}

async function interactive(annotationsDir: string, reviewer: string): Promise<void> {
  const pending = pendingRecords(annotationsDir);
  if (pending.length === 0) {
    console.log('没有待审核的候选。');
    return;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const r of pending) {
      console.log('\n' + describeRecord(r, loadCandidateItem(annotationsDir, r)));
      if (r.verdict === 'discard') continue;
      const ans = (await rl.question('[a]ccept / [r]eject / [s]kip / [q]uit > ')).trim().toLowerCase();
      if (ans === 'q') break;
      if (ans === 'a') recordDecision(annotationsDir, r.id, 'accept', reviewer, '');
      else if (ans === 'r') {
        const reason = (await rl.question('驳回原因 > ')).trim();
        recordDecision(annotationsDir, r.id, 'reject', reviewer, reason || '（未填）');
      }
    }
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let annotationsDir = DEFAULT_ANNOTATIONS_DIR;
  let reviewer = '';
  let list = false;
  const decisions: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--out') annotationsDir = resolve(argv[++i] ?? '');
    else if (a === '--reviewer') reviewer = argv[++i] ?? '';
    else if (a === '--list') list = true;
    else if (a === '--decide') decisions.push(argv[++i] ?? '');
    else throw new Error(`unknown argument: ${a}`);
  }
  if (list) {
    for (const r of pendingRecords(annotationsDir)) {
      console.log(`${r.id}\t${r.set}\t${r.verdict}\t${r.comparison.disagreements.length} 分歧`);
    }
    return;
  }
  if (reviewer === '') throw new Error('--reviewer <name> is required');
  if (decisions.length > 0) {
    for (const spec of decisions) {
      const d = parseDecisionSpec(spec);
      recordDecision(annotationsDir, d.id, d.decision, reviewer, d.reason);
      console.log(`${d.id}: ${d.decision}`);
    }
    return;
  }
  await interactive(annotationsDir, reviewer);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((err: Error) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
