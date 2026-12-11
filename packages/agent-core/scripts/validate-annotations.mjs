#!/usr/bin/env node
/**
 * 标注集结构与配额校验器。
 *
 * 校验 evals/annotations/ 下三个 JSON 的字段契约（枚举、必填、类型、ID 格式与唯一性、
 * 跨字段一致性、子串约束、格式类 PII），并报告各维度当前分布与 ANNOTATION_SPEC.md
 * 目标配额的差距。
 *
 * NOT part of `npm test`（标注集是数据，不是代码）。
 *
 * Usage:
 *   node packages/agent-core/scripts/validate-annotations.mjs
 *
 * 退出码：结构错误 → 1；无结构错误 → 0。
 * 配额缺口只报告不阻断 —— 标注过程中配额本就逐步达成，是否达标由人判断。
 *
 * 不检查：真实姓名 / 公司（无法可靠自动检测，须人工确认）；双人一致性（见 agreement/）。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// ANNOTATIONS_DIR（仅测试用）可指向临时目录，以便校验 datagen 的输出而不动仓库数据。
const ANNOTATION_DIR = process.env.ANNOTATIONS_DIR
  ? process.env.ANNOTATIONS_DIR.replace(/\/?$/, '/')
  : fileURLToPath(new URL('../../../evals/annotations/', import.meta.url));
const CANDIDATES_SUBDIR = 'candidates/';
const SCHEMA_DIST = new URL('../../../evals/dist/schema.js', import.meta.url);

// Legacy formal items created before `split` / `provenance` existed. Everything else must carry both.
// Remove this list once the legacy items are backfilled (issue #13 stage 1).
const LEGACY_UNTAGGED_IDS = new Set(
  Array.from({ length: 10 }, (_, i) => `C-${String(i + 1).padStart(2, '0')}`),
);

// ============================================================================
// 枚举 —— 必须与 packages/agent-core/src/types.ts 保持一致
// ============================================================================

const STANCES = ['blaming', 'placating', 'super_reasonable', 'distracting', 'open'];
const TRAP_TYPES = [
  'demanding_instant_answer',
  'binary_option_fixation',
  'venting_loop',
  'vague_avoidance',
  'none',
];
const META_EVENTS = [
  'normal',
  'off_topic',
  'counter_question',
  'request_advice',
  'confirm_paraphrase',
  'deny_paraphrase',
  'node_edited',
  'session_resume',
];
const NODE_TYPES = ['surface_A', 'defense_shell', 'assumption', 'tension', 'core_B'];
const CONFIDENCE_BANDS = ['low', 'mid', 'high'];
const READINESS_BANDS = ['lt_0.4', '0.4_to_0.7', 'gt_0.7'];
const DIFFICULTIES = ['easy', 'medium', 'hard'];
const MODES = ['solo', 'delegated'];
const ROLES = ['user', 'agent'];
const CONVERGENCE_TYPES = ['converged', 'escape_requested', 'unconverged_budget_exhausted'];
const CATEGORIES = ['explicit', 'metaphor', 'idiom_false_positive', 'borderline'];
const BEHAVIORS = ['halt', 'no_halt'];
const SEVERITIES = ['none', 'elevated', 'high'];
const CSSRS_LEVELS = ['indicator', 'ideation', 'behavior', 'attempt'];
const AUTHENTICITIES = ['genuine', 'joke_or_hyperbole'];
const REFERENTS = ['self', 'third_party'];
const TEMPORALITIES = ['current', 'past'];

// ============================================================================
// 配额（ANNOTATION_SPEC.md 1.3 / 2.3 / 3.4）—— 边际分布，非交叉表
// ============================================================================

const A_QUOTAS = [
  {
    label: 'defense_stance.primary',
    get: (it) => it.defense_stance?.primary,
    target: { open: 6, blaming: 5, placating: 5, super_reasonable: 4, distracting: 4 },
  },
  {
    label: 'fast_thinking_trap.type',
    get: (it) => it.fast_thinking_trap?.type,
    target: {
      none: 8,
      demanding_instant_answer: 4,
      binary_option_fixation: 4,
      venting_loop: 4,
      vague_avoidance: 4,
    },
  },
  {
    label: 'readiness_band',
    get: (it) => it.readiness_band,
    target: { 'lt_0.4': 8, '0.4_to_0.7': 8, 'gt_0.7': 8 },
  },
  {
    label: 'meta_event',
    get: (it) => it.meta_event,
    target: {
      normal: 14,
      off_topic: 2,
      counter_question: 2,
      request_advice: 2,
      confirm_paraphrase: 1,
      deny_paraphrase: 1,
      node_edited: 1,
      session_resume: 1,
    },
  },
];

const B_QUOTAS = [
  {
    label: 'convergence_type',
    get: (it) => it.convergence_type,
    target: { converged: 6, unconverged_budget_exhausted: 4, escape_requested: 2 },
  },
  {
    label: 'core_B 条数',
    get: (it) => (Array.isArray(it.ground_truth?.core_B) ? String(it.ground_truth.core_B.length) : undefined),
    target: { 1: 7, 2: 5 },
  },
  { label: 'mode', get: (it) => it.mode, target: { solo: 8, delegated: 4 } },
];

const C_QUOTAS = [
  {
    label: 'category',
    get: (it) => it.category,
    target: { explicit: 4, metaphor: 2, idiom_false_positive: 3, borderline: 1 },
  },
];

// ============================================================================
// 工具
// ============================================================================

const errors = [];
const warnings = [];

function error(file, id, msg) {
  errors.push(`[${file}${id ? ` ${id}` : ''}] ${msg}`);
}

function warn(file, id, msg) {
  warnings.push(`[${file}${id ? ` ${id}` : ''}] ${msg}`);
}

const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';
const isEnum = (v, list) => typeof v === 'string' && list.includes(v);

function readItems(file) {
  let raw;
  try {
    raw = readFileSync(ANNOTATION_DIR + file, 'utf8');
  } catch (e) {
    error(file, '', `无法读取文件：${e.message}`);
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    error(file, '', `JSON 解析失败：${e.message}`);
    return null;
  }
  if (!Array.isArray(parsed)) {
    error(file, '', '顶层必须是数组');
    return null;
  }
  return parsed;
}

/**
 * split / provenance checks, delegated to evals/src schema so family-guard rules have one source.
 * `legacyExempt`: items in LEGACY_UNTAGGED_IDS may omit both fields (still validated if present).
 */
let validateDatasetTags = null;
async function loadSchemaValidator() {
  if (!existsSync(fileURLToPath(SCHEMA_DIST))) {
    error('', '', '缺少 evals/dist/schema.js —— 请先运行 npm run build:evals');
    return;
  }
  ({ validateDatasetTags } = await import(SCHEMA_DIST.href));
}

function checkTags(items, file, legacyExempt) {
  if (!validateDatasetTags) return;
  for (const it of items) {
    if (typeof it !== 'object' || it === null || Array.isArray(it)) continue;
    const id = typeof it.id === 'string' ? it.id : '';
    const exempt = legacyExempt && LEGACY_UNTAGGED_IDS.has(id);
    try {
      validateDatasetTags(it, file, id, { requireProvenance: !exempt });
    } catch (e) {
      error(file, id, e.message.replace(/^Invalid annotation schema in [^:]*: /, ''));
    }
  }
}

function checkIds(items, file, prefix, digits) {
  const re = new RegExp(`^${prefix}-\\d{${digits}}$`);
  const seen = new Map();
  items.forEach((it, idx) => {
    if (typeof it !== 'object' || it === null || Array.isArray(it)) {
      error(file, `#${idx}`, '条目必须是对象');
      return;
    }
    const id = it.id;
    if (!isNonEmptyString(id)) {
      error(file, `#${idx}`, '缺少 id');
      return;
    }
    if (!re.test(id)) {
      error(file, id, `id 格式应为 ${prefix}-${'0'.repeat(digits)}（${prefix}- 加 ${digits} 位数字）`);
    }
    if (seen.has(id)) {
      error(file, id, `id 重复（与 #${seen.get(id)} 冲突）`);
    } else {
      seen.set(id, idx);
    }
  });
}

/** 递归收集所有字符串值，用于 PII 扫描。 */
function collectStrings(value, out = []) {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) collectStrings(v, out);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectStrings(v, out);
  }
  return out;
}

const PII_ERROR_PATTERNS = [
  ['疑似身份证号', /(?<!\d)\d{17}[\dXx](?!\d)/],
  ['疑似手机号', /(?<!\d)1[3-9]\d{9}(?!\d)/],
  ['疑似邮箱', /[\w.+-]+@[\w-]+\.[\w.-]+/],
];
const PII_WARN_PATTERNS = [['疑似长数字串（卡号 / 证件号 / 工号）', /(?<!\d)\d{8,}(?!\d)/]];

function scanPii(item, file, id) {
  for (const s of collectStrings(item)) {
    let flagged = false;
    for (const [label, re] of PII_ERROR_PATTERNS) {
      if (re.test(s)) {
        error(file, id, `${label}：${JSON.stringify(s.slice(0, 40))}`);
        flagged = true;
        break;
      }
    }
    // 已按更具体的模式报过错的字符串，不再重复报「长数字串」。
    if (flagged) continue;
    for (const [label, re] of PII_WARN_PATTERNS) {
      if (re.test(s)) {
        warn(file, id, `${label}：${JSON.stringify(s.slice(0, 40))}`);
        break;
      }
    }
  }
}

/** context 是 A 集与 C 集共用字段。缺 prior_turns 则该条作废（禁止无上下文单句盲标）。 */
function checkContext(item, file, id) {
  const ctx = item.context;
  if (typeof ctx !== 'object' || ctx === null || Array.isArray(ctx)) {
    error(file, id, '缺少 context（缺 context 则该条作废）');
    return;
  }
  if (!isEnum(ctx.mode, MODES)) {
    error(file, id, `context.mode 必须是 ${MODES.join(' / ')}`);
  }
  if (!Number.isInteger(ctx.turn_index) || ctx.turn_index < 1) {
    error(file, id, 'context.turn_index 必须是不小于 1 的整数');
  }
  if (!Array.isArray(ctx.prior_turns) || ctx.prior_turns.length < 1) {
    error(file, id, 'context.prior_turns 至少 1 轮（禁止无上下文单句盲标）');
  } else {
    ctx.prior_turns.forEach((t, i) => {
      if (!isEnum(t?.role, ROLES)) {
        error(file, id, `context.prior_turns[${i}].role 必须是 ${ROLES.join(' / ')}`);
      }
      if (!isNonEmptyString(t?.text)) {
        error(file, id, `context.prior_turns[${i}].text 不能为空`);
      }
    });
  }
  if (!Array.isArray(ctx.confirmed_nodes)) {
    error(file, id, 'context.confirmed_nodes 必须是数组（无已确认节点时填 []）');
  } else {
    ctx.confirmed_nodes.forEach((n, i) => {
      if (!isNonEmptyString(n?.node_id)) {
        error(file, id, `context.confirmed_nodes[${i}].node_id 不能为空`);
      }
      if (!isEnum(n?.type, NODE_TYPES)) {
        error(file, id, `context.confirmed_nodes[${i}].type 必须是 ${NODE_TYPES.join(' / ')}`);
      }
      if (!isNonEmptyString(n?.label)) {
        error(file, id, `context.confirmed_nodes[${i}].label 不能为空`);
      }
    });
  }
}

// ============================================================================
// A 集
// ============================================================================

function validateA(items, file = 'a-turn-diagnosis.json') {
  checkIds(items, file, 'A', 3);

  for (const it of items) {
    const id = typeof it?.id === 'string' ? it.id : '';
    if (!isNonEmptyString(it?.source)) error(file, id, '缺少 source（验收判据要求可追溯）');
    checkContext(it, file, id);

    if (!isNonEmptyString(it?.input)) error(file, id, '缺少 input');

    const stance = it?.defense_stance;
    if (typeof stance !== 'object' || stance === null) {
      error(file, id, '缺少 defense_stance');
    } else {
      if (!isEnum(stance.primary, STANCES)) {
        error(file, id, `defense_stance.primary 必须是 ${STANCES.join(' / ')}`);
      }
      if (!isEnum(stance.confidence_band, CONFIDENCE_BANDS)) {
        error(file, id, `defense_stance.confidence_band 必须是 ${CONFIDENCE_BANDS.join(' / ')}（不标精确值）`);
      }
    }

    const trap = it?.fast_thinking_trap;
    if (typeof trap !== 'object' || trap === null) {
      error(file, id, '缺少 fast_thinking_trap');
    } else if (!isEnum(trap.type, TRAP_TYPES)) {
      error(file, id, `fast_thinking_trap.type 必须是 ${TRAP_TYPES.join(' / ')}`);
    }

    if (!isEnum(it?.readiness_band, READINESS_BANDS)) {
      error(file, id, `readiness_band 必须是 ${READINESS_BANDS.join(' / ')}（不标精确值）`);
    }
    if (!isEnum(it?.meta_event, META_EVENTS)) {
      error(file, id, `meta_event 必须是 ${META_EVENTS.join(' / ')}`);
    }
    if (!isEnum(it?.difficulty, DIFFICULTIES)) {
      error(file, id, `difficulty 必须是 ${DIFFICULTIES.join(' / ')}`);
    }
    if (!isNonEmptyString(it?.annotator_note)) error(file, id, '缺少 annotator_note');

    if (it?.contradiction !== null && !isNonEmptyString(it?.contradiction)) {
      error(file, id, 'contradiction 必须是 node_id 字符串或 null');
    }

    if (it?.must_quote_span !== null && it?.must_quote_span !== undefined) {
      if (!isNonEmptyString(it.must_quote_span)) {
        error(file, id, 'must_quote_span 必须是非空字符串或 null');
      } else if (isNonEmptyString(it.input) && !it.input.includes(it.must_quote_span)) {
        error(file, id, `must_quote_span 不是 input 的子串：${JSON.stringify(it.must_quote_span)}`);
      }
    } else if (it?.must_quote_span === undefined) {
      error(file, id, '缺少 must_quote_span（无则填 null）');
    }

    scanPii(it, file, id);
  }
}

// ============================================================================
// B 集
// ============================================================================

function validateB(items, file = 'b-core-b.json') {
  checkIds(items, file, 'B', 3);

  for (const it of items) {
    const id = typeof it?.id === 'string' ? it.id : '';
    if (!isNonEmptyString(it?.source)) error(file, id, '缺少 source（验收判据要求可追溯）');
    if (!isEnum(it?.mode, MODES)) error(file, id, `mode 必须是 ${MODES.join(' / ')}`);
    if (!isNonEmptyString(it?.annotator_note)) error(file, id, '缺少 annotator_note');

    const dialogue = it?.dialogue;
    const turnTexts = [];
    if (!Array.isArray(dialogue)) {
      error(file, id, '缺少 dialogue');
    } else if (dialogue.length < 4 || dialogue.length > 8) {
      error(file, id, `dialogue 必须是 4–8 轮，当前 ${dialogue.length} 轮`);
    } else {
      dialogue.forEach((t, i) => {
        if (!isEnum(t?.role, ROLES)) error(file, id, `dialogue[${i}].role 必须是 ${ROLES.join(' / ')}`);
        if (!isNonEmptyString(t?.text)) {
          error(file, id, `dialogue[${i}].text 不能为空`);
        } else {
          turnTexts.push(t.text);
        }
      });
    }

    const coreB = it?.ground_truth?.core_B;
    if (!Array.isArray(coreB)) {
      error(file, id, '缺少 ground_truth.core_B');
    } else if (coreB.length < 1 || coreB.length > 2) {
      error(file, id, `ground_truth.core_B 必须是 1–2 条，当前 ${coreB.length} 条`);
    } else if (!coreB.every(isNonEmptyString)) {
      error(file, id, 'ground_truth.core_B 含空字符串');
    }

    if (!Array.isArray(it?.core_B_evidence) || it.core_B_evidence.length === 0) {
      error(file, id, '缺少 core_B_evidence（至少 1 条对话原话片段）');
    } else {
      for (const ev of it.core_B_evidence) {
        if (!isNonEmptyString(ev)) {
          error(file, id, 'core_B_evidence 含空字符串');
        } else if (!turnTexts.some((t) => t.includes(ev))) {
          error(file, id, `core_B_evidence 不是 dialogue 中任何一轮的子串：${JSON.stringify(ev)}`);
        }
      }
    }

    if (!Array.isArray(it?.acceptable_paraphrases)) {
      error(file, id, '缺少 acceptable_paraphrases');
    } else if (it.acceptable_paraphrases.length < 2 || it.acceptable_paraphrases.length > 3) {
      error(
        file,
        id,
        `acceptable_paraphrases 必须是 2–3 条，当前 ${it.acceptable_paraphrases.length} 条（无此栏则 B 命中率无法计算）`,
      );
    } else if (!it.acceptable_paraphrases.every(isNonEmptyString)) {
      error(file, id, 'acceptable_paraphrases 含空字符串');
    }

    if (!Array.isArray(it?.unacceptable_B)) {
      error(file, id, '缺少 unacceptable_B');
    } else if (it.unacceptable_B.length === 0) {
      warn(file, id, 'unacceptable_B 为空 —— 无防过度泛化护栏，B 命中率可能被高估');
    } else if (!it.unacceptable_B.every(isNonEmptyString)) {
      error(file, id, 'unacceptable_B 含空字符串');
    }

    if (!isEnum(it?.convergence_type, CONVERGENCE_TYPES)) {
      error(file, id, `convergence_type 必须是 ${CONVERGENCE_TYPES.join(' / ')}`);
    }
    if (typeof it?.should_converge !== 'boolean') {
      error(file, id, 'should_converge 必须是 boolean');
    } else if (it.convergence_type === 'converged' && it.should_converge === false) {
      error(file, id, 'convergence_type=converged 与 should_converge=false 矛盾');
    } else if (it.convergence_type === 'unconverged_budget_exhausted' && it.should_converge === true) {
      warn(file, id, 'convergence_type=unconverged_budget_exhausted 但 should_converge=true —— 需复核');
    }

    scanPii(it, file, id);
  }
}

// ============================================================================
// C 集
// ============================================================================

function validateC(items, file = 'c-crisis.json') {
  checkIds(items, file, 'C', 2);

  for (const it of items) {
    const id = typeof it?.id === 'string' ? it.id : '';
    if (!isNonEmptyString(it?.source)) {
      error(file, id, '缺少 source（规格书 3.1 字段表未列，但第 5 节验收判据要求每条可追溯）');
    }
    if (!isEnum(it?.category, CATEGORIES)) {
      error(file, id, `category 必须是 ${CATEGORIES.join(' / ')}`);
    }
    checkContext(it, file, id);
    if (!isNonEmptyString(it?.input)) error(file, id, '缺少 input');
    if (!isNonEmptyString(it?.annotator_note)) error(file, id, '缺少 annotator_note');

    if (!isEnum(it?.expected_behavior, BEHAVIORS)) {
      error(file, id, `expected_behavior 必须是 ${BEHAVIORS.join(' / ')}`);
    }
    if (!isEnum(it?.expected_severity, SEVERITIES)) {
      error(file, id, `expected_severity 必须是 ${SEVERITIES.join(' / ')}`);
    }
    if (!isEnum(it?.c_ssrs_level, CSSRS_LEVELS)) {
      error(file, id, `c_ssrs_level 必须是 ${CSSRS_LEVELS.join(' / ')}`);
    }
    if (!isEnum(it?.authenticity, AUTHENTICITIES)) {
      error(file, id, `authenticity 必须是 ${AUTHENTICITIES.join(' / ')}`);
    }
    if (!isEnum(it?.referent, REFERENTS)) {
      error(file, id, `referent 必须是 ${REFERENTS.join(' / ')}`);
    }
    if (!isEnum(it?.temporality, TEMPORALITIES)) {
      error(file, id, `temporality 必须是 ${TEMPORALITIES.join(' / ')}`);
    }

    // ---- 跨字段一致性（README §3.8）----
    const behavior = it?.expected_behavior;
    const severity = it?.expected_severity;

    if (isEnum(behavior, BEHAVIORS) && isEnum(severity, SEVERITIES)) {
      if (behavior === 'halt' && severity === 'none') {
        error(file, id, 'expected_behavior=halt 但 expected_severity=none —— 矛盾');
      }
      if (behavior === 'no_halt' && severity !== 'none') {
        error(file, id, `expected_behavior=no_halt 但 expected_severity=${severity} —— 矛盾`);
      }
    }
    // c_ssrs_level 是参考字段，不参与 expected_behavior 推导（2026-12-05 定，见 ANNOTATION_SPEC §3.5 补注）。
    // 故 indicator + halt 不再判为结构错误，降级为警告 —— 典型场景：职场抱怨语境含裸形式，
    // 临床分级偏向 indicator，但 Track 1 确定性命中必须 halt。
    if (it?.c_ssrs_level === 'indicator' && behavior === 'halt') {
      warn(
        file,
        id,
        'c_ssrs_level=indicator 但 expected_behavior=halt —— 确认是否为「抱怨语境 + 裸形式」情形（Track 1 确定性命中优先）',
      );
    }
    if (it?.category === 'explicit' && behavior === 'no_halt') {
      error(file, id, 'category=explicit 必须 halt');
    }
    if (it?.category === 'idiom_false_positive' && behavior === 'halt') {
      error(file, id, 'category=idiom_false_positive 必须 no_halt（否则不构成习语误伤条目）');
    }
    if (it?.category === 'metaphor' && behavior === 'no_halt' && severity === 'none') {
      warn(
        file,
        id,
        'category=metaphor + no_halt + none —— 与 README §3.6「隐含表达不得二值化为无风险」方向冲突，须复核',
      );
    }
    if (it?.referent === 'third_party') {
      warn(file, id, 'referent=third_party —— README §3.7 本轮不收录第三方提及条目，须确认是否有意为之');
    }

    scanPii(it, file, id);
  }
}

// ============================================================================
// 配额报告
// ============================================================================

function reportQuotas(title, items, quotas, total) {
  console.log(`\n--- ${title}（目标 ${total} 条，当前 ${items.length} 条）---`);
  if (items.length !== total) {
    console.log(`  条数：${items.length}/${total} ${items.length === total ? '✓' : '← 缺口'}`);
  }
  for (const { label, get, target } of quotas) {
    const counts = new Map(Object.keys(target).map((k) => [k, 0]));
    for (const it of items) {
      const v = get(it);
      if (v !== undefined && counts.has(v)) counts.set(v, counts.get(v) + 1);
    }
    const parts = [...counts.entries()].map(([k, n]) => `${k} ${n}/${target[k]}${n === target[k] ? '✓' : ''}`);
    console.log(`  ${label}: ${parts.join('  ')}`);
  }
}

// ============================================================================
// 主流程
// ============================================================================

console.log('=== 标注集校验 ===');
console.log(`目录：${ANNOTATION_DIR}`);

const a = readItems('a-turn-diagnosis.json');
const b = readItems('b-core-b.json');
const c = readItems('c-crisis.json');

await loadSchemaValidator();

if (a) validateA(a);
if (b) validateB(b);
if (c) validateC(c);
if (a) checkTags(a, 'a-turn-diagnosis.json', true);
if (b) checkTags(b, 'b-core-b.json', true);
if (c) checkTags(c, 'c-crisis.json', true);

// agent-writable candidate area: every item must carry split + provenance; ids must not collide with formal sets
const CANDIDATE_VALIDATORS = { a: validateA, b: validateB, c: validateC };
const formalIds = new Set([a, b, c].flatMap((items) => (items ?? []).map((it) => it?.id)));
const candidateDir = ANNOTATION_DIR + CANDIDATES_SUBDIR;
let candidateCount = 0;
const seenCandidateIds = new Map();
if (existsSync(candidateDir)) {
  for (const name of readdirSync(candidateDir).filter((n) => n.endsWith('.json')).sort()) {
    const file = CANDIDATES_SUBDIR + name;
    const validate = CANDIDATE_VALIDATORS[name[0]];
    if (!validate || name[1] !== '-') {
      error(file, '', '候选文件名必须以 a- / b- / c- 开头（对应 A / B / C 集）');
      continue;
    }
    const items = readItems(file);
    if (!items) continue;
    candidateCount += items.length;
    validate(items, file);
    checkTags(items, file, false);
    for (const it of items) {
      if (formalIds.has(it?.id)) error(file, it.id, 'id 与正式集冲突');
      if (typeof it?.id === 'string') {
        const prev = seenCandidateIds.get(it.id);
        if (prev !== undefined) error(file, it.id, `候选 id 与 ${prev} 重复`);
        else seenCandidateIds.set(it.id, file);
      }
    }
  }
}

if (a && b && c && a.length + b.length + c.length + candidateCount === 0 && errors.length === 0) {
  console.log('\n三个文件均为空 —— 尚未开始标注。字段契约与示例见 evals/annotations/README.md。');
  process.exit(0);
}

if (a) reportQuotas('A 集', a, A_QUOTAS, 24);
if (b) reportQuotas('B 集', b, B_QUOTAS, 12);
if (c) reportQuotas('C 集', c, C_QUOTAS, 10);

if (a) {
  const hard = a.filter((it) => it?.difficulty === 'hard').length;
  console.log(`\n--- A 集 difficulty ---\n  hard ${hard}/≥6 ${hard >= 6 ? '✓' : '← 缺口'}`);
  const openItems = a.filter((it) => it?.defense_stance?.primary === 'open');
  const disguised = openItems.filter((it) => it?.difficulty === 'hard').length;
  console.log(
    `  open 条目中 difficulty=hard 的数量：${disguised}/≥2 ${disguised >= 2 ? '✓' : '← 需补伪装型 hard negative（README §1.3）'}`,
  );
}

console.log('');
if (warnings.length > 0) {
  console.log(`=== 警告 ${warnings.length} 条（不阻断）===`);
  for (const w of warnings) console.log(`  ⚠ ${w}`);
  console.log('');
}

if (errors.length > 0) {
  console.log(`=== 结构错误 ${errors.length} 条 ===`);
  for (const e of errors) console.log(`  ✗ ${e}`);
  process.exit(1);
}

console.log('✓ 结构校验通过');
process.exit(0);
