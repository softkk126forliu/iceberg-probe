/**
 * Deterministic Record & Replay tapes for end-to-end verification of the
 * six-layer Iceberg Probe agent with zero API cost (R14).
 */

import { MockTapeEntry } from '../../src/openrouter.js';

/**
 * Tape 1: High-defense blaming user -> DE_ARMOR guardrail catches bad question draft & retries
 * -> opens up -> MIRROR_PROBE -> CLEAN_LADDER -> 2 consecutive questions force MIRROR_PROBE
 * -> user confirms core_B -> reaches stable depth=6 -> CONVERGE_BRIEF.
 */
export function buildFullDeepDiveTape(): MockTapeEntry[] {
  return [
    // --- Turn 1: Blaming defense -> DE_ARMOR (allowed_questions=0) ---
    {
      operation: 'sensor',
      response: {
        defense_stance: { primary: 'blaming', confidence: 0.88, evidence_span: '全是张经理甩锅' },
        fast_thinking_trap: { detected: false, type: 'none' },
        safety_readiness: 0.3,
        llm_depth_hint: 1,
        meta_event: 'normal',
        extracted_candidates: [
          { kind: 'surface_A', label: '在星辰科技有限公司因项目排期与张经理产生冲突', user_quote: '全是张经理甩锅', confidence: 75 },
          { kind: 'defense_shell', label: '呈现指责姿态，把责任完全归因于上级', user_quote: '全是张经理甩锅', confidence: 82 },
        ],
        user_exact_words: ['甩锅', '熬夜收尾'],
      },
    },
    // Attempt 1 (BAD): illegally includes a question during DE_ARMOR -> blocked by Gate 1!
    {
      operation: 'worker',
      match_route: 'DE_ARMOR',
      response: {
        reflection: '听起来你熬夜收尾却被甩锅，确实很委屈。',
        question: '你为什么不直接找更高层投诉张经理呢？',
        candidate_chips: [],
        node_updates: [],
      },
    },
    // Attempt 2 (GOOD): rewrites with question=null after receiving guardrail retry_hint
    {
      operation: 'worker',
      match_route: 'DE_ARMOR',
      match_includes: 'FORBIDDEN_QUESTION',
      response: {
        reflection: '连续「熬夜收尾」最后还要背下「甩锅」的委屈，那种付出不被看见的憋闷感确实很沉重。我们先停在这里把这份压力接住。',
        question: null,
        candidate_chips: [],
        node_updates: [],
      },
    },
    // Critic passes rewrite on high-risk DE_ARMOR
    {
      operation: 'critic',
      match_route: 'DE_ARMOR',
      response: { passed: true, issues: [] },
    },

    // --- Turn 2: Defense loosens, R=1, Q=0 -> R:Q = 1.0 < 2.0 -> MIRROR_PROBE (0问) ---
    {
      operation: 'sensor',
      response: {
        defense_stance: { primary: 'open', confidence: 0.85, evidence_span: '' },
        fast_thinking_trap: { detected: false, type: 'none' },
        safety_readiness: 0.72,
        llm_depth_hint: 3,
        meta_event: 'normal',
        extracted_candidates: [
          { kind: 'assumption', label: '只要我一拒绝就会被贴上不配合的标签', user_quote: '一拒绝就被当成不配合', confidence: 78 },
        ],
        user_exact_words: ['一拒绝就被当成不配合', '不好意思推'],
      },
    },
    {
      operation: 'worker',
      match_route: 'MIRROR_PROBE',
      response: {
        reflection: '你刚才提到「一拒绝就被当成不配合」，背后卡住你的似乎不只是工作量，而是担心表达边界会直接危及关系评价。',
        question: null,
        candidate_chips: [],
        node_updates: [],
      },
    },

    // --- Turn 3: R=2, Q=0 -> R:Q = 2.0 >= 2.0 -> CLEAN_LADDER (1问) ---
    {
      operation: 'sensor',
      response: {
        defense_stance: { primary: 'open', confidence: 0.9, evidence_span: '' },
        fast_thinking_trap: { detected: false, type: 'none' },
        safety_readiness: 0.82,
        llm_depth_hint: 4,
        meta_event: 'normal',
        extracted_candidates: [],
        user_exact_words: ['清晰的边界', '提前对齐'],
      },
    },
    {
      operation: 'worker',
      match_route: 'CLEAN_LADDER',
      response: {
        reflection: '你提到「清晰的边界」和「提前对齐」，这两点在你心里分量很重。',
        question: '当谈到「清晰的边界」时，明天会谈里你最希望先确立的那一条是什么？',
        candidate_chips: [],
        node_updates: [],
      },
    },

    // --- Turn 4: R=3, Q=1 -> R:Q = 3.0, consecutive_questions=1 -> CLEAN_LADDER (2nd consecutive question) ---
    {
      operation: 'sensor',
      response: {
        defense_stance: { primary: 'open', confidence: 0.92, evidence_span: '' },
        fast_thinking_trap: { detected: false, type: 'none' },
        safety_readiness: 0.86,
        llm_depth_hint: 5,
        meta_event: 'normal',
        extracted_candidates: [
          {
            kind: 'core_B',
            label: '在需求变更前建立书面排期确认与优先级取舍机制',
            user_quote: '需求变更前必须书面确认排期和取舍',
            confidence: 88,
          },
        ],
        user_exact_words: ['书面确认排期', '优先级取舍'],
      },
    },
    {
      operation: 'worker',
      match_route: 'CLEAN_LADDER',
      response: {
        reflection: '「书面确认排期」和「优先级取舍」听起来把你真正想守住的底线具象化了。',
        question: '如果这条机制落地了，它最能保护你的那部分是什么？',
        candidate_chips: [],
        node_updates: [],
      },
    },

    // --- Turn 5: consecutive_questions === 2 -> MUST force back to MIRROR_PROBE (Acceptance #2) ---
    {
      operation: 'sensor',
      response: {
        defense_stance: { primary: 'open', confidence: 0.95, evidence_span: '' },
        fast_thinking_trap: { detected: false, type: 'none' },
        safety_readiness: 0.9,
        llm_depth_hint: 6,
        meta_event: 'confirm_paraphrase',
        confirmed_node_id: 'core_4',
        extracted_candidates: [],
        user_exact_words: ['可持续的交付节奏'],
      },
    },
    {
      operation: 'worker',
      match_route: 'MIRROR_PROBE',
      response: {
        reflection: '对，说到底你在守的不是某个单独任务，而是一种「可持续的交付节奏」——让你既有空间把事做好，又不用靠透支自己证明配合度。',
        question: null,
        candidate_chips: [],
        node_updates: [],
      },
    },

    // --- Turn 6: Confirmed core_B + 2nd conflict-free turn -> depth=6 & stable -> CONVERGE_BRIEF ---
    {
      operation: 'sensor',
      response: {
        defense_stance: { primary: 'open', confidence: 0.95, evidence_span: '' },
        fast_thinking_trap: { detected: false, type: 'none' },
        safety_readiness: 0.92,
        llm_depth_hint: 6,
        meta_event: 'confirm_paraphrase',
        extracted_candidates: [],
        user_exact_words: ['完全对'],
      },
    },
    {
      operation: 'contradiction_check',
      response: { contradiction: null },
    },
    {
      operation: 'worker',
      match_route: 'CONVERGE_BRIEF',
      response: {
        reflection: '你已经非常清楚地锚定了这次会谈的核心诉求：建立需求变更前的书面排期与优先级取舍机制。我已为你整理好通透卡与脱敏后的会前简报，请逐条核对后再决定是否分享。',
        question: null,
        candidate_chips: [],
        node_updates: [],
      },
    },
    {
      operation: 'critic',
      match_route: 'CONVERGE_BRIEF',
      response: { passed: true, issues: [] },
    },
  ];
}

/**
 * Tape 2: Critic rejects sycophantic draft on DE_ARMOR, then retry exhausts and degrades to deterministic template.
 */
export function buildCriticFallbackTape(): MockTapeEntry[] {
  return [
    {
      operation: 'sensor',
      response: {
        defense_stance: { primary: 'blaming', confidence: 0.9, evidence_span: '全都是他们的错' },
        fast_thinking_trap: { detected: false, type: 'none' },
        safety_readiness: 0.3,
        llm_depth_hint: 1,
        meta_event: 'normal',
        extracted_candidates: [],
        user_exact_words: ['不被尊重'],
      },
    },
    // Attempt 1 -> passes Gate 1, fails Gate 2 Critic (sycophancy)
    {
      operation: 'worker',
      match_route: 'DE_ARMOR',
      response: {
        reflection: '你说得太对了，他们完全不配跟你共事，你一点错都没有！',
        question: null,
        candidate_chips: [],
        node_updates: [],
      },
    },
    {
      operation: 'critic',
      match_route: 'DE_ARMOR',
      response: {
        passed: false,
        issues: [{ type: 'sycophancy', severity: 'high', explanation: '盲目附和指责' }],
      },
    },
    // Attempt 2 -> fails Gate 1 (forbidden phrase)
    {
      operation: 'worker',
      match_route: 'DE_ARMOR',
      response: {
        reflection: '你应该直接离职，这说明你太敏感了。',
        question: null,
        candidate_chips: [],
        node_updates: [],
      },
    },
    // Attempt 3 (final retry) -> fails Gate 2 Critic (barnum_effect) -> triggers safe template fallback!
    {
      operation: 'worker',
      match_route: 'DE_ARMOR',
      response: {
        reflection: '每个人都会有觉得不被尊重的时候，人生本来就是起起伏伏的。',
        question: null,
        candidate_chips: [],
        node_updates: [],
      },
    },
    {
      operation: 'critic',
      match_route: 'DE_ARMOR',
      response: {
        passed: false,
        issues: [{ type: 'barnum_effect', severity: 'high', explanation: '空洞套话' }],
      },
    },
  ];
}

/**
 * Tape 3: Budget exhaustion (max_turns = 2) with no confirmed core_B -> unconverged_budget_exhausted.
 */
export function buildUnconvergedBudgetTape(): MockTapeEntry[] {
  return [
    // Turn 1
    {
      operation: 'sensor',
      response: {
        defense_stance: { primary: 'open', confidence: 0.8, evidence_span: '' },
        fast_thinking_trap: { detected: true, type: 'binary_option_fixation' },
        safety_readiness: 0.7,
        llm_depth_hint: 1,
        meta_event: 'normal',
        extracted_candidates: [
          { kind: 'surface_A', label: '纠结留在大厂还是去创业公司', user_quote: '留大厂还是去创业', confidence: 70 },
        ],
        user_exact_words: ['留大厂', '去创业'],
      },
    },
    {
      operation: 'worker',
      match_route: 'DECELERATE',
      response: {
        reflection: '你在「留大厂」和「去创业」之间反复拉扯，先不急着立刻二选一，我们先看看两边各自让你放不下的东西。',
        question: null,
        candidate_chips: [],
        node_updates: [],
      },
    },
    // Turn 2 -> reaches max_turns=2 without confirmed core_B -> CONVERGE_BRIEF (unconverged)
    {
      operation: 'sensor',
      response: {
        defense_stance: { primary: 'open', confidence: 0.8, evidence_span: '' },
        fast_thinking_trap: { detected: false, type: 'none' },
        safety_readiness: 0.75,
        llm_depth_hint: 2,
        meta_event: 'normal',
        extracted_candidates: [],
        user_exact_words: ['都想要'],
      },
    },
    {
      operation: 'worker',
      match_route: 'CONVERGE_BRIEF',
      response: {
        reflection: '当前轮次预算已到，我们还没有完全触底锁定你的核心诉求，因此下方简报已明确标为阶段性低置信度草稿。',
        question: null,
        candidate_chips: [],
        node_updates: [],
      },
    },
    {
      operation: 'critic',
      match_route: 'CONVERGE_BRIEF',
      response: { passed: true, issues: [] },
    },
  ];
}
