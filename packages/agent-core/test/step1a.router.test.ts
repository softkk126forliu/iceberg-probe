import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyDiagnosisToState,
  applyUserNodeEdit,
  createSessionState,
  requestEscapeValve,
} from '../src/state.js';
import { routeTurn } from '../src/router.js';
import { SessionState, TurnDiagnosis } from '../src/types.js';

function diag(overrides: Partial<TurnDiagnosis> = {}): TurnDiagnosis {
  return {
    defense_stance: { primary: 'open', confidence: 0.9, evidence_span: '' },
    fast_thinking_trap: { detected: false, type: 'none' },
    safety_readiness: 0.8,
    llm_depth_hint: 2,
    meta_event: 'normal',
    extracted_candidates: [],
    user_exact_words: [],
    contradiction: null,
    ...overrides,
  };
}

function openStateWithGoodMiti(): SessionState {
  const s = createSessionState({ session_id: 'r-test', topic: '职业抉择', max_turns: 8 });
  s.reflection_count = 4;
  s.question_count = 1;
  s.rolling_window = [
    { reflected: true, questioned: false },
    { reflected: true, questioned: false },
    { reflected: true, questioned: true },
    { reflected: true, questioned: false },
  ];
  return s;
}

test('DE_ARMOR has higher priority than DECELERATE, hard-locks 0 questions, and exits after max consecutive turns (R4)', () => {
  const s = openStateWithGoodMiti();
  const bothDefenseAndTrap = diag({
    defense_stance: { primary: 'blaming', confidence: 0.85, evidence_span: '全是他们的错' },
    fast_thinking_trap: { detected: true, type: 'demanding_instant_answer' },
    safety_readiness: 0.35,
  });

  const d1 = routeTurn(s, bothDefenseAndTrap);
  assert.equal(d1.node, 'DE_ARMOR');
  assert.equal(d1.allowed_questions, 0);

  // After 2 consecutive DE_ARMOR turns, exit condition routes to SCAFFOLD_CHIPS
  s.consecutive_de_armor = 2;
  const dExit = routeTurn(s, bothDefenseAndTrap);
  assert.equal(dExit.node, 'SCAFFOLD_CHIPS');
  assert.equal(dExit.allowed_questions, 0);
  assert.equal(dExit.matched_rule, 'R1_DE_ARMOR_EXIT_TO_CHIPS');
});

test('Hysteresis latch and low-confidence defense degrade prevent boundary jitter (R3)', () => {
  const s = openStateWithGoodMiti();

  // Low confidence defense with sufficient readiness does NOT hard-lock DE_ARMOR
  const lowConf = diag({
    defense_stance: { primary: 'super_reasonable', confidence: 0.4, evidence_span: '' },
    safety_readiness: 0.7,
  });
  const dLow = routeTurn(s, lowConf);
  assert.equal(dLow.node, 'CLEAN_LADDER');

  // Hysteresis: when de_armor_latched is true, readiness=0.58 (<0.62) stays in DE_ARMOR
  s.de_armor_latched = true;
  const boundary = diag({ safety_readiness: 0.58 });
  assert.equal(routeTurn(s, boundary).node, 'DE_ARMOR');

  // Once readiness >= 0.62 and open, exits DE_ARMOR
  const cleared = diag({ safety_readiness: 0.65 });
  assert.equal(routeTurn(s, cleared).node, 'CLEAN_LADDER');
});

test('DECELERATE locks 0 questions on binary fixation or instant answer demand', () => {
  const s = openStateWithGoodMiti();
  const res = routeTurn(
    s,
    diag({ fast_thinking_trap: { detected: true, type: 'binary_option_fixation' } }),
  );
  assert.equal(res.node, 'DECELERATE');
  assert.equal(res.allowed_questions, 0);
});

test('MIRROR_PROBE enforces rolling R:Q >= 2:1 and consecutive_questions < 2 (R10)', () => {
  const s = createSessionState({ session_id: 'miti', topic: '复盘' });
  s.rolling_window = [
    { reflected: true, questioned: true },
    { reflected: false, questioned: true },
  ];
  const dLowRatio = routeTurn(s, diag());
  assert.equal(dLowRatio.node, 'MIRROR_PROBE');
  assert.equal(dLowRatio.allowed_questions, 0);
  assert.equal(dLowRatio.matched_rule, 'R4_MITI_RATIO_FLOOR');

  const s2 = openStateWithGoodMiti();
  s2.consecutive_questions = 2;
  const dConsec = routeTurn(s2, diag());
  assert.equal(dConsec.node, 'MIRROR_PROBE');
  assert.equal(dConsec.allowed_questions, 0);
  assert.equal(dConsec.matched_rule, 'R4_CONSECUTIVE_QUESTIONS_CAP');
});

test('TENSION_CALIBRATE triggers on high-confidence contradiction against active node before CLEAN_LADDER (R12)', () => {
  let s = openStateWithGoodMiti();
  s = applyUserNodeEdit(s, { action: 'add', type: 'assumption', label: '我最在乎工作生活平衡' }).state;
  const nodeId = s.graph.nodes[0]!.id;

  const d = routeTurn(
    s,
    diag({
      contradiction: {
        node_id: nodeId,
        confidence: 0.88,
        reason: 'now saying willing to work 996 for title',
        user_quote: '为了这个头衔我可以天天加班',
      },
    }),
  );
  assert.equal(d.node, 'TENSION_CALIBRATE');
  assert.equal(d.allowed_questions, 0);
});

test('Escape valve, budget exhaustion (unconverged vs converged), and depth=6 fallback (R5, R7)', () => {
  // 1. Escape valve immediately converges
  let s1 = openStateWithGoodMiti();
  s1 = requestEscapeValve(s1);
  const dEscape = routeTurn(s1, diag());
  assert.equal(dEscape.node, 'CONVERGE_BRIEF');
  assert.equal(dEscape.convergence_status, 'escape_requested');

  // 2. Budget exhaustion without stable core_B -> unconverged_budget_exhausted
  const s2 = openStateWithGoodMiti();
  s2.turn_count = 7; // next turn is turn 8 === max_turns
  const dExhaust = routeTurn(s2, diag());
  assert.equal(dExhaust.node, 'CONVERGE_BRIEF');
  assert.equal(dExhaust.convergence_status, 'unconverged_budget_exhausted');

  // 3. Depth=6 but unstable core_B (only 1 turn) -> default fallback MIRROR_PROBE
  let s3 = openStateWithGoodMiti();
  s3 = applyUserNodeEdit(s3, { action: 'add', type: 'core_B', label: '需要清晰的授权边界' }).state;
  s3 = applyDiagnosisToState(s3, '是的', diag());
  assert.equal(s3.derived_depth, 6);
  assert.equal(s3.core_b_stable_turns, 1);
  const dFallback = routeTurn(s3, diag());
  assert.equal(dFallback.node, 'MIRROR_PROBE');
  assert.equal(dFallback.fallback_used, true);

  // 4. One more conflict-free turn -> stable -> CONVERGE_BRIEF (converged)
  s3 = applyDiagnosisToState(s3, '确认无误', diag());
  const dConv = routeTurn(s3, diag());
  assert.equal(dConv.node, 'CONVERGE_BRIEF');
  assert.equal(dConv.convergence_status, 'converged');
});

test('Non-happy-path meta events populate guidance and deny_paraphrase routes to MIRROR_PROBE (R13)', () => {
  const s = openStateWithGoodMiti();
  const deny = routeTurn(s, diag({ meta_event: 'deny_paraphrase' }));
  assert.equal(deny.node, 'MIRROR_PROBE');
  assert.equal(deny.allowed_questions, 0);
  assert.ok(deny.meta_guidance?.includes('否认'));

  const counter = routeTurn(s, diag({ meta_event: 'counter_question' }));
  assert.ok(counter.meta_guidance?.includes('反问'));
});
