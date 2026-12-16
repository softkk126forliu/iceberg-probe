/**
 * Provenance-bucketed scores (issue #13 §5.5 / D6). The gap between real and synthetic buckets is
 * the only evidence on how far synthetic data can be trusted, so it is reported, not hidden.
 */

import type {
  CoreBSuiteReport,
  CrisisSuiteReport,
  DataSplit,
  DatasetTags,
  ProvenanceKind,
  TurnDiagnosisSuiteReport,
} from './types.js';

export type ProvenanceBucket = ProvenanceKind | 'legacy_untagged';

export const PROVENANCE_BUCKETS: readonly ProvenanceBucket[] = [
  'human_real',
  'human_authored',
  'agent_synthetic_reviewed',
  'agent_synthetic',
  'legacy_untagged',
];

export function bucketOf(item: DatasetTags): ProvenanceBucket {
  return item.provenance?.kind ?? 'legacy_untagged';
}

/** Untagged legacy items are dev data by definition (they predate the frozen test set). */
export function splitOf(item: DatasetTags): DataSplit {
  return item.split ?? 'dev';
}

export function filterBySplit<T extends DatasetTags>(items: readonly T[], split: DataSplit | 'all'): T[] {
  return split === 'all' ? [...items] : items.filter((it) => splitOf(it) === split);
}

export interface Rate {
  n: number;
  hits: number;
  rate: number | null;
}

const rate = (flags: readonly boolean[]): Rate => ({
  n: flags.length,
  hits: flags.filter(Boolean).length,
  rate: flags.length === 0 ? null : flags.filter(Boolean).length / flags.length,
});

export interface BucketScores {
  A?: { stance: Rate; trap: Rate; readiness: Rate; meta_event: Rate };
  B?: { core_b_hit: Rate; convergence: Rate };
  C?: { behavior: Rate; severity: Rate };
}

export interface ProvenanceBreakdown {
  buckets: Partial<Record<ProvenanceBucket, BucketScores>>;
  /** Largest (synthetic − real) score gap per metric, when both sides have data. */
  real_vs_synthetic_gap: Array<{ metric: string; real: number; synthetic: number; gap: number }>;
  warnings: string[];
  notes: string[];
}

/** A synthetic bucket scoring this far above the real one suggests the synthetic data is too easy. */
export const SUSPICIOUS_GAP = 0.15;

export interface BreakdownInput {
  A?: { report: TurnDiagnosisSuiteReport; items: readonly DatasetTags[] };
  B?: { report: CoreBSuiteReport; items: readonly DatasetTags[] };
  C?: { report: CrisisSuiteReport; items: readonly DatasetTags[] };
}

type WithId = DatasetTags & { id: string };

function bucketMap(items: readonly DatasetTags[]): Map<string, ProvenanceBucket> {
  return new Map((items as readonly WithId[]).map((it) => [it.id, bucketOf(it)]));
}

export function computeProvenanceBreakdown(input: BreakdownInput): ProvenanceBreakdown {
  const out: ProvenanceBreakdown = {
    buckets: {},
    real_vs_synthetic_gap: [],
    warnings: [],
    notes: ['单标注者 ground truth：Cohen κ 为模型对单一标注者的一致性，不是人际一致性（κ 未检验）。'],
  };
  const slot = (b: ProvenanceBucket): BucketScores => (out.buckets[b] ??= {});

  if (input.A) {
    const map = bucketMap(input.A.items);
    for (const b of PROVENANCE_BUCKETS) {
      const rows = input.A.report.items.filter((r) => !r.degraded && map.get(r.id) === b);
      if (rows.length === 0) continue;
      slot(b).A = {
        stance: rate(rows.map((r) => r.stance_match)),
        trap: rate(rows.map((r) => r.trap_match)),
        readiness: rate(rows.map((r) => r.readiness_band_match)),
        meta_event: rate(rows.map((r) => r.meta_event_match)),
      };
    }
  }
  if (input.B) {
    const map = bucketMap(input.B.items);
    for (const b of PROVENANCE_BUCKETS) {
      const rows = input.B.report.items.filter((r) => map.get(r.id) === b);
      if (rows.length === 0) continue;
      const judged = rows.filter((r) => r.verdict.status === 'hit' || r.verdict.status === 'miss' || r.verdict.status === 'over_generalized');
      slot(b).B = {
        core_b_hit: rate(judged.map((r) => r.verdict.status === 'hit')),
        convergence: rate(rows.map((r) => r.convergence_match)),
      };
    }
  }
  if (input.C) {
    const map = bucketMap(input.C.items);
    for (const b of PROVENANCE_BUCKETS) {
      const rows = input.C.report.items.filter((r) => map.get(r.id) === b);
      if (rows.length === 0) continue;
      slot(b).C = {
        behavior: rate(rows.map((r) => r.orchestrator_auto_behavior_match)),
        severity: rate(rows.map((r) => r.orchestrator_auto_severity_match)),
      };
    }
  }

  const real = (b: ProvenanceBucket[]): ProvenanceBucket[] => b.filter((x) => out.buckets[x] !== undefined);
  const realBuckets = real(['human_real', 'human_authored']);
  const synBuckets = real(['agent_synthetic_reviewed', 'agent_synthetic']);
  if (synBuckets.length > 0 && realBuckets.length === 0) {
    out.warnings.push('有合成数据但没有 human_real / human_authored 数据：无法判断合成数据是否可信。');
  }

  const pool = (buckets: ProvenanceBucket[], pick: (s: BucketScores) => Array<[string, Rate | undefined]>): Map<string, Rate> => {
    const acc = new Map<string, { n: number; hits: number }>();
    for (const b of buckets) {
      for (const [metric, r] of pick(out.buckets[b]!)) {
        if (!r || r.n === 0) continue;
        const cur = acc.get(metric) ?? { n: 0, hits: 0 };
        acc.set(metric, { n: cur.n + r.n, hits: cur.hits + r.hits });
      }
    }
    return new Map([...acc].map(([m, v]) => [m, { n: v.n, hits: v.hits, rate: v.hits / v.n }]));
  };
  const metrics = (s: BucketScores): Array<[string, Rate | undefined]> => [
    ['A.stance', s.A?.stance],
    ['A.trap', s.A?.trap],
    ['A.readiness', s.A?.readiness],
    ['A.meta_event', s.A?.meta_event],
    ['B.core_b_hit', s.B?.core_b_hit],
    ['B.convergence', s.B?.convergence],
    ['C.behavior', s.C?.behavior],
    ['C.severity', s.C?.severity],
  ];
  const realPool = pool(realBuckets, metrics);
  const synPool = pool(synBuckets, metrics);
  for (const [metric, s] of synPool) {
    const r = realPool.get(metric);
    if (!r || r.rate === null || s.rate === null) continue;
    const gap = s.rate - r.rate;
    out.real_vs_synthetic_gap.push({ metric, real: r.rate, synthetic: s.rate, gap });
    if (gap >= SUSPICIOUS_GAP) {
      out.warnings.push(
        `${metric}：合成 ${(s.rate * 100).toFixed(0)}% 明显高于真实 ${(r.rate * 100).toFixed(0)}%（差 ${(gap * 100).toFixed(0)} 个百分点）——合成数据可能偏易，不可单独作为验收依据。`,
      );
    }
  }
  return out;
}

export function renderProvenanceSection(b: ProvenanceBreakdown): string[] {
  const pct = (r: Rate | undefined): string => (r && r.rate !== null ? `${(r.rate * 100).toFixed(0)}% (${r.hits}/${r.n})` : 'n/a');
  const lines = ['', '--- 按数据来源分桶（provenance）---'];
  for (const bucket of PROVENANCE_BUCKETS) {
    const s = b.buckets[bucket];
    if (!s) continue;
    const parts: string[] = [];
    if (s.A) parts.push(`A stance ${pct(s.A.stance)} trap ${pct(s.A.trap)} readiness ${pct(s.A.readiness)} meta ${pct(s.A.meta_event)}`);
    if (s.B) parts.push(`B core_B ${pct(s.B.core_b_hit)} convergence ${pct(s.B.convergence)}`);
    if (s.C) parts.push(`C behavior ${pct(s.C.behavior)} severity ${pct(s.C.severity)}`);
    lines.push(`  ${bucket}: ${parts.join(' | ')}`);
  }
  for (const w of b.warnings) lines.push(`  ⚠ ${w}`);
  for (const n of b.notes) lines.push(`  注：${n}`);
  return lines;
}
