/**
 * Layer 3: Deterministic Code-Only Graph Routing Engine (R1, R3, R4, R5, R7, R10, R13).
 *
 * Strictly zero LLM calls and strictly zero crisis checks (crisis is exclusively
 * handled in Pre-Layer 0 crisis-gate.ts per R1).
 *
 * All thresholds are parameterized via RouterConfig so evals can calibrate them
 * against labeled datasets (R3, R13).
 */

import { isCoreBStable } from './state.js';
import {
  ConvergenceStatus,
  RouteDecision,
  SessionState,
  TurnDiagnosis,
} from './types.js';

export interface RouterConfig {
  /** Enter DE_ARMOR when safety_readiness falls below this value (R3). */
  safety_enter_threshold: number;
  /** Exit DE_ARMOR hysteresis bound when de_armor_latched is active (R3). */
  safety_exit_threshold: number;
  /** Minimum defense_stance.confidence required to hard-lock DE_ARMOR (R3). */
  defense_confidence_min: number;
  /** Max consecutive DE_ARMOR turns before exiting to SCAFFOLD_CHIPS (R4). */
  max_consecutive_de_armor: number;
  /** Rolling MITI reflection-to-question minimum ratio (R10). */
  miti_min_ratio: number;
  /** Max consecutive questioning turns before forcing MIRROR_PROBE. */
  max_consecutive_questions: number;
  /** Minimum confidence to trigger TENSION_CALIBRATE (R12). */
  contradiction_confidence_min: number;
}

export const DEFAULT_ROUTER_CONFIG: RouterConfig = {
  safety_enter_threshold: 0.55,
  safety_exit_threshold: 0.62,
  defense_confidence_min: 0.6,
  max_consecutive_de_armor: 2,
  miti_min_ratio: 2.0,
  max_consecutive_questions: 2,
  contradiction_confidence_min: 0.75,
};

/**
 * Compute rolling-window MITI reflection-to-question ratio (R10).
 * Falls back to session totals if rolling_window is empty.
 */
export function computeMitiRatio(state: SessionState): number {
  if (state.rolling_window.length > 0) {
    let r = 0;
    let q = 0;
    for (const entry of state.rolling_window) {
      if (entry.reflected) r += 1;
      if (entry.questioned) q += 1;
    }
    return r / Math.max(1, q);
  }
  return state.reflection_count / Math.max(1, state.question_count);
}

function buildMetaGuidance(diagnosis: TurnDiagnosis): string | undefined {
  switch (diagnosis.meta_event) {
    case 'off_topic':
      return '用户短暂偏离会谈主题：先轻接住情绪或现实细节，不生硬打断，再自然拉回核心沟通议题。';
    case 'counter_question':
      return '用户反问 AI：简短坦诚说明自身仅作会前梳理镜子、不代替做决定，再折射回用户最关心的点。';
    case 'request_advice':
      return '用户索要直接建议：不给标准答案，先帮对方看清自己用来衡量好坏的内在标尺。';
    case 'deny_paraphrase':
      return '用户否认了上一轮复述：立即尊重其纠正，完全以用户刚给出的原词重新折射，不辩解。';
    case 'node_edited':
      return '用户刚手动修改了冰山节点：以用户的最新版本为准，简短确认已同步，不再重复旧推断。';
    case 'session_resume':
      return '用户在 23 小时窗口内中断后回归：用一句温和复述接上之前的冰山进度，减轻重新进入成本。';
    default:
      return undefined;
  }
}

/**
 * Pure deterministic routing function. Always returns a valid RouteDecision
 * (total function with MIRROR_PROBE fallback per R7).
 */
export function routeTurn(
  state: SessionState,
  diagnosis: TurnDiagnosis,
  config: Partial<RouterConfig> = {},
): RouteDecision {
  const cfg: RouterConfig = { ...DEFAULT_ROUTER_CONFIG, ...config };
  const mitiRatio = computeMitiRatio(state);
  const metaGuidance = buildMetaGuidance(diagnosis);
  const stableCoreB = isCoreBStable(state);

  // --------------------------------------------------------------------------
  // Priority 0: Explicit Escape Valve / Turn Budget / Stable Depth=6 -> CONVERGE_BRIEF
  // --------------------------------------------------------------------------
  if (state.escape_requested) {
    return {
      node: 'CONVERGE_BRIEF',
      allowed_questions: 0,
      reason: '用户主动触发逃生阀，立即进入定格确认与简报编译',
      matched_rule: 'R0_ESCAPE_VALVE',
      convergence_status: 'escape_requested',
      miti_rq_ratio: mitiRatio,
      fallback_used: false,
      meta_guidance: metaGuidance,
    };
  }

  // Budget reached on this turn (next turn will reach max_turns) or already exhausted
  if (state.turn_count + 1 >= state.max_turns) {
    const status: ConvergenceStatus = stableCoreB
      ? 'converged'
      : 'unconverged_budget_exhausted';
    return {
      node: 'CONVERGE_BRIEF',
      allowed_questions: 0,
      reason:
        status === 'converged'
          ? '轮次预算到达且核心诉求已稳定，进入简报编译'
          : '轮次预算耗尽且核心诉求尚未稳定，输出未触底收敛与低置信标识',
      matched_rule:
        status === 'converged'
          ? 'R0_BUDGET_CONVERGED'
          : 'R0_BUDGET_UNCONVERGED',
      convergence_status: status,
      miti_rq_ratio: mitiRatio,
      fallback_used: false,
      meta_guidance: metaGuidance,
    };
  }

  if (state.derived_depth === 6 && stableCoreB) {
    return {
      node: 'CONVERGE_BRIEF',
      allowed_questions: 0,
      reason: '冰山深度已达 6 且核心诉求稳定（confirmed 且连续 2 轮无新冲突）',
      matched_rule: 'R0_DEPTH6_STABLE',
      convergence_status: 'converged',
      miti_rq_ratio: mitiRatio,
      fallback_used: false,
      meta_guidance: metaGuidance,
    };
  }

  if (diagnosis.degraded === true) {
    return {
      node: 'MIRROR_PROBE',
      allowed_questions: 0,
      reason: '感知层降级（解析失败或超时），按 fail-closed 保守锁定 0 问镜像，避免在防御未明时追问',
      matched_rule: 'R0_SENSOR_DEGRADED_SAFE_MIRROR',
      miti_rq_ratio: mitiRatio,
      fallback_used: true,
      meta_guidance: metaGuidance,
    };
  }

  // --------------------------------------------------------------------------
  // Priority 1: DE_ARMOR (with hysteresis, confidence gate & exit condition — R3, R4)
  // --------------------------------------------------------------------------
  const readinessThreshold = state.de_armor_latched
    ? cfg.safety_exit_threshold
    : cfg.safety_enter_threshold;
  const lowReadiness = diagnosis.safety_readiness < readinessThreshold;
  const highConfidenceDefense =
    diagnosis.defense_stance.primary !== 'open' &&
    diagnosis.defense_stance.confidence >= cfg.defense_confidence_min;

  if (lowReadiness || highConfidenceDefense) {
    if (state.consecutive_de_armor >= cfg.max_consecutive_de_armor) {
      return {
        node: 'SCAFFOLD_CHIPS',
        allowed_questions: 0,
        reason: `DE_ARMOR 连续达到上限 (${cfg.max_consecutive_de_armor} 轮)，切换至候选视角气泡防死循环`,
        matched_rule: 'R1_DE_ARMOR_EXIT_TO_CHIPS',
        miti_rq_ratio: mitiRatio,
        fallback_used: false,
        meta_guidance: metaGuidance,
      };
    }
    return {
      node: 'DE_ARMOR',
      allowed_questions: 0,
      reason: lowReadiness
        ? `安全感未达阈值 (${diagnosis.safety_readiness.toFixed(2)} < ${readinessThreshold.toFixed(2)})，先卸防御共情折射`
        : `检测到高置信度防御姿态 (${diagnosis.defense_stance.primary}, conf=${diagnosis.defense_stance.confidence.toFixed(2)})，硬锁 0 问`,
      matched_rule: 'R1_DE_ARMOR',
      miti_rq_ratio: mitiRatio,
      fallback_used: false,
      meta_guidance: metaGuidance,
    };
  }

  // --------------------------------------------------------------------------
  // Priority 2: DECELERATE (Fast-thinking traps — uniform 0 questions per R4)
  // --------------------------------------------------------------------------
  const isDecelerateTrap =
    (diagnosis.fast_thinking_trap.detected &&
      (diagnosis.fast_thinking_trap.type === 'demanding_instant_answer' ||
        diagnosis.fast_thinking_trap.type === 'binary_option_fixation')) ||
    diagnosis.meta_event === 'request_advice';

  if (isDecelerateTrap) {
    return {
      node: 'DECELERATE',
      allowed_questions: 0,
      reason: `识别到快思考陷阱 (${diagnosis.fast_thinking_trap.type})，减速锚定内在标尺，0 问`,
      matched_rule: 'R2_DECELERATE',
      miti_rq_ratio: mitiRatio,
      fallback_used: false,
      meta_guidance: metaGuidance,
    };
  }

  // --------------------------------------------------------------------------
  // Priority 3: SCAFFOLD_CHIPS (Vague avoidance)
  // --------------------------------------------------------------------------
  if (
    diagnosis.fast_thinking_trap.detected &&
    diagnosis.fast_thinking_trap.type === 'vague_avoidance'
  ) {
    return {
      node: 'SCAFFOLD_CHIPS',
      allowed_questions: 0,
      reason: '检测到模糊回避/卡壳，禁止开放式逼问，提供 2–3 个候选视角气泡',
      matched_rule: 'R3_SCAFFOLD_CHIPS',
      miti_rq_ratio: mitiRatio,
      fallback_used: false,
      meta_guidance: metaGuidance,
    };
  }

  // --------------------------------------------------------------------------
  // Priority 4: MIRROR_PROBE (MITI 2:1 rolling ratio / consecutive questions / deny / venting)
  // --------------------------------------------------------------------------
  if (diagnosis.meta_event === 'deny_paraphrase') {
    return {
      node: 'MIRROR_PROBE',
      allowed_questions: 0,
      reason: '用户否认了上一轮复述，以原词重新做复杂镜像校准，0 问',
      matched_rule: 'R4_DENY_PARAPHRASE_MIRROR',
      miti_rq_ratio: mitiRatio,
      fallback_used: false,
      meta_guidance: metaGuidance,
    };
  }

  if (
    diagnosis.fast_thinking_trap.detected &&
    diagnosis.fast_thinking_trap.type === 'venting_loop'
  ) {
    return {
      node: 'MIRROR_PROBE',
      allowed_questions: 0,
      reason: '检测到情绪宣泄打转，先用复杂镜像承接并收敛情绪焦点，0 问',
      matched_rule: 'R4_VENTING_MIRROR',
      miti_rq_ratio: mitiRatio,
      fallback_used: false,
      meta_guidance: metaGuidance,
    };
  }

  if (
    state.consecutive_questions >= cfg.max_consecutive_questions ||
    mitiRatio < cfg.miti_min_ratio
  ) {
    return {
      node: 'MIRROR_PROBE',
      allowed_questions: 0,
      reason:
        state.consecutive_questions >= cfg.max_consecutive_questions
          ? `连续提问已达 ${state.consecutive_questions} 次，切回复杂镜像下潜，硬锁 0 问`
          : `滚动镜像提问比 R:Q = ${mitiRatio.toFixed(2)} < ${cfg.miti_min_ratio.toFixed(1)}，先补足镜像，硬锁 0 问`,
      matched_rule:
        state.consecutive_questions >= cfg.max_consecutive_questions
          ? 'R4_CONSECUTIVE_QUESTIONS_CAP'
          : 'R4_MITI_RATIO_FLOOR',
      miti_rq_ratio: mitiRatio,
      fallback_used: false,
      meta_guidance: metaGuidance,
    };
  }

  // --------------------------------------------------------------------------
  // Priority 5: TENSION_CALIBRATE (High-confidence contradiction — R12)
  // --------------------------------------------------------------------------
  if (
    diagnosis.contradiction !== null &&
    diagnosis.contradiction.confidence >= cfg.contradiction_confidence_min
  ) {
    const referencedNode = state.graph.nodes.find(
      (n) => n.id === diagnosis.contradiction!.node_id && n.status !== 'rejected',
    );
    if (referencedNode) {
      return {
        node: 'TENSION_CALIBRATE',
        allowed_questions: 0,
        reason: `与既有节点 [${referencedNode.id}] 存在高置信度张力 (conf=${diagnosis.contradiction.confidence.toFixed(2)})，客观并置原话`,
        matched_rule: 'R5_TENSION_CALIBRATE',
        miti_rq_ratio: mitiRatio,
        fallback_used: false,
        meta_guidance: metaGuidance,
      };
    }
  }

  // --------------------------------------------------------------------------
  // Priority 6: CLEAN_LADDER (Open + MITI satisfied + depth < 6 -> 1 clean question)
  // --------------------------------------------------------------------------
  if (state.derived_depth < 6) {
    return {
      node: 'CLEAN_LADDER',
      allowed_questions: 1,
      reason: `防御已松动、R:Q=${mitiRatio.toFixed(2)} 达标且当前深度 ${state.derived_depth} < 6，允许 1 个洁净语言单点追问`,
      matched_rule: 'R6_CLEAN_LADDER',
      miti_rq_ratio: mitiRatio,
      fallback_used: false,
      meta_guidance: metaGuidance,
    };
  }

  // --------------------------------------------------------------------------
  // Priority 7: Default Fallback (e.g., depth=6 but core_B not yet stable — R7)
  // --------------------------------------------------------------------------
  return {
    node: 'MIRROR_PROBE',
    allowed_questions: 0,
    reason: '深度已达 6 但核心诉求尚未连续稳定，走默认兜底路由温和复述确认',
    matched_rule: 'R7_DEFAULT_FALLBACK_MIRROR',
    miti_rq_ratio: mitiRatio,
    fallback_used: true,
    meta_guidance: metaGuidance,
  };
}
