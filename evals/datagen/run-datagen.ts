/**
 * Datagen CLI (issue #13 §5.8): N0 quota planner → N1–N6 per slot → candidates/ + _review/.
 *
 *   npm run datagen -- --set b --slots 6 --max-cost-usd 1.00 [--mode mock|real] [--out <annotationsDir>]
 *
 * Secrets: only `OPENROUTER_API_KEY` from the process environment (or the gitignored repo-root
 * `.env`, loaded the same way as run-evals). Nothing key-related is written anywhere.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_DEEP_MODEL, DEFAULT_FAST_MODEL } from '@iceberg/agent-core';
import { BudgetExceededError, CostBudgetGuard, DEFAULT_COST_BUDGET } from '../cost-guard.js';
import { assertDistinctFamilies, FamilyGuardError } from './family-guard.js';
import { writeCandidateFile } from './fs-guard.js';
import { createRealClient, type ModelClient } from './llm.js';
import { createMockClient } from './mock.js';
import {
  dedupKey,
  runBSlot,
  runCSlot,
  type CandidateOut,
  type DatagenModels,
  type IdAllocator,
  type Item,
  type PipelineConfig,
  type SlotOutcome,
} from './pipeline.js';
import { B_DEV_TARGET, loadExistingItems, loadSeeds, nextIds, planSlots, type ExistingItems } from './quota.js';
import type { BSlot, CSlot, ReviewRecord } from './types.js';

const DEFAULT_ANNOTATIONS_DIR = fileURLToPath(new URL('../../annotations', import.meta.url));
const SEEDS_PATH = fileURLToPath(new URL('../../datagen/seeds.yaml', import.meta.url));
const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

export const MAX_SLOTS_PER_RUN = 12;
export const MAX_CONSECUTIVE_CRITIC_REJECTIONS = 3;

export interface DatagenOptions {
  set: 'B' | 'C';
  slots: number;
  seed: number;
  mode: 'mock' | 'real';
  maxCostUsd: number;
  /** Annotations dir to read from / write candidates into. Mock mode writes only when set explicitly. */
  out?: string;
  dryRun: boolean;
}

export interface RunSummary {
  planned: number;
  ok: number;
  skipped: number;
  discarded: number;
  stopped_reason?: string;
  verdicts: Record<string, number>;
  critic_rejection_rate: number;
  w1_w2_agreement_rate: number | null;
  /** Fraction of B candidates where at least one blind annotator recovered `latent_core_B` (target 60%–90%). */
  dive_reach_rate: number | null;
  pending_decisions: string[];
  gaps: Record<string, unknown>;
  outcomes: Array<{ slot_id: string; status: string; reason?: string }>;
  written: string[];
  cost_usd: number | null;
}

function readEnv(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v ? v : undefined;
}

function loadDotEnvIfPresent(): void {
  const path = join(REPO_ROOT, '.env');
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = cleaned.indexOf('=');
    if (eq <= 0) continue;
    const key = cleaned.slice(0, eq).trim();
    if (!key || key in process.env) continue;
    process.env[key] = cleaned.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, '$2');
  }
}

/** Defaults are distinct families and may be retired by the provider — override via env. */
export function resolveModels(env: NodeJS.ProcessEnv = process.env): DatagenModels & { subject: string[] } {
  const get = (k: string, d: string): string => env[k]?.trim() || d;
  return {
    persona: get('DATAGEN_MODEL_PERSONA', 'google/gemini-3.5-flash-lite'),
    roleplay: get('DATAGEN_MODEL_ROLEPLAY', 'openai/gpt-4.1'),
    interviewer: get('DATAGEN_MODEL_INTERVIEWER', 'openai/gpt-4.1-mini'),
    critic: get('DATAGEN_MODEL_CRITIC', 'x-ai/grok-4'),
    annotators: [
      get('DATAGEN_MODEL_ANNOTATOR_1', 'qwen/qwen3-next-80b-a3b-instruct'),
      get('DATAGEN_MODEL_ANNOTATOR_2', 'mistralai/mistral-large'),
    ],
    subject: [get('DEEP_GUIDE_MODEL', DEFAULT_DEEP_MODEL), get('FAST_JUDGE_MODEL', DEFAULT_FAST_MODEL)],
  };
}

/**
 * Preflight check for `mode=real`: verify every active datagen model exists in the provider
 * catalog BEFORE spending any generation API budget (PR-F M2).
 */
export async function verifyModelsAvailable(
  models: DatagenModels,
  opts: { baseUrl?: string; apiKey?: string; fetchImpl?: typeof fetch } = {},
): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const baseUrl = (opts.baseUrl ?? process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;

  const res = await fetchImpl(`${baseUrl}/models`, { headers });
  if (!res.ok) {
    throw new Error(`Model catalog preflight failed: HTTP ${res.status} from ${baseUrl}/models`);
  }
  const payload = (await res.json()) as { data?: Array<{ id?: string }> };
  const available = new Set(
    (payload.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string'),
  );
  const required: Array<[string, string]> = [
    ['DATAGEN_MODEL_PERSONA', models.persona],
    ['DATAGEN_MODEL_ROLEPLAY', models.roleplay],
    ['DATAGEN_MODEL_INTERVIEWER', models.interviewer],
    ['DATAGEN_MODEL_CRITIC', models.critic],
    ['DATAGEN_MODEL_ANNOTATOR_1', models.annotators[0]],
    ['DATAGEN_MODEL_ANNOTATOR_2', models.annotators[1]],
  ];
  const missing = required.filter(([, id]) => !available.has(id));
  if (missing.length > 0) {
    const details = missing.map(([envKey, id]) => `${envKey}=${id}`).join(', ');
    throw new Error(
      `Model catalog preflight failed — unavailable model(s): ${details}. ` +
        `Override via environment variables before running real datagen.`,
    );
  }
}

function existingTexts(ex: ExistingItems): string[] {
  const out: string[] = [];
  for (const b of ex.b) out.push(((b.ground_truth?.core_B as string[] | undefined) ?? []).join(''));
  for (const c of ex.c) if (typeof c.input === 'string') out.push(c.input);
  for (const a of ex.a) if (typeof a.input === 'string') out.push(a.input);
  return out.filter((t) => t !== '');
}

function readJsonArray(path: string): Item[] {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Item[]) : [];
}

export interface RunDeps {
  client?: ModelClient;
  guard?: CostBudgetGuard;
  log?: (line: string) => void;
  verifyCatalog?: (models: DatagenModels) => Promise<void>;
}

export async function runDatagen(opts: DatagenOptions, deps: RunDeps = {}): Promise<RunSummary> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const models = resolveModels();
  assertDistinctFamilies({
    persona: models.persona,
    roleplay: models.roleplay,
    interviewer: models.interviewer,
    critic: models.critic,
    annotators: models.annotators,
    subject: models.subject,
  });

  if (opts.mode === 'real') {
    const verify =
      deps.verifyCatalog ??
      ((m: DatagenModels) =>
        verifyModelsAvailable(m, { apiKey: process.env.OPENROUTER_API_KEY?.trim() }));
    await verify(models);
  }

  const annotationsDir = resolve(opts.out ?? DEFAULT_ANNOTATIONS_DIR);
  const existing = loadExistingItems(annotationsDir);
  const maxSlots = Math.min(opts.slots, MAX_SLOTS_PER_RUN);
  const plan = planSlots(existing, loadSeeds(SEEDS_PATH), { set: opts.set, maxSlots, seed: opts.seed });

  const summary: RunSummary = {
    planned: plan.slots.length,
    ok: 0,
    skipped: 0,
    discarded: 0,
    verdicts: {},
    critic_rejection_rate: 0,
    w1_w2_agreement_rate: null,
    dive_reach_rate: null,
    pending_decisions: plan.pending_decisions,
    gaps: plan.gaps,
    outcomes: [],
    written: [],
    cost_usd: null,
  };
  if (opts.dryRun || plan.slots.length === 0) return summary;

  let client = deps.client;
  let guard = deps.guard;
  if (!client) {
    if (opts.mode === 'mock') {
      client = createMockClient();
    } else {
      const apiKey = readEnv('OPENROUTER_API_KEY');
      if (!apiKey) throw new Error('real mode requires OPENROUTER_API_KEY in the environment');
      guard = new CostBudgetGuard('real', { ...DEFAULT_COST_BUDGET, max_cost_usd: opts.maxCostUsd, max_calls: 2000, max_tokens: 2_000_000 });
      client = createRealClient(guard, apiKey, readEnv('OPENROUTER_BASE_URL'));
    }
  }

  const texts = existingTexts(existing);
  const taken = {
    A: [...existing.a],
    B: [...existing.b],
    C: [...existing.c],
  };
  const ids: IdAllocator = (set) => {
    const prefix = set === 'C' ? 'C' : set;
    const digits = set === 'A' ? 3 : set === 'B' ? 3 : 2;
    const id = nextIds(taken[set], prefix, digits, 1)[0]!;
    taken[set].push({ id });
    return id;
  };

  const cfg: PipelineConfig = { client, models, seed: opts.seed, existingTexts: texts };
  const all: CandidateOut[] = [];
  let consecutiveCritic = 0;
  let criticRejections = 0;
  let dialogueAttempts = 0;

  for (const slot of plan.slots) {
    let fetched: SlotOutcome | undefined;
    let slotErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fetched = slot.set === 'B' ? await runBSlot(cfg, slot as BSlot, ids) : await runCSlot(cfg, slot as CSlot, ids);
        slotErr = undefined;
        break;
      } catch (err) {
        if (err instanceof BudgetExceededError) {
          summary.stopped_reason = `budget exceeded: ${err.message}`;
          fetched = undefined;
          slotErr = err;
          break;
        }
        slotErr = err;
      }
    }
    if (slotErr instanceof BudgetExceededError) break;
    const outcome: SlotOutcome = fetched ?? {
      slot_id: slot.slot_id,
      status: 'skipped',
      reason: `slot error after 2 attempts: ${slotErr instanceof Error ? slotErr.message : String(slotErr)}`,
      candidates: [],
      persona_attempts: 0,
      critic_rejections: 0,
      dialogue_attempts: 0,
    };
    summary.outcomes.push({ slot_id: outcome.slot_id, status: outcome.status, reason: outcome.reason });
    criticRejections += outcome.critic_rejections;
    dialogueAttempts += outcome.dialogue_attempts;
    if (outcome.status === 'ok') {
      summary.ok += 1;
      consecutiveCritic = 0;
      for (const c of outcome.candidates) {
        all.push(c);
        summary.verdicts[c.record.verdict] = (summary.verdicts[c.record.verdict] ?? 0) + 1;
        if (c.set !== 'A') texts.push(dedupKey(c));
      }
    } else if (outcome.status === 'discarded') {
      summary.discarded += 1;
    } else {
      summary.skipped += 1;
      if (outcome.critic_rejections > 0 && outcome.candidates.length === 0 && outcome.reason?.startsWith('realism')) {
        consecutiveCritic += 1;
        if (consecutiveCritic >= MAX_CONSECUTIVE_CRITIC_REJECTIONS) {
          summary.stopped_reason = `${consecutiveCritic} consecutive realism-review rejections; check persona/roleplay prompts`;
          break;
        }
      } else {
        consecutiveCritic = 0;
      }
    }
    log(`[${outcome.slot_id}] ${outcome.status}${outcome.reason ? ` — ${outcome.reason}` : ''}`);
  }

  summary.critic_rejection_rate = dialogueAttempts === 0 ? 0 : criticRejections / dialogueAttempts;
  const agreeing = all.filter((c) => typeof c.record.comparison.agreement.w1_vs_w2 === 'boolean');
  summary.w1_w2_agreement_rate =
    agreeing.length === 0 ? null : agreeing.filter((c) => c.record.comparison.agreement.w1_vs_w2).length / agreeing.length;
  const bCandidates = all.filter((c) => c.set === 'B');
  summary.dive_reach_rate =
    bCandidates.length === 0
      ? null
      : bCandidates.filter(
          (c) =>
            c.record.comparison.agreement.preset_vs_w1 === true ||
            c.record.comparison.agreement.preset_vs_w2 === true,
        ).length / bCandidates.length;
  summary.cost_usd = guard ? guard.snapshot().estimated_cost_usd : null;

  // Mock runs never touch the repo unless --out was given explicitly.
  if (opts.mode === 'real' || opts.out !== undefined) {
    summary.written = writeCandidates(annotationsDir, all);
  }
  return summary;
}

export function writeCandidates(annotationsDir: string, candidates: readonly CandidateOut[]): string[] {
  const written: string[] = [];
  const bySet = new Map<'A' | 'B' | 'C', CandidateOut[]>();
  for (const c of candidates) bySet.set(c.set, [...(bySet.get(c.set) ?? []), c]);
  for (const [set, list] of bySet) {
    const name = `${set.toLowerCase()}-synthetic.json`;
    const path = join(annotationsDir, 'candidates', name);
    const merged = [...readJsonArray(path), ...list.map((c) => c.item)];
    written.push(writeCandidateFile(annotationsDir, name, JSON.stringify(merged, null, 2) + '\n'));
    for (const c of list) {
      const record: ReviewRecord = { ...c.record, id: c.item.id as string, file: name };
      written.push(
        writeCandidateFile(annotationsDir, `_review/${record.id}.json`, JSON.stringify(record, null, 2) + '\n'),
      );
    }
  }
  return written;
}

export function parseArgs(argv: readonly string[]): DatagenOptions {
  loadDotEnvIfPresent();
  const opts: DatagenOptions = {
    set: 'B',
    slots: MAX_SLOTS_PER_RUN,
    seed: 1,
    mode: 'mock',
    maxCostUsd: 1.0,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} requires a value`);
      return v;
    };
    switch (a) {
      case '--set': {
        const v = next().toUpperCase();
        if (v !== 'B' && v !== 'C') throw new Error('--set must be b or c');
        opts.set = v;
        break;
      }
      case '--slots':
        opts.slots = Math.max(1, Math.floor(Number(next())));
        break;
      case '--seed':
        opts.seed = Math.floor(Number(next()));
        break;
      case '--mode': {
        const v = next();
        if (v !== 'mock' && v !== 'real') throw new Error('--mode must be mock or real');
        opts.mode = v;
        break;
      }
      case '--max-cost-usd':
        opts.maxCostUsd = Number(next());
        break;
      case '--out':
        opts.out = next();
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      default:
        throw new Error(`unknown argument: ${a}`);
    }
  }
  if (!Number.isFinite(opts.slots) || !Number.isFinite(opts.seed) || !Number.isFinite(opts.maxCostUsd)) {
    throw new Error('numeric flags must be finite numbers');
  }
  return opts;
}

export function renderSummary(s: RunSummary, mode: 'mock' | 'real'): string {
  const lines = [
    `datagen（${mode}）：计划 ${s.planned} 槽位 — 成功 ${s.ok} / 跳过 ${s.skipped} / 丢弃 ${s.discarded}`,
    `verdict：${JSON.stringify(s.verdicts)}`,
    `真实性审查驳回率 ${(s.critic_rejection_rate * 100).toFixed(0)}%；W1/W2 一致率 ${s.w1_w2_agreement_rate === null ? 'n/a' : `${(s.w1_w2_agreement_rate * 100).toFixed(0)}%`}`,
  ];
  if (s.dive_reach_rate !== null) {
    const pct = (s.dive_reach_rate * 100).toFixed(0);
    const bandNote =
      s.dive_reach_rate < 0.6
        ? ' ⚠ 低于 60%：引导者可能未下潜到底层'
        : s.dive_reach_rate > 0.9
          ? ' ⚠ 高于 90%：对话可能存在泄底'
          : ' ✓ 处于 60%–90% 健康区间';
    lines.push(`下潜到达率（盲标还原率）${pct}%${bandNote}`);
  }
  if (s.cost_usd !== null) lines.push(`估算成本 $${s.cost_usd.toFixed(4)}`);
  if (s.stopped_reason) lines.push(`提前停止：${s.stopped_reason}`);
  if (s.pending_decisions.length > 0) lines.push(`待产品决策（未生成）：${s.pending_decisions.join('；')}`);
  lines.push(s.written.length > 0 ? `已写入 ${s.written.length} 个文件（candidates/）` : '未写入任何文件');
  lines.push(`B 集 dev 目标 ${B_DEV_TARGET}；缺口：${JSON.stringify(s.gaps)}`);
  return lines.join('\n');
}

async function main(): Promise<void> {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const summary = await runDatagen(opts);
    console.log(renderSummary(summary, opts.mode));
  } catch (err) {
    console.error(err instanceof FamilyGuardError ? `模型家族冲突：${err.message}` : (err as Error).message);
    process.exitCode = err instanceof FamilyGuardError ? 5 : 1;
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  void main();
}
