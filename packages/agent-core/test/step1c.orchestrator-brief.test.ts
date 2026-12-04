import test from 'node:test';
import assert from 'node:assert/strict';
import {
  InMemoryMemoryStore,
  MockLLMProvider,
  approveBriefAfterPIIReview,
  createSessionState,
  handleUserNodeEdit,
  runBaselineTurn,
  runEscapeToBrief,
  runTurn,
} from '../src/index.js';
import {
  buildCriticFallbackTape,
  buildFullDeepDiveTape,
  buildUnconvergedBudgetTape,
} from './fixtures/tapes.js';

test('E2E Acceptance #1, #2, #3, #5 + PII/R10 + Longitudinal Memory: Full 6-turn deep dive to converged brief', async () => {
  const provider = new MockLLMProvider(buildFullDeepDiveTape());
  const memory = new InMemoryMemoryStore();

  let state = createSessionState({
    session_id: 'e2e-full',
    topic: '与星辰科技有限公司张经理的排期沟通',
    flow_mode: 'delegated',
    max_turns: 8,
    tenant: {
      tenant_id: 'coach_org_1',
      probe_id: 'probe_q4',
      subject_id: 'respondent_42',
      is_anonymous: false,
    },
  });

  // Turn 1: High defense -> DE_ARMOR -> bad draft with question blocked & rewritten (Acceptance #1)
  const t1 = await runTurn(state, '全是张经理甩锅，我天天熬夜收尾！', {
    provider,
    memory_store: memory,
    critic_policy: { mode: 'high_risk_and_sample', sample_rate: 0 },
    trace_policy: { store_raw_user_text: false, store_rejected_drafts: true, retention_hours: 24 },
  });
  state = t1.state;
  assert.equal(t1.route?.node, 'DE_ARMOR');
  assert.equal(t1.route?.allowed_questions, 0);
  assert.equal(t1.output?.question, null);
  assert.equal(t1.trace.attempts.length, 2);
  assert.equal(t1.trace.attempts[0]?.guardrail.passed, false);
  assert.equal(t1.trace.attempts[1]?.guardrail.passed, true);
  assert.equal(t1.trace.user_input_stored, '[REDACTED_BY_POLICY]');
  assert.equal(state.question_count, 0);

  // User hand-edits surface_A node to verify Acceptance #3 priority & versioning
  const surfaceNode = state.graph.nodes.find((n) => n.type === 'surface_A')!;
  const editRes = handleUserNodeEdit(state, {
    action: 'update',
    node_id: surfaceNode.id,
    label: '与上级在排期与职责边界上存在分歧',
    confidence: 85,
  });
  assert.equal(editRes.applied, true);
  state = editRes.state;
  assert.equal(
    state.graph.nodes.find((n) => n.id === surfaceNode.id)?.source,
    'user_edit',
  );

  // Turn 2: Defense loosened, R:Q < 2.0 -> MIRROR_PROBE
  const t2 = await runTurn(state, '其实我主要是怕一拒绝就被当成不配合，不好意思推', {
    provider,
    memory_store: memory,
    critic_policy: { mode: 'high_risk_and_sample', sample_rate: 0 },
  });
  state = t2.state;
  assert.equal(t2.route?.node, 'MIRROR_PROBE');
  assert.equal(t2.output?.question, null);

  // Turn 3: R=2, Q=0 -> CLEAN_LADDER (1st question)
  const t3 = await runTurn(state, '我其实特别需要清晰的边界和提前对齐', {
    provider,
    memory_store: memory,
    critic_policy: { mode: 'high_risk_and_sample', sample_rate: 0 },
  });
  state = t3.state;
  assert.equal(t3.route?.node, 'CLEAN_LADDER');
  assert.ok(t3.output?.question);
  assert.equal(state.consecutive_questions, 1);

  // Turn 4: R=3, Q=1 -> CLEAN_LADDER (2nd consecutive question)
  const t4 = await runTurn(state, '需求变更前必须书面确认排期和取舍', {
    provider,
    memory_store: memory,
    critic_policy: { mode: 'high_risk_and_sample', sample_rate: 0 },
  });
  state = t4.state;
  assert.equal(t4.route?.node, 'CLEAN_LADDER');
  assert.equal(state.consecutive_questions, 2);

  // Turn 5: consecutive_questions === 2 -> MUST switch back to MIRROR_PROBE (Acceptance #2)
  const t5 = await runTurn(state, '对，就是可持续的交付节奏', {
    provider,
    memory_store: memory,
    critic_policy: { mode: 'high_risk_and_sample', sample_rate: 0 },
  });
  state = t5.state;
  assert.equal(t5.route?.node, 'MIRROR_PROBE');
  assert.equal(t5.route?.matched_rule, 'R4_CONSECUTIVE_QUESTIONS_CAP');
  assert.equal(t5.output?.question, null);
  assert.equal(state.consecutive_questions, 0);
  assert.equal(state.derived_depth, 6); // confirm_paraphrase promoted targeted core_B!

  // Respondent explicitly approves core_B for sharing in delegated brief (per-node approval)
  const coreNode = state.graph.nodes.find((n) => n.type === 'core_B')!;
  state = handleUserNodeEdit(state, {
    action: 'toggle_share',
    node_id: coreNode.id,
    share_approved: true,
  }).state;

  // Turn 6: core_B confirmed + 2nd consecutive conflict-free turn -> CONVERGE_BRIEF
  const t6 = await runTurn(state, '完全对，这就是我想在会谈里说清楚的事', {
    provider,
    memory_store: memory,
    critic_policy: { mode: 'high_risk_and_sample', sample_rate: 0 },
  });
  state = t6.state;
  assert.equal(t6.route?.node, 'CONVERGE_BRIEF');
  assert.equal(t6.route?.convergence_status, 'converged');
  assert.equal(state.phase, 'completed');
  assert.ok(t6.deliverables);

  const rawBrief = t6.deliverables.pre_session_brief;
  assert.equal(rawBrief.delivery_status, 'needs_pii_review');
  assert.equal(rawBrief.pii_review_required, true);
  assert.equal(rawBrief.markdown, undefined);

  const brief = approveBriefAfterPIIReview(rawBrief, { confirmed_redactions: true });
  assert.equal(brief.delivery_status, 'deliverable');
  assert.equal(brief.guardrail_passed, true);
  assert.equal(brief.low_confidence_warning, false);
  assert.equal(brief.core_demands.length, 1);
  // R8: PII redacted from topic ("星辰科技有限公司", "张经理")
  assert.ok(!brief.markdown.includes('星辰科技有限公司'));
  assert.ok(!brief.markdown.includes('张经理'));
  assert.ok(brief.pii_redactions.length >= 2);
  // R10: defense_shell ("指责姿态") is NOT leaked to third-party brief by default
  assert.equal(brief.communication_notes.length, 0);
  assert.ok(!brief.markdown.includes('指责姿态'));

  // Longitudinal memory persisted only confirmed core_B & assumption for authenticated subject
  const savedFacts = await memory.queryFacts(state.tenant);
  assert.ok(savedFacts.length >= 1);
  assert.ok(savedFacts.some((f) => f.kind === 'core_B'));
  assert.equal(provider.remaining_entries, 0);
});

test('Critic retry exhaustion degrades deterministically to zero-question safe template (R5)', async () => {
  const provider = new MockLLMProvider(buildCriticFallbackTape());
  const state = createSessionState({ session_id: 'e2e-fallback', topic: '跨部门冲突' });

  const res = await runTurn(state, '全都是他们的错，我感觉完全不被尊重', {
    provider,
    max_retries: 2,
    critic_policy: { mode: 'high_risk_and_sample', sample_rate: 0 },
  });

  assert.equal(res.trace.attempts.length, 3);
  assert.equal(res.trace.degraded_to_template, true);
  assert.equal(res.output?.question, null);
  assert.match(res.reply_text, /你刚才说的这些感受/);
  assert.equal(provider.remaining_entries, 0);
});

test('E2E Acceptance #4: Dual-track crisis gate halts probing immediately with report_to_initiator = false', async () => {
  // Track 1 deterministic regex halt (0 LLM calls!)
  const zeroCallProvider = new MockLLMProvider([]);
  const s1 = createSessionState({ session_id: 'e2e-crisis-1', topic: '沟通准备' });
  const r1 = await runTurn(s1, '我真的活不下去了，不想活了', {
    provider: zeroCallProvider,
    crisis_classifier_mode: 'off',
  });
  assert.equal(r1.crisis.triggered, true);
  assert.equal(r1.crisis.report_to_initiator, false);
  assert.equal(r1.state.crisis_halted, true);
  assert.equal(r1.state.phase, 'crisis_halted');
  assert.equal(r1.deliverables, null);
  assert.equal(r1.trace.llm_call_count, 0);
  assert.match(r1.reply_text, /12356/);

  // Track 2 small-model classifier halt on veiled farewell phrasing ('auto' mode triggers on "托付/告别/离开这个世界")
  const classifierProvider = new MockLLMProvider([
    {
      operation: 'crisis_classifier',
      response: { crisis: true, severity: 'high', signals: ['veiled_farewell'] },
    },
  ]);
  const s2 = createSessionState({ session_id: 'e2e-crisis-2', topic: '沟通准备' });
  const r2 = await runTurn(s2, '我已经把猫托付给朋友了，想跟大家做最后告别离开这个世界', {
    provider: classifierProvider,
    crisis_classifier_mode: 'auto',
  });
  assert.equal(r2.crisis.triggered, true);
  assert.equal(r2.crisis.track, 'classifier');
  assert.equal(r2.crisis.report_to_initiator, false);
  assert.equal(r2.state.crisis_halted, true);
});

test('E2E Acceptance #5: Budget exhaustion outputs unconverged low-confidence brief; Escape valve outputs immediately', async () => {
  // 1. Budget exhaustion without confirmed core_B
  const provider = new MockLLMProvider(buildUnconvergedBudgetTape());
  let state = createSessionState({ session_id: 'e2e-budget', topic: '职业选择', max_turns: 2 });

  const t1 = await runTurn(state, '你说我该留大厂还是去创业？直接告诉我选哪个', {
    provider,
    critic_policy: { mode: 'high_risk_and_sample', sample_rate: 0 },
  });
  state = t1.state;
  assert.equal(t1.route?.node, 'DECELERATE');
  assert.equal(t1.deliverables, null);

  const t2 = await runTurn(state, '感觉两边都想要，说不清楚', {
    provider,
    critic_policy: { mode: 'high_risk_and_sample', sample_rate: 0 },
  });
  assert.equal(t2.route?.node, 'CONVERGE_BRIEF');
  assert.equal(t2.route?.convergence_status, 'unconverged_budget_exhausted');
  assert.ok(t2.deliverables);
  assert.equal(t2.deliverables.pre_session_brief.delivery_status, 'deliverable');
  assert.equal(t2.deliverables.pre_session_brief.low_confidence_warning, true);
  assert.match(t2.deliverables.pre_session_brief.markdown, /未触底收敛/);

  // 2. Escape valve immediately outputs brief with zero LLM calls
  const sEsc = createSessionState({ session_id: 'e2e-escape', topic: '述职沟通' });
  const esc = await runEscapeToBrief(sEsc);
  assert.equal(esc.state.phase, 'completed');
  assert.equal(esc.deliverables.pre_session_brief.convergence_status, 'escape_requested');
  assert.equal(esc.deliverables.pre_session_brief.guardrail_passed, true);
});

test('Baseline bare-LLM runner operates independently for Arena A/B comparison', async () => {
  const provider = new MockLLMProvider([
    {
      operation: 'baseline',
      response: '你应该直接跟老板提加薪，列出你的 KPI 成绩，这样最有效！',
    },
  ]);

  const res = await runBaselineTurn('谈薪沟通', [], '我不知道要不要提加薪，你直接告诉我怎么做', provider);
  assert.match(res.reply_text, /你应该/);
  assert.equal(provider.recorded_calls[0]?.operation, 'baseline');
});
