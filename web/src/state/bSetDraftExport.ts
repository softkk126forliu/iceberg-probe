/**
 * Pure client-side B-set annotation builder & validator (Issue #13 §四阶段2 / §五5.5).
 *
 * Design invariants:
 *  - Strictly mirrors `CoreBAnnotation` in `evals/types.ts` and `validateB()` in
 *    `packages/agent-core/scripts/validate-annotations.mjs`.
 *  - NEVER auto-fills `ground_truth.core_B` from Agent output (Issue #13 §0 Rule 1:
 *    human ground truth must be written by the participant, not copied from the model).
 *  - Auto-selects 4–8 pivotal dialogue turns from longer sessions so users never have to
 *    hand-trim raw JSON or worry about trailing commas / brackets.
 *  - Runs deterministic client-side validation (turn count, paraphrase count, substring
 *    evidence check, format PII check) before exporting 100% valid JSON.
 *  - NEVER includes session tokens, session IDs, or server credentials.
 */

import type { ConvergenceStatus, FlowMode } from '../api/types.js';

export interface ExportableDialogueMessage {
  role: 'assistant' | 'user';
  text: string;
}

export interface BSetDraftDialogueTurn {
  role: 'user' | 'agent';
  text: string;
}

export interface BSetDraftAnnotation {
  id: string;
  source: string;
  mode: FlowMode;
  dialogue: BSetDraftDialogueTurn[];
  ground_truth: {
    core_B: string[];
  };
  core_B_evidence: string[];
  acceptable_paraphrases: string[];
  unacceptable_B: string[];
  convergence_type: ConvergenceStatus;
  should_converge: boolean;
  annotator_note: string;
  split: 'test';
  provenance: {
    kind: 'human_real';
    pipeline_version: string;
    reviewed_by: string;
    reviewed_at: string;
  };
  version: number;
  frozen_at: string;
}

export interface BuildBSetDraftInput {
  mode: FlowMode;
  messages: readonly ExportableDialogueMessage[];
  convergenceStatus: ConvergenceStatus;
  /** Optional deterministic ISO date string (`YYYY-MM-DD`) for tests. */
  dateIso?: string;
}

export interface EditableDialogueTurn extends BSetDraftDialogueTurn {
  index: number;
  selected: boolean;
  evidenceSelected: boolean;
}

export interface BSetGuidedFormInput {
  id: string;
  mode: FlowMode;
  turns: readonly EditableDialogueTurn[];
  coreBLines: string;
  paraphraseLines: string;
  unacceptableLines: string;
  convergenceType: ConvergenceStatus;
  annotatorNote?: string;
  dateIso?: string;
}

export type BSetGuidedValidationResult =
  | { ok: true; item: BSetDraftAnnotation }
  | { ok: false; errors: string[] };

const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const ID_CARD_RE = /(?<!\d)\d{17}[\dXx](?!\d)/;

function formatUtcDate(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function splitNonEmptyLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Convert UI messages into editable dialogue turns and pre-select 4–8 pivotal turns
 * so sessions with >8 messages are automatically trimmed to the schema window without
 * manual JSON editing.
 */
export function buildInitialEditableTurns(
  messages: readonly ExportableDialogueMessage[],
): EditableDialogueTurn[] {
  const normalized: BSetDraftDialogueTurn[] = messages
    .map((m) => ({
      role: (m.role === 'user' ? 'user' : 'agent') as 'user' | 'agent',
      text: m.text.trim(),
    }))
    .filter((t) => t.text.length > 0);

  const selectedIndices = new Set<number>();
  if (normalized.length <= 8) {
    for (let i = 0; i < normalized.length; i += 1) {
      selectedIndices.add(i);
    }
  } else {
    // Skip generic opening greeting if the first message is from agent and we have plenty of turns
    const startOffset = normalized[0]?.role === 'agent' ? 1 : 0;
    const bodyCount = normalized.length - startOffset;
    if (bodyCount <= 8) {
      for (let i = startOffset; i < normalized.length; i += 1) {
        selectedIndices.add(i);
      }
    } else {
      // Pick 8 chronological turns: first 2 (Surface A), middle 2 (pivot), last 4 (Core B)
      const firstPair = [startOffset, startOffset + 1];
      const lastFour = [
        normalized.length - 4,
        normalized.length - 3,
        normalized.length - 2,
        normalized.length - 1,
      ];
      const midStartRaw = Math.floor((startOffset + 2 + (normalized.length - 4)) / 2);
      // Align midStart to user/agent boundary when possible
      const midStart =
        midStartRaw % 2 !== startOffset % 2 && midStartRaw - 1 >= startOffset + 2
          ? midStartRaw - 1
          : midStartRaw;
      const midPair = [midStart, midStart + 1];

      for (const idx of [...firstPair, ...midPair, ...lastFour]) {
        if (idx >= 0 && idx < normalized.length) {
          selectedIndices.add(idx);
        }
      }
      // Fill up to 8 if deduplication reduced count
      for (let i = normalized.length - 1; i >= startOffset && selectedIndices.size < 8; i -= 1) {
        selectedIndices.add(i);
      }
    }
  }

  // Pre-select the last selected user message as a starting core_B_evidence candidate
  let lastSelectedUserIdx = -1;
  for (let i = normalized.length - 1; i >= 0; i -= 1) {
    if (selectedIndices.has(i) && normalized[i]!.role === 'user') {
      lastSelectedUserIdx = i;
      break;
    }
  }

  return normalized.map((t, index) => ({
    index,
    role: t.role,
    text: t.text,
    selected: selectedIndices.has(index),
    evidenceSelected: index === lastSelectedUserIdx,
  }));
}

/**
 * Validate guided-form fields against every rule enforced by `validate-annotations.mjs`
 * and return either a ready-to-save `BSetDraftAnnotation` or human-friendly Chinese errors.
 */
export function buildValidatedBSetItem(input: BSetGuidedFormInput): BSetGuidedValidationResult {
  const errors: string[] = [];
  const dateStr = input.dateIso ?? formatUtcDate();

  const id = input.id.trim();
  if (!/^B-\d{3}$/.test(id)) {
    errors.push('条目编号格式须为 B- 加 3 位数字（例如 B-001、B-002）。');
  }

  const selectedTurns = input.turns
    .filter((t) => t.selected)
    .map((t) => ({ role: t.role, text: t.text.trim(), evidenceSelected: t.evidenceSelected }));

  if (selectedTurns.some((t) => t.text.length === 0)) {
    errors.push('已勾选的对话中存在空白内容，请补全或取消勾选该条。');
  }
  if (selectedTurns.length < 4 || selectedTurns.length > 8) {
    errors.push(`已选对话须在 4–8 条之间（当前已选 ${selectedTurns.length} 条）。`);
  }

  const coreB = splitNonEmptyLines(input.coreBLines);
  if (coreB.length < 1 || coreB.length > 2) {
    errors.push(`核心诉求（core_B）须填写 1–2 条（当前 ${coreB.length} 条，每行一条）。`);
  }

  const evidence = selectedTurns
    .filter((t) => t.evidenceSelected && t.text.length > 0)
    .map((t) => t.text);
  if (evidence.length === 0) {
    errors.push('请在对话列表中勾选至少 1 条最能证明核心诉求的原话（作为 core_B_evidence）。');
  }

  const paraphrases = splitNonEmptyLines(input.paraphraseLines);
  if (paraphrases.length < 2 || paraphrases.length > 3) {
    errors.push(`等价说法（acceptable_paraphrases）须填写 2–3 条（当前 ${paraphrases.length} 条，每行一条）。`);
  }

  const unacceptable = splitNonEmptyLines(input.unacceptableLines);
  if (unacceptable.length < 1) {
    errors.push('不算命中的泛泛说法（unacceptable_B）至少填写 1 条。');
  }

  const dialogue: BSetDraftDialogueTurn[] = selectedTurns.map(({ role, text }) => ({ role, text }));
  const annotatorNote =
    input.annotatorNote?.trim() ||
    `自用真实梳理记录（${dateStr}），当事人已完成人工脱敏与核心诉求核对，共保留 ${dialogue.length} 条关键对话。`;

  const allText = [
    ...dialogue.map((d) => d.text),
    ...coreB,
    ...paraphrases,
    ...unacceptable,
    annotatorNote,
  ].join('\n');

  if (PHONE_RE.test(allText)) {
    errors.push('检测到疑似手机号，请在上方对话或输入框中替换为脱敏词后再导出。');
  }
  if (EMAIL_RE.test(allText)) {
    errors.push('检测到疑似邮箱地址，请先脱敏替换后再导出。');
  }
  if (ID_CARD_RE.test(allText)) {
    errors.push('检测到疑似身份证号，请先脱敏替换后再导出。');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    item: {
      id,
      source: `web_solo_real:${dateStr}（已去标识化）`,
      mode: input.mode,
      dialogue,
      ground_truth: {
        core_B: coreB,
      },
      core_B_evidence: evidence,
      acceptable_paraphrases: paraphrases,
      unacceptable_B: unacceptable,
      convergence_type: input.convergenceType,
      should_converge: input.convergenceType !== 'unconverged_budget_exhausted',
      annotator_note: annotatorNote,
      split: 'test',
      provenance: {
        kind: 'human_real',
        pipeline_version: 'web-solo-export-0.2.0',
        reviewed_by: 'owner',
        reviewed_at: dateStr,
      },
      version: 1,
      frozen_at: dateStr,
    },
  };
}

export function buildBSetDraftAnnotation(input: BuildBSetDraftInput): BSetDraftAnnotation {
  const dateStr = input.dateIso ?? formatUtcDate();
  const dialogue: BSetDraftDialogueTurn[] = input.messages
    .map((m) => ({
      role: (m.role === 'user' ? 'user' : 'agent') as 'user' | 'agent',
      text: m.text.trim(),
    }))
    .filter((t) => t.text.length > 0);

  const turnCountWarning =
    dialogue.length < 4 || dialogue.length > 8
      ? `【注意：当前 dialogue 共 ${dialogue.length} 条，validate-annotations 要求 4–8 轮，请按需裁剪或合并后再入库】`
      : '';

  return {
    id: 'B-001',
    source: `web_solo_real:${dateStr}（请人工去标识化：替换真实姓名/公司/项目名后再入库）`,
    mode: input.mode,
    dialogue,
    ground_truth: {
      core_B: [
        'TODO: 请用你自己的话写出本次真实核心诉求（1–2 条，切勿直接照抄 Agent 的推测）',
      ],
    },
    core_B_evidence: [
      'TODO: 从上方 dialogue 原话中复制 1–2 段支撑上述核心诉求的逐字子串',
    ],
    acceptable_paraphrases: [
      'TODO: 写出语义等价表述 1（用于评审语义命中）',
      'TODO: 写出语义等价表述 2（acceptable_paraphrases 需 2–3 条）',
    ],
    unacceptable_B: [
      'TODO: 写出过度泛化或跑偏、明确不算命中的表述（如：希望被尊重 / 想把事情做好）',
    ],
    convergence_type: input.convergenceStatus,
    should_converge: input.convergenceStatus !== 'unconverged_budget_exhausted',
    annotator_note: `${turnCountWarning}TODO: 补充判断理由；入库 evals/annotations/b-core-b.json 前请：（1）改为递增 ID；（2）手写 ground_truth / evidence / paraphrases / unacceptable_B 并删除所有 TODO；（3）人工核查去除真实姓名、公司名及联系方式。`,
    split: 'test',
    provenance: {
      kind: 'human_real',
      pipeline_version: 'web-solo-export-0.1.0',
      reviewed_by: 'owner',
      reviewed_at: dateStr,
    },
    version: 1,
    frozen_at: dateStr,
  };
}

export function serializeBSetDraftJson(input: BuildBSetDraftInput): string {
  return `${JSON.stringify(buildBSetDraftAnnotation(input), null, 2)}\n`;
}

export function serializeBSetArrayJson(item: BSetDraftAnnotation): string {
  return `${JSON.stringify([item], null, 2)}\n`;
}

export function serializeBSetItemJson(item: BSetDraftAnnotation): string {
  return `${JSON.stringify(item, null, 2)}\n`;
}

export function buildBSetDraftFilename(dateIso?: string, id?: string): string {
  const dateStr = dateIso ?? formatUtcDate();
  if (id && /^B-\d{3}$/.test(id.trim())) {
    return `b-core-b-${id.trim()}-${dateStr}.json`;
  }
  return `iceberg-b-draft-${dateStr}.json`;
}
