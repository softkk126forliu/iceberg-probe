/**
 * Layer 6: Pre-Session Brief Compiler & Redaction Pipeline (R5, R6, R8, R10, R18).
 *
 * Produces two distinct deliverables:
 *  1. SelfInsightCard (《自我通透卡》, private to respondent)
 *  2. PreSessionBrief (《会前 23 小时意图冰山简报》, shareable with initiator / third party)
 *
 * Hard safety & privacy invariants:
 *  - R5: Unconverged sessions (budget exhausted or no confirmed core_B) explicitly carry
 *    `low_confidence_warning = true` and "未触底收敛" notice — never fabricates certainty.
 *  - R6: Final brief markdown MUST pass checkBriefGuardrails(); offending phrases are
 *    deterministically sanitized and re-verified.
 *  - R8: PII (phone, email, ID, company, titled person names) is redacted before emission;
 *    raw venting user quotes are excluded from third-party brief.
 *  - R10: Defense/personality labels (`defense_shell`) are hidden by default and only appear
 *    as neutral communication tips if explicitly share_approved by the respondent.
 */

import { checkBriefGuardrails, redactPII, RedactPIIOptions } from './guardrails.js';
import {
  CompiledDeliverables,
  ConvergenceStatus,
  DeliverablePreSessionBrief,
  IcebergNode,
  NON_MEDICAL_DISCLAIMER,
  PIIRedaction,
  PreSessionBrief,
  PreSessionBriefBase,
  SelfInsightCard,
  SessionState,
} from './types.js';

export interface CompileBriefOptions extends RedactPIIOptions {
  now_iso?: string;
}

function toNeutralCommunicationTip(node: IcebergNode): string {
  // Strip quasi-clinical terms if any exist and wrap into neutral communication preference phrasing (R10/R18).
  const sanitized = node.label
    .replace(/指责(?:姿态|型人格?)/g, '沟通情绪较紧绷')
    .replace(/讨好型(?:人格)?/g, '容易先照顾对方期待')
    .replace(/超理智(?:防御|姿态|型)/g, '偏好先从事实与逻辑切入')
    .replace(/打岔(?:型|姿态)/g, '遇到压力时容易转移话题')
    .replace(/心理防御/g, '自我保护反应')
    .trim();
  return `沟通节奏提示（经本人核准）：在触及「${sanitized}」相关议题时，建议先对齐事实与边界，放慢节奏。`;
}

function sanitizeBriefText(text: string): string {
  return text
    .replace(/你应该|你必须|你最好|我建议你直接|正确的做法是|你其实只要/g, '建议结合实际情况共同探讨')
    .replace(/这说明你(?:很)?自卑|你(?:太|过于)敏感|你在逃避/g, '存在待澄清的顾虑')
    .replace(/讨好型(?:人格)?|指责(?:姿态|型人格?)|超理智(?:防御|姿态|型)|打岔(?:型|姿态)|defense_stance/gi, '沟通方式偏好')
    .replace(/(?:焦虑症|抑郁症|人格障碍|边缘型人格|自恋型人格)/g, '情绪压力')
    .replace(/(?:建议直接解雇|必须立刻离职|应当无条件服从|明显不胜任)/g, '需在正式会谈中进一步核实');
}

function buildSelfInsightCard(
  state: SessionState,
  convergenceStatus: ConvergenceStatus,
): SelfInsightCard {
  const active = state.graph.nodes.filter((n) => n.status !== 'rejected');

  return {
    surface_A: active.filter((n) => n.type === 'surface_A').map((n) => n.label),
    protective_shell: active.filter((n) => n.type === 'defense_shell').map((n) => n.label),
    assumptions: active.filter((n) => n.type === 'assumption').map((n) => n.label),
    core_B: active
      .filter((n) => n.type === 'core_B')
      .map((n) => ({
        label: n.label,
        confidence: n.confidence,
        status: n.status,
      })),
    convergence_status: convergenceStatus,
    disclaimer: NON_MEDICAL_DISCLAIMER,
  };
}

function renderBriefMarkdown(
  brief: Omit<PreSessionBriefBase, 'guardrail_passed' | 'guardrail_violations'>,
): string {
  const lines: string[] = [
    `# 会前 23 小时意图冰山简报`,
    '',
    `- **会谈主题**：${brief.topic}`,
    `- **生成时间**：${brief.generated_at}`,
    `- **收敛状态**：${
      brief.convergence_status === 'converged'
        ? '已触底收敛（经受访者确认）'
        : brief.convergence_status === 'escape_requested'
          ? '受访者主动提前收口'
          : '未触底收敛（已达轮次预算，以下为阶段性低置信度整理）'
    }`,
  ];

  if (brief.low_confidence_warning) {
    lines.push(
      '',
      '> ⚠️ **未触底收敛提示**：当前尚未形成经受访者稳定确认的底层核心诉求，以下内容仅为阶段性低置信度线索，请勿将其视为确定性结论，建议在正式会谈中先核对再推进。',
    );
  }

  lines.push('', '## 1. 核心诉求（B）');
  if (brief.core_demands.length === 0) {
    lines.push('- （暂未锁定经核准的核心诉求，建议会谈开场围绕背景与期待先做对齐）');
  } else {
    for (const d of brief.core_demands) {
      lines.push(`- ${d.label}（自评确信度：${d.confidence}%｜状态：${d.status}）`);
    }
  }

  lines.push('', '## 2. 已厘清的背景前提与隐含假设');
  if (brief.background_assumptions.length === 0) {
    lines.push('- （暂无已核准的背景假设条目）');
  } else {
    for (const a of brief.background_assumptions) {
      lines.push(`- ${a}`);
    }
  }

  lines.push('', '## 3. 待正式会谈探讨的未解张力点');
  if (brief.unresolved_tensions.length === 0) {
    lines.push('- （暂无明显未解张力）');
  } else {
    for (const t of brief.unresolved_tensions) {
      lines.push(`- ${t}`);
    }
  }

  if (brief.communication_notes.length > 0) {
    lines.push('', '## 4. 沟通协作提示（经受访者逐条核准）');
    for (const note of brief.communication_notes) {
      lines.push(`- ${note}`);
    }
  }

  lines.push('', `---`, `_${brief.disclaimer}_`);
  return lines.join('\n');
}

/**
 * Compile both deliverables deterministically, applying PII redaction and Layer 6 guardrails.
 */
export function compileDeliverables(
  state: SessionState,
  convergenceStatus: ConvergenceStatus,
  options: CompileBriefOptions = {},
): CompiledDeliverables {
  const nowIso = options.now_iso ?? new Date().toISOString();
  const selfCard = buildSelfInsightCard(state, convergenceStatus);

  const active = state.graph.nodes.filter((n) => n.status !== 'rejected');
  const allRedactions: PIIRedaction[] = [];
  const isDelegated = state.flow_mode === 'delegated';

  const redactAndSanitize = (raw: string): string => {
    // Mode split: solo mode preserves personal names/companies; PII boundary applies in delegated mode only.
    if (!isDelegated) {
      return sanitizeBriefText(raw);
    }
    const r = redactPII(raw, options);
    allRedactions.push(...r.redactions);
    return sanitizeBriefText(r.redacted_text);
  };

  const hasApprovedCoreInSolo =
    !isDelegated &&
    active.some((n) => n.type === 'core_B' && n.share_approved === true);
  const allowSoloUnconvergedDraftFallback =
    !isDelegated &&
    convergenceStatus === 'unconverged_budget_exhausted' &&
    !hasApprovedCoreInSolo;

  // Honor explicit share_approved in both modes; only include untouched drafts in narrow solo unconverged fallback.
  const isShareable = (node: IcebergNode): boolean => {
    if (node.type === 'defense_shell') {
      // R10: Defense/personality labels are hidden by default in BOTH modes unless explicitly approved.
      return node.share_approved === true;
    }
    if (node.share_approved === true) {
      return true;
    }
    if (
      allowSoloUnconvergedDraftFallback &&
      node.status === 'draft' &&
      node.source !== 'user_edit'
    ) {
      return true;
    }
    return false;
  };

  const approvedCoreNodes = active.filter((n) => n.type === 'core_B' && isShareable(n));
  const hasConfirmedCoreB = approvedCoreNodes.some(
    (n) => n.status === 'confirmed' || n.status === 'edited',
  );

  const lowConfidenceWarning =
    convergenceStatus === 'unconverged_budget_exhausted' || !hasConfirmedCoreB;

  const coreDemands = approvedCoreNodes.slice(0, 2).map((n) => ({
    id: n.id,
    label: redactAndSanitize(n.label),
    confidence: lowConfidenceWarning ? Math.min(n.confidence, 55) : n.confidence,
    status: n.status,
  }));

  const backgroundAssumptions = active
    .filter((n) => n.type === 'assumption' && isShareable(n))
    .map((n) => redactAndSanitize(n.label));

  const unresolvedTensions = active
    .filter((n) => n.type === 'tension' && isShareable(n))
    .map((n) => redactAndSanitize(n.label));

  // R10: Only emit neutral communication tips if user explicitly approved a defense_shell node.
  const communicationNotes = active
    .filter((n) => n.type === 'defense_shell' && n.share_approved === true)
    .map((n) => redactAndSanitize(toNeutralCommunicationTip(n)));

  const redactedTopic = redactAndSanitize(state.topic);

  const briefCore: Omit<PreSessionBriefBase, 'guardrail_passed' | 'guardrail_violations'> = {
    session_id: state.session_id,
    topic: redactedTopic,
    generated_at: nowIso,
    convergence_status: convergenceStatus,
    low_confidence_warning: lowConfidenceWarning,
    core_demands: coreDemands,
    background_assumptions: backgroundAssumptions,
    unresolved_tensions: unresolvedTensions,
    communication_notes: communicationNotes,
    pii_redactions: allRedactions,
    disclaimer: NON_MEDICAL_DISCLAIMER,
  };

  let markdown = renderBriefMarkdown(briefCore);

  // R6: Mandatory brief guardrail check (sanitize + re-check; fail closed to safe deterministic brief)
  let guardrail = checkBriefGuardrails(markdown);
  if (!guardrail.passed) {
    const sanitized = sanitizeBriefText(markdown);
    if (isDelegated) {
      const secondPass = redactPII(sanitized, options);
      allRedactions.push(...secondPass.redactions);
      markdown = secondPass.redacted_text;
    } else {
      markdown = sanitized;
    }
    guardrail = checkBriefGuardrails(markdown);
  }

  // Known-list is redaction input, never proof of complete PII coverage:
  // every delegated brief must pass the respondent's needs_pii_review gate.
  const finalPiiReviewRequired = isDelegated;

  let preSessionBrief: PreSessionBrief;
  if (!guardrail.passed) {
    const safeTopic =
      !finalPiiReviewRequired && checkBriefGuardrails(briefCore.topic).passed
        ? briefCore.topic
        : '会前沟通准备';
    const safeCore = {
      ...briefCore,
      topic: safeTopic,
      low_confidence_warning: true,
      core_demands: [],
      background_assumptions: [],
      unresolved_tensions: [],
      communication_notes: [],
    };
    const safeMarkdown = [
      '# 会前 23 小时意图冰山简报（安全降级模板）',
      '',
      `- **会谈主题**：${safeCore.topic}`,
      `- **生成时间**：${safeCore.generated_at}`,
      '- **状态说明**：原草稿未通过安全/隐私护栏二次校验，已按 fail-closed 策略暂扣原文内容，请受访者回到节点抽屉核对改写后再重新生成或分享。',
      '',
      '---',
      `_${safeCore.disclaimer}_`,
    ].join('\n');
    const safeCheck = checkBriefGuardrails(safeMarkdown);
    if (finalPiiReviewRequired) {
      preSessionBrief = {
        ...safeCore,
        delivery_status: 'needs_pii_review',
        pii_review_required: true,
        guardrail_passed: safeCheck.passed,
        guardrail_violations: guardrail.violations,
        review_preview_markdown: safeMarkdown,
      };
    } else {
      preSessionBrief = {
        ...safeCore,
        delivery_status: 'deliverable',
        pii_review_required: false,
        guardrail_passed: safeCheck.passed,
        guardrail_violations: guardrail.violations,
        markdown: safeMarkdown,
      };
    }
  } else if (finalPiiReviewRequired) {
    preSessionBrief = {
      ...briefCore,
      delivery_status: 'needs_pii_review',
      pii_review_required: true,
      guardrail_passed: true,
      guardrail_violations: [],
      review_preview_markdown: markdown,
    };
  } else {
    preSessionBrief = {
      ...briefCore,
      delivery_status: 'deliverable',
      pii_review_required: false,
      guardrail_passed: true,
      guardrail_violations: [],
      markdown,
    };
  }

  return {
    self_insight_card: selfCard,
    pre_session_brief: preSessionBrief,
  };
}

/**
 * Explicit respondent approval gate that converts a `needs_pii_review` brief into
 * a `deliverable` brief after re-verifying brief guardrails.
 */
export function approveBriefAfterPIIReview(
  brief: PreSessionBrief,
): DeliverablePreSessionBrief {
  if (brief.delivery_status === 'deliverable') {
    return brief;
  }
  const check = checkBriefGuardrails(brief.review_preview_markdown);
  const { review_preview_markdown, delivery_status: _s, pii_review_required: _p, ...base } = brief;
  if (!check.passed) {
    const safeMarkdown = [
      '# 会前 23 小时意图冰山简报（安全降级模板）',
      '',
      '- **会谈主题**：会前沟通准备',
      `- **生成时间**：${base.generated_at}`,
      '- **状态说明**：核准前护栏复检未通过，已按 fail-closed 策略暂扣原文内容。',
      '',
      '---',
      `_${base.disclaimer}_`,
    ].join('\n');
    return {
      ...base,
      topic: '会前沟通准备',
      low_confidence_warning: true,
      core_demands: [],
      background_assumptions: [],
      unresolved_tensions: [],
      communication_notes: [],
      delivery_status: 'deliverable',
      pii_review_required: false,
      guardrail_passed: checkBriefGuardrails(safeMarkdown).passed,
      guardrail_violations: check.violations,
      markdown: safeMarkdown,
    };
  }
  return {
    ...base,
    delivery_status: 'deliverable',
    pii_review_required: false,
    guardrail_passed: true,
    guardrail_violations: [],
    markdown: review_preview_markdown,
  };
}
