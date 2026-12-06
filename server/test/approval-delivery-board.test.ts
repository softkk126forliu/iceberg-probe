/**
 * Step 3c Respondent Per-Node Approval, WYSIWYG PII Redaction, R10 Label Neutralization,
 * R7 Workplace Safeguards, Withdrawal, Initiator Dashboard, Tenant-Isolated Search & v4 DB Constraints.
 *
 * Strictly zero real LLM API calls — deterministic Mock provider only.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { LLMRequest, LLMResponse } from '@iceberg/agent-core';
import { createIcebergServer } from '../src/index.js';

function makeRichNodeProvider(extractedNodes: Array<{
  kind: 'surface_A' | 'defense_shell' | 'assumption' | 'tension' | 'core_B';
  label: string;
  user_quote: string;
  confidence: number;
}>) {
  return {
    name: 'step3c-mock-provider',
    async complete(req: LLMRequest): Promise<LLMResponse> {
      if (req.operation === 'crisis_classifier') {
        return {
          content: JSON.stringify({ crisis: false, severity: 'none', signals: [] }),
          model: 'deepseek/deepseek-v3.2',
          usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60, latency_ms: 5, estimated_cost_usd: 0.0001 },
        };
      }
      if (req.operation === 'sensor') {
        return {
          content: JSON.stringify({
            defense_stance: { primary: 'open', confidence: 0.85, evidence_span: 'span' },
            fast_thinking_trap: { detected: false, type: 'none' },
            safety_readiness: 0.8,
            llm_depth_hint: 5,
            meta_event: 'normal',
            extracted_candidates: extractedNodes,
            user_exact_words: ['对齐'],
          }),
          model: 'deepseek/deepseek-v3.2',
          usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110, latency_ms: 8, estimated_cost_usd: 0.0001 },
        };
      }
      if (req.operation === 'worker') {
        return {
          content: JSON.stringify({
            reflection: '听起来你希望把核心期待与协作边界先理顺清楚。',
            question: null,
            candidate_chips: [],
            node_updates: [],
          }),
          model: 'anthropic/claude-sonnet-4',
          usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130, latency_ms: 10, estimated_cost_usd: 0.0005 },
        };
      }
      return {
        content: JSON.stringify({ passed: true, issues: [] }),
        model: 'deepseek/deepseek-v3.2',
        usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50, latency_ms: 4, estimated_cost_usd: 0.0001 },
      };
    },
  };
}

test('Closed loop: unapproved invisible (404), per-node edit (R16) & hide, R10 neutralization, withdrawal (no-store) & retention purge', async () => {
  let clock = '2026-12-05T10:00:00.000Z';
  const rawQuoteCanary = '昨晚我在三号会议室跟老板拍桌子说不干了这件事不要告诉任何人';
  const hiddenNodeCanary = 'SECRET_HIDDEN_ASSUMPTION_NEVER_LEAK_8888';

  const provider = makeRichNodeProvider([
    {
      kind: 'core_B',
      label: '希望明确季度交付优先级与书面决策边界',
      user_quote: rawQuoteCanary,
      confidence: 86,
    },
    {
      kind: 'assumption',
      label: '跨团队依赖需要提前一周书面确认',
      user_quote: rawQuoteCanary,
      confidence: 80,
    },
    {
      kind: 'assumption',
      label: hiddenNodeCanary,
      user_quote: rawQuoteCanary,
      confidence: 75,
    },
    {
      kind: 'defense_shell',
      label: '回避型防御姿态与敏感点：担心被单方面指责',
      user_quote: rawQuoteCanary,
      confidence: 72,
    },
    {
      kind: 'tension',
      label: '研发质量保障与临时上线日期之间的资源冲突',
      user_quote: rawQuoteCanary,
      confidence: 78,
    },
  ]);

  const srv = createIcebergServer({
    provider,
    quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
    deliveryRetentionDays: 14,
    nowIso: () => clock,
  });
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'Alice' });
    const created = srv.db.forInitiator(initA.initiator.id).createProbe({
      topic: 'Q1 研发排期与协作对齐',
    });

    // 1. Before redemption: dashboard shows `pending` (待填写), brief returns uniform 404
    const dash0 = await fetch(`${baseUrl}/api/dashboard/probes`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(dash0.status, 200);
    assert.match(dash0.headers.get('cache-control') ?? '', /no-store/);
    const dash0Json = (await dash0.json()) as { probes: Array<{ progress_status: string; progress_label: string; has_approved_brief: boolean }> };
    assert.equal(dash0Json.probes[0]!.progress_status, 'pending');
    assert.equal(dash0Json.probes[0]!.progress_label, '待填写');
    assert.equal(dash0Json.probes[0]!.has_approved_brief, false);

    // 2. Redeem + complete 1 dialogue turn (creates all 5 nodes)
    const red = srv.db.redeemShortLink(created.short_link.token);
    assert.equal(red.ok, true);
    if (!red.ok) throw new Error('expected ok');
    const { session_id: sesId, session_token: sesTok } = red.response;

    const turnRes = await fetch(`${baseUrl}/api/sessions/${sesId}/turns`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sesTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `我想聊聊排期。${rawQuoteCanary}` }),
    });
    assert.equal(turnRes.status, 200);

    // 3. Unapproved draft MUST be completely invisible to initiator (uniform 404, NOT masked!)
    const briefBefore = await fetch(`${baseUrl}/api/probes/${created.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(briefBefore.status, 404);
    assert.match(briefBefore.headers.get('cache-control') ?? '', /no-store/);
    const briefBeforeText = await briefBefore.text();
    assert.ok(!briefBeforeText.includes('季度交付优先级'));
    assert.ok(!briefBeforeText.includes(hiddenNodeCanary));
    assert.ok(!briefBeforeText.includes(rawQuoteCanary));

    const dash1 = await fetch(`${baseUrl}/api/dashboard/probes`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    const dash1Json = (await dash1.json()) as { probes: Array<{ progress_status: string; progress_label: string; has_approved_brief: boolean }> };
    assert.equal(dash1Json.probes[0]!.progress_status, 'in_progress');
    assert.equal(dash1Json.probes[0]!.progress_label, '梳理中');
    assert.equal(dash1Json.probes[0]!.has_approved_brief, false);

    // 4. Respondent inspects editable nodes via GET /approval
    const apStateRes = await fetch(`${baseUrl}/api/sessions/${sesId}/approval`, {
      headers: { Authorization: `Bearer ${sesTok}` },
    });
    assert.equal(apStateRes.status, 200);
    const apState = (await apStateRes.json()) as {
      approval_status: string;
      state_version: number;
      compliance_notice: { legal_review_status: string; raw_dialogue_shared: boolean };
      nodes: Array<{
        node_key: string;
        node_type: string;
        label: string;
        version: number;
        share_approved: boolean;
        r10_notice: string | null;
      }>;
    };
    assert.equal(apState.approval_status, 'unapproved');
    assert.equal(apState.compliance_notice.legal_review_status, 'pending_legal_review');
    assert.equal(apState.compliance_notice.raw_dialogue_shared, false);
    // Default ALL unapproved
    assert.ok(apState.nodes.every((n) => n.share_approved === false));
    const defenseNode = apState.nodes.find((n) => n.node_type === 'defense_shell')!;
    assert.ok(defenseNode.r10_notice !== null, 'defense_shell node must show explicit R10 notice');

    const coreNode = apState.nodes.find((n) => n.node_type === 'core_B')!;
    const keptAssumption = apState.nodes.find((n) => n.node_type === 'assumption' && n.label !== hiddenNodeCanary)!;
    const hiddenAssumption = apState.nodes.find((n) => n.label === hiddenNodeCanary)!;
    const tensionNode = apState.nodes.find((n) => n.node_type === 'tension')!;

    // 5. Respondent edits core_B, approves keptAssumption + tension, HIDES hiddenAssumption & defense_shell!
    // First test omitting explicit_consent -> rejected 400!
    const noConsent = await fetch(`${baseUrl}/api/sessions/${sesId}/approval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sesTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        explicit_consent: false,
        expected_state_version: apState.state_version,
        node_decisions: [{ node_key: coreNode.node_key, share_approved: true }],
      }),
    });
    assert.equal(noConsent.status, 400);

    const editedCoreLabel = '希望建立双周优先级复核与书面变更确认机制';
    const submitRes = await fetch(`${baseUrl}/api/sessions/${sesId}/approval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sesTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        explicit_consent: true,
        expected_state_version: apState.state_version,
        node_decisions: [
          { node_key: coreNode.node_key, share_approved: true, edited_label: editedCoreLabel },
          { node_key: keptAssumption.node_key, share_approved: true },
          { node_key: hiddenAssumption.node_key, share_approved: false },
          { node_key: defenseNode.node_key, share_approved: false },
          { node_key: tensionNode.node_key, share_approved: true },
        ],
      }),
    });
    assert.equal(submitRes.status, 200);
    const submitJson = (await submitRes.json()) as { state_version: number };

    // Verify R16 manual edit versioning in DB (`version = 2`, `status = 'edited'`, `source = 'user_edit'`, `node_edit_revisions` row)
    const raw = srv.db.getTestOnlyRawHandle();
    const editedRow = raw
      .prepare('SELECT label, status, source, version, share_approved FROM iceberg_nodes WHERE session_id = ? AND node_key = ?')
      .get(sesId, coreNode.node_key) as {
      label: string;
      status: string;
      source: string;
      version: number;
      share_approved: number;
    };
    assert.equal(editedRow.label, editedCoreLabel);
    assert.equal(editedRow.status, 'edited');
    assert.equal(editedRow.source, 'user_edit');
    assert.equal(editedRow.version, 2);
    assert.equal(editedRow.share_approved, 1);

    const revRows = raw
      .prepare('SELECT previous_label, new_label, version, source FROM node_edit_revisions WHERE session_id = ?')
      .all(sesId) as Array<{ previous_label: string; new_label: string; version: number; source: string }>;
    assert.equal(revRows.length, 1);
    assert.equal(revRows[0]!.new_label, editedCoreLabel);
    assert.equal(revRows[0]!.version, 2);
    assert.equal(revRows[0]!.source, 'user_edit');

    // 6. Initiator now reads approved brief -> contains ONLY edited core + keptAssumption + tension; ZERO hidden/defense/rawQuote!
    const briefAfter = await fetch(`${baseUrl}/api/probes/${created.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(briefAfter.status, 200);
    assert.match(briefAfter.headers.get('cache-control') ?? '', /no-store/);
    const briefAfterText = await briefAfter.text();
    assert.ok(briefAfterText.includes(editedCoreLabel));
    assert.ok(briefAfterText.includes('跨团队依赖需要提前一周书面确认'));
    assert.ok(!briefAfterText.includes(hiddenNodeCanary));
    assert.ok(!briefAfterText.includes(rawQuoteCanary));
    assert.ok(!briefAfterText.includes('回避型'));
    assert.ok(!briefAfterText.includes('防御姿态'));
    assert.ok(!briefAfterText.includes('敏感点'));

    // 7. Re-approve WITH defense_shell explicitly checked -> neutralized into neutral communication tip (R10), ZERO clinical words!
    const reApproveDefense = await fetch(`${baseUrl}/api/sessions/${sesId}/approval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sesTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        explicit_consent: true,
        expected_state_version: submitJson.state_version,
        node_decisions: [
          { node_key: coreNode.node_key, share_approved: true },
          { node_key: defenseNode.node_key, share_approved: true },
        ],
      }),
    });
    assert.equal(reApproveDefense.status, 200);
    const briefWithNeutralTip = await fetch(`${baseUrl}/api/probes/${created.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    const briefWithNeutralText = await briefWithNeutralTip.text();
    assert.ok(briefWithNeutralText.includes('沟通协作参考（经受访者核准）'));
    assert.ok(!briefWithNeutralText.includes('回避型'));
    assert.ok(!briefWithNeutralText.includes('防御姿态'));
    assert.ok(!briefWithNeutralText.includes('敏感点'));

    // 8. Respondent withdraws approval -> initiator IMMEDIATELY gets 404 with no-store & dashboard reverts to in_progress!
    const withdrawRes = await fetch(`${baseUrl}/api/sessions/${sesId}/approval/withdraw`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sesTok}` },
    });
    assert.equal(withdrawRes.status, 200);
    const withdrawJson = (await withdrawRes.json()) as { state_version: number };

    const briefAfterWithdraw = await fetch(`${baseUrl}/api/probes/${created.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(briefAfterWithdraw.status, 404);
    assert.match(briefAfterWithdraw.headers.get('cache-control') ?? '', /no-store/);

    const dashAfterWithdraw = await fetch(`${baseUrl}/api/dashboard/probes`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    const dashWJson = (await dashAfterWithdraw.json()) as { probes: Array<{ progress_status: string; has_approved_brief: boolean }> };
    assert.equal(dashWJson.probes[0]!.progress_status, 'in_progress');
    assert.equal(dashWJson.probes[0]!.has_approved_brief, false);

    // 9. Re-approve and test retention purge past purge_after (14d + 24h) -> scrubs approved_brief_json while keeping audit_logs!
    const reApprove = await fetch(`${baseUrl}/api/sessions/${sesId}/approval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sesTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        explicit_consent: true,
        expected_state_version: withdrawJson.state_version,
        node_decisions: [{ node_key: coreNode.node_key, share_approved: true }],
      }),
    });
    assert.equal(reApprove.status, 200);

    const purgedCount = srv.db.purgeExpiredApprovedDeliveries('2026-12-25T00:00:00.000Z');
    assert.equal(purgedCount, 1);
    const briefAfterPurge = await fetch(`${baseUrl}/api/probes/${created.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(briefAfterPurge.status, 404);
    assert.ok(srv.db.listAuditLogs().length > 0, 'Retention purge must never touch append-only audit_logs');
  } finally {
    await srv.close();
  }
});

test('Hidden-node existence side-channel immunity (§5 #4): initiator briefs are byte-for-byte identical with vs without hidden nodes', async () => {
  const fixedClock = '2026-12-05T11:00:00.000Z';
  const sharedNodes = [
    { kind: 'core_B' as const, label: '核心诉求：明确版本验收标准', user_quote: '原话1', confidence: 88 },
    { kind: 'assumption' as const, label: '前置假设：测试环境需提前就绪', user_quote: '原话2', confidence: 80 },
  ];

  // Server 1: Session WITHOUT any hidden nodes
  const srvClean = createIcebergServer({
    provider: makeRichNodeProvider(sharedNodes),
    quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
    nowIso: () => fixedClock,
  });
  // Server 2: Session WITH 2 extra hidden nodes (inserted BEFORE and AFTER the shared nodes!)
  const srvHidden = createIcebergServer({
    provider: makeRichNodeProvider([
      { kind: 'assumption', label: '隐藏节点前驱：对跨部门例会不满', user_quote: '原话0', confidence: 75 },
      ...sharedNodes,
      { kind: 'defense_shell', label: '隐藏防御壳：回避型防御姿态', user_quote: '原话3', confidence: 70 },
    ]),
    quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
    nowIso: () => fixedClock,
  });

  const addr1 = await srvClean.listen(0);
  const addr2 = await srvHidden.listen(0);

  try {
    const runAndFetchBrief = async (srv: typeof srvClean, baseUrl: string) => {
      const init = srv.db.createInitiatorWithKey({ display_name: 'Alice' });
      const created = srv.db.forInitiator(init.initiator.id).createProbe({ topic: '版本发布验收对齐' });
      const red = srv.db.redeemShortLink(created.short_link.token);
      if (!red.ok) throw new Error('expected ok');
      const { session_id: sid, session_token: stok } = red.response;

      await fetch(`${baseUrl}/api/sessions/${sid}/turns`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${stok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '聊聊版本验收标准。' }),
      });

      const state = (await (
        await fetch(`${baseUrl}/api/sessions/${sid}/approval`, {
          headers: { Authorization: `Bearer ${stok}` },
        })
      ).json()) as { state_version: number; nodes: Array<{ node_key: string; label: string }> };

      const decisions = state.nodes.map((n) => ({
        node_key: n.node_key,
        share_approved: sharedNodes.some((s) => s.label === n.label),
      }));

      const sub = await fetch(`${baseUrl}/api/sessions/${sid}/approval`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${stok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          explicit_consent: true,
          expected_state_version: state.state_version,
          node_decisions: decisions,
        }),
      });
      assert.equal(sub.status, 200);

      const briefRes = await fetch(`${baseUrl}/api/probes/${created.probe.id}/brief`, {
        headers: { Authorization: `Bearer ${init.api_key}` },
      });
      assert.equal(briefRes.status, 200);
      return (await briefRes.json()) as { brief: Record<string, unknown> };
    };

    const resClean = await runAndFetchBrief(srvClean, addr1.baseUrl);
    const resHidden = await runAndFetchBrief(srvHidden, addr2.baseUrl);

    // Byte-for-byte comparison of the ENTIRE brief payload!
    assert.equal(
      JSON.stringify(resClean.brief),
      JSON.stringify(resHidden.brief),
      'Initiator brief with hidden nodes MUST be byte-for-byte identical to brief without hidden nodes',
    );
  } finally {
    await srvClean.close();
    await srvHidden.close();
  }
});

test('PII detection & pending_pii_review gate (§5 #5, #6) + R7 workplace double-confirm (§5 #14) + tenant-isolated search (§5 #12)', async () => {
  const provider = makeRichNodeProvider([
    {
      kind: 'core_B',
      label:
        '我叫张伟，在字节跳动和星海科技有限公司的王总对接，办公地点在北京市朝阳区国贸大厦A座18楼，电话13800138000，邮箱zhangwei@example.com，微信号wx_zw2026，希望明确责任边界',
      user_quote: '昨晚在三号会议室我直接跟王总说再改需求就不干了',
      confidence: 85,
    },
  ]);

  const srv = createIcebergServer({
    provider,
    quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
  });
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'AliceManager', role_context: 'workplace_manager' });
    const initB = srv.db.createInitiatorWithKey({ display_name: 'BobOther' });

    // Create a workplace_delegated = true probe for Alice
    const probeA = srv.db.forInitiator(initA.initiator.id).createProbe({
      topic: '团队职责边界沟通',
      workplace_delegated: true,
    });
    const probeB = srv.db.forInitiator(initB.initiator.id).createProbe({
      topic: 'Bob 的独立探针',
    });

    const redA = srv.db.redeemShortLink(probeA.short_link.token);
    const redB = srv.db.redeemShortLink(probeB.short_link.token);
    assert.equal(redA.ok && redB.ok, true);
    if (!redA.ok || !redB.ok) throw new Error('expected ok');

    await fetch(`${baseUrl}/api/sessions/${redA.response.session_id}/turns`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${redA.response.session_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '聊聊跨部门边界问题。' }),
    });
    await fetch(`${baseUrl}/api/sessions/${redB.response.session_id}/turns`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${redB.response.session_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '聊聊 Bob 的议题。' }),
    });

    // 1. R7 Workplace prominent notice on GET /approval
    const stateA = (await (
      await fetch(`${baseUrl}/api/sessions/${redA.response.session_id}/approval`, {
        headers: { Authorization: `Bearer ${redA.response.session_token}` },
      })
    ).json()) as {
      state_version: number;
      workplace_delegated: boolean;
      workplace_notice: string | null;
      workplace_double_confirm_required: boolean;
      nodes: Array<{ node_key: string }>;
    };
    assert.equal(stateA.workplace_delegated, true);
    assert.equal(stateA.workplace_double_confirm_required, true);
    assert.ok(stateA.workplace_notice && stateA.workplace_notice.includes('职场'));

    const nodeKeyA = stateA.nodes[0]!.node_key;

    // 2. R7: Submit WITHOUT workplace_double_confirm -> 422 workplace_double_confirm_required
    const noDouble = await fetch(`${baseUrl}/api/sessions/${redA.response.session_id}/approval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${redA.response.session_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        explicit_consent: true,
        expected_state_version: stateA.state_version,
        node_decisions: [{ node_key: nodeKeyA, share_approved: true }],
      }),
    });
    assert.equal(noDouble.status, 422);
    const noDoubleJson = (await noDouble.json()) as { error: string };
    assert.equal(noDoubleJson.error, 'workplace_double_confirm_required');

    // 3. PII Review Gate: Submit WITH workplace_double_confirm but WITHOUT confirm_pii_redactions ->
    // returns 422 pii_review_required, sets DB approval_status = 'pending_pii_review', initiator STILL gets 404!
    const piiGate = await fetch(`${baseUrl}/api/sessions/${redA.response.session_id}/approval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${redA.response.session_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        explicit_consent: true,
        expected_state_version: stateA.state_version,
        workplace_double_confirm: true,
        node_decisions: [{ node_key: nodeKeyA, share_approved: true }],
      }),
    });
    assert.equal(piiGate.status, 422);
    const piiGateJson = (await piiGate.json()) as {
      error: string;
      approval_status: string;
      state_version: number;
      pii_findings: Array<{ category: string }>;
      preview: { markdown: string };
    };
    assert.equal(piiGateJson.error, 'pii_review_required');
    assert.equal(piiGateJson.approval_status, 'pending_pii_review');
    assert.ok(piiGateJson.pii_findings.length >= 4);

    // Initiator STILL cannot read brief during pending_pii_review!
    const briefDuringPii = await fetch(`${baseUrl}/api/probes/${probeA.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(briefDuringPii.status, 404);

    // 4. Confirm PII redactions using state_version returned by 422 pii_review_required -> succeeds 200, ZERO PII leaks!
    const approveA = await fetch(`${baseUrl}/api/sessions/${redA.response.session_id}/approval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${redA.response.session_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        explicit_consent: true,
        expected_state_version: piiGateJson.state_version,
        workplace_double_confirm: true,
        confirm_pii_redactions: true,
        node_decisions: [{ node_key: nodeKeyA, share_approved: true }],
      }),
    });
    assert.equal(approveA.status, 200);

    const briefA = await fetch(`${baseUrl}/api/probes/${probeA.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(briefA.status, 200);
    const briefAText = await briefA.text();
    for (const piiToken of [
      '张伟',
      '字节跳动',
      '星海科技有限公司',
      '王总',
      '北京市朝阳区',
      '国贸大厦',
      '13800138000',
      'zhangwei@example.com',
      'wx_zw2026',
      '三号会议室',
    ]) {
      assert.ok(!briefAText.includes(piiToken), `PII leak detected: "${piiToken}" appeared in initiator brief`);
    }
    assert.ok(briefAText.includes('明确责任边界'));

    // 5. Approve Bob's session as well, then verify tenant-isolated GET /api/dashboard/search
    const stateB = (await (
      await fetch(`${baseUrl}/api/sessions/${redB.response.session_id}/approval`, {
        headers: { Authorization: `Bearer ${redB.response.session_token}` },
      })
    ).json()) as { state_version: number; nodes: Array<{ node_key: string }> };

    await fetch(`${baseUrl}/api/sessions/${redB.response.session_id}/approval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${redB.response.session_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        explicit_consent: true,
        expected_state_version: stateB.state_version,
        confirm_pii_redactions: true,
        node_decisions: [{ node_key: stateB.nodes[0]!.node_key, share_approved: true }],
      }),
    });

    const searchA = await fetch(`${baseUrl}/api/dashboard/search?q=${encodeURIComponent('责任边界')}`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(searchA.status, 200);
    const searchAJson = (await searchA.json()) as { results: Array<{ probe_id: string }> };
    assert.equal(searchAJson.results.length, 1);
    assert.equal(searchAJson.results[0]!.probe_id, probeA.probe.id);

    // Alice searching for Bob's probe_id returns 0 results (strict tenant isolation!)
    const searchCross = await fetch(
      `${baseUrl}/api/dashboard/search?probe_id=${encodeURIComponent(probeB.probe.id)}`,
      { headers: { Authorization: `Bearer ${initA.api_key}` } },
    );
    assert.equal(searchCross.status, 200);
    const searchCrossJson = (await searchCross.json()) as { results: unknown[] };
    assert.equal(searchCrossJson.results.length, 0);
  } finally {
    await srv.close();
  }
});

test('Migration v4 enforces ternary composite FKs & retention CHECK on Step 3c tables', () => {
  const srv = createIcebergServer({
    dbPath: ':memory:',
    quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
  });
  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'Alice' });
    const initB = srv.db.createInitiatorWithKey({ display_name: 'Bob' });
    const pA = srv.db.forInitiator(initA.initiator.id).createProbe({ topic: 'A' });
    const pB = srv.db.forInitiator(initB.initiator.id).createProbe({ topic: 'B' });
    const sA = srv.db.redeemShortLink(pA.short_link.token);
    assert.equal(sA.ok, true);
    if (!sA.ok) throw new Error('expected ok');

    const raw = srv.db.getTestOnlyRawHandle();

    // Cross-tenant insert into approved_brief_deliveries must fail ternary FK
    assert.throws(() => {
      raw
        .prepare(
          `INSERT INTO approved_brief_deliveries (
            session_id, probe_id, initiator_id, status, consent_version,
            approved_at, expires_at, purge_after, updated_at
          ) VALUES (
            ?, ?, ?, 'active', 'v1',
            '2026-12-05T00:00:00.000Z', '2026-12-10T00:00:00.000Z', '2026-12-11T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
          )`,
        )
        .run(sA.response.session_id, pB.probe.id, initB.initiator.id);
    }, /FOREIGN KEY constraint failed/);

    // Inverted purge_after <= expires_at in approved_brief_deliveries must fail CHECK
    assert.throws(() => {
      raw
        .prepare(
          `INSERT INTO approved_brief_deliveries (
            session_id, probe_id, initiator_id, status, consent_version,
            approved_at, expires_at, purge_after, updated_at
          ) VALUES (
            ?, ?, ?, 'active', 'v1',
            '2026-12-05T00:00:00.000Z', '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
          )`,
        )
        .run(sA.response.session_id, pA.probe.id, initA.initiator.id);
    }, /CHECK constraint failed/);

    // Cross-tenant insert into node_edit_revisions must fail ternary FK
    assert.throws(() => {
      raw
        .prepare(
          `INSERT INTO node_edit_revisions (
            session_id, probe_id, initiator_id, node_key, version,
            previous_label, new_label, source, edited_at
          ) VALUES (?, ?, ?, 'n1', 2, 'old', 'new', 'user_edit', '2026-12-05T00:00:00.000Z')`,
        )
        .run(sA.response.session_id, pB.probe.id, initB.initiator.id);
    }, /FOREIGN KEY constraint failed/);
  } finally {
    void srv.close();
  }
});

test('WYSIWYG preview === approved brief, R6 guardrails sanitize edited labels, and withdrawal survives probe revocation', async () => {
  const provider = makeRichNodeProvider([
    {
      kind: 'core_B',
      label: '希望对齐跨部门评审流程',
      user_quote: '原话',
      confidence: 85,
    },
  ]);

  const srv = createIcebergServer({
    provider,
    quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
  });
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'Alice' });
    const probe = srv.db.forInitiator(initA.initiator.id).createProbe({ topic: '评审流程对齐' });
    const red = srv.db.redeemShortLink(probe.short_link.token);
    assert.equal(red.ok, true);
    if (!red.ok) throw new Error('expected ok');
    const { session_id: sid, session_token: stok } = red.response;

    await fetch(`${baseUrl}/api/sessions/${sid}/turns`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '聊聊评审流程。' }),
    });

    const apState = (await (
      await fetch(`${baseUrl}/api/sessions/${sid}/approval`, {
        headers: { Authorization: `Bearer ${stok}` },
      })
    ).json()) as { nodes: Array<{ node_key: string }> };
    const nodeKey = apState.nodes[0]!.node_key;

    // Respondent edits label with prescriptive/clinical phrases -> R6 guardrails neutralize them cleanly!
    const decisions = [
      {
        node_key: nodeKey,
        share_approved: true,
        edited_label: '你应该重视评审周期，不要用讨好型人格或指责姿态沟通，建议直接解雇不配合的人',
      },
    ];

    const previewRes = await fetch(`${baseUrl}/api/sessions/${sid}/approval/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ node_decisions: decisions }),
    });
    assert.equal(previewRes.status, 200);
    const previewJson = (await previewRes.json()) as {
      state_version: number;
      guardrail_passed: boolean;
      preview: Record<string, unknown> & { markdown: string };
    };
    assert.equal(typeof previewJson.state_version, 'number');
    assert.equal(previewJson.guardrail_passed, true);
    assert.ok(!previewJson.preview.markdown.includes('你应该'));
    assert.ok(!previewJson.preview.markdown.includes('讨好型'));
    assert.ok(!previewJson.preview.markdown.includes('指责姿态'));
    assert.ok(!previewJson.preview.markdown.includes('建议直接解雇'));

    // Approve with identical decisions & preview snapshot state_version -> approved_brief MUST equal WYSIWYG preview byte-for-byte!
    const submitRes = await fetch(`${baseUrl}/api/sessions/${sid}/approval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        explicit_consent: true,
        expected_state_version: previewJson.state_version,
        node_decisions: decisions,
      }),
    });
    assert.equal(submitRes.status, 200);
    const submitJson = (await submitRes.json()) as { approved_brief: Record<string, unknown> };
    assert.equal(JSON.stringify(submitJson.approved_brief), JSON.stringify(previewJson.preview));

    // Initiator revokes probe -> respondent MUST still be able to withdraw approval (consent sovereignty!)
    srv.db.forInitiator(initA.initiator.id).revokeProbe(probe.probe.id);
    const withdrawRes = await fetch(`${baseUrl}/api/sessions/${sid}/approval/withdraw`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stok}` },
    });
    assert.equal(withdrawRes.status, 200);

    const briefAfter = await fetch(`${baseUrl}/api/probes/${probe.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(briefAfter.status, 404);
  } finally {
    await srv.close();
  }
});
