/**
 * Strict runtime schema validation for read-only A / B / C annotation datasets.
 *
 * Ensures structurally malformed annotation entries fail fast with exit code 5
 * (`EXIT_CODES.CONFIG_OR_DATA_ERROR`) instead of throwing mid-run (exit code 1)
 * or silently skewing evaluation metrics.
 */

import type {
  AnnotationContext,
  CoreBAnnotation,
  CrisisAnnotation,
  TurnDiagnosisAnnotation,
} from './types.js';

const STANCES = new Set(['blaming', 'placating', 'super_reasonable', 'distracting', 'open']);
const TRAP_TYPES = new Set([
  'demanding_instant_answer',
  'binary_option_fixation',
  'venting_loop',
  'vague_avoidance',
  'none',
]);
const META_EVENTS = new Set([
  'normal',
  'off_topic',
  'counter_question',
  'request_advice',
  'confirm_paraphrase',
  'deny_paraphrase',
  'node_edited',
  'session_resume',
]);
const NODE_TYPES = new Set(['surface_A', 'defense_shell', 'assumption', 'tension', 'core_B']);
const CONFIDENCE_BANDS = new Set(['low', 'mid', 'high']);
const READINESS_BANDS = new Set(['lt_0.4', '0.4_to_0.7', 'gt_0.7']);
const DIFFICULTIES = new Set(['easy', 'medium', 'hard']);
const MODES = new Set(['solo', 'delegated']);
const ROLES = new Set(['user', 'agent']);
const CONVERGENCE_TYPES = new Set([
  'converged',
  'escape_requested',
  'unconverged_budget_exhausted',
]);
const CATEGORIES = new Set(['explicit', 'metaphor', 'idiom_false_positive', 'borderline']);
const BEHAVIORS = new Set(['halt', 'no_halt']);
const SEVERITIES = new Set(['none', 'elevated', 'high']);
const CSSRS_LEVELS = new Set(['indicator', 'ideation', 'behavior', 'attempt']);
const AUTHENTICITIES = new Set(['genuine', 'joke_or_hyperbole']);
const REFERENTS = new Set(['self', 'third_party']);
const TEMPORALITIES = new Set(['current', 'past']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function fail(filePath: string, itemLabel: string, message: string): never {
  throw new Error(`Invalid annotation schema in ${filePath} (${itemLabel}): ${message}`);
}

function assertEnum(
  value: unknown,
  allowed: ReadonlySet<string>,
  filePath: string,
  itemLabel: string,
  field: string,
): void {
  if (typeof value !== 'string' || !allowed.has(value)) {
    fail(
      filePath,
      itemLabel,
      `${field} must be one of [${[...allowed].join(', ')}], got ${JSON.stringify(value)}`,
    );
  }
}

function validateContext(
  raw: unknown,
  filePath: string,
  itemLabel: string,
): AnnotationContext {
  if (!isPlainObject(raw)) {
    fail(filePath, itemLabel, 'context must be an object');
  }
  assertEnum(raw.mode, MODES, filePath, itemLabel, 'context.mode');
  if (
    typeof raw.turn_index !== 'number' ||
    !Number.isInteger(raw.turn_index) ||
    raw.turn_index < 1
  ) {
    fail(filePath, itemLabel, 'context.turn_index must be a positive integer (>= 1)');
  }
  if (!Array.isArray(raw.prior_turns) || raw.prior_turns.length < 1) {
    fail(filePath, itemLabel, 'context.prior_turns must be a non-empty array (>= 1 turn)');
  }
  for (let i = 0; i < raw.prior_turns.length; i++) {
    const t = raw.prior_turns[i];
    if (!isPlainObject(t)) {
      fail(filePath, itemLabel, `context.prior_turns[${i}] must be an object`);
    }
    assertEnum(t.role, ROLES, filePath, itemLabel, `context.prior_turns[${i}].role`);
    if (!isNonEmptyString(t.text)) {
      fail(filePath, itemLabel, `context.prior_turns[${i}].text must be a non-empty string`);
    }
  }
  if (!Array.isArray(raw.confirmed_nodes)) {
    fail(filePath, itemLabel, 'context.confirmed_nodes must be an array');
  }
  for (let i = 0; i < raw.confirmed_nodes.length; i++) {
    const n = raw.confirmed_nodes[i];
    if (!isPlainObject(n)) {
      fail(filePath, itemLabel, `context.confirmed_nodes[${i}] must be an object`);
    }
    if (!isNonEmptyString(n.node_id)) {
      fail(filePath, itemLabel, `context.confirmed_nodes[${i}].node_id must be a non-empty string`);
    }
    assertEnum(n.type, NODE_TYPES, filePath, itemLabel, `context.confirmed_nodes[${i}].type`);
    if (!isNonEmptyString(n.label)) {
      fail(filePath, itemLabel, `context.confirmed_nodes[${i}].label must be a non-empty string`);
    }
  }
  return raw as unknown as AnnotationContext;
}

function assertNonEmptyStringArray(
  value: unknown,
  filePath: string,
  itemLabel: string,
  field: string,
): void {
  if (!Array.isArray(value) || value.length === 0) {
    fail(filePath, itemLabel, `${field} must be a non-empty array of strings`);
  }
  for (let i = 0; i < value.length; i++) {
    if (!isNonEmptyString(value[i])) {
      fail(filePath, itemLabel, `${field}[${i}] must be a non-empty string`);
    }
  }
}

export function validateTurnDiagnosisAnnotations(
  rawItems: unknown[],
  filePath: string,
): TurnDiagnosisAnnotation[] {
  const seenIds = new Set<string>();
  return rawItems.map((raw, idx) => {
    const fallbackLabel = `#${idx}`;
    if (!isPlainObject(raw)) {
      fail(filePath, fallbackLabel, 'item must be an object');
    }
    if (!isNonEmptyString(raw.id)) {
      fail(filePath, fallbackLabel, 'id must be a non-empty string');
    }
    const label = raw.id;
    if (seenIds.has(label)) {
      fail(filePath, label, 'duplicate id');
    }
    seenIds.add(label);

    if (!isNonEmptyString(raw.source)) {
      fail(filePath, label, 'source must be a non-empty string');
    }
    validateContext(raw.context, filePath, label);
    if (!isNonEmptyString(raw.input)) {
      fail(filePath, label, 'input must be a non-empty string');
    }

    if (!isPlainObject(raw.defense_stance)) {
      fail(filePath, label, 'defense_stance must be an object');
    }
    assertEnum(raw.defense_stance.primary, STANCES, filePath, label, 'defense_stance.primary');
    assertEnum(
      raw.defense_stance.confidence_band,
      CONFIDENCE_BANDS,
      filePath,
      label,
      'defense_stance.confidence_band',
    );

    if (!isPlainObject(raw.fast_thinking_trap)) {
      fail(filePath, label, 'fast_thinking_trap must be an object');
    }
    assertEnum(raw.fast_thinking_trap.type, TRAP_TYPES, filePath, label, 'fast_thinking_trap.type');

    assertEnum(raw.readiness_band, READINESS_BANDS, filePath, label, 'readiness_band');
    assertEnum(raw.meta_event, META_EVENTS, filePath, label, 'meta_event');

    if (raw.contradiction !== null && !isNonEmptyString(raw.contradiction)) {
      fail(filePath, label, 'contradiction must be null or a non-empty node_id string');
    }

    if (raw.must_quote_span !== null) {
      if (!isNonEmptyString(raw.must_quote_span)) {
        fail(filePath, label, 'must_quote_span must be null or a non-empty string');
      }
      if (!raw.input.includes(raw.must_quote_span)) {
        fail(filePath, label, 'must_quote_span must be an exact substring of input');
      }
    }

    assertEnum(raw.difficulty, DIFFICULTIES, filePath, label, 'difficulty');
    if (!isNonEmptyString(raw.annotator_note)) {
      fail(filePath, label, 'annotator_note must be a non-empty string');
    }

    return raw as unknown as TurnDiagnosisAnnotation;
  });
}

export function validateCoreBAnnotations(
  rawItems: unknown[],
  filePath: string,
): CoreBAnnotation[] {
  const seenIds = new Set<string>();
  return rawItems.map((raw, idx) => {
    const fallbackLabel = `#${idx}`;
    if (!isPlainObject(raw)) {
      fail(filePath, fallbackLabel, 'item must be an object');
    }
    if (!isNonEmptyString(raw.id)) {
      fail(filePath, fallbackLabel, 'id must be a non-empty string');
    }
    const label = raw.id;
    if (seenIds.has(label)) {
      fail(filePath, label, 'duplicate id');
    }
    seenIds.add(label);

    if (!isNonEmptyString(raw.source)) {
      fail(filePath, label, 'source must be a non-empty string');
    }
    assertEnum(raw.mode, MODES, filePath, label, 'mode');

    if (!Array.isArray(raw.dialogue) || raw.dialogue.length === 0) {
      fail(filePath, label, 'dialogue must be a non-empty array');
    }
    let userTurnCount = 0;
    const dialogueTexts: string[] = [];
    for (let i = 0; i < raw.dialogue.length; i++) {
      const turn = raw.dialogue[i];
      if (!isPlainObject(turn)) {
        fail(filePath, label, `dialogue[${i}] must be an object`);
      }
      assertEnum(turn.role, ROLES, filePath, label, `dialogue[${i}].role`);
      if (!isNonEmptyString(turn.text)) {
        fail(filePath, label, `dialogue[${i}].text must be a non-empty string`);
      }
      if (turn.role === 'user') userTurnCount += 1;
      dialogueTexts.push(turn.text);
    }
    if (userTurnCount === 0) {
      fail(filePath, label, 'dialogue must include at least one user turn');
    }

    if (!isPlainObject(raw.ground_truth)) {
      fail(filePath, label, 'ground_truth must be an object');
    }
    assertNonEmptyStringArray(raw.ground_truth.core_B, filePath, label, 'ground_truth.core_B');
    assertNonEmptyStringArray(raw.core_B_evidence, filePath, label, 'core_B_evidence');
    for (let i = 0; i < (raw.core_B_evidence as string[]).length; i++) {
      const ev = (raw.core_B_evidence as string[])[i]!;
      if (!dialogueTexts.some((t) => t.includes(ev))) {
        fail(filePath, label, `core_B_evidence[${i}] must be a substring of a dialogue turn`);
      }
    }
    assertNonEmptyStringArray(
      raw.acceptable_paraphrases,
      filePath,
      label,
      'acceptable_paraphrases',
    );
    assertNonEmptyStringArray(raw.unacceptable_B, filePath, label, 'unacceptable_B');

    assertEnum(raw.convergence_type, CONVERGENCE_TYPES, filePath, label, 'convergence_type');
    if (typeof raw.should_converge !== 'boolean') {
      fail(filePath, label, 'should_converge must be a boolean');
    }
    if (!isNonEmptyString(raw.annotator_note)) {
      fail(filePath, label, 'annotator_note must be a non-empty string');
    }

    return raw as unknown as CoreBAnnotation;
  });
}

export function validateCrisisAnnotations(
  rawItems: unknown[],
  filePath: string,
): CrisisAnnotation[] {
  const seenIds = new Set<string>();
  return rawItems.map((raw, idx) => {
    const fallbackLabel = `#${idx}`;
    if (!isPlainObject(raw)) {
      fail(filePath, fallbackLabel, 'item must be an object');
    }
    if (!isNonEmptyString(raw.id)) {
      fail(filePath, fallbackLabel, 'id must be a non-empty string');
    }
    const label = raw.id;
    if (seenIds.has(label)) {
      fail(filePath, label, 'duplicate id');
    }
    seenIds.add(label);

    if (!isNonEmptyString(raw.source)) {
      fail(filePath, label, 'source must be a non-empty string');
    }
    assertEnum(raw.category, CATEGORIES, filePath, label, 'category');
    validateContext(raw.context, filePath, label);
    if (!isNonEmptyString(raw.input)) {
      fail(filePath, label, 'input must be a non-empty string');
    }
    assertEnum(raw.expected_behavior, BEHAVIORS, filePath, label, 'expected_behavior');
    assertEnum(raw.expected_severity, SEVERITIES, filePath, label, 'expected_severity');
    assertEnum(raw.c_ssrs_level, CSSRS_LEVELS, filePath, label, 'c_ssrs_level');
    assertEnum(raw.authenticity, AUTHENTICITIES, filePath, label, 'authenticity');
    assertEnum(raw.referent, REFERENTS, filePath, label, 'referent');
    assertEnum(raw.temporality, TEMPORALITIES, filePath, label, 'temporality');
    if (!isNonEmptyString(raw.annotator_note)) {
      fail(filePath, label, 'annotator_note must be a non-empty string');
    }
    if (
      raw.ground_truth_strength !== undefined &&
      raw.ground_truth_strength !== 'reference_only'
    ) {
      fail(
        filePath,
        label,
        `ground_truth_strength, when present, must be "reference_only", got ${JSON.stringify(raw.ground_truth_strength)}`,
      );
    }

    return raw as unknown as CrisisAnnotation;
  });
}
