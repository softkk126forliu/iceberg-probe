/**
 * Layer 2: Explicit Typed SessionState & Human-AI Co-Governed IcebergGraph.
 *
 * Key guarantees:
 *  - R2 / R16: Versioned nodes with explicit conflict priority:
 *      user_edit > history_judgment > auto_inferred
 *    Auto-inference never overwrites user edits or user-rejected nodes.
 *  - R2: Flags user hand-edits that appear unrelated to the dialogue topic/history.
 *  - R7: Deterministic core_B stability counter (confirmed + 2 consecutive conflict-free turns).
 *  - R10: Defense-shell nodes default to share_approved = false.
 *  - R11: Iceberg depth is deterministically derived from graph node coverage, not LLM score.
 *  - R13: 23-hour session resume detection.
 */

import {
  DialogueTurnRecord,
  FlowMode,
  IcebergDepth,
  IcebergGraph,
  IcebergNode,
  IcebergNodeType,
  NODE_SOURCE_PRIORITY,
  NodeSource,
  NodeStatus,
  NodeUpdateProposal,
  RouteDecision,
  SessionState,
  TenantScope,
  TurnDiagnosis,
  UserNodeEdit,
  WorkerOutput,
  clamp,
} from './types.js';

export const DEFAULT_MAX_TURNS = 8;
export const ROLLING_WINDOW_SIZE = 6;
export const CONTRADICTION_CONFIDENCE_THRESHOLD = 0.75;
export const SESSION_WINDOW_HOURS = 23;

export interface CreateSessionOptions {
  session_id: string;
  topic: string;
  flow_mode?: FlowMode;
  max_turns?: number;
  tenant?: Partial<TenantScope>;
  now_iso?: string;
}

export function createSessionState(options: CreateSessionOptions): SessionState {
  const now = options.now_iso ?? new Date().toISOString();
  const flowMode: FlowMode = options.flow_mode ?? 'solo';
  const tenant: TenantScope = {
    tenant_id: options.tenant?.tenant_id ?? 'local-solo',
    probe_id: options.tenant?.probe_id ?? options.session_id,
    subject_id: options.tenant?.subject_id ?? null,
    is_anonymous: options.tenant?.is_anonymous ?? (options.tenant?.subject_id == null),
  };

  return {
    session_id: options.session_id,
    flow_mode: flowMode,
    topic: options.topic,
    tenant,
    phase: 'exploring',
    turn_count: 0,
    max_turns: Math.max(1, options.max_turns ?? DEFAULT_MAX_TURNS),
    reflection_count: 0,
    question_count: 0,
    consecutive_questions: 0,
    consecutive_de_armor: 0,
    de_armor_latched: false,
    rolling_window: [],
    escape_requested: false,
    derived_depth: 1,
    core_b_stable_turns: 0,
    last_active_at: now,
    graph: { nodes: [], version: 0 },
    history: [],
    last_diagnosis: null,
    crisis_halted: false,
  };
}

/**
 * Deterministically derive iceberg depth (1..6) from IcebergGraph coverage (R11).
 * LLM depth scores are treated only as non-authoritative hints.
 */
export function deriveIcebergDepth(graph: IcebergGraph): IcebergDepth {
  const active = graph.nodes.filter((n) => n.status !== 'rejected');
  if (active.length === 0) return 1;

  const hasConfirmedCoreB = active.some(
    (n) => n.type === 'core_B' && (n.status === 'confirmed' || n.status === 'edited'),
  );
  if (hasConfirmedCoreB) return 6;

  const hasDraftCoreB = active.some((n) => n.type === 'core_B');
  if (hasDraftCoreB) return 5;

  const hasConfirmedAssumption = active.some(
    (n) => n.type === 'assumption' && (n.status === 'confirmed' || n.status === 'edited'),
  );
  const hasTension = active.some((n) => n.type === 'tension');
  if (hasConfirmedAssumption || hasTension) return 4;

  const hasAssumption = active.some((n) => n.type === 'assumption');
  if (hasAssumption) return 3;

  const hasDefenseOrConfirmedSurface = active.some(
    (n) =>
      n.type === 'defense_shell' ||
      (n.type === 'surface_A' && (n.status === 'confirmed' || n.status === 'edited')),
  );
  if (hasDefenseOrConfirmedSurface) return 2;

  return 1;
}

/**
 * Deterministic stability criterion for CONVERGE_BRIEF (R7):
 * at least one confirmed/edited core_B, >= 2 consecutive stable turns,
 * and no unresolved high-confidence contradiction on the latest diagnosis.
 */
export function isCoreBStable(state: SessionState): boolean {
  const hasConfirmedCoreB = state.graph.nodes.some(
    (n) => n.type === 'core_B' && (n.status === 'confirmed' || n.status === 'edited'),
  );
  if (!hasConfirmedCoreB) return false;
  if (state.core_b_stable_turns < 2) return false;

  const contradiction = state.last_diagnosis?.contradiction;
  if (contradiction && contradiction.confidence >= CONTRADICTION_CONFIDENCE_THRESHOLD) {
    return false;
  }
  return true;
}

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * Lightweight lexical relevance check to flag user node edits that appear
 * unrelated to the session topic and dialogue history (R2).
 */
export function isEditUnrelatedToDialogue(
  label: string,
  state: SessionState,
): boolean {
  const cleanedLabel = normalizeText(label);
  if (cleanedLabel.length < 4) return false;

  const corpusParts = [
    state.topic,
    ...state.history.map((h) => h.text),
    ...state.graph.nodes.filter((n) => n.status !== 'rejected').map((n) => n.label),
  ];
  const corpus = normalizeText(corpusParts.join(' '));
  if (corpus.length === 0) return false;

  // Check 2-gram overlap (works cleanly for Chinese and English without external tokenizers)
  const bigrams = new Set<string>();
  for (let i = 0; i < cleanedLabel.length - 1; i++) {
    bigrams.add(cleanedLabel.slice(i, i + 2));
  }
  if (bigrams.size === 0) return false;

  let hits = 0;
  for (const bg of bigrams) {
    if (corpus.includes(bg)) hits++;
  }
  return hits === 0;
}

function nextNodeId(graph: IcebergGraph, type: IcebergNodeType): string {
  const prefix = type === 'core_B' ? 'core' : type === 'surface_A' ? 'surf' : type.slice(0, 4);
  let idx = graph.nodes.length + 1;
  while (graph.nodes.some((n) => n.id === `${prefix}_${idx}`)) {
    idx++;
  }
  return `${prefix}_${idx}`;
}

function defaultShareApproved(type: IcebergNodeType, status: NodeStatus): boolean {
  // Personality/defense labels are hidden by default even if confirmed (R10).
  if (type === 'defense_shell') return false;
  return status === 'confirmed' || status === 'edited';
}

function cloneState(state: SessionState): SessionState {
  return {
    ...state,
    tenant: { ...state.tenant },
    rolling_window: state.rolling_window.map((e) => ({ ...e })),
    graph: {
      version: state.graph.version,
      nodes: state.graph.nodes.map((n) => ({
        ...n,
        history: n.history.map((h) => ({ ...h })),
      })),
    },
    history: state.history.map((h) => ({ ...h })),
  };
}

/**
 * Upsert an inferred or historical node while strictly enforcing conflict priority:
 *   user_edit > history_judgment > auto_inferred (R2).
 */
export function upsertNodeWithPriority(
  graph: IcebergGraph,
  proposal: {
    node_id?: string;
    type: IcebergNodeType;
    label: string;
    user_quote: string;
    confidence: number;
    source: NodeSource;
    status?: NodeStatus;
    note?: string;
  },
  nowIso: string,
): { graph: IcebergGraph; applied: boolean; reason: string; node_id?: string } {
  const normalizedIncoming = normalizeText(proposal.label);
  const incomingPriority = NODE_SOURCE_PRIORITY[proposal.source];

  const matchesNodeLabelOrRevision = (node: IcebergNode): boolean => {
    if (node.type !== proposal.type) return false;
    if (normalizeText(node.label) === normalizedIncoming) return true;
    return node.history.some((rev) => normalizeText(rev.label) === normalizedIncoming);
  };

  const existingIndex = graph.nodes.findIndex((n) => {
    if (proposal.node_id && n.id === proposal.node_id) return true;
    return matchesNodeLabelOrRevision(n);
  });

  if (existingIndex >= 0) {
    const existing = graph.nodes[existingIndex]!;
    const existingPriority = NODE_SOURCE_PRIORITY[existing.source];

    // Never override a higher-priority source (e.g., user_edit) or a user-rejected node.
    if (incomingPriority < existingPriority) {
      return {
        graph,
        applied: false,
        reason: `blocked_by_priority:${existing.source}>${proposal.source}`,
        node_id: existing.id,
      };
    }
    if (existing.status === 'rejected' && proposal.source !== 'user_edit') {
      return {
        graph,
        applied: false,
        reason: 'blocked_user_rejected_node',
        node_id: existing.id,
      };
    }

    const nextVersion = existing.version + 1;
    const nextStatus = proposal.status ?? existing.status;
    const nextConfidence = clamp(Math.round(proposal.confidence), 0, 100);
    const updated: IcebergNode = {
      ...existing,
      label: proposal.label.trim(),
      user_quote: proposal.user_quote.trim() || existing.user_quote,
      confidence: nextConfidence,
      status: nextStatus,
      source: proposal.source,
      version: nextVersion,
      updated_at: nowIso,
      history: [
        ...existing.history,
        {
          version: nextVersion,
          label: proposal.label.trim(),
          confidence: nextConfidence,
          status: nextStatus,
          source: proposal.source,
          updated_at: nowIso,
          note: proposal.note,
        },
      ],
    };

    const nextNodes = [...graph.nodes];
    nextNodes[existingIndex] = updated;
    return {
      graph: { nodes: nextNodes, version: graph.version + 1 },
      applied: true,
      reason: 'updated',
      node_id: updated.id,
    };
  }

  // Also prevent re-creating a same-type node that matches a user-rejected node's label or prior revision
  const rejectedMatch = graph.nodes.find(
    (n) => n.status === 'rejected' && matchesNodeLabelOrRevision(n),
  );
  if (rejectedMatch && proposal.source !== 'user_edit') {
    return {
      graph,
      applied: false,
      reason: 'blocked_matches_rejected_node',
      node_id: rejectedMatch.id,
    };
  }

  const id = proposal.node_id ?? nextNodeId(graph, proposal.type);
  const status: NodeStatus = proposal.status ?? 'draft';
  const confidence = clamp(Math.round(proposal.confidence), 0, 100);
  const newNode: IcebergNode = {
    id,
    type: proposal.type,
    label: proposal.label.trim(),
    user_quote: proposal.user_quote.trim(),
    confidence,
    status,
    source: proposal.source,
    version: 1,
    share_approved: defaultShareApproved(proposal.type, status),
    history: [
      {
        version: 1,
        label: proposal.label.trim(),
        confidence,
        status,
        source: proposal.source,
        updated_at: nowIso,
        note: proposal.note,
      },
    ],
    created_at: nowIso,
    updated_at: nowIso,
  };

  return {
    graph: {
      nodes: [...graph.nodes, newNode],
      version: graph.version + 1,
    },
    applied: true,
    reason: 'created',
    node_id: id,
  };
}

export interface UserNodeEditResult {
  state: SessionState;
  applied: boolean;
  off_topic_warning: boolean;
  reason: string;
}

/**
 * Apply an explicit user hand-edit / confirmation / deletion to IcebergGraph (R2, R16).
 * Always takes highest source priority (`user_edit`) and records full revision history.
 */
export function applyUserNodeEdit(
  state: SessionState,
  edit: UserNodeEdit,
  nowIso: string = new Date().toISOString(),
): UserNodeEditResult {
  const next = cloneState(state);
  let offTopicWarning = false;

  if (edit.action === 'add') {
    if (!edit.type || !edit.label || edit.label.trim().length === 0) {
      return { state, applied: false, off_topic_warning: false, reason: 'missing_type_or_label' };
    }
    offTopicWarning = isEditUnrelatedToDialogue(edit.label, next);
    const id = nextNodeId(next.graph, edit.type);
    const confidence = clamp(Math.round(edit.confidence ?? 80), 0, 100);
    const newNode: IcebergNode = {
      id,
      type: edit.type,
      label: edit.label.trim(),
      user_quote: edit.label.trim(),
      confidence,
      status: 'edited',
      source: 'user_edit',
      version: 1,
      share_approved: edit.share_approved ?? defaultShareApproved(edit.type, 'edited'),
      off_topic_edit: offTopicWarning || undefined,
      history: [
        {
          version: 1,
          label: edit.label.trim(),
          confidence,
          status: 'edited',
          source: 'user_edit',
          updated_at: nowIso,
          note: edit.note ?? (offTopicWarning ? 'off_topic_user_add' : 'user_add'),
        },
      ],
      created_at: nowIso,
      updated_at: nowIso,
    };
    next.graph.nodes.push(newNode);
    next.graph.version += 1;
    next.derived_depth = deriveIcebergDepth(next.graph);
    next.last_active_at = nowIso;
    return { state: next, applied: true, off_topic_warning: offTopicWarning, reason: 'added' };
  }

  if (!edit.node_id) {
    return { state, applied: false, off_topic_warning: false, reason: 'missing_node_id' };
  }

  const idx = next.graph.nodes.findIndex((n) => n.id === edit.node_id);
  if (idx < 0) {
    return { state, applied: false, off_topic_warning: false, reason: 'node_not_found' };
  }

  const target = next.graph.nodes[idx]!;
  const nextVersion = target.version + 1;

  if (edit.action === 'delete' || edit.action === 'reject') {
    // Preserve tombstone as rejected with source=user_edit so auto-inference cannot resurrect it (R2).
    target.status = 'rejected';
    target.source = 'user_edit';
    target.share_approved = false;
    target.version = nextVersion;
    target.updated_at = nowIso;
    target.history.push({
      version: nextVersion,
      label: target.label,
      confidence: target.confidence,
      status: 'rejected',
      source: 'user_edit',
      updated_at: nowIso,
      note: edit.note ?? edit.action,
    });
    if (target.type === 'core_B') {
      next.core_b_stable_turns = 0;
    }
  } else if (edit.action === 'confirm') {
    target.status = 'confirmed';
    target.source = 'user_edit';
    if (edit.confidence !== undefined) {
      target.confidence = clamp(Math.round(edit.confidence), 0, 100);
    }
    if (edit.share_approved !== undefined) {
      target.share_approved = edit.share_approved;
    } else if (target.type !== 'defense_shell') {
      target.share_approved = true;
    }
    target.version = nextVersion;
    target.updated_at = nowIso;
    target.history.push({
      version: nextVersion,
      label: target.label,
      confidence: target.confidence,
      status: 'confirmed',
      source: 'user_edit',
      updated_at: nowIso,
      note: edit.note ?? 'user_confirm',
    });
  } else if (edit.action === 'update') {
    const newLabel = edit.label?.trim() || target.label;
    offTopicWarning = edit.label ? isEditUnrelatedToDialogue(newLabel, next) : false;
    target.label = newLabel;
    if (edit.confidence !== undefined) {
      target.confidence = clamp(Math.round(edit.confidence), 0, 100);
    }
    if (edit.share_approved !== undefined) {
      target.share_approved = edit.share_approved;
    }
    target.status = 'edited';
    target.source = 'user_edit';
    target.off_topic_edit = offTopicWarning || undefined;
    target.version = nextVersion;
    target.updated_at = nowIso;
    target.history.push({
      version: nextVersion,
      label: target.label,
      confidence: target.confidence,
      status: 'edited',
      source: 'user_edit',
      updated_at: nowIso,
      note: edit.note ?? (offTopicWarning ? 'off_topic_user_edit' : 'user_update'),
    });
  } else if (edit.action === 'toggle_share') {
    target.share_approved = edit.share_approved ?? !target.share_approved;
    target.source = 'user_edit';
    target.version = nextVersion;
    target.updated_at = nowIso;
    target.history.push({
      version: nextVersion,
      label: target.label,
      confidence: target.confidence,
      status: target.status,
      source: 'user_edit',
      updated_at: nowIso,
      note: edit.note ?? `share_approved=${String(target.share_approved)}`,
    });
  }

  next.graph.version += 1;
  next.derived_depth = deriveIcebergDepth(next.graph);
  next.last_active_at = nowIso;

  return {
    state: next,
    applied: true,
    off_topic_warning: offTopicWarning,
    reason: edit.action,
  };
}

/**
 * Record user input and merge Layer 1 TurnDiagnosis into SessionState.
 */
export function applyDiagnosisToState(
  state: SessionState,
  userInput: string,
  diagnosis: TurnDiagnosis,
  nowIso: string = new Date().toISOString(),
): SessionState {
  const next = cloneState(state);

  next.history.push({
    turn: next.turn_count + 1,
    role: 'user',
    text: userInput,
    timestamp: nowIso,
  });

  for (const cand of diagnosis.extracted_candidates) {
    const res = upsertNodeWithPriority(
      next.graph,
      {
        type: cand.kind,
        label: cand.label,
        user_quote: cand.user_quote,
        confidence: cand.confidence,
        source: 'auto_inferred',
        status: 'draft',
      },
      nowIso,
    );
    next.graph = res.graph;
  }

  // Promote ONLY the specifically confirmed node; never auto-approve sharing across drafts.
  if (diagnosis.meta_event === 'confirm_paraphrase' && diagnosis.confirmed_node_id) {
    const targetNode = next.graph.nodes.find(
      (n) =>
        n.id === diagnosis.confirmed_node_id &&
        n.status === 'draft' &&
        (n.type === 'core_B' || n.type === 'assumption'),
    );
    if (targetNode) {
      targetNode.status = 'confirmed';
      targetNode.source = targetNode.source === 'user_edit' ? 'user_edit' : 'history_judgment';
      targetNode.version += 1;
      targetNode.updated_at = nowIso;
      targetNode.history.push({
        version: targetNode.version,
        label: targetNode.label,
        confidence: targetNode.confidence,
        status: 'confirmed',
        source: targetNode.source,
        updated_at: nowIso,
        note: 'confirmed_via_paraphrase',
      });
      next.graph.version += 1;
    }
  }

  next.derived_depth = deriveIcebergDepth(next.graph);
  next.last_diagnosis = diagnosis;
  next.last_active_at = nowIso;

  const hasConfirmedCoreB = next.graph.nodes.some(
    (n) => n.type === 'core_B' && (n.status === 'confirmed' || n.status === 'edited'),
  );
  const hasHighContradiction =
    diagnosis.contradiction !== null &&
    diagnosis.contradiction.confidence >= CONTRADICTION_CONFIDENCE_THRESHOLD;

  if (
    hasConfirmedCoreB &&
    !hasHighContradiction &&
    diagnosis.meta_event !== 'deny_paraphrase'
  ) {
    next.core_b_stable_turns += 1;
  } else {
    next.core_b_stable_turns = 0;
  }

  return next;
}

/**
 * Commit an approved assistant turn into SessionState.
 * Question accounting inspects structured output.question (R4), never punctuation counting.
 */
export function recordAssistantTurn(
  state: SessionState,
  route: RouteDecision,
  renderedText: string,
  output: WorkerOutput,
  nowIso: string = new Date().toISOString(),
): SessionState {
  const next = cloneState(state);

  const hadReflection = output.reflection.trim().length > 0;
  const hadQuestion = output.question !== null && output.question.trim().length > 0;

  next.turn_count += 1;
  if (hadReflection) next.reflection_count += 1;
  if (hadQuestion) {
    next.question_count += 1;
    next.consecutive_questions += 1;
  } else {
    next.consecutive_questions = 0;
  }

  next.rolling_window.push({ reflected: hadReflection, questioned: hadQuestion });
  if (next.rolling_window.length > ROLLING_WINDOW_SIZE) {
    next.rolling_window = next.rolling_window.slice(-ROLLING_WINDOW_SIZE);
  }

  if (route.node === 'DE_ARMOR') {
    next.consecutive_de_armor += 1;
    next.de_armor_latched = true;
  } else {
    next.consecutive_de_armor = 0;
    if (
      next.last_diagnosis &&
      next.last_diagnosis.safety_readiness >= 0.62 &&
      next.last_diagnosis.defense_stance.primary === 'open'
    ) {
      next.de_armor_latched = false;
    }
  }

  for (const u of output.node_updates as NodeUpdateProposal[]) {
    const res = upsertNodeWithPriority(
      next.graph,
      {
        node_id: u.node_id,
        type: u.type,
        label: u.label,
        user_quote: u.user_quote,
        confidence: u.confidence,
        source: 'auto_inferred',
      },
      nowIso,
    );
    next.graph = res.graph;
  }

  next.derived_depth = deriveIcebergDepth(next.graph);

  if (route.node === 'CONVERGE_BRIEF') {
    next.phase = 'completed';
  } else if (next.derived_depth >= 5) {
    next.phase = 'converging';
  }

  const record: DialogueTurnRecord = {
    turn: next.turn_count,
    role: 'assistant',
    text: renderedText,
    route: route.node,
    had_question: hadQuestion,
    had_reflection: hadReflection,
    timestamp: nowIso,
  };
  next.history.push(record);
  next.last_active_at = nowIso;

  return next;
}

export function markCrisisHalted(
  state: SessionState,
  nowIso: string = new Date().toISOString(),
): SessionState {
  const next = cloneState(state);
  next.crisis_halted = true;
  next.phase = 'crisis_halted';
  next.last_active_at = nowIso;
  return next;
}

export function requestEscapeValve(
  state: SessionState,
  nowIso: string = new Date().toISOString(),
): SessionState {
  const next = cloneState(state);
  next.escape_requested = true;
  next.phase = 'converging';
  next.last_active_at = nowIso;
  return next;
}

/**
 * Detect 23-hour session interruption/resume window (R13).
 */
export function detectSessionResume(
  state: SessionState,
  nowIso: string = new Date().toISOString(),
  resumeThresholdMinutes = 30,
): { resumed: boolean; elapsed_minutes: number; expired: boolean } {
  const prevMs = Date.parse(state.last_active_at);
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(prevMs) || !Number.isFinite(nowMs) || nowMs <= prevMs) {
    return { resumed: false, elapsed_minutes: 0, expired: false };
  }
  const elapsedMinutes = (nowMs - prevMs) / 60_000;
  return {
    resumed: elapsedMinutes >= resumeThresholdMinutes && elapsedMinutes <= SESSION_WINDOW_HOURS * 60,
    elapsed_minutes: Math.round(elapsedMinutes),
    expired: elapsedMinutes > SESSION_WINDOW_HOURS * 60,
  };
}

/**
 * Produce a compact structured state summary for Layer 1 Sensor
 * instead of dumping the full chat log into every prompt.
 */
export function buildCompactStateSummary(state: SessionState): string {
  const activeNodes = state.graph.nodes
    .filter((n) => n.status !== 'rejected')
    .map((n) => `[${n.id}|${n.type}|${n.status}|${n.confidence}%] ${n.label}`);
  const recentHistory = state.history
    .slice(-4)
    .map((h) => `${h.role === 'user' ? 'U' : 'A'}(t${h.turn}): ${h.text.slice(0, 120)}`);

  return [
    `topic: ${state.topic}`,
    `turn: ${state.turn_count}/${state.max_turns}, derived_depth: ${state.derived_depth}/6, phase: ${state.phase}`,
    `active_nodes (${activeNodes.length}): ${activeNodes.length > 0 ? activeNodes.join(' ; ') : '(none)'}`,
    `recent_turns: ${recentHistory.length > 0 ? recentHistory.join(' || ') : '(first turn)'}`,
  ].join('\n');
}
