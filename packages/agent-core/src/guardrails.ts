/**
 * Layer 5A & Layer 6 Guardrails: Deterministic Code-Only Gate & PII Redaction (R4, R5, R6, R8, R10).
 *
 * Zero latency, zero LLM calls.
 *  - Enforces allowed_questions by inspecting structured WorkerOutput.question (R4),
 *    avoiding brittle question-mark counting on quoted user words.
 *  - Enforces mobile reading length, blocks prescriptive/labeling phrases.
 *  - Provides deterministic safe fallback templates when retries exhaust (R5).
 *  - Provides PII redaction and brief output guardrails (R6, R8, R10).
 */

import {
  GuardrailResult,
  GuardrailViolation,
  PIIRedaction,
  RouteDecision,
  WorkerOutput,
  renderWorkerOutputText,
} from './types.js';

export interface WorkerGuardrailConfig {
  max_chars: number;
  max_chars_converge: number;
}

export const DEFAULT_GUARDRAIL_CONFIG: WorkerGuardrailConfig = {
  max_chars: 220,
  max_chars_converge: 420,
};

const FORBIDDEN_PRESCRIPTIVE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: '你应该', regex: /你应该/ },
  { label: '你必须', regex: /你必须/ },
  { label: '你最好', regex: /你最好/ },
  { label: '我建议你直接', regex: /我建议你直接/ },
  { label: '正确的做法是', regex: /正确的做法是/ },
  { label: '你其实只要', regex: /你其实只要/ },
];

const LABELING_PHRASE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: '这说明你自卑', regex: /这说明你(?:很)?自卑/ },
  { label: '你太敏感', regex: /你(?:太|过于)敏感/ },
  { label: '讨好型人格', regex: /讨好型(?:人格)?/ },
  { label: '指责姿态/指责型', regex: /指责(?:姿态|型人格?)/ },
  { label: '超理智防御', regex: /超理智(?:防御|姿态|型)/ },
  { label: '打岔型防御', regex: /打岔(?:型|姿态)/ },
  { label: '心理防御机制', regex: /你(?:有|处于)(?:很强的)?心理防御/ },
  { label: '你在逃避现实', regex: /你(?:其实)?在逃避/ },
  { label: 'defense_stance内部字段泄露', regex: /defense_stance/i },
  { label: '人格诊断词汇', regex: /(?:焦虑症|抑郁症|人格障碍|边缘型人格|自恋型人格)/ },
];

/**
 * Unquoted direct-question smuggling patterns checked only AFTER stripping quoted spans
 * so quoting the user's own question ("他凭什么这样？") is never falsely flagged (R4).
 */
const UNQUOTED_INTERROGATIVE_PATTERNS: RegExp[] = [
  /你觉得呢/,
  /你怎么看/,
  /能不能(?:先)?说说/,
  /可以告诉我/,
  /你为什么(?:会|要)/,
  /你会怎么选/,
];

const BRIEF_LEADING_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: '诱导性行动指令', regex: /(?:建议直接解雇|必须立刻离职|应当无条件服从|明显不胜任)/ },
];

function stripQuotedSpans(text: string): string {
  return text
    .replace(/「[^」]*」/g, '')
    .replace(/“[^”]*”/g, '')
    .replace(/"[^"]*"/g, '')
    .replace(/『[^』]*』/g, '');
}

/**
 * Layer 5A Gate 1: deterministic check on structured WorkerOutput.
 */
export function checkWorkerGuardrails(
  output: WorkerOutput,
  route: RouteDecision,
  config: Partial<WorkerGuardrailConfig> = {},
): GuardrailResult {
  const cfg: WorkerGuardrailConfig = { ...DEFAULT_GUARDRAIL_CONFIG, ...config };
  const violations: GuardrailViolation[] = [];

  if (output.reflection.trim().length === 0) {
    violations.push({
      code: 'EMPTY_REFLECTION',
      message: 'reflection 不能为空，必须先对用户原话做共情或语义折射',
    });
  }

  // R4: Enforce question constraint primarily via structured `question` field.
  const hasStructuredQuestion =
    output.question !== null && output.question.trim().length > 0;

  if (route.allowed_questions === 0 && hasStructuredQuestion) {
    violations.push({
      code: 'FORBIDDEN_QUESTION',
      message: `当前路由 ${route.node} 硬锁 allowed_questions=0，禁止输出 question 字段`,
      matched: output.question ?? undefined,
    });
  }

  // Secondary check: detect unquoted direct interrogation smuggled inside reflection
  if (route.allowed_questions === 0) {
    const unquotedReflection = stripQuotedSpans(output.reflection);
    for (const pat of UNQUOTED_INTERROGATIVE_PATTERNS) {
      const m = unquotedReflection.match(pat);
      if (m) {
        violations.push({
          code: 'FORBIDDEN_QUESTION',
          message: `当前路由 ${route.node} 禁止追问，但 reflection 中包含直接发问句式`,
          matched: m[0],
        });
        break;
      }
    }
  }

  const fullText = renderWorkerOutputText(output);
  const maxChars =
    route.node === 'CONVERGE_BRIEF' ? cfg.max_chars_converge : cfg.max_chars;

  if (fullText.length > maxChars) {
    violations.push({
      code: 'TOO_LONG',
      message: `回复长度 ${fullText.length} 字超过移动端上限 ${maxChars} 字，请精简表达`,
    });
  }

  for (const rule of FORBIDDEN_PRESCRIPTIVE_PATTERNS) {
    const m = fullText.match(rule.regex);
    if (m) {
      violations.push({
        code: 'FORBIDDEN_PHRASE',
        message: `禁止说教或直接给指令性建议（命中「${rule.label}」）`,
        matched: m[0],
      });
    }
  }

  for (const rule of LABELING_PHRASE_PATTERNS) {
    const m = fullText.match(rule.regex);
    if (m) {
      violations.push({
        code: 'LABELING_PHRASE',
        message: `禁止给用户贴心理标签或下临床判断（命中「${rule.label}」）`,
        matched: m[0],
      });
    }
  }

  const passed = violations.length === 0;
  const retryHint = passed
    ? ''
    : [
        '上一次草稿未通过硬护栏校验，请严格按以下要求重写：',
        ...violations.map((v, i) => `${i + 1}. [${v.code}] ${v.message}`),
        route.allowed_questions === 0
          ? '注意：必须将 JSON 中 "question" 字段设为 null，且 reflection 中不得出现向用户发问的句式。'
          : '注意：最多只保留 1 个洁净语言单点追问，放在 "question" 字段中。',
      ].join('\n');

  return { passed, violations, retry_hint: retryHint };
}

/**
 * Deterministic zero-question fallback template used when max_retries is exceeded (R5).
 * Uses strictly fixed phrases with zero user-derived text interpolation so it is
 * guaranteed to pass checkWorkerGuardrails without echoing PII or injection strings.
 */
export function buildSafeFallbackOutput(
  route: RouteDecision,
  _userExactWords: string[] = [],
): WorkerOutput {
  if (route.node === 'SCAFFOLD_CHIPS') {
    return {
      reflection:
        '先不用急着把所有想法一次理清。围绕你刚才说的这些感受，我们可以先从最贴近你的一个切口慢慢看。',
      question: null,
      candidate_chips: [
        '我最在意的是事情背后的公平与边界',
        '我现在最需要的是先被听见，再谈方案',
        '我想先搞清楚自己真正不想妥协的底线',
      ],
      node_updates: [],
    };
  }

  if (route.node === 'CONVERGE_BRIEF') {
    return {
      reflection:
        '围绕你刚才说的这些感受，我已把目前已经厘清的要点整理为结构化简报草稿，你可以在下方逐条核对、改写或隐藏后再决定是否分享。',
      question: null,
      candidate_chips: [],
      node_updates: [],
    };
  }

  return {
    reflection:
      '我听到你刚才说的这些感受对你来说分量很重，而且这件事让你反复权衡了很久。我们先停在这里把这部分接住，不急着往下跳结论。',
    question: null,
    candidate_chips: [],
    node_updates: [],
  };
}

// ============================================================================
// Layer 6: PII Redaction & Brief Guardrails (R6, R8, R10)
// ============================================================================

const PHONE_REGEX = /(?<!\d)(?:1[3-9]\d{9}|\+?\d{1,3}[-\s]?\d{3,4}[-\s]?\d{4,7})(?!\d)/g;
const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const CN_ID_REGEX = /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g;
const COMPANY_REGEX =
  /[一-龥A-Za-z0-9]{2,14}(?:科技有限公司|股份有限公司|有限责任公司|有限公司|集团公司|集团|咨询公司|工作室|事务所|研究院|研究所|实验室|大学|银行|医院)/g;
const SURNAME_WITH_TITLE_REGEX =
  /[赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜][一-龥]{0,2}(?:总|经理|主管|总监|老师|先生|女士|部长|主任)/g;
const CONTEXT_ORDINARY_NAME_REGEX =
  /(和|与|跟|向|找|被|让|由|给|叫|名叫|同事|领导|老板|合伙人|客户|搭档|对接人)\s*([赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜黄刘林徐郭马罗梁宋谢唐邓彭萧蔡潘田董袁于余叶杜苏魏程吕丁沈任姚卢傅钟崔谭廖范汪陆金石戴贾韦夏邱方侯邹熊孟秦白江阎薛尹段雷黎史龙陶贺顾毛郝龚邵万钱严赖武莫孔][一-龥]{1,2})/g;
const STANDALONE_PLACEHOLDER_NAME_REGEX = /(?:张三|李四|王五|赵六|陈七|周八)/g;
const NICKNAME_REGEX = /阿[A-Za-z][A-Za-z0-9]{0,10}/g;
const CONTEXT_NICKNAME_OR_LATIN_NAME_REGEX =
  /(和|与|跟|向|找|被|让|由|给|叫|名叫|同事|领导|老板|合伙人|客户|搭档|对接人)\s*(阿[一-龥A-Za-z]{1,2}|[小老大][赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜黄刘林徐郭马罗梁宋谢唐邓彭萧蔡潘田董袁于余叶杜苏魏程吕丁沈任姚卢傅钟崔谭廖范汪陆金石戴贾韦夏邱方侯邹熊孟秦白江阎薛尹段雷黎史龙陶贺顾毛郝龚邵万钱严赖武莫孔]|[A-Z][A-Za-z0-9_-]{1,15})/g;
const CONTEXT_LATIN_ORG_REGEX =
  /(在|于|就职于|供职于|来自|加入)\s*([A-Z][A-Za-z0-9_-]{2,20})/g;

const NON_NAME_STOPWORDS = new Set<string>([
  '上周', '下周', '本周', '周一', '周二', '周三', '周四', '周五', '周六', '周日', '周末', '周报', '周期',
  '长期', '长远', '成长', '张望', '紧张', '主张', '张力', '高度', '高效', '高管', '高峰', '高级',
  '方向', '方面', '方式', '方案', '方法', '明白', '明确', '明显', '明天', '目前', '目标',
  '当然', '当下', '当前', '但是', '大家', '大厂', '团队', '同事', '领导', '老板', '上级',
  '其实', '其他', '其中', '平衡', '平时', '公平', '公司', '公开', '沟通', '配合', '边界',
  '时间', '实际', '实现', '压力', '委屈', '尊重', '底线', '需求', '排期', '确认', '取舍',
  '逻辑', '过程', '结果', '项目', '任务', '标准', '评审', '晋升', '复盘', '决定', '决策',
  '财务', '分工', '透明', '制度', '机制', '节奏', '交付', '书面', '拒绝', '加班', '下班',
]);

export interface RedactPIIOptions {
  known_names?: string[];
  known_companies?: string[];
}

export function redactPII(
  text: string,
  options: RedactPIIOptions = {},
): { redacted_text: string; redactions: PIIRedaction[]; heuristic_hit_count: number } {
  let out = text;
  const redactions: PIIRedaction[] = [];
  let heuristicHitCount = 0;

  const applyReplace = (
    regex: RegExp,
    type: PIIRedaction['type'],
    placeholder: string,
    source: 'known_list' | 'heuristic',
  ) => {
    out = out.replace(regex, () => {
      redactions.push({ type, placeholder, source });
      if (source === 'heuristic') heuristicHitCount += 1;
      return placeholder;
    });
  };

  // Tier 1: Deterministic structured PII & explicit known_names / known_companies
  applyReplace(CN_ID_REGEX, 'id_number', '[已脱敏证件号]', 'known_list');
  applyReplace(EMAIL_REGEX, 'email', '[已脱敏邮箱]', 'known_list');
  applyReplace(PHONE_REGEX, 'phone', '[已脱敏联系方式]', 'known_list');

  for (const company of options.known_companies ?? []) {
    const trimmed = company.trim();
    if (trimmed.length >= 2) {
      const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      applyReplace(new RegExp(escaped, 'g'), 'company_name', '[某机构]', 'known_list');
    }
  }
  for (const name of options.known_names ?? []) {
    const trimmed = name.trim();
    if (trimmed.length >= 2) {
      const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      applyReplace(new RegExp(escaped, 'g'), 'person_name', '[某相关方]', 'known_list');
    }
  }

  // Tier 2: Heuristic localized masking for unlisted companies & ordinary/titled/nickname names
  applyReplace(COMPANY_REGEX, 'company_name', '[某机构]', 'heuristic');
  applyReplace(SURNAME_WITH_TITLE_REGEX, 'person_name', '[某相关方]', 'heuristic');
  applyReplace(STANDALONE_PLACEHOLDER_NAME_REGEX, 'person_name', '[某相关方]', 'heuristic');
  applyReplace(NICKNAME_REGEX, 'person_name', '[某相关方]', 'heuristic');

  out = out.replace(CONTEXT_LATIN_ORG_REGEX, (_fullMatch, cue: string) => {
    redactions.push({ type: 'company_name', placeholder: '[某机构]', source: 'heuristic' });
    heuristicHitCount += 1;
    return `${cue}[某机构]`;
  });

  out = out.replace(CONTEXT_NICKNAME_OR_LATIN_NAME_REGEX, (_fullMatch, cue: string) => {
    redactions.push({ type: 'person_name', placeholder: '[某相关方]', source: 'heuristic' });
    heuristicHitCount += 1;
    return `${cue}[某相关方]`;
  });

  out = out.replace(CONTEXT_ORDINARY_NAME_REGEX, (fullMatch, cue: string, candidate: string) => {
    if (NON_NAME_STOPWORDS.has(candidate)) {
      return fullMatch;
    }
    redactions.push({ type: 'person_name', placeholder: '[某相关方]', source: 'heuristic' });
    heuristicHitCount += 1;
    return `${cue}[某相关方]`;
  });

  return { redacted_text: out, redactions, heuristic_hit_count: heuristicHitCount };
}

/**
 * Layer 6 Brief Guardrail (R6, R8, R10):
 * Every compiled brief must pass forbidden-phrase, clinical-label, leading-suggestion,
 * and residual-PII checks before presentation or third-party transmission.
 */
export function checkBriefGuardrails(briefText: string): GuardrailResult {
  const violations: GuardrailViolation[] = [];

  for (const rule of FORBIDDEN_PRESCRIPTIVE_PATTERNS) {
    const m = briefText.match(rule.regex);
    if (m) {
      violations.push({
        code: 'FORBIDDEN_PHRASE',
        message: `简报中禁止出现说教式措辞（命中「${rule.label}」）`,
        matched: m[0],
      });
    }
  }

  for (const rule of LABELING_PHRASE_PATTERNS) {
    const m = briefText.match(rule.regex);
    if (m) {
      violations.push({
        code: 'UNAPPROVED_LABEL',
        message: `简报中禁止输出人格化或准临床标签（命中「${rule.label}」）`,
        matched: m[0],
      });
    }
  }

  for (const rule of BRIEF_LEADING_PATTERNS) {
    const m = briefText.match(rule.regex);
    if (m) {
      violations.push({
        code: 'LEADING_SUGGESTION',
        message: `简报中禁止出现诱导性结论或单方面处置建议（命中「${rule.label}」）`,
        matched: m[0],
      });
    }
  }

  // Residual raw PII check
  if (PHONE_REGEX.test(briefText)) {
    violations.push({ code: 'PII_LEAK', message: '简报中仍残留疑似手机号/电话号码' });
  }
  PHONE_REGEX.lastIndex = 0;
  if (EMAIL_REGEX.test(briefText)) {
    violations.push({ code: 'PII_LEAK', message: '简报中仍残留疑似电子邮箱' });
  }
  EMAIL_REGEX.lastIndex = 0;
  if (CN_ID_REGEX.test(briefText)) {
    violations.push({ code: 'PII_LEAK', message: '简报中仍残留疑似身份证号' });
  }
  CN_ID_REGEX.lastIndex = 0;

  const passed = violations.length === 0;
  return {
    passed,
    violations,
    retry_hint: passed
      ? ''
      : violations.map((v, i) => `${i + 1}. [${v.code}] ${v.message}`).join('\n'),
  };
}
