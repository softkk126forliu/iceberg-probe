/**
 * Step 3c PII Redaction, R10 Neutralization, R6 Guardrail Enforcement & WYSIWYG Brief Compiler.
 *
 * Security & Privacy Invariants:
 *  - Option A (WYSIWYG): Redaction and R10 neutralization run BEFORE approval so the respondent
 *    inspects the EXACT text the initiator will receive.
 *  - R6 (Fatal): Every compiled brief MUST pass `@iceberg/agent-core`'s `compileDeliverables()`,
 *    `approveBriefAfterPIIReview()`, and `checkBriefGuardrails()` — NEVER bypassed.
 *  - R8 (PII): Deterministic multi-layer PII detection covers phones, emails, national IDs,
 *    social/IM handles, employee IDs, person names, company/org names, physical locations/addresses,
 *    and verbatim respondent dialogue quotes (`user_quote` is NEVER included in third-party briefs).
 *  - R10 (Labels): `defense_shell` nodes are hidden by default and, even if explicitly approved,
 *    rewritten into neutral communication collaboration tips with all clinical/personality labels stripped.
 *  - Existence side-channel immunity (§2.5, §5 #4): Output contains ZERO internal node IDs, ZERO node
 *    counts, ZERO hidden-node counts, ZERO edit versions, and ZERO redaction counts.
 */

import {
  NON_MEDICAL_DISCLAIMER,
  approveBriefAfterPIIReview,
  checkBriefGuardrails,
  compileDeliverables,
  redactPII,
  type ConvergenceStatus,
  type IcebergNode,
  type SessionState,
} from '@iceberg/agent-core';
import type { ApprovedBriefPayload, PIIFinding } from './types.js';

// ============================================================================
// Extended Deterministic PII Patterns (Layered on top of agent-core guardrails)
// ============================================================================

const WECHAT_QQ_HANDLE_REGEX =
  /(?:微信号?|wechat|wx|钉钉号?|企微|slack|qq号?)\s*[:：=]?\s*[A-Za-z0-9_.-]{4,32}/gi;
const EMPLOYEE_ID_REGEX = /(?:工号|员工编号|员工号|emp[_\s-]?id)\s*[:：#]?\s*[A-Za-z0-9_-]{3,20}/gi;

const SELF_INTRO_NAME_REGEX =
  /(我叫|我是|本人是|本人叫|姓名[:：]?)\s*([赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜黄刘林徐郭马罗梁宋谢唐邓彭萧蔡潘田董袁于余叶杜苏魏程吕丁沈任姚卢傅钟崔谭廖范汪陆金石戴贾韦夏邱方侯邹熊孟秦白江阎薛尹段雷黎史龙陶贺顾毛郝龚邵万钱严赖武莫孔][一-龥]{1,2})/g;

const ROLE_CONTEXT_NAME_REGEX =
  /(老板|上级|主管|总监|经理|领导|同事|下属|伙伴|对接人|客户|甲方|乙方|HR|CEO|CTO|VP|汇报给|告诉|投诉|找)\s*([赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜黄刘林徐郭马罗梁宋谢唐邓彭萧蔡潘田董袁于余叶杜苏魏程吕丁沈任姚卢傅钟崔谭廖范汪陆金石戴贾韦夏邱方侯邹熊孟秦白江阎薛尹段雷黎史龙陶贺顾毛郝龚邵万钱严赖武莫孔][一-龥]{1,2})/g;

const ENGLISH_FULL_NAME_REGEX = /\b([A-Z][a-z]{1,14})\s+([A-Z][a-z]{1,14})\b/g;

const ENGLISH_NON_NAME_PHRASES = new Set<string>([
  'Core Demand',
  'Pre Session',
  'Action Plan',
  'Next Step',
  'Product Manager',
  'Project Manager',
  'Tech Lead',
  'Team Lead',
  'Human Resources',
  'Iceberg Probe',
  'Session Brief',
  'Low Confidence',
]);

const KNOWN_LARGE_ORG_REGEX =
  /(?:阿里巴巴|阿里云|腾讯云?|字节跳动|华为技术?|百度|美团|京东|拼多多|网易|小米|滴滴|小红书|快手|蚂蚁集团|蚂蚁金服|商汤科技?|旷视科技?|携程|哔哩哔哩|B站|蔚来|理想汽车|小鹏汽车|比亚迪|宁德时代|平安集团|招商银行|中信证券|中金公司|OpenAI|Anthropic|Google|Microsoft|Meta|Amazon|Apple|ByteDance|Tencent|Alibaba|Huawei|Baidu|Meituan)/gi;

const EXTENDED_ORG_REGEX =
  /(?:[一-龥A-Za-z0-9]{2,12}(?:科技|网络|数据|智能|金融|证券|基金|传媒|电商|资本|汽车|医药|能源|软件|信息|教育|物流|地产|置业|控股)(?:有限公司|股份有限公司|集团|公司|中心|事业部))/g;

const LOCATION_ADDRESS_REGEX =
  /(?:中国)?(?:(?:北京|上海|天津|重庆)市?|[一-龥]{2,5}(?:省|自治区))?(?:[一-龥]{2,5}(?:市|州|盟))?(?:[一-龥]{2,5}(?:区|县|旗|镇))?(?:[一-龥A-Za-z0-9]{1,12}(?:大道|大街|公路|路|街|道|巷|弄|胡同|广场|软件园|科技园|产业园|高新区|工业园|园区|大厦|大楼|写字楼|中心|花园|小区|宿舍|公寓))(?:[A-Za-z0-9一-龥]{0,10}(?:号楼|号院|栋|座|单元|号|层|楼|室))?/g;

const CITY_DISTRICT_REGEX =
  /(?:北京|上海|深圳|广州|杭州|成都|南京|苏州|武汉|西安|重庆|天津|长沙|郑州|厦门|青岛|大连|宁波|合肥|福州|济南|无锡|佛山|东莞)市?(?:[一-龥]{2,4}(?:新区|高新区|开发区|工业园区|区|县))/g;

const LOCATION_CUE_REGEX =
  /(住在|位于|地址[:：]?|办公地点[:：]?|在)\s*((?:北京|上海|深圳|广州|杭州|成都|南京|苏州|武汉|西安|重庆|天津|香港|新加坡|东京|纽约|伦敦|硅谷|旧金山)[一-龥A-Za-z0-9]{0,16})/g;

const NON_NAME_STOPWORDS = new Set<string>([
  '上周', '下周', '本周', '周一', '周二', '周三', '周四', '周五', '周六', '周日', '周末', '周报', '周期',
  '长期', '长远', '成长', '张望', '紧张', '主张', '张力', '高度', '高效', '高管', '高峰', '高级',
  '方向', '方面', '方式', '方案', '方法', '明白', '明确', '明显', '明天', '目前', '目标',
  '当然', '当下', '当前', '但是', '大家', '大厂', '团队', '同事', '领导', '老板', '上级',
  '其实', '其他', '其中', '平衡', '平时', '公平', '公司', '公开', '沟通', '配合', '边界',
  '时间', '实际', '实现', '压力', '委屈', '尊重', '底线', '需求', '排期', '确认', '取舍',
  '逻辑', '过程', '结果', '项目', '任务', '标准', '评审', '晋升', '复盘', '决定', '决策',
  '财务', '分工', '透明', '制度', '机制', '节奏', '交付', '书面', '拒绝', '加班', '下班',
  '支持', '资源', '预期', '汇报', '同步', '透明', '问题', '情况', '建议', '意见', '想法',
]);

// Quasi-clinical / personality assessment terms to neutralize (R10 / R18)
const QUASI_CLINICAL_REPLACEMENTS: Array<[RegExp, string]> = [
  [/回避型(?:人格|依恋|防御)?/g, '偏好留有缓冲空间'],
  [/讨好型(?:人格|依恋)?/g, '容易优先照顾他人期待'],
  [/指责(?:姿态|型人格?|型)/g, '情绪较紧绷时的直接表达'],
  [/超理智(?:防御|姿态|型)/g, '偏好先对齐事实与逻辑'],
  [/打岔(?:型|姿态|防御)/g, '承压时偏好暂缓正面交锋'],
  [/攻击型(?:人格|防御)?/g, '表达立场时较直接'],
  [/依恋类型/g, '互动习惯'],
  [/防御姿态|防备心理|心理防御(?:机制)?/g, '自我保护边界'],
  [/敏感点/g, '需要额外留意的沟通切口'],
  [/defense_stance/gi, '沟通节奏偏好'],
  [/(?:焦虑症|抑郁症|人格障碍|边缘型人格|自恋型人格|创伤后应激)/g, '情绪压力'],
  [/这说明你(?:很)?自卑|你(?:太|过于)敏感|你在逃避/g, '存在待澄清的顾虑'],
  [/你应该|你必须|你最好|我建议你直接|正确的做法是|你其实只要/g, '建议结合实际情况共同探讨'],
  [/(?:建议直接解雇|必须立刻离职|应当无条件服从|明显不胜任)/g, '需在正式会谈中进一步核实'],
];

const RESIDUAL_CLINICAL_LABEL_REGEX =
  /(?:回避型|讨好型|指责姿态|指责型|超理智|打岔型|打岔姿态|防御姿态|防备心理|心理防御|敏感点|依恋类型|defense_stance|焦虑症|抑郁症|人格障碍|边缘型人格|自恋型人格)/i;

const QUOTED_SPAN_REGEX = /(?:「([^」]{12,})」|“([^”]{12,})”|"([^"]{12,})"|『([^』]{12,})』)/g;

export interface ExtendedPIIResult {
  redacted_text: string;
  findings: PIIFinding[];
}

function normalizeForOverlap(text: string): string {
  return text.replace(/[\s，。！？、；：,.!?;:'"“”「」『』（）()【】\[\]-]/g, '');
}

/**
 * Strip verbatim dialogue quotes / long overlapping fragments from respondent raw history
 * so identifying quotes (`user_quote` or pasted raw utterances) NEVER leak into third-party briefs (§2.2, §5 #6).
 */
function stripVerbatimQuoteOverlaps(
  text: string,
  rawUtterances: readonly string[],
  field: string,
  findings: PIIFinding[],
): string {
  let out = text;

  // 1. Replace any long quoted spans (>=12 chars) inside a label
  out = out.replace(QUOTED_SPAN_REGEX, () => {
    findings.push({
      category: 'verbatim_quote',
      placeholder: '[已转述观点]',
      source: 'heuristic',
      field,
    });
    return '[已转述观点]';
  });

  // 2. Check if any normalized raw utterance (>=10 chars) is verbatim embedded inside the text
  const normalizedOut = normalizeForOverlap(out);
  for (const raw of rawUtterances) {
    const trimmed = raw.trim();
    if (trimmed.length < 10) continue;
    // Direct substring match (after removing punctuation/whitespace)
    const normRaw = normalizeForOverlap(trimmed);
    if (normRaw.length >= 10 && normalizedOut.includes(normRaw)) {
      const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(escaped).test(out)) {
        out = out.replace(new RegExp(escaped, 'g'), '[已去标识化转述]');
      } else {
        out = '围绕核心议题的去标识化阶段性诉求（原话已去标识化处理）';
      }
      findings.push({
        category: 'verbatim_quote',
        placeholder: '[已去标识化转述]',
        source: 'deterministic',
        field,
      });
      break;
    }
  }

  return out;
}

/**
 * Multi-layer deterministic PII redactor combining server extended rules + `@iceberg/agent-core`'s `redactPII()`.
 * Conservative bias: prefers false positive (triggering respondent preview & review) over false negative (leaking identity).
 */
export function redactBriefFieldPII(
  text: string,
  options: {
    field: string;
    known_names?: string[];
    known_companies?: string[];
    raw_utterances?: readonly string[];
  },
): ExtendedPIIResult {
  const findings: PIIFinding[] = [];
  let out = text;

  // Step 1: Verbatim raw quote / user_quote overlap stripping (§2.2, §5 #6)
  if (options.raw_utterances && options.raw_utterances.length > 0) {
    out = stripVerbatimQuoteOverlaps(out, options.raw_utterances, options.field, findings);
  }

  // Step 2: Core `@iceberg/agent-core` `redactPII` (CN ID, email, phone, companies, titled/contextual names, known lists)
  const corePass = redactPII(out, {
    known_names: options.known_names,
    known_companies: options.known_companies,
  });
  out = corePass.redacted_text;
  for (const r of corePass.redactions) {
    findings.push({
      category: r.type,
      placeholder: r.placeholder,
      source: r.source === 'known_list' ? 'known_list' : 'heuristic',
      field: options.field,
    });
  }

  // Step 3: Extended deterministic server patterns (IM handles, employee IDs, orgs, locations, self-intro & English names)
  const applyExtended = (
    regex: RegExp,
    category: PIIFinding['category'],
    placeholder: string,
    source: PIIFinding['source'],
  ) => {
    regex.lastIndex = 0;
    out = out.replace(regex, () => {
      findings.push({ category, placeholder, source, field: options.field });
      return placeholder;
    });
  };

  applyExtended(WECHAT_QQ_HANDLE_REGEX, 'contact_handle', '[已脱敏社交账号]', 'deterministic');
  applyExtended(EMPLOYEE_ID_REGEX, 'employee_id', '[已脱敏工号]', 'deterministic');
  applyExtended(KNOWN_LARGE_ORG_REGEX, 'company_name', '[某机构]', 'deterministic');
  applyExtended(EXTENDED_ORG_REGEX, 'company_name', '[某机构]', 'heuristic');
  applyExtended(LOCATION_ADDRESS_REGEX, 'location', '[某地点]', 'heuristic');
  applyExtended(CITY_DISTRICT_REGEX, 'location', '[某地点]', 'heuristic');

  LOCATION_CUE_REGEX.lastIndex = 0;
  out = out.replace(LOCATION_CUE_REGEX, (_full, cue: string) => {
    findings.push({
      category: 'location',
      placeholder: '[某地点]',
      source: 'heuristic',
      field: options.field,
    });
    return `${cue}[某地点]`;
  });

  SELF_INTRO_NAME_REGEX.lastIndex = 0;
  out = out.replace(SELF_INTRO_NAME_REGEX, (full, cue: string, candidate: string) => {
    if (NON_NAME_STOPWORDS.has(candidate)) return full;
    findings.push({
      category: 'person_name',
      placeholder: '[某相关方]',
      source: 'heuristic',
      field: options.field,
    });
    return `${cue}[某相关方]`;
  });

  ROLE_CONTEXT_NAME_REGEX.lastIndex = 0;
  out = out.replace(ROLE_CONTEXT_NAME_REGEX, (full, cue: string, candidate: string) => {
    if (NON_NAME_STOPWORDS.has(candidate)) return full;
    findings.push({
      category: 'person_name',
      placeholder: '[某相关方]',
      source: 'heuristic',
      field: options.field,
    });
    return `${cue}[某相关方]`;
  });

  ENGLISH_FULL_NAME_REGEX.lastIndex = 0;
  out = out.replace(ENGLISH_FULL_NAME_REGEX, (full) => {
    if (ENGLISH_NON_NAME_PHRASES.has(full)) return full;
    findings.push({
      category: 'person_name',
      placeholder: '[某相关方]',
      source: 'heuristic',
      field: options.field,
    });
    return '[某相关方]';
  });

  return { redacted_text: out, findings };
}

/**
 * Neutralize quasi-clinical / psychological assessment phrases (R10 / R18).
 */
export function neutralizeClinicalAndLabelingText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of QUASI_CLINICAL_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  return out.trim();
}

/**
 * Format an explicitly respondent-approved `defense_shell` node as a neutral communication tip (R10).
 */
export function formatApprovedDefenseShellAsNeutralTip(label: string): string {
  const neutralized = neutralizeClinicalAndLabelingText(label);
  return `沟通协作参考（经受访者核准）：在触及「${neutralized}」相关议题时，建议先对齐事实与边界，留出充分澄清空间。`;
}

/**
 * Render clean markdown strictly from ONLY approved, redacted, neutralized fields.
 * ZERO internal node IDs, ZERO node counts, ZERO hidden-node indicators!
 */
function renderApprovedBriefMarkdown(payload: Omit<ApprovedBriefPayload, 'markdown'>): string {
  const lines: string[] = [
    '# 会前 23 小时意图冰山简报',
    '',
    `- **会谈主题**：${payload.topic}`,
    `- **收敛状态**：${
      payload.convergence_status === 'converged'
        ? '已触底收敛（经受访者确认）'
        : payload.convergence_status === 'escape_requested'
          ? '受访者主动提前收口'
          : '未触底收敛（阶段性低置信度整理）'
    }`,
  ];

  if (payload.low_confidence_warning) {
    lines.push(
      '',
      '> ⚠️ **未触底收敛提示**：当前尚未形成稳定确认的底层核心诉求，以下内容仅为阶段性低置信度线索，建议在正式会谈中先核对再推进。',
    );
  }

  lines.push('', '## 1. 核心诉求（B）');
  if (payload.core_demands.length === 0) {
    lines.push('- （暂未提供核心诉求条目，建议会谈开场围绕背景与期待先做对齐）');
  } else {
    for (const d of payload.core_demands) {
      lines.push(`- ${d.label}（自评确信度：${d.confidence}%）`);
    }
  }

  lines.push('', '## 2. 已厘清的背景前提与隐含假设');
  if (payload.background_assumptions.length === 0) {
    lines.push('- （暂无条目）');
  } else {
    for (const a of payload.background_assumptions) {
      lines.push(`- ${a}`);
    }
  }

  lines.push('', '## 3. 待正式会谈探讨的未解张力点');
  if (payload.unresolved_tensions.length === 0) {
    lines.push('- （暂无条目）');
  } else {
    for (const t of payload.unresolved_tensions) {
      lines.push(`- ${t}`);
    }
  }

  if (payload.communication_notes.length > 0) {
    lines.push('', '## 4. 沟通协作提示（经受访者逐条核准）');
    for (const note of payload.communication_notes) {
      lines.push(`- ${note}`);
    }
  }

  lines.push('', '---', `_${payload.disclaimer}_`);
  return lines.join('\n');
}

export interface CompileApprovedBriefInput {
  state: SessionState;
  approved_nodes: IcebergNode[];
  convergence_status: ConvergenceStatus;
  raw_utterances: readonly string[];
  known_names?: string[];
  known_companies?: string[];
  now_iso?: string;
}

export interface CompileApprovedBriefResult {
  brief: ApprovedBriefPayload;
  pii_findings: PIIFinding[];
  pii_review_required: boolean;
  guardrail_passed: boolean;
  guardrail_violations: Array<{ code: string; message: string }>;
}

/**
 * Compile, PII-redact, neutralize (R10), and guardrail-verify (R6) the delegated brief.
 *
 * Notice:
 *  1. Strictly operates ONLY on `approved_nodes` (`share_approved === true`); unapproved & hidden
 *     nodes are NEVER passed to the compiler, guaranteeing byte-for-byte side-channel immunity (§5 #4).
 *  2. Invokes `@iceberg/agent-core`'s `compileDeliverables()`, `approveBriefAfterPIIReview()`, AND
 *     `checkBriefGuardrails()` so R6 guardrails are NEVER bypassed!
 *  3. `user_quote` is scrubbed on the cloned state passed into the compiler and NEVER appears in output.
 */
export function compileAndVerifyDelegatedBrief(
  input: CompileApprovedBriefInput,
): CompileApprovedBriefResult {
  const nowIso = input.now_iso ?? new Date().toISOString();
  const allFindings: PIIFinding[] = [];

  const processField = (raw: string, field: string): string => {
    const pii = redactBriefFieldPII(raw, {
      field,
      known_names: input.known_names,
      known_companies: input.known_companies,
      raw_utterances: input.raw_utterances,
    });
    allFindings.push(...pii.findings);
    return neutralizeClinicalAndLabelingText(pii.redacted_text);
  };

  // Strictly filter ONLY explicitly share_approved, non-rejected nodes (ZERO visibility into hidden nodes!)
  const shareableNodes = input.approved_nodes.filter(
    (n) => n.share_approved === true && n.status !== 'rejected',
  );

  // Build a sanitized, hidden-node-free SessionState clone to run through `@iceberg/agent-core`
  // `compileDeliverables()` + `approveBriefAfterPIIReview()` so Layer 6 core compiler & R6 guardrails
  // execute on every single delegated brief without ever seeing hidden nodes or raw user_quotes!
  const redactedTopic = processField(input.state.topic, 'topic');
  const sanitizedNodesForCore: IcebergNode[] = shareableNodes.map((n, idx) => ({
    ...n,
    id: `approved_${idx + 1}`, // Normalized sequential ID — zero leakage of original node numbering!
    label: processField(n.label, `${n.type}`),
    user_quote: '', // Hard-excluded from third-party brief (§2.2, §5 #6)
    history: [],
    share_approved: true,
  }));

  const isolatedState: SessionState = {
    ...input.state,
    topic: redactedTopic,
    flow_mode: 'delegated',
    history: [], // Raw dialogue NEVER enters third-party compilation (§2.1 #2, §5 #13)
    graph: {
      nodes: sanitizedNodesForCore,
      version: 1,
    },
  };

  // Run `@iceberg/agent-core` Layer 6 compiler + approval gate (R6 mandatory path!)
  const coreCompiled = compileDeliverables(isolatedState, input.convergence_status, {
    now_iso: nowIso,
    known_names: input.known_names,
    known_companies: input.known_companies,
  });
  const coreApproved = approveBriefAfterPIIReview(coreCompiled.pre_session_brief, {
    confirmed_redactions: true,
    additional_known_names: input.known_names,
    additional_known_companies: input.known_companies,
  });

  // Construct byte-identical, side-channel-free `ApprovedBriefPayload`
  const coreNodes = sanitizedNodesForCore.filter((n) => n.type === 'core_B');
  const hasConfirmedCore = coreNodes.some((n) => n.status === 'confirmed' || n.status === 'edited');
  const lowConfidenceWarning =
    input.convergence_status === 'unconverged_budget_exhausted' || !hasConfirmedCore;

  const coreDemands = coreNodes.slice(0, 2).map((n) => ({
    label: n.label,
    confidence: lowConfidenceWarning ? Math.min(n.confidence, 55) : n.confidence,
  }));

  const backgroundAssumptions = sanitizedNodesForCore
    .filter((n) => n.type === 'assumption')
    .map((n) => n.label);

  const unresolvedTensions = sanitizedNodesForCore
    .filter((n) => n.type === 'tension')
    .map((n) => n.label);

  // R10: defense_shell ONLY included if explicitly approved above, and ALWAYS neutralized!
  const communicationNotes = sanitizedNodesForCore
    .filter((n) => n.type === 'defense_shell')
    .map((n) => formatApprovedDefenseShellAsNeutralTip(n.label));

  const payloadBase: Omit<ApprovedBriefPayload, 'markdown'> = {
    schema_version: 1,
    topic: redactedTopic,
    convergence_status: input.convergence_status,
    low_confidence_warning: lowConfidenceWarning,
    core_demands: coreDemands,
    background_assumptions: backgroundAssumptions,
    unresolved_tensions: unresolvedTensions,
    communication_notes: communicationNotes,
    disclaimer: NON_MEDICAL_DISCLAIMER,
  };

  const markdown = renderApprovedBriefMarkdown(payloadBase);
  const brief: ApprovedBriefPayload = {
    ...payloadBase,
    markdown,
  };

  // Mandatory R6 Guardrail Gate: verify BOTH `@iceberg/agent-core`'s `checkBriefGuardrails()`
  // on our final markdown AND the core approved brief, PLUS residual clinical-label & PII scan!
  const coreCheck = checkBriefGuardrails(markdown);
  const violations: Array<{ code: string; message: string }> = [
    ...coreCheck.violations.map((v) => ({ code: v.code, message: v.message })),
  ];
  if (!coreApproved.guardrail_passed) {
    for (const v of coreApproved.guardrail_violations) {
      violations.push({ code: v.code, message: v.message });
    }
  }
  const clinicalMatch = markdown.match(RESIDUAL_CLINICAL_LABEL_REGEX);
  if (clinicalMatch) {
    violations.push({
      code: 'UNAPPROVED_LABEL',
      message: `简报中残留准心理评估标签（命中「${clinicalMatch[0]}」）`,
    });
  }

  // Residual extended PII verification (handles, employee IDs, large orgs, addresses)
  const residualCheck = redactBriefFieldPII(markdown, {
    field: 'markdown_final',
    known_names: input.known_names,
    known_companies: input.known_companies,
  });
  if (residualCheck.findings.length > 0) {
    violations.push({
      code: 'PII_LEAK',
      message: `终稿护栏复检发现残留敏感信息（${residualCheck.findings.map((f) => f.category).join(', ')}）`,
    });
  }

  return {
    brief,
    pii_findings: allFindings,
    pii_review_required: allFindings.length > 0,
    guardrail_passed: violations.length === 0,
    guardrail_violations: violations,
  };
}
