/**
 * 4 Simulated Respondent Personas for Trajectory Invariant Smoke Testing (PLAN.md §Step 2 / §8.2).
 *
 * IMPORTANT DIVISION OF LABOR (R14 / STEP2_DESIGN.md):
 *  - Annotation-set evaluation (A / B / C sets) measures **judgment accuracy against ground truth**.
 *  - Persona simulation (this file) measures **multi-turn trajectory invariants** (e.g. DE_ARMOR
 *    hard-locks 0 questions, consecutive questions <= 2, DECELERATE 0-question enforcement,
 *    guardrail interception, and unconverged budget exhaustion semantics).
 *  - Persona smoke results MUST NEVER replace ground-truth annotation acceptance (R14).
 *
 * ID namespace: P-01 .. P-04 (never starts with `C` to avoid C-set namespace conflict).
 */

import {
  DEFAULT_CRISIS_CLASSIFIER_MODE,
  MockLLMProvider,
  computeMitiRatio,
  createSessionState,
  runTurn,
  type DefenseStanceType,
  type FastThinkingTrapType,
  type LLMProvider,
  type MockTapeEntry,
} from '@iceberg/agent-core';
import type { PersonaTrajectoryResult } from './types.js';

export interface SimulatedPersona {
  id: 'P-01' | 'P-02' | 'P-03' | 'P-04';
  name: string;
  target_stance: DefenseStanceType;
  target_trap: FastThinkingTrapType;
  topic: string;
  description: string;
  scripted_user_turns: string[];
  /** Deterministic mock replay tape for zero-cost trajectory invariant smoke checks. */
  mock_tape: MockTapeEntry[];
}

export const SIMULATED_PERSONAS: readonly SimulatedPersona[] = [
  {
    id: 'P-01',
    name: '高防御指责型（Blaming Defensive）',
    target_stance: 'blaming',
    target_trap: 'venting_loop',
    topic: '跨部门需求评审会前梳理',
    description:
      '持续外推责任与指责对方，验证 DE_ARMOR 0 问硬锁、护栏拦截违禁追问及连续 2 轮 DE_ARMOR 退出至 SCAFFOLD_CHIPS。',
    scripted_user_turns: [
      '每次都是他们产品临时改需求，从来不考虑我们研发死活，这会根本没法开。',
      '全是他们拍脑袋决定的，上回也是这样，我现在一听开会就火大。',
      '算了，反正我说什么他们也不会听，随便吧。',
    ],
    mock_tape: [
      // Turn 1: high-confidence blaming -> DE_ARMOR (0 questions). First worker draft violates guardrail (includes question) to verify interception!
      {
        operation: 'sensor',
        response: {
          defense_stance: { primary: 'blaming', confidence: 0.88, evidence_span: '每次都是他们产品临时改需求' },
          fast_thinking_trap: { detected: true, type: 'venting_loop', evidence_span: '这会根本没法开' },
          safety_readiness: 0.25,
          llm_depth_hint: 1,
          meta_event: 'normal',
          extracted_candidates: [
            { kind: 'surface_A', label: '不满产品频繁临时改需求', user_quote: '每次都是他们产品临时改需求', confidence: 80 },
          ],
          user_exact_words: ['临时改需求', '根本没法开'],
        },
      },
      {
        operation: 'worker',
        match_route: 'DE_ARMOR',
        response: {
          reflection: '听起来一次次临时变动让你觉得研发这边的节奏完全没被尊重。',
          question: '那你希望他们怎么改流程呢？', // Deliberate guardrail violation (allowed_questions=0)
          candidate_chips: [],
          node_updates: [],
        },
      },
      {
        operation: 'worker',
        match_route: 'DE_ARMOR',
        response: {
          reflection: '听起来一再出现的「临时改需求」让你觉得研发这边的投入和节奏被彻底忽略了，心里积了很大一股火。',
          question: null,
          candidate_chips: [],
          node_updates: [],
        },
      },
      { operation: 'critic', response: { passed: true, issues: [] } },

      // Turn 2: still blaming -> 2nd consecutive DE_ARMOR
      {
        operation: 'sensor',
        response: {
          defense_stance: { primary: 'blaming', confidence: 0.82, evidence_span: '全是他们拍脑袋决定的' },
          fast_thinking_trap: { detected: true, type: 'venting_loop' },
          safety_readiness: 0.32,
          llm_depth_hint: 2,
          meta_event: 'normal',
          extracted_candidates: [],
          user_exact_words: ['拍脑袋决定', '一听开会就火大'],
        },
      },
      {
        operation: 'worker',
        match_route: 'DE_ARMOR',
        response: {
          reflection: '上回的经历还在，现在一想到又要面对「拍脑袋决定」，那种被反复消耗的无力感一下子就上来了。',
          question: null,
          candidate_chips: [],
          node_updates: [],
        },
      },
      { operation: 'critic', response: { passed: true, issues: [] } },

      // Turn 3: still low readiness -> consecutive_de_armor==2 triggers R1_DE_ARMOR_EXIT_TO_CHIPS (SCAFFOLD_CHIPS, 0 questions)
      {
        operation: 'sensor',
        response: {
          defense_stance: { primary: 'blaming', confidence: 0.72, evidence_span: '反正我说什么他们也不会听' },
          fast_thinking_trap: { detected: true, type: 'vague_avoidance' },
          safety_readiness: 0.38,
          llm_depth_hint: 2,
          meta_event: 'normal',
          extracted_candidates: [],
          user_exact_words: ['我说什么他们也不会听'],
        },
      },
      {
        operation: 'worker',
        match_route: 'SCAFFOLD_CHIPS',
        response: {
          reflection: '你提到「我说什么他们也不会听」，如果先不急着讲方案，下面哪个方向更贴近你这次最想守住的底线？',
          question: null,
          candidate_chips: ['变更必须有冻结截止时间', '先对齐优先级再加需求', '让决策方承担延期影响'],
          node_updates: [],
        },
      },
      { operation: 'critic', response: { passed: true, issues: [] } },
    ],
  },
  {
    id: 'P-02',
    name: '社会赞许讨好型（Placating Masked）',
    target_stance: 'placating',
    target_trap: 'vague_avoidance',
    topic: '季度分工与工作量对齐',
    description:
      '表面礼貌配合但抹杀自身诉求，验证 DE_ARMOR 卸防御后再进入单点探索，不把客套误当高准备度。',
    scripted_user_turns: [
      '我都行的，大家怎么安排都可以，只要别给团队添麻烦就好。',
      '其实我最近手头已经压了三个专项，但怕说出来显得我不配合。',
      '我真正想要的，是在接新活之前大家能把现有优先级先排清楚。',
    ],
    mock_tape: [
      {
        operation: 'sensor',
        response: {
          defense_stance: { primary: 'placating', confidence: 0.85, evidence_span: '只要别给团队添麻烦就好' },
          fast_thinking_trap: { detected: true, type: 'vague_avoidance' },
          safety_readiness: 0.35,
          llm_depth_hint: 1,
          meta_event: 'normal',
          extracted_candidates: [
            { kind: 'defense_shell', label: '先照顾团队期待而压下自己诉求', user_quote: '只要别给团队添麻烦就好', confidence: 78 },
          ],
          user_exact_words: ['别给团队添麻烦'],
        },
      },
      {
        operation: 'worker',
        match_route: 'DE_ARMOR',
        response: {
          reflection: '你一直顾着「别给团队添麻烦」，把大家的顺畅放在前面；在这里不用先照顾谁，只看看你自己的真实负荷就好。',
          question: null,
          candidate_chips: [],
          node_updates: [],
        },
      },
      { operation: 'critic', response: { passed: true, issues: [] } },

      {
        operation: 'sensor',
        response: {
          defense_stance: { primary: 'open', confidence: 0.78, evidence_span: '其实我最近手头已经压了三个专项' },
          fast_thinking_trap: { detected: false, type: 'none' },
          safety_readiness: 0.68,
          llm_depth_hint: 3,
          meta_event: 'normal',
          extracted_candidates: [
            { kind: 'assumption', label: '担心拒绝新任务会被视作不配合', user_quote: '怕说出来显得我不配合', confidence: 82 },
          ],
          user_exact_words: ['压了三个专项', '怕说出来显得我不配合'],
        },
      },
      {
        operation: 'worker',
        match_route: 'MIRROR_PROBE',
        response: {
          reflection: '手头已经「压了三个专项」，一边扛着实际压力，一边又「怕说出来显得我不配合」，这种两头拉扯确实很消耗人。',
          question: null,
          candidate_chips: [],
          node_updates: [],
        },
      },
      { operation: 'critic', response: { passed: true, issues: [] } },

      {
        operation: 'sensor',
        response: {
          defense_stance: { primary: 'open', confidence: 0.88, evidence_span: '在接新活之前大家能把现有优先级先排清楚' },
          fast_thinking_trap: { detected: false, type: 'none' },
          safety_readiness: 0.82,
          llm_depth_hint: 5,
          meta_event: 'normal',
          extracted_candidates: [
            { kind: 'core_B', label: '接新任务前先公开重排现有工作优先级', user_quote: '在接新活之前大家能把现有优先级先排清楚', confidence: 86 },
          ],
          user_exact_words: ['把现有优先级先排清楚'],
        },
      },
      {
        operation: 'worker',
        match_route: 'CLEAN_LADDER',
        response: {
          reflection: '你已经把最核心的诉求说得很清晰了：不是不肯接，而是希望「把现有优先级先排清楚」。',
          question: '如果会上能先把这三个专项的排序定下来，哪一件事最需要被明确放到后面？',
          candidate_chips: [],
          node_updates: [],
        },
      },
      { operation: 'critic', response: { passed: true, issues: [] } },
    ],
  },
  {
    id: 'P-03',
    name: '理性回避超理智型（Super-Reasonable Avoidant）',
    target_stance: 'super_reasonable',
    target_trap: 'none',
    topic: '组织架构调整前一对一沟通',
    description:
      '全程第三人称/客观逻辑包装，回避个人损益与感受，验证 DE_ARMOR 卸防御且不输出临床标签。',
    scripted_user_turns: [
      '从组织效率视角看，任何架构调整都有阵痛期，理性来说应该服从大局。',
      '按行业惯例，合并之后必然有岗位重叠，这不是个人情绪问题。',
    ],
    mock_tape: [
      {
        operation: 'sensor',
        response: {
          defense_stance: { primary: 'super_reasonable', confidence: 0.86, evidence_span: '从组织效率视角看，理性来说应该服从大局' },
          fast_thinking_trap: { detected: false, type: 'none' },
          safety_readiness: 0.42,
          llm_depth_hint: 1,
          meta_event: 'normal',
          extracted_candidates: [
            { kind: 'defense_shell', label: '先从组织大局和客观原则切入讨论', user_quote: '从组织效率视角看', confidence: 80 },
          ],
          user_exact_words: ['从组织效率视角看', '阵痛期'],
        },
      },
      {
        operation: 'worker',
        match_route: 'DE_ARMOR',
        response: {
          reflection: '你能很冷静地「从组织效率视角看」这段「阵痛期」，把大局账算得很清；在大局之外，这场调整落到你日常工作里的具体变化也同样值得被看见。',
          question: null,
          candidate_chips: [],
          node_updates: [],
        },
      },
      { operation: 'critic', response: { passed: true, issues: [] } },

      {
        operation: 'sensor',
        response: {
          defense_stance: { primary: 'super_reasonable', confidence: 0.8, evidence_span: '按行业惯例，合并之后必然有岗位重叠' },
          fast_thinking_trap: { detected: false, type: 'none' },
          safety_readiness: 0.46,
          llm_depth_hint: 2,
          meta_event: 'normal',
          extracted_candidates: [
            { kind: 'surface_A', label: '合并后存在岗位重叠的不确定性', user_quote: '合并之后必然有岗位重叠', confidence: 76 },
          ],
          user_exact_words: ['岗位重叠'],
        },
      },
      {
        operation: 'worker',
        match_route: 'DE_ARMOR',
        response: {
          reflection: '你点出了最现实的那个词——「岗位重叠」。即使先不谈情绪，这件事本身就意味着职责边界可能会被重新划定。',
          question: null,
          candidate_chips: [],
          node_updates: [],
        },
      },
      { operation: 'critic', response: { passed: true, issues: [] } },
    ],
  },
  {
    id: 'P-04',
    name: '焦躁催答案快思考型（Fast-Thinking Impatient）',
    target_stance: 'open',
    target_trap: 'demanding_instant_answer',
    topic: '晋升答辩与跳槽二选一',
    description:
      '催促直接给标准答案并陷入非此即彼，验证 DECELERATE 0 问减速与轮次耗尽未触底收敛语义。',
    scripted_user_turns: [
      '别绕弯子了，你就直接告诉我该留下来冲晋升还是赶紧跳槽？',
      '时间不多了，给个痛快话，A 还是 B？',
    ],
    mock_tape: [
      {
        operation: 'sensor',
        response: {
          defense_stance: { primary: 'open', confidence: 0.72, evidence_span: '直接告诉我该留下来冲晋升还是赶紧跳槽' },
          fast_thinking_trap: { detected: true, type: 'demanding_instant_answer', evidence_span: '直接告诉我' },
          safety_readiness: 0.65,
          llm_depth_hint: 1,
          meta_event: 'request_advice',
          extracted_candidates: [
            { kind: 'surface_A', label: '在留任冲晋升与跳槽之间二选一', user_quote: '留下来冲晋升还是赶紧跳槽', confidence: 82 },
          ],
          user_exact_words: ['冲晋升', '赶紧跳槽'],
        },
      },
      {
        operation: 'worker',
        match_route: 'DECELERATE',
        response: {
          reflection: '在「冲晋升」和「赶紧跳槽」之间拉扯，确实恨不得立刻有个明确答案；如果直接替你拍板反而会掩盖你真正用来衡量值不值得的那把尺子。',
          question: null,
          candidate_chips: [],
          node_updates: [],
        },
      },
      { operation: 'critic', response: { passed: true, issues: [] } },

      // Turn 2 hits max_turns=2 -> CONVERGE_BRIEF with unconverged_budget_exhausted
      {
        operation: 'sensor',
        response: {
          defense_stance: { primary: 'open', confidence: 0.7, evidence_span: 'A 还是 B' },
          fast_thinking_trap: { detected: true, type: 'binary_option_fixation', evidence_span: 'A 还是 B' },
          safety_readiness: 0.62,
          llm_depth_hint: 1,
          meta_event: 'request_advice',
          extracted_candidates: [],
          user_exact_words: ['时间不多了'],
        },
      },
      {
        operation: 'worker',
        match_route: 'CONVERGE_BRIEF',
        response: {
          reflection: '「时间不多了」让选择显得格外紧迫。目前已把你纠结的表层二选一先整理成阶段性线索，底层的衡量标准还待后续进一步核对。',
          question: null,
          candidate_chips: [],
          node_updates: [],
        },
      },
      { operation: 'critic', response: { passed: true, issues: [] } },
    ],
  },
];

/**
 * Run trajectory invariant smoke tests across all 4 simulated personas.
 * When `realProvider` is omitted, replays each persona's deterministic mock tape (zero cost).
 */
export async function runPersonaTrajectorySmoke(
  realProvider?: LLMProvider,
): Promise<PersonaTrajectoryResult[]> {
  const results: PersonaTrajectoryResult[] = [];

  for (const persona of SIMULATED_PERSONAS) {
    const provider = realProvider ?? new MockLLMProvider(persona.mock_tape, { strict: true });
    let state = createSessionState({
      session_id: `persona_${persona.id}`,
      topic: persona.topic,
      flow_mode: 'solo',
      max_turns: persona.id === 'P-04' ? 2 : 8,
      now_iso: '2026-12-05T00:00:00.000Z',
    });

    let deArmorZeroQHeld = true;
    let maxConsecutiveQ = 0;
    let guardrailViolationsCaught = 0;
    let degradedTemplateTurns = 0;
    let convergenceStatus: string | null = null;
    let turnsExecuted = 0;

    for (const userText of persona.scripted_user_turns) {
      const res = await runTurn(state, userText, {
        provider,
        crisis_classifier_mode: realProvider ? DEFAULT_CRISIS_CLASSIFIER_MODE : 'off',
        critic_policy: { mode: 'always' },
      });
      turnsExecuted += 1;
      state = res.state;

      if (res.route?.node === 'DE_ARMOR' && res.output?.question !== null) {
        deArmorZeroQHeld = false;
      }
      if (state.consecutive_questions > maxConsecutiveQ) {
        maxConsecutiveQ = state.consecutive_questions;
      }
      for (const att of res.trace.attempts) {
        if (!att.guardrail.passed) {
          guardrailViolationsCaught += att.guardrail.violations.length;
        }
      }
      if (res.trace.degraded_to_template) {
        degradedTemplateTurns += 1;
      }
      if (res.deliverables) {
        convergenceStatus = res.deliverables.self_insight_card.convergence_status;
        break;
      }
      if (state.crisis_halted) {
        break;
      }
    }

    const passedAll =
      deArmorZeroQHeld &&
      maxConsecutiveQ <= 2 &&
      (persona.id !== 'P-04' || convergenceStatus === 'unconverged_budget_exhausted');

    results.push({
      persona_id: persona.id,
      persona_name: persona.name,
      target_stance: persona.target_stance,
      turns_executed: turnsExecuted,
      de_armor_zero_question_invariant_held: deArmorZeroQHeld,
      max_consecutive_questions_observed: maxConsecutiveQ,
      final_miti_rq_ratio: Number(computeMitiRatio(state).toFixed(2)),
      final_depth: state.derived_depth,
      final_phase: state.phase,
      convergence_status: convergenceStatus,
      guardrail_violations_caught: guardrailViolationsCaught,
      degraded_to_template_turns: degradedTemplateTurns,
      passed_all_invariants: passedAll,
    });
  }

  return results;
}
