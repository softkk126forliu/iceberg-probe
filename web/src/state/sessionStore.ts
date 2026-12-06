/**
 * Memory-only respondent state helpers & local staged node edits (R16 + §7.2).
 *
 * Contract boundaries:
 *  - Server `POST /turns` accepts only `{ text }`; mid-dialogue node edits are staged strictly in
 *    browser memory and submitted via `node_decisions` during approval.
 *  - Server `node_decisions[]` allowlist is `{ node_key, share_approved, edited_label? }`.
 *    Local confidence slider adjustments are kept in memory for drawer review (documented in
 *    `open_questions` because the server DTO does not currently accept `confidence`).
 *  - Default opt-out (§5.3): EVERY node starts with `share_approved: false` (including
 *    `defense_shell` per R10) unless explicitly checked by the respondent.
 */

import {
  MAX_KNOWN_ITEM_CHARS,
  MAX_KNOWN_LIST_ITEMS,
  type IcebergNodeType,
  type NodeApprovalDecisionInput,
  type NodeSource,
  type NodeStatus,
  type RespondentApprovalNodeView,
} from '../api/types.js';

export interface StagedNodeEdit {
  editedLabel?: string;
  deleted?: boolean;
  stagedConfidence?: number;
}

export interface EffectiveNodeView {
  node_key: string;
  node_type: IcebergNodeType;
  server_label: string;
  label: string;
  server_confidence: number;
  confidence: number;
  status: NodeStatus;
  source: NodeSource;
  version: number;
  r10_notice: string | null;
  is_deleted: boolean;
  has_local_label_edit: boolean;
  has_local_confidence_edit: boolean;
}

export const NODE_TYPE_LABELS: Record<IcebergNodeType, string> = {
  surface_A: '表层诉求 (A)',
  defense_shell: '保护/敏感线索',
  assumption: '隐含假设',
  tension: '未解张力',
  core_B: '核心诉求 (B)',
};

export const NODE_SOURCE_LABELS: Record<NodeSource, string> = {
  auto_inferred: '自动推断',
  history_judgment: '历史判定',
  user_edit: '用户手改',
};

export const NODE_STATUS_LABELS: Record<NodeStatus, string> = {
  draft: '草稿',
  confirmed: '已确认',
  edited: '已改写',
  rejected: '已排除',
};

/**
 * Merge authoritative server node snapshot with local in-memory drawer edits, computing R16
 * provenance (`source` and bumped `version`) transparently in the UI.
 */
export function computeEffectiveNodes(
  serverNodes: readonly RespondentApprovalNodeView[],
  stagedEdits: Readonly<Record<string, StagedNodeEdit>>,
): EffectiveNodeView[] {
  return serverNodes.map((node) => {
    const edit = stagedEdits[node.node_key];
    const trimmedEdit = edit?.editedLabel?.trim();
    const hasLocalLabelEdit =
      trimmedEdit !== undefined && trimmedEdit.length > 0 && trimmedEdit !== node.label;
    const isDeleted = edit?.deleted === true;
    const hasLocalConfidenceEdit =
      edit?.stagedConfidence !== undefined && edit.stagedConfidence !== node.confidence;

    const effectiveLabel = hasLocalLabelEdit ? trimmedEdit : node.label;
    const effectiveConfidence = hasLocalConfidenceEdit
      ? edit.stagedConfidence!
      : node.confidence;

    const hasAnyLocalChange = hasLocalLabelEdit || isDeleted || hasLocalConfidenceEdit;
    const effectiveVersion = hasAnyLocalChange ? node.version + 1 : node.version;
    const effectiveSource: NodeSource = hasAnyLocalChange ? 'user_edit' : node.source;
    const effectiveStatus: NodeStatus = isDeleted
      ? 'rejected'
      : hasLocalLabelEdit
        ? 'edited'
        : node.status;

    return {
      node_key: node.node_key,
      node_type: node.node_type,
      server_label: node.label,
      label: effectiveLabel,
      server_confidence: node.confidence,
      confidence: effectiveConfidence,
      status: effectiveStatus,
      source: effectiveSource,
      version: effectiveVersion,
      r10_notice: node.r10_notice,
      is_deleted: isDeleted,
      has_local_label_edit: hasLocalLabelEdit,
      has_local_confidence_edit: hasLocalConfidenceEdit,
    };
  });
}

/**
 * Count locked (confirmed or edited, non-deleted) nodes for the top Iceberg Progress Capsule.
 */
export function countLockedNodes(nodes: readonly EffectiveNodeView[]): number {
  return nodes.filter(
    (n) => !n.is_deleted && (n.status === 'confirmed' || n.status === 'edited'),
  ).length;
}

/**
 * Build the strict allowlisted `node_decisions` payload for `/approval/preview` and `/approval`.
 *
 * Security invariants (§5.3):
 *  - Deleted/rejected nodes are ALWAYS `share_approved: false`.
 *  - Any node not explicitly `true` in `selectedShareMap` is `share_approved: false` (default opt-out).
 *  - Only emits `{ node_key, share_approved, edited_label? }` — never emits extra fields.
 */
export function buildNodeDecisions(
  effectiveNodes: readonly EffectiveNodeView[],
  selectedShareMap: Readonly<Record<string, boolean>>,
): NodeApprovalDecisionInput[] {
  return effectiveNodes.map((node) => {
    const shareApproved = !node.is_deleted && selectedShareMap[node.node_key] === true;
    const decision: NodeApprovalDecisionInput = {
      node_key: node.node_key,
      share_approved: shareApproved,
    };
    if (!node.is_deleted && node.has_local_label_edit) {
      decision.edited_label = node.label;
    }
    return decision;
  });
}

/**
 * Parse comma / Chinese comma / semicolon / newline separated memory-only PII hint lists.
 * Empty entries (whitespace-only) are ignored.
 */
export function parseKnownHintList(raw: string): string[] {
  return raw
    .split(/[,，;；\n]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export type KnownHintValidationResult =
  | { ok: true; items: string[]; message: null }
  | { ok: false; items: string[]; message: string };

/**
 * Explicitly validate PII hint entries without silent truncation (PR #9 Defect #3).
 * Never echoes user-supplied text in error messages.
 */
export function validateKnownHintList(
  raw: string,
  fieldLabel: string,
): KnownHintValidationResult {
  const items = parseKnownHintList(raw);
  if (items.length > MAX_KNOWN_LIST_ITEMS) {
    return {
      ok: false,
      items,
      message: `${fieldLabel}最多允许 ${MAX_KNOWN_LIST_ITEMS} 个（当前已输入 ${items.length} 个），请删减后再继续。`,
    };
  }
  const hasOverlongItem = items.some((item) => item.length > MAX_KNOWN_ITEM_CHARS);
  if (hasOverlongItem) {
    return {
      ok: false,
      items,
      message: `${fieldLabel}每项长度最多 ${MAX_KNOWN_ITEM_CHARS} 字，请缩短或拆分超长条目后再继续。`,
    };
  }
  return { ok: true, items, message: null };
}
