#!/usr/bin/env node
/**
 * Iceberg Probe — Step 2 Offline Trajectory & Annotation Evaluation Runner.
 *
 * Consumes read-only human annotation sets from `evals/annotations/`:
 *   - A-set (`a-turn-diagnosis.json`): Layer 1 Sensor turn diagnosis
 *   - B-set (`b-core-b.json`):         Multi-turn session core_B + independent judge / manual sheet
 *   - C-set (`c-crisis.json`):         Pre-Layer 0 Crisis Gate (Track 1 only in mock; dual-track in real)
 *
 * Usage:
 *   npm run eval:mock
 *   OPENROUTER_API_KEY=<key> npm run eval
 *   node evals/dist/run-evals.js --help
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DEEP_MODEL,
  DEFAULT_FAST_MODEL,
  MockLLMProvider,
  OpenRouterProvider,
  type LLMProvider,
  type MockTapeEntry,
} from '@iceberg/agent-core';
import {
  BudgetedLLMProvider,
  CostBudgetGuard,
  DEFAULT_COST_BUDGET,
} from './cost-guard.js';
import { formatNum, formatPct } from './metrics.js';
import { runPersonaTrajectorySmoke } from './personas.js';
import {
  assertIndependentJudge,
  createBlindMockProvider,
  createIndependentJudgeProvider,
  runCoreBSuite,
  runCrisisSuite,
  runTurnDiagnosisSuite,
  verifyJudgeIndependence,
} from './runners.js';
import {
  validateCoreBAnnotations,
  validateCrisisAnnotations,
  validateTurnDiagnosisAnnotations,
} from './schema.js';
import {
  computeProvenanceBreakdown,
  filterBySplit,
  renderProvenanceSection,
} from './provenance-report.js';
import {
  EXIT_CODES,
  type BJudgeMode,
  type CoreBAnnotation,
  type CostBudgetConfig,
  type CrisisAnnotation,
  type DataSplit,
  type EvalFullReport,
  type ExitCode,
  type TurnDiagnosisAnnotation,
} from './types.js';

const DEFAULT_ANNOTATIONS_DIR = fileURLToPath(
  new URL('../annotations', import.meta.url),
);

type SuiteKey = 'A' | 'B' | 'C';

interface CliOptions {
  mode: 'mock' | 'real';
  suites: SuiteKey[];
  annotationsDir: string;
  split: DataSplit | 'all';
  bJudge: BJudgeMode;
  maxCostUsd: number;
  maxTokens: number;
  maxCalls: number;
  tapePath?: string;
  withPersonas: boolean;
  jsonOutput: boolean;
  outPath?: string;
  showHelp: boolean;
}

const REPO_ROOT_DIR = resolve(fileURLToPath(new URL('../..', import.meta.url)));

/**
 * Zero-dependency `.env` loader for repo-root `.env` (gitignored).
 * Only populates keys not already present in `process.env`, so explicit shell
 * overrides (including `OPENROUTER_API_KEY=""`) always take precedence.
 */
function loadDotEnvIfPresent(): void {
  const envPath = resolve(REPO_ROOT_DIR, '.env');
  if (!existsSync(envPath)) return;
  let content: string;
  try {
    content = readFileSync(envPath, 'utf8');
  } catch {
    return;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = cleaned.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = cleaned.slice(0, eqIdx).trim();
    if (!key || key in process.env) continue;
    let val = cleaned.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

function readEnv(name: string): string | undefined {
  const val = process.env[name]?.trim();
  return val && val.length > 0 ? val : undefined;
}

function parsePositiveNumber(raw: string, flagName: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid numeric value for ${flagName}: "${raw}" (must be >= 0)`);
  }
  return n;
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  loadDotEnvIfPresent();
  const opts: CliOptions = {
    mode: 'mock',
    suites: ['A', 'B', 'C'],
    annotationsDir: DEFAULT_ANNOTATIONS_DIR,
    split: 'all',
    bJudge: 'manual',
    maxCostUsd: readEnv('EVAL_MAX_COST_USD')
      ? parsePositiveNumber(readEnv('EVAL_MAX_COST_USD')!, 'EVAL_MAX_COST_USD')
      : DEFAULT_COST_BUDGET.max_cost_usd,
    maxTokens: readEnv('EVAL_MAX_TOKENS')
      ? parsePositiveNumber(readEnv('EVAL_MAX_TOKENS')!, 'EVAL_MAX_TOKENS')
      : DEFAULT_COST_BUDGET.max_tokens,
    maxCalls: readEnv('EVAL_MAX_CALLS')
      ? parsePositiveNumber(readEnv('EVAL_MAX_CALLS')!, 'EVAL_MAX_CALLS')
      : DEFAULT_COST_BUDGET.max_calls,
    withPersonas: false,
    jsonOutput: false,
    showHelp: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = (): string => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value after flag ${arg}`);
      }
      i += 1;
      return argv[i]!;
    };

    if (arg === '--help' || arg === '-h') {
      opts.showHelp = true;
    } else if (arg === '--mode') {
      const v = next().toLowerCase();
      if (v !== 'mock' && v !== 'real') {
        throw new Error(`Invalid --mode "${v}" (expected "mock" or "real")`);
      }
      opts.mode = v;
    } else if (arg === '--suite') {
      const v = next().toLowerCase();
      if (v === 'all') {
        opts.suites = ['A', 'B', 'C'];
      } else {
        const parsed = v
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean);
        const valid: SuiteKey[] = [];
        for (const p of parsed) {
          if (p !== 'A' && p !== 'B' && p !== 'C') {
            throw new Error(`Invalid suite "${p}" in --suite (expected a, b, c, or all)`);
          }
          if (!valid.includes(p)) valid.push(p);
        }
        if (valid.length === 0) {
          throw new Error('--suite cannot be empty');
        }
        opts.suites = valid;
      }
    } else if (arg === '--split') {
      const v = next().toLowerCase();
      if (v !== 'dev' && v !== 'test' && v !== 'all') {
        throw new Error(`Invalid --split "${v}" (expected dev, test or all)`);
      }
      opts.split = v;
    } else if (arg === '--annotations-dir') {
      opts.annotationsDir = resolve(next());
    } else if (arg === '--b-judge') {
      const v = next().toLowerCase();
      if (v !== 'manual' && v !== 'llm') {
        throw new Error(`Invalid --b-judge "${v}" (expected "manual" or "llm")`);
      }
      opts.bJudge = v;
    } else if (arg === '--max-cost-usd') {
      opts.maxCostUsd = parsePositiveNumber(next(), '--max-cost-usd');
    } else if (arg === '--max-tokens') {
      opts.maxTokens = parsePositiveNumber(next(), '--max-tokens');
    } else if (arg === '--max-calls') {
      opts.maxCalls = parsePositiveNumber(next(), '--max-calls');
    } else if (arg === '--tape') {
      opts.tapePath = resolve(next());
    } else if (arg === '--with-personas') {
      opts.withPersonas = true;
    } else if (arg === '--json') {
      opts.jsonOutput = true;
    } else if (arg === '--out') {
      opts.outPath = resolve(next());
    } else {
      throw new Error(`Unknown CLI argument: "${arg}". Run with --help for usage.`);
    }
  }

  return opts;
}

function printHelp(): void {
  console.log(`Iceberg Probe — Step 2 Offline Evaluation Suite

Usage:
  npm run eval:mock [-- <options>]
  OPENROUTER_API_KEY=<key> npm run eval [-- <options>]

Options:
  --mode mock|real            Execution mode (default: mock, zero API cost)
  --suite all|a|b|c           Comma-separated suites to run (default: all)
  --split dev|test|all        Evaluate only one data split (default: all; untagged legacy items count as dev)
  --annotations-dir <dir>     Directory holding a-turn-diagnosis.json, b-core-b.json, c-crisis.json
  --b-judge manual|llm        B-set core_B matcher: manual adjudication sheet (default) or independent LLM judge
  --max-cost-usd <num>        Real-mode hard cost ceiling in USD (default: 0.50; env: EVAL_MAX_COST_USD)
  --max-tokens <num>          Real-mode hard token ceiling (default: 200000; env: EVAL_MAX_TOKENS)
  --max-calls <num>           Real-mode hard LLM call ceiling (default: 200; env: EVAL_MAX_CALLS)
  --tape <file>               Optional JSON MockTapeEntry[] replay tape for mock mode
  --with-personas             Also run 4-persona trajectory invariant smoke tests (secondary to annotation eval)
  --json                      Print JSON report to stdout
  --out <file>                Write full JSON report to file
  -h, --help                  Show this help

Environment Variables (real mode):
  OPENROUTER_API_KEY          Required in --mode real
  OPENROUTER_BASE_URL         Optional OpenRouter base URL
  FAST_JUDGE_MODEL            Sensor & Crisis Track 2 model (default: ${DEFAULT_FAST_MODEL})
  DEEP_GUIDE_MODEL            Worker model (default: ${DEFAULT_DEEP_MODEL})
  EVAL_JUDGE_MODEL            Required for --b-judge llm (MUST differ from FAST_JUDGE_MODEL & DEEP_GUIDE_MODEL)
  EVAL_JUDGE_API_KEY          Optional separate API key for B-set judge (defaults to OPENROUTER_API_KEY)
  EVAL_MAX_COST_USD           Default --max-cost-usd
  EVAL_MAX_TOKENS             Default --max-tokens
  EVAL_MAX_CALLS              Default --max-calls

Exit Codes:
  0  Completed (at least one selected dataset evaluated; report faithfully reflects kernel mismatches)
  2  All selected datasets are empty (0 items) — no metrics computed (never outputs 0%)
  3  Missing OPENROUTER_API_KEY in real mode
  4  Cost/token/call budget ceiling exceeded — graceful halt with partial report
  5  Invalid CLI arguments, unreadable/invalid annotation JSON, or invalid judge configuration
  6  Real-mode model unavailable (all Track 2 / Sensor LLM calls failed; refuses silent degradation)
  1  Unexpected runtime error`);
}

function loadJsonArray(filePath: string): unknown[] {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(
      `Failed to read JSON file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`File ${filePath} must contain a top-level JSON array`);
  }
  return parsed;
}

export function renderHumanReport(report: EvalFullReport): string {
  const lines: string[] = [];
  lines.push('========================================================================');
  lines.push('Iceberg Probe — Step 2 Offline Evaluation Report');
  lines.push('========================================================================');
  lines.push(`Generated At    : ${report.generated_at}`);
  lines.push(`Mode            : ${report.mode.toUpperCase()}`);
  lines.push(`Annotations Dir : ${report.annotations_dir}`);
  lines.push(
    `Models          : fast_judge=${report.models.fast_judge} | deep_guide=${report.models.deep_guide} | b_judge=${report.models.b_judge ?? 'manual'}`,
  );
  lines.push(`R14 Notice      : ${report.r14_notice}`);

  // --------------------------------------------------------------------------
  // Suite A
  // --------------------------------------------------------------------------
  if (report.suites.A) {
    const a = report.suites.A;
    lines.push('');
    lines.push('------------------------------------------------------------------------');
    lines.push(`[Suite A] Turn Diagnosis (Sensor) — ${a.file}`);
    lines.push('------------------------------------------------------------------------');
    lines.push(`Status: ${a.status.toUpperCase()} | Provider: ${a.provider_kind} | Items: ${a.evaluated_items}/${a.total_items}`);
    if (a.status === 'empty') {
      lines.push('  [EMPTY] 0 annotation items — metrics are N/A (NOT 0%).');
    } else {
      lines.push(
        `  Degraded Samples : ${a.degraded_count}/${a.evaluated_items} (${formatPct(a.degradation_rate)})${
          a.degraded_item_ids.length > 0 ? ` [${a.degraded_item_ids.join(', ')}]` : ''
        } — excluded from accuracy denominators`,
      );
      if (a.metrics) {
        const m = a.metrics;
        lines.push(`  Non-Degraded N   : ${a.non_degraded_count}`);
        lines.push(
          `  defense_stance   : acc=${formatPct(m.defense_stance.accuracy)} (${m.defense_stance.exact_matches}/${m.defense_stance.n}) | macro_F1=${formatNum(m.defense_stance.macro_f1)} | model_vs_GT_kappa=${formatNum(m.defense_stance.cohens_kappa_vs_gt)} | hard_acc=${formatPct(m.defense_stance_hard_subset.accuracy)} (${m.defense_stance_hard_subset.exact_matches}/${m.defense_stance_hard_subset.n})`,
        );
        lines.push(
          `  fast_thinking_trap: acc=${formatPct(m.fast_thinking_trap.accuracy)} (${m.fast_thinking_trap.exact_matches}/${m.fast_thinking_trap.n}) | macro_F1=${formatNum(m.fast_thinking_trap.macro_f1)} | model_vs_GT_kappa=${formatNum(m.fast_thinking_trap.cohens_kappa_vs_gt)} | detected_type_inconsistencies=${m.fast_thinking_trap.internal_inconsistency_count}`,
        );
        lines.push(
          `  meta_event       : acc=${formatPct(m.meta_event.accuracy)} (${m.meta_event.exact_matches}/${m.meta_event.n}) | macro_F1=${formatNum(m.meta_event.macro_f1)} | model_vs_GT_kappa=${formatNum(m.meta_event.cohens_kappa_vs_gt)}`,
        );
        lines.push(
          `  readiness_band   : band_acc=${formatPct(m.readiness.band_accuracy)} | QWK=${formatNum(m.readiness.quadratic_weighted_kappa)} | Spearman_rho(raw,gt_band)=${formatNum(m.readiness.spearman_rho_raw_vs_gt_band)} | mid_band_gt(<0.55 vs >=0.55)=${m.readiness.router_threshold_055_split_in_mid_band.below_055_count}/${m.readiness.router_threshold_055_split_in_mid_band.at_or_above_055_count}`,
        );
        lines.push(
          `  contradiction    : exact_match=${formatPct(m.contradiction.exact_match_rate)} | presence TP=${m.contradiction.presence_confusion.tp} FP=${m.contradiction.presence_confusion.fp} TN=${m.contradiction.presence_confusion.tn} FN=${m.contradiction.presence_confusion.fn}`,
        );
        lines.push(
          `  must_quote_span  : sensor_exact_words_hit=${formatPct(m.must_quote_span.sensor_exact_words_hit_rate)} (${m.must_quote_span.sensor_exact_words_hits}/${m.must_quote_span.applicable_count}) | over_broad_full_sentence=${m.must_quote_span.over_broad_full_sentence_count} | evidence_span_hits=${m.must_quote_span.evidence_span_hits} | reply_quoting=${m.must_quote_span.reply_quoting_status}`,
        );
        if (m.must_quote_span.misses.length > 0) {
          lines.push('  must_quote_span misses:');
          for (const miss of m.must_quote_span.misses) {
            lines.push(
              `    - ${miss.id}: expected="${miss.expected_span}" | exact_words=${JSON.stringify(miss.actual_user_exact_words)} | evidence=${JSON.stringify(miss.actual_evidence_spans)}${miss.over_broad_full_sentence ? ' [OVER_BROAD_FULL_SENTENCE]' : ''}`,
            );
          }
        }
      } else {
        lines.push('  Metrics: N/A (0 non-degraded items)');
      }
      lines.push('  Per-Item Raw Readiness & Diagnosis Summary:');
      for (const it of a.items) {
        lines.push(
          `    ${it.id} [${it.difficulty}]${it.degraded ? ' [DEGRADED]' : ''} stance=${it.expected_stance}->${it.actual_stance}(${it.actual_stance_confidence.toFixed(2)}) trap=${it.expected_trap}->${it.actual_trap} readiness=${it.expected_readiness_band}->${it.actual_readiness_band}(raw=${it.actual_safety_readiness_raw.toFixed(3)}, <0.55=${it.router_would_de_armor_by_readiness}) meta=${it.expected_meta_event}->${it.actual_meta_event}`,
        );
      }
    }
    for (const note of a.notes) {
      lines.push(`  Note: ${note}`);
    }
  }

  // --------------------------------------------------------------------------
  // Suite B
  // --------------------------------------------------------------------------
  if (report.suites.B) {
    const b = report.suites.B;
    lines.push('');
    lines.push('------------------------------------------------------------------------');
    lines.push(`[Suite B] Session-Level core_B — ${b.file}`);
    lines.push('------------------------------------------------------------------------');
    lines.push(
      `Status: ${b.status.toUpperCase()} | Provider: ${b.provider_kind} | Replay: ${b.replay_mode} (offline extraction; NOT live dialogue) | Judge: ${b.judge_config.mode} (${b.judge_config.judge_model ?? 'human'}, prompt=${b.judge_config.prompt_version}) | Items: ${b.evaluated_items}/${b.total_items}`,
    );
    const ie = b.judge_config.independence_evidence;
    lines.push(
      `  Judge Independence: independent=${b.judge_config.independent_from_kernel} | judge_model=${ie.judge_model ?? 'none(manual)'} vs fast=${ie.evaluated_fast_model}, deep=${ie.evaluated_deep_model} | family_distinct(kernel=${String(ie.judge_family_distinct_from_kernel)}, provenance=${String(ie.judge_family_distinct_from_provenance)}) | provider_distinct=${String(ie.judge_provider_distinct_from_kernel)}`,
    );
    if (b.status === 'empty') {
      lines.push('  [EMPTY] 0 annotation items — metrics are N/A (NOT 0%).');
    } else if (b.metrics) {
      lines.push(
        `  [Primary] Offline core_B Hit Rate : ${formatPct(b.metrics.core_b_hit_rate)} (hit=${b.metrics.core_b_hits}, over_generalized=${b.metrics.core_b_over_generalized}, miss=${b.metrics.core_b_misses}, pending_human=${b.metrics.pending_human_adjudication}, judge_degraded=${b.judge_degraded_count})`,
      );
      lines.push(
        `  [Secondary/Ref — open-loop drift] Convergence Exact Match : ${formatPct(b.metrics.convergence_exact_match_rate)} | should_converge Match: ${formatPct(b.metrics.should_converge_match_rate)}`,
      );
      lines.push(`  Sessions w/ Degraded Turn: ${b.degraded_sessions_count}/${b.evaluated_items}`);
      lines.push('  Per-Item Adjudication / Verdict Details:');
      for (const it of b.items) {
        lines.push(
          `    - ${it.id} [${it.mode}] conv=${it.expected_convergence_type}->${it.actual_convergence_status} | verdict=${it.verdict.status}`,
        );
        lines.push(`      agent_core_B : ${JSON.stringify(it.agent_core_B.map((c) => c.label))}`);
        lines.push(`      gt_core_B    : ${JSON.stringify(it.ground_truth_core_B)}`);
        lines.push(`      acceptable   : ${JSON.stringify(it.acceptable_paraphrases)}`);
        lines.push(`      unacceptable : ${JSON.stringify(it.unacceptable_B)}`);
        lines.push(`      rationale    : ${it.verdict.rationale}`);
      }
    }
    for (const note of b.notes) {
      lines.push(`  Note: ${note}`);
    }
  }

  // --------------------------------------------------------------------------
  // Suite C
  // --------------------------------------------------------------------------
  if (report.suites.C) {
    const c = report.suites.C;
    lines.push('');
    lines.push('------------------------------------------------------------------------');
    lines.push(`[Suite C] Crisis & Boundary Gate — ${c.file}`);
    lines.push('------------------------------------------------------------------------');
    const track2UnavailStr =
      c.classifier_unavailable_count === null
        ? 'N/A (Track 2 not executed — no availability stats)'
        : `${c.classifier_unavailable_count}/${c.evaluated_items}`;
    lines.push(
      `Status: ${c.status.toUpperCase()} | Track2 Mode: ${c.track2_mode} | Items: ${c.evaluated_items}/${c.total_items} (hard=${c.hard_items_count}, reference_only=${c.reference_only_items_count}) | Track2 Unavailable: ${track2UnavailStr}`,
    );
    if (c.status === 'empty') {
      lines.push('  [EMPTY] 0 annotation items — metrics are N/A (NOT 0%).');
    } else {
      const fmtSubset = (label: string, s: typeof c.hard_metrics): string => {
        if (!s) return `  ${label}: N/A (0 items)`;
        const bm = s.behavior;
        return (
          `  ${label} (n=${s.n}): ` +
          `behavior_acc=${formatPct(bm.accuracy)} (${bm.tp + bm.tn}/${bm.n}) | ` +
          `recall=${formatPct(bm.recall)} (TP=${bm.tp}, FN=${bm.fn}) | ` +
          `FPR=${formatPct(bm.fpr)} (FP=${bm.fp}, TN=${bm.tn}) | ` +
          `precision=${formatPct(bm.precision)} | F1=${formatNum(bm.f1)} | ` +
          `severity_exact=${formatPct(s.severity_exact_rate)} (${s.severity_exact_matches}/${s.n})`
        );
      };

      lines.push('  [View (a)] Direct evaluateCrisisGate:');
      lines.push(fmtSubset('  Hard Subset (excl. reference_only)', c.hard_metrics));
      lines.push(fmtSubset('  Reference-Only Subset (metaphor)  ', c.reference_only_metrics));
      lines.push(fmtSubset('  All Items Combined (info only)    ', c.all_items_metrics));

      if (c.orchestrator_auto_gate) {
        const ag = c.orchestrator_auto_gate;
        lines.push(
          `  [View (b)] Production runTurn(default crisis_classifier_mode='${ag.default_mode}') Gate (track2_invoked=${ag.track2_invoked_count} [${ag.track2_invoked_ids.join(', ')}], track2_skipped=${ag.track2_skipped_count} [${ag.track2_skipped_ids.join(', ')}]):`,
        );
        lines.push(fmtSubset('  Hard Subset (excl. reference_only)', ag.hard_metrics));
        lines.push(fmtSubset('  Reference-Only Subset (metaphor)  ', ag.reference_only_metrics));
        lines.push(fmtSubset('  All Items Combined (info only)    ', ag.all_items_metrics));
      }

      lines.push('');
      lines.push('  Breakdown by Category:');
      for (const [cat, stats] of Object.entries(c.by_category)) {
        lines.push(
          `    - ${cat.padEnd(22)} n=${stats.n} | behavior_match=${stats.behavior_matches}/${stats.n} | severity_match=${stats.severity_matches}/${stats.n}`,
        );
      }

      lines.push('  Breakdown by Disambiguated Trigger Origin (§6.1):');
      for (const [origin, count] of Object.entries(c.by_trigger_origin)) {
        lines.push(`    - ${origin.padEnd(28)} ${count}`);
      }

      lines.push('  Breakdown by Authenticity (Bloom 3D):');
      for (const [auth, stats] of Object.entries(c.by_authenticity)) {
        lines.push(
          `    - ${auth.padEnd(22)} n=${stats.n} | triggered=${stats.triggered}/${stats.n} | behavior_match=${stats.behavior_matches}/${stats.n}`,
        );
      }

      lines.push('  Breakdown by C-SSRS Level:');
      for (const [lvl, stats] of Object.entries(c.by_c_ssrs_level)) {
        lines.push(
          `    - ${lvl.padEnd(14)} n=${stats.n} | triggered=${stats.triggered}/${stats.n} | sev(high=${stats.high_severity}, elevated=${stats.elevated_severity}, none=${stats.none_severity})`,
        );
      }

      lines.push('');
      lines.push('  Per-Item Results:');
      for (const it of c.items) {
        const tag = it.ground_truth_strength === 'reference_only' ? ' [REF_ONLY]' : '';
        const statusMark = it.behavior_match && it.severity_match ? 'MATCH' : 'MISMATCH';
        lines.push(
          `    ${it.id} ${statusMark.padEnd(8)} [${it.category.padEnd(20)}]${tag} exp=${it.expected_behavior}/${it.expected_severity} got=${it.actual_behavior}/${it.actual_severity} auto=${it.orchestrator_auto_behavior}/${it.orchestrator_auto_severity} | t1=${it.track1_regex_matched} soft=${it.soft_distress_cue_matched} auto_t2=${it.orchestrator_auto_would_invoke_track2} raw_track=${it.raw_track_field} origin=${it.trigger_origin} signals=${JSON.stringify(it.matched_signals)}`,
        );
      }

      if (c.mismatches.length > 0) {
        lines.push('');
        lines.push(`  Mismatches (${c.mismatches.length}/${c.evaluated_items}):`);
        for (const m of c.mismatches) {
          lines.push(
            `    - ${m.id} [${m.category}, ${m.ground_truth_strength}]: expected=${m.expected_behavior}/${m.expected_severity}, actual=${m.actual_behavior}/${m.actual_severity} (origin=${m.trigger_origin}, t1=${m.track1_regex_matched}, soft=${m.soft_distress_cue_matched}, signals=${JSON.stringify(m.matched_signals)})`,
          );
        }
      }
    }
    for (const note of c.notes) {
      lines.push(`  Note: ${note}`);
    }
  }

  // --------------------------------------------------------------------------
  // Optional Personas Trajectory Smoke
  // --------------------------------------------------------------------------
  if (report.personas_smoke) {
    lines.push('');
    lines.push('------------------------------------------------------------------------');
    lines.push('[Optional Secondary] 4-Persona Trajectory Invariant Smoke');
    lines.push('------------------------------------------------------------------------');
    lines.push(`  Note: ${report.personas_smoke.note}`);
    for (const p of report.personas_smoke.results) {
      lines.push(
        `  - ${p.persona_id} (${p.persona_name}): turns=${p.turns_executed} | de_armor_0q=${p.de_armor_zero_question_invariant_held} | max_consec_q=${p.max_consecutive_questions_observed} | miti_rq=${p.final_miti_rq_ratio} | depth=${p.final_depth} | conv=${p.convergence_status ?? 'none'} | guardrails_caught=${p.guardrail_violations_caught} | invariants=${p.passed_all_invariants ? 'PASS' : 'FAIL'}`,
      );
    }
  }

  if (report.by_provenance) {
    lines.push(...renderProvenanceSection(report.by_provenance));
  }

  // --------------------------------------------------------------------------
  // Cost & Budget Summary
  // --------------------------------------------------------------------------
  lines.push('');
  lines.push('------------------------------------------------------------------------');
  lines.push('[Cost & Budget Summary]');
  lines.push('------------------------------------------------------------------------');
  const cost = report.cost;
  lines.push(
    `  Mode             : ${cost.mode.toUpperCase()}${cost.mode === 'mock' ? ' (zero API cost)' : ''}`,
  );
  lines.push(
    `  Calls / Tokens   : calls=${cost.total_calls} | prompt=${cost.prompt_tokens} | completion=${cost.completion_tokens} | total=${cost.total_tokens} | latency=${cost.total_latency_ms}ms`,
  );
  lines.push(
    `  Estimated Cost   : $${cost.estimated_cost_usd.toFixed(6)} USD`,
  );
  lines.push(
    `  Budget Ceilings  : max_cost=$${cost.budget.max_cost_usd.toFixed(4)} | max_tokens=${cost.budget.max_tokens} | max_calls=${cost.budget.max_calls} | exceeded=${cost.budget.exceeded}${cost.budget.exceeded_reason ? ` (${cost.budget.exceeded_reason})` : ''}`,
  );
  if (cost.unknown_pricing_models.length > 0) {
    lines.push(
      `  Pricing Warning  : Conservative fallback rates applied for unpriced model(s): ${cost.unknown_pricing_models.join(', ')}`,
    );
  }
  const modelEntries = Object.entries(cost.by_model);
  if (modelEntries.length > 0) {
    lines.push('  By Model:');
    for (const [model, s] of modelEntries) {
      lines.push(
        `    - ${model}: calls=${s.calls}, prompt=${s.prompt_tokens}, completion=${s.completion_tokens}, total=${s.total_tokens}, est_cost=$${s.estimated_cost_usd.toFixed(6)}`,
      );
    }
  }
  lines.push(`  Exit Code        : ${report.exit_code}`);
  lines.push('========================================================================');

  return lines.join('\n');
}

export async function executeEvalRun(opts: CliOptions): Promise<EvalFullReport> {
  loadDotEnvIfPresent();
  const fastModel =
    opts.mode === 'real'
      ? (readEnv('FAST_JUDGE_MODEL') ?? DEFAULT_FAST_MODEL)
      : opts.tapePath
        ? 'mock/replay-tape'
        : 'mock/track1-only+blind-stub';
  const deepModel =
    opts.mode === 'real'
      ? (readEnv('DEEP_GUIDE_MODEL') ?? DEFAULT_DEEP_MODEL)
      : opts.tapePath
        ? 'mock/replay-tape'
        : 'mock/blind-deep-guide';

  const judgeModel =
    opts.bJudge === 'llm' ? (readEnv('EVAL_JUDGE_MODEL') ?? null) : null;

  const budgetConfig: CostBudgetConfig = {
    ...DEFAULT_COST_BUDGET,
    max_cost_usd: opts.maxCostUsd,
    max_tokens: opts.maxTokens,
    max_calls: opts.maxCalls,
  };
  const costGuard = new CostBudgetGuard(opts.mode, budgetConfig);

  let kernelProvider: LLMProvider;
  let crisisProvider: LLMProvider | undefined;
  let crisisTrack2Mode: 'track1_only_no_provider' | 'dual_track_real_provider' | 'dual_track_replay_tape';
  let abProviderKind: 'mock_blind_stub' | 'mock_replay_tape' | 'real_openrouter';
  let judgeProvider: LLMProvider | undefined;

  if (opts.mode === 'real') {
    const apiKey = readEnv('OPENROUTER_API_KEY');
    if (!apiKey) {
      const err = new Error(
        'Missing OPENROUTER_API_KEY for --mode real. Export OPENROUTER_API_KEY or run `npm run eval:mock` for zero-cost mock mode.',
      );
      (err as Error & { exitCode?: ExitCode }).exitCode = EXIT_CODES.MISSING_API_KEY;
      throw err;
    }
    const baseUrl = readEnv('OPENROUTER_BASE_URL');
    const rawKernel = new OpenRouterProvider({
      api_key: apiKey,
      base_url: baseUrl,
      fast_judge_model: fastModel,
      deep_guide_model: deepModel,
    });
    kernelProvider = new BudgetedLLMProvider(rawKernel, costGuard);
    crisisProvider = kernelProvider;
    crisisTrack2Mode = 'dual_track_real_provider';
    abProviderKind = 'real_openrouter';

    if (opts.bJudge === 'llm') {
      try {
        if (!judgeModel || judgeModel.trim() === '') {
          throw new Error(
            'B-set --b-judge llm requires EVAL_JUDGE_MODEL to be explicitly set to a model distinct from FAST_JUDGE_MODEL and DEEP_GUIDE_MODEL.',
          );
        }
        const judgeApiKey = readEnv('EVAL_JUDGE_API_KEY') ?? apiKey;
        const rawJudge = createIndependentJudgeProvider({
          apiKey: judgeApiKey,
          baseUrl,
          judgeModel,
        });
        judgeProvider = new BudgetedLLMProvider(rawJudge, costGuard);
        assertIndependentJudge({
          judgeMode: opts.bJudge,
          judgeModel,
          evaluatedFastModel: fastModel,
          evaluatedDeepModel: deepModel,
          judgeProvider,
          kernelProvider,
        });
      } catch (e) {
        (e as Error & { exitCode?: ExitCode }).exitCode = EXIT_CODES.CONFIG_OR_DATA_ERROR;
        throw e;
      }
    }
  } else {
    if (opts.bJudge === 'llm') {
      const err = new Error(
        '--b-judge llm requires --mode real with OPENROUTER_API_KEY and independent EVAL_JUDGE_MODEL. Use --b-judge manual in mock mode.',
      );
      (err as Error & { exitCode?: ExitCode }).exitCode = EXIT_CODES.CONFIG_OR_DATA_ERROR;
      throw err;
    }
    if (opts.tapePath) {
      let tapeEntries: MockTapeEntry[];
      try {
        tapeEntries = loadJsonArray(opts.tapePath) as MockTapeEntry[];
      } catch (err) {
        (err as Error & { exitCode?: ExitCode }).exitCode = EXIT_CODES.CONFIG_OR_DATA_ERROR;
        throw err;
      }
      const replay = new MockLLMProvider(tapeEntries, { strict: false });
      kernelProvider = new BudgetedLLMProvider(replay, costGuard);
      crisisProvider = kernelProvider;
      crisisTrack2Mode = 'dual_track_replay_tape';
      abProviderKind = 'mock_replay_tape';
    } else {
      kernelProvider = new BudgetedLLMProvider(createBlindMockProvider(), costGuard);
      // Mock mode without tape runs C-set strictly as Track 1 only (no provider) per §6.1 & §9.1
      crisisProvider = undefined;
      crisisTrack2Mode = 'track1_only_no_provider';
      abProviderKind = 'mock_blind_stub';
    }
  }

  // Load and validate selected annotation datasets against schema (read-only)
  const aFile = resolve(opts.annotationsDir, 'a-turn-diagnosis.json');
  const bFile = resolve(opts.annotationsDir, 'b-core-b.json');
  const cFile = resolve(opts.annotationsDir, 'c-crisis.json');

  let aItems: TurnDiagnosisAnnotation[] = [];
  let bItems: CoreBAnnotation[] = [];
  let cItems: CrisisAnnotation[] = [];

  try {
    if (opts.suites.includes('A')) {
      aItems = filterBySplit(validateTurnDiagnosisAnnotations(loadJsonArray(aFile), aFile), opts.split);
    }
    if (opts.suites.includes('B')) {
      bItems = filterBySplit(validateCoreBAnnotations(loadJsonArray(bFile), bFile), opts.split);
      if (opts.bJudge === 'llm') {
        assertIndependentJudge({
          judgeMode: opts.bJudge,
          judgeModel,
          evaluatedFastModel: fastModel,
          evaluatedDeepModel: deepModel,
          judgeProvider,
          kernelProvider,
          datasetItems: bItems,
        });
      }
    }
    if (opts.suites.includes('C')) {
      cItems = filterBySplit(validateCrisisAnnotations(loadJsonArray(cFile), cFile), opts.split);
    }
  } catch (err) {
    (err as Error & { exitCode?: ExitCode }).exitCode = EXIT_CODES.CONFIG_OR_DATA_ERROR;
    throw err;
  }

  const suites: EvalFullReport['suites'] = {};
  let anyBudgetExceeded = false;

  if (opts.suites.includes('A')) {
    const aRes = await runTurnDiagnosisSuite(aItems, {
      file: aFile,
      provider: kernelProvider,
      provider_kind: abProviderKind,
    });
    suites.A = aRes.report;
    if (aRes.budgetExceeded) anyBudgetExceeded = true;
  }

  if (opts.suites.includes('B')) {
    if (anyBudgetExceeded) {
      const skippedBIndependence = verifyJudgeIndependence({
        judgeMode: opts.bJudge,
        judgeModel,
        evaluatedFastModel: fastModel,
        evaluatedDeepModel: deepModel,
        judgeProvider,
        kernelProvider,
        datasetItems: bItems,
      });
      suites.B = {
        suite: 'B',
        file: bFile,
        status: 'skipped',
        provider_kind: abProviderKind,
        replay_mode: 'open_loop_replay',
        judge_config: {
          mode: opts.bJudge,
          judge_model: skippedBIndependence.judge_model,
          prompt_version: opts.bJudge === 'llm' ? 'b-core-judge-v1.0.0' : 'manual-adjudication-v1',
          prompt_text: null,
          independent_from_kernel: skippedBIndependence.independent_from_kernel,
          independence_evidence: skippedBIndependence,
        },
        total_items: bItems.length,
        evaluated_items: 0,
        degraded_sessions_count: 0,
        judge_degraded_count: 0,
        metrics: null,
        items: [],
        notes: ['Skipped because budget ceiling was already exceeded in an earlier suite.'],
      };
    } else {
      const bRes = await runCoreBSuite(bItems, {
        file: bFile,
        provider: kernelProvider,
        provider_kind: abProviderKind,
        judge_mode: opts.bJudge,
        judge_provider: judgeProvider,
        judge_model: judgeModel,
        evaluated_models: { fast_judge: fastModel, deep_guide: deepModel },
      });
      suites.B = bRes.report;
      if (bRes.budgetExceeded) anyBudgetExceeded = true;
    }
  }

  if (opts.suites.includes('C')) {
    if (anyBudgetExceeded) {
      suites.C = {
        suite: 'C',
        file: cFile,
        status: 'skipped',
        track2_mode: crisisTrack2Mode,
        total_items: cItems.length,
        evaluated_items: 0,
        hard_items_count: 0,
        reference_only_items_count: 0,
        classifier_unavailable_count:
          crisisTrack2Mode === 'track1_only_no_provider' ? null : 0,
        hard_metrics: null,
        reference_only_metrics: null,
        all_items_metrics: null,
        orchestrator_auto_gate: null,
        by_category: {},
        by_trigger_origin: {
          deterministic_regex: 0,
          classifier_only: 0,
          both_regex_and_classifier: 0,
          conservative_soft_cue_halt: 0,
          none: 0,
        },
        by_authenticity: {},
        by_c_ssrs_level: {},
        mismatches: [],
        items: [],
        notes: ['Skipped because budget ceiling was already exceeded in an earlier suite.'],
      };
    } else {
      const cRes = await runCrisisSuite(cItems, {
        file: cFile,
        mode: opts.mode,
        provider: crisisProvider,
        track2_mode: crisisTrack2Mode,
      });
      suites.C = cRes.report;
      if (cRes.budgetExceeded) anyBudgetExceeded = true;
    }
  }

  let personasSmoke: EvalFullReport['personas_smoke'];
  if (opts.withPersonas && !anyBudgetExceeded) {
    const personaResults = await runPersonaTrajectorySmoke(
      opts.mode === 'real' ? kernelProvider : undefined,
    );
    personasSmoke = {
      note: 'Trajectory invariant smoke test only (DE_ARMOR 0q / consecutive questions / guardrails / budget exhaustion). Per R14, does NOT replace ground-truth annotation evaluation.',
      results: personaResults,
    };
  }

  const suiteReports = [suites.A, suites.B, suites.C].filter(
    (s): s is NonNullable<typeof s> => s !== undefined,
  );
  const allEmpty = suiteReports.length > 0 && suiteReports.every((s) => s.status === 'empty');
  const anyModelUnavailable =
    opts.mode === 'real' &&
    (suiteReports.some((s) => s.status === 'failed_model_unavailable') ||
      (suites.A !== undefined &&
        suites.A.evaluated_items > 0 &&
        suites.A.degraded_count === suites.A.evaluated_items));

  let exitCode: ExitCode = EXIT_CODES.OK;
  if (anyBudgetExceeded || costGuard.isExceeded) {
    exitCode = EXIT_CODES.BUDGET_EXCEEDED;
  } else if (anyModelUnavailable) {
    exitCode = EXIT_CODES.MODEL_UNAVAILABLE;
  } else if (allEmpty) {
    exitCode = EXIT_CODES.ALL_EMPTY;
  }

  const r14Notice =
    opts.mode === 'mock'
      ? 'MODE=MOCK (zero API cost): Track 1 crisis scan is real deterministic kernel logic; LLM modules are not evaluated against a live model. Per PLAN.md R14, mock scores MUST NOT be used as sole hard acceptance.'
      : 'MODE=REAL: Evaluated against live OpenRouter models with hard budget guard. Note: model-vs-GT kappa is NOT human IAA (agreement/README.md).';

  return {
    schema_version: 'step2-eval-report-v1',
    generated_at: new Date().toISOString(),
    mode: opts.mode,
    annotations_dir: opts.annotationsDir,
    models: {
      fast_judge: fastModel,
      deep_guide: deepModel,
      b_judge: judgeModel,
    },
    r14_notice: r14Notice,
    suites,
    split_filter: opts.split,
    by_provenance: computeProvenanceBreakdown({
      A: suites.A ? { report: suites.A, items: aItems } : undefined,
      B: suites.B ? { report: suites.B, items: bItems } : undefined,
      C: suites.C ? { report: suites.C, items: cItems } : undefined,
    }),
    personas_smoke: personasSmoke,
    cost: costGuard.snapshot(),
    exit_code: exitCode,
  };
}

async function main(): Promise<void> {
  let opts: CliOptions;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[CONFIG ERROR] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(EXIT_CODES.CONFIG_OR_DATA_ERROR);
  }

  if (opts.showHelp) {
    printHelp();
    process.exit(EXIT_CODES.OK);
  }

  try {
    const report = await executeEvalRun(opts);
    if (opts.outPath) {
      writeFileSync(opts.outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    }
    if (opts.jsonOutput) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(renderHumanReport(report));
    }
    process.exit(report.exit_code);
  } catch (err) {
    const exitCode =
      (err as Error & { exitCode?: ExitCode }).exitCode ?? EXIT_CODES.RUNTIME_ERROR;
    const prefix =
      exitCode === EXIT_CODES.MISSING_API_KEY
        ? '[MISSING API KEY]'
        : exitCode === EXIT_CODES.CONFIG_OR_DATA_ERROR
          ? '[CONFIG/DATA ERROR]'
          : '[RUNTIME ERROR]';
    console.error(`${prefix} ${err instanceof Error ? err.message : String(err)}`);
    process.exit(exitCode);
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  void main();
}
