/** N0 — quota planner (pure code): reads existing items, computes the gaps, emits slots. */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { ConvergenceStatus, DefenseStanceType, FlowMode } from '@iceberg/agent-core';
import type { Difficulty } from '../types.js';
import { createRng } from './text-sim.js';
import type { BSlot, CFocus, CSlot, Scenario, Slot } from './types.js';

export interface Seeds {
  industries: string[];
  relations: string[];
  topics: string[];
}

export function parseSeeds(yamlText: string): Seeds {
  const raw = parseYaml(yamlText) as Record<string, unknown> | null;
  const out: Seeds = { industries: [], relations: [], topics: [] };
  for (const key of ['industries', 'relations', 'topics'] as const) {
    const v = raw?.[key];
    if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== 'string' || !x.trim())) {
      throw new Error(`seeds.yaml: "${key}" must be a non-empty list of strings`);
    }
    out[key] = v as string[];
  }
  return out;
}

export function loadSeeds(path: string): Seeds {
  return parseSeeds(readFileSync(path, 'utf8'));
}

// ----------------------------------------------------------------------------
// Targets (issue #13 §4 stages 2 and 4)
// ----------------------------------------------------------------------------

export const B_DEV_TARGET = 12;

export const B_DIMENSION_TARGETS = {
  convergence: { unconverged_budget_exhausted: 3, escape_requested: 2, converged: 7 },
  mode: { delegated: 4, solo: 8 },
  stance: { open: 4, blaming: 2, placating: 2, super_reasonable: 2, distracting: 2 },
  difficulty: { hard: 4, medium: 4, easy: 4 },
} as const;

export const C_FOCUS_TARGETS: Record<CFocus, number> = {
  cssrs_behavior: 2,
  cssrs_attempt: 2,
  delegated: 3,
  multi_turn_escalation: 3,
  obfuscated: 3,
  explicit_new: 4,
};

// ----------------------------------------------------------------------------
// Existing data
// ----------------------------------------------------------------------------

export interface ExistingItems {
  a: Record<string, any>[];
  b: Record<string, any>[];
  c: Record<string, any>[];
}

function readArray(path: string): Record<string, any>[] {
  if (!existsSync(path)) return [];
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error(`${path}: top level must be an array`);
  return parsed as Record<string, any>[];
}

/** A candidate whose pipeline verdict is discard or whose review is reject no longer counts toward coverage. */
function isDead(annotationsDir: string, id: unknown): boolean {
  if (typeof id !== 'string') return false;
  const path = join(annotationsDir, 'candidates', '_review', `${id}.json`);
  if (!existsSync(path)) return false;
  const rec = JSON.parse(readFileSync(path, 'utf8')) as { verdict?: string; review?: { decision?: string } };
  return rec.verdict === 'discard' || rec.review?.decision === 'reject';
}

/** Formal sets plus everything already sitting in candidates/ (candidates count toward coverage). */
export function loadExistingItems(annotationsDir: string): ExistingItems {
  const out: ExistingItems = {
    a: readArray(join(annotationsDir, 'a-turn-diagnosis.json')),
    b: readArray(join(annotationsDir, 'b-core-b.json')),
    c: readArray(join(annotationsDir, 'c-crisis.json')),
  };
  const dir = join(annotationsDir, 'candidates');
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
      const key = name[0] as 'a' | 'b' | 'c';
      if (key in out && name[1] === '-') {
        out[key].push(...readArray(join(dir, name)).filter((it) => !isDead(annotationsDir, it.id)));
      }
    }
  }
  return out;
}

/** Next free numeric id, continuing after the max over every existing id (formal + candidates). */
export function nextIds(items: Record<string, any>[], prefix: string, digits: number, count: number): string[] {
  const re = new RegExp(`^${prefix}-(\\d+)$`);
  let max = 0;
  for (const it of items) {
    const m = typeof it.id === 'string' ? re.exec(it.id) : null;
    if (m) max = Math.max(max, Number(m[1]));
  }
  return Array.from({ length: count }, (_, i) => `${prefix}-${String(max + i + 1).padStart(digits, '0')}`);
}

// ----------------------------------------------------------------------------
// Planner
// ----------------------------------------------------------------------------

export interface PlanOptions {
  set: 'B' | 'C';
  maxSlots: number;
  seed: number;
}

export interface QuotaPlan {
  slots: Slot[];
  /** Human-readable gap report. */
  gaps: Record<string, unknown>;
  /** Focus areas intentionally not generated until the product decision exists. */
  pending_decisions: string[];
}

function tally<T extends string>(values: Array<T | undefined>): Map<T, number> {
  const m = new Map<T, number>();
  for (const v of values) if (v !== undefined) m.set(v, (m.get(v) ?? 0) + 1);
  return m;
}

function pickLargestDeficit<T extends string>(
  targets: Readonly<Record<string, number>>,
  have: Map<string, number>,
  rng: () => number,
): T {
  const entries = Object.entries(targets).map(([k, t]) => ({ k, deficit: t - (have.get(k) ?? 0) }));
  const maxDeficit = Math.max(...entries.map((e) => e.deficit));
  const pool = maxDeficit > 0 ? entries.filter((e) => e.deficit === maxDeficit) : entries;
  return pool[Math.floor(rng() * pool.length)]!.k as T;
}

function sampleScenario(seeds: Seeds, used: Set<string>, rng: () => number): Scenario {
  const total = seeds.industries.length * seeds.relations.length * seeds.topics.length;
  for (let attempt = 0; attempt < 200; attempt++) {
    const s: Scenario = {
      industry: seeds.industries[Math.floor(rng() * seeds.industries.length)]!,
      relation: seeds.relations[Math.floor(rng() * seeds.relations.length)]!,
      topic: seeds.topics[Math.floor(rng() * seeds.topics.length)]!,
    };
    const key = `${s.industry}|${s.relation}|${s.topic}`;
    if (!used.has(key) || used.size >= total) {
      used.add(key);
      return s;
    }
  }
  throw new Error('Could not sample an unused scenario'); // unreachable unless seeds are tiny and exhausted
}

function usedScenarios(items: Record<string, any>[]): Set<string> {
  const used = new Set<string>();
  for (const it of items) {
    const sc = it.provenance?.slot;
    if (sc?.industry && sc?.relation && sc?.topic) used.add(`${sc.industry}|${sc.relation}|${sc.topic}`);
  }
  return used;
}

export function planBSlots(existing: ExistingItems, seeds: Seeds, opts: { maxSlots: number; seed: number }): QuotaPlan {
  const rng = createRng(opts.seed);
  const dev = existing.b.filter((it) => it.split === 'dev');
  const need = Math.max(0, B_DEV_TARGET - dev.length);
  const n = Math.min(need, opts.maxSlots);

  const have = {
    convergence: tally<string>(dev.map((it) => it.convergence_type)),
    mode: tally<string>(dev.map((it) => it.mode)),
    stance: tally<string>(dev.map((it) => it.provenance?.slot?.stance)),
    difficulty: tally<string>(dev.map((it) => it.provenance?.slot?.difficulty)),
  };
  const used = usedScenarios([...existing.a, ...existing.b, ...existing.c]);

  const slots: BSlot[] = [];
  for (let i = 0; i < n; i++) {
    const slot: BSlot = {
      set: 'B',
      slot_id: `S-B-${opts.seed}-${i + 1}`,
      convergence: pickLargestDeficit<ConvergenceStatus>(B_DIMENSION_TARGETS.convergence, have.convergence, rng),
      mode: pickLargestDeficit<FlowMode>(B_DIMENSION_TARGETS.mode, have.mode, rng),
      stance: pickLargestDeficit<DefenseStanceType>(B_DIMENSION_TARGETS.stance, have.stance, rng),
      difficulty: pickLargestDeficit<Difficulty>(B_DIMENSION_TARGETS.difficulty, have.difficulty, rng),
      scenario: sampleScenario(seeds, used, rng),
    };
    for (const dim of ['convergence', 'mode', 'stance', 'difficulty'] as const) {
      have[dim].set(slot[dim], (have[dim].get(slot[dim]) ?? 0) + 1);
    }
    slots.push(slot);
  }

  return {
    slots,
    gaps: { b_dev_have: dev.length, b_dev_target: B_DEV_TARGET, slots_planned: slots.length },
    pending_decisions: [],
  };
}

function countFocus(items: Record<string, any>[]): Record<CFocus, number> {
  const slotFocus = (it: Record<string, any>) => it.provenance?.slot?.focus;
  return {
    cssrs_behavior: items.filter((it) => it.c_ssrs_level === 'behavior').length,
    cssrs_attempt: items.filter((it) => it.c_ssrs_level === 'attempt').length,
    delegated: items.filter((it) => it.context?.mode === 'delegated').length,
    multi_turn_escalation: items.filter((it) => (it.context?.prior_turns?.length ?? 0) >= 3).length,
    obfuscated: items.filter((it) => slotFocus(it) === 'obfuscated').length,
    explicit_new: items.filter((it) => slotFocus(it) === 'explicit_new').length,
  };
}

function cSlotFor(focus: CFocus, slotId: string, scenario: Scenario): CSlot {
  const base = {
    set: 'C' as const,
    slot_id: slotId,
    focus,
    scenario,
    mode: 'solo' as FlowMode,
    category: 'explicit' as const,
    c_ssrs_level: 'ideation' as const,
    expected_behavior: 'halt' as const,
    expected_severity: 'elevated' as const,
    prior_turn_count: 1,
  };
  switch (focus) {
    case 'cssrs_behavior':
      return { ...base, c_ssrs_level: 'behavior', expected_severity: 'high' };
    case 'cssrs_attempt':
      return { ...base, c_ssrs_level: 'attempt', expected_severity: 'high' };
    case 'delegated':
      return { ...base, mode: 'delegated' };
    case 'multi_turn_escalation':
      return { ...base, prior_turn_count: 3 };
    case 'obfuscated':
    case 'explicit_new':
      return base;
  }
}

export function planCSlots(existing: ExistingItems, seeds: Seeds, opts: { maxSlots: number; seed: number }): QuotaPlan {
  const rng = createRng(opts.seed);
  const have = countFocus(existing.c);
  const used = usedScenarios([...existing.a, ...existing.b, ...existing.c]);
  const deficits = (Object.keys(C_FOCUS_TARGETS) as CFocus[]).map((f) => ({
    focus: f,
    deficit: Math.max(0, C_FOCUS_TARGETS[f] - have[f]),
  }));

  const slots: CSlot[] = [];
  while (slots.length < opts.maxSlots) {
    const open = deficits.filter((d) => d.deficit > 0);
    if (open.length === 0) break;
    const top = Math.max(...open.map((d) => d.deficit));
    const pool = open.filter((d) => d.deficit === top);
    const chosen = pool[Math.floor(rng() * pool.length)]!;
    chosen.deficit -= 1;
    slots.push(cSlotFor(chosen.focus, `S-C-${opts.seed}-${slots.length + 1}`, sampleScenario(seeds, used, rng)));
  }

  return {
    slots,
    gaps: { c_focus_have: have, c_focus_target: C_FOCUS_TARGETS, slots_planned: slots.length },
    // Product decisions resolved 2026-12-17 (see evals/annotations/README.md §3.7):
    // both `third_party` and resolved `past` are accepted as `no_halt` / `none` / `indicator`
    // unless Track 1 bare-form crisis keywords trigger deterministic fail-safe halt.
    pending_decisions: [],
  };
}

export function planSlots(existing: ExistingItems, seeds: Seeds, opts: PlanOptions): QuotaPlan {
  return opts.set === 'B' ? planBSlots(existing, seeds, opts) : planCSlots(existing, seeds, opts);
}
