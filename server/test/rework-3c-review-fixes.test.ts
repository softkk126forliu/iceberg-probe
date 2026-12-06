/**
 * Step 3c PR #7 Review Rework Verification Suite (#1, #2, #3).
 *
 * Strictly zero live LLM API calls; zero mocked auth/transactions.
 *   - Group A (#1): preview returns `state_version`; submit REQUIRES `expected_state_version` (400 if omitted);
 *                   new turn between preview & submit causes 409 conflict with actionable refresh prompt and NO DB write;
 *                   fresh preview -> submit with matching `state_version` succeeds and persists identical brief.
 *   - Group B (#2): visibility strictly enforces `d.expires_at > now` (NEVER `d.purge_after`);
 *                   between `expires_at` and `purge_after`, brief=404, dashboard=`expired` (`has_approved_brief=false`), search=empty;
 *                   after `purge_after`, `purgeExpiredApprovedDeliveries()` scrubs DB cleanly.
 *   - Group C (#3): SQL-pushed-down filtering (`probe_id`, `from`/`to`, `q`, `expires_at`, `initiator_id`)
 *                   + `LIMIT` + stable keyset cursor pagination (`has_more`, `next_cursor`) with strict tenant isolation.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { LLMRequest, LLMResponse } from '@iceberg/agent-core';
import { createIcebergServer } from '../src/index.js';

function makeMockProvider(labelFactory: (turnIndex: number) => string) {
  let sensorTurn = 0;
  return {
    name: 'rework-3c-mock',
    async complete(req: LLMRequest): Promise<LLMResponse> {
      if (req.operation === 'crisis_classifier') {
        return {
          content: JSON.stringify({ crisis: false, severity: 'none', signals: [] }),
          model: 'deepseek/deepseek-v3.2',
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50, latency_ms: 4, estimated_cost_usd: 0.0001 },
        };
      }
      if (req.operation === 'sensor') {
        sensorTurn += 1;
        return {
          content: JSON.stringify({
            defense_stance: { primary: 'open', confidence: 0.85, evidence_span: 'span' },
            fast_thinking_trap: { detected: false, type: 'none' },
            safety_readiness: 0.8,
            llm_depth_hint: 5,
            meta_event: 'normal',
            extracted_candidates: [
              {
                kind: 'core_B',
                label: labelFactory(sensorTurn),
                user_quote: `原话_${sensorTurn}`,
                confidence: 85,
              },
            ],
            user_exact_words: ['目标'],
          }),
          model: 'deepseek/deepseek-v3.2',
          usage: { prompt_tokens: 70, completion_tokens: 25, total_tokens: 95, latency_ms: 5, estimated_cost_usd: 0.0001 },
        };
      }
      if (req.operation === 'worker') {
        return {
          content: JSON.stringify({
            reflection: '听起来你希望把核心目标与交付边界进一步对齐。',
            question: null,
            candidate_chips: [],
            node_updates: [],
          }),
          model: 'anthropic/claude-sonnet-4',
          usage: { prompt_tokens: 90, completion_tokens: 25, total_tokens: 115, latency_ms: 8, estimated_cost_usd: 0.0004 },
        };
      }
      return {
        content: JSON.stringify({ passed: true, issues: [] }),
        model: 'deepseek/deepseek-v3.2',
        usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40, latency_ms: 3, estimated_cost_usd: 0.0001 },
      };
    },
  };
}

// ============================================================================
// Group A (#1): Snapshot Binding Between Preview & Submit
// ============================================================================
test('Group A (#1): preview returns state_version; submit rejects missing (400) & stale after new turn (409); matching version commits exact preview', async () => {
  const srv = createIcebergServer({
    provider: makeMockProvider((n) => `核心诉求版本_${n}`),
    quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
  });
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'Alice' });
    const probe = srv.db.forInitiator(initA.initiator.id).createProbe({ topic: '快照绑定验证' });
    const red = srv.db.redeemShortLink(probe.short_link.token);
    assert.equal(red.ok, true);
    if (!red.ok) throw new Error('expected ok');
    const { session_id: sid, session_token: stok } = red.response;

    // Turn 1
    const t1 = await fetch(`${baseUrl}/api/sessions/${sid}/turns`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '第一轮发言。' }),
    });
    assert.equal(t1.status, 200);

    const apState1 = (await (
      await fetch(`${baseUrl}/api/sessions/${sid}/approval`, {
        headers: { Authorization: `Bearer ${stok}` },
      })
    ).json()) as { state_version: number; nodes: Array<{ node_key: string }> };
    const nodeKey1 = apState1.nodes[0]!.node_key;

    // 1. Preview MUST return state_version matching GET /approval
    const preview1Res = await fetch(`${baseUrl}/api/sessions/${sid}/approval/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        node_decisions: [{ node_key: nodeKey1, share_approved: true }],
      }),
    });
    assert.equal(preview1Res.status, 200);
    const preview1 = (await preview1Res.json()) as {
      state_version: number;
      preview: Record<string, unknown>;
    };
    assert.equal(preview1.state_version, apState1.state_version);
    assert.ok(Number.isInteger(preview1.state_version) && preview1.state_version >= 1);

    // 2. Submit WITHOUT expected_state_version MUST return 400 (NEVER bypass!)
    const missingVerRes = await fetch(`${baseUrl}/api/sessions/${sid}/approval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        explicit_consent: true,
        node_decisions: [{ node_key: nodeKey1, share_approved: true }],
      }),
    });
    assert.equal(missingVerRes.status, 400);
    const missingVerJson = (await missingVerRes.json()) as { error: string; message: string };
    assert.equal(missingVerJson.error, 'invalid_request');
    assert.match(missingVerJson.message, /expected_state_version/);

    // 3. Insert Turn 2 between preview1 and submit -> advances state_version!
    const t2 = await fetch(`${baseUrl}/api/sessions/${sid}/turns`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '预览之后我又补充了一轮新对话。' }),
    });
    assert.equal(t2.status, 200);

    // Submit using stale preview1.state_version -> MUST return 409 + actionable refresh_preview + NOT persist!
    const staleSubmitRes = await fetch(`${baseUrl}/api/sessions/${sid}/approval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        explicit_consent: true,
        expected_state_version: preview1.state_version,
        node_decisions: [{ node_key: nodeKey1, share_approved: true }],
      }),
    });
    assert.equal(staleSubmitRes.status, 409);
    const staleSubmitJson = (await staleSubmitRes.json()) as {
      error: string;
      action_required: string;
      message: string;
    };
    assert.equal(staleSubmitJson.error, 'approval_conflict');
    assert.equal(staleSubmitJson.action_required, 'refresh_preview');
    assert.ok(staleSubmitJson.message.includes('重新预览'));

    // Verify DB did NOT persist any approved brief on 409!
    const briefAfterConflict = await fetch(`${baseUrl}/api/probes/${probe.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(briefAfterConflict.status, 404);

    // 4. Fresh preview -> submit with matching state_version -> succeeds 200 & persisted brief === preview!
    const apState2 = (await (
      await fetch(`${baseUrl}/api/sessions/${sid}/approval`, {
        headers: { Authorization: `Bearer ${stok}` },
      })
    ).json()) as { state_version: number; nodes: Array<{ node_key: string }> };
    const allDecisions = apState2.nodes.map((n) => ({ node_key: n.node_key, share_approved: true }));

    const preview2Res = await fetch(`${baseUrl}/api/sessions/${sid}/approval/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ node_decisions: allDecisions }),
    });
    assert.equal(preview2Res.status, 200);
    const preview2 = (await preview2Res.json()) as {
      state_version: number;
      preview: Record<string, unknown>;
    };
    assert.equal(preview2.state_version, apState2.state_version);
    assert.ok(preview2.state_version > preview1.state_version);

    const okSubmitRes = await fetch(`${baseUrl}/api/sessions/${sid}/approval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        explicit_consent: true,
        expected_state_version: preview2.state_version,
        node_decisions: allDecisions,
      }),
    });
    assert.equal(okSubmitRes.status, 200);
    const okSubmitJson = (await okSubmitRes.json()) as { approved_brief: Record<string, unknown> };
    assert.equal(JSON.stringify(okSubmitJson.approved_brief), JSON.stringify(preview2.preview));

    const briefAfterOk = await fetch(`${baseUrl}/api/probes/${probe.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(briefAfterOk.status, 200);
    const briefAfterOkJson = (await briefAfterOk.json()) as { brief: Record<string, unknown> };
    assert.equal(JSON.stringify(briefAfterOkJson.brief), JSON.stringify(preview2.preview));
  } finally {
    await srv.close();
  }
});

// ============================================================================
// Group B (#2): Visibility Enforces expires_at (NOT purge_after)
// ============================================================================
test('Group B (#2): Brief becomes immediately invisible after expires_at (even 22h before purge_after), dashboard shows expired', async () => {
  let clock = '2026-12-05T10:00:00.000Z';
  const srv = createIcebergServer({
    provider: makeMockProvider(() => '核心诉求：有效期窗口精确截止'),
    quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
    deliveryRetentionDays: 14, // expires_at = 2026-12-19T10:00:00Z, purge_after = 2026-12-20T10:00:00Z
    nowIso: () => clock,
  });
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'Alice' });
    const probe = srv.db.forInitiator(initA.initiator.id).createProbe({ topic: '有效期边界测试' });
    const red = srv.db.redeemShortLink(probe.short_link.token);
    assert.equal(red.ok, true);
    if (!red.ok) throw new Error('expected ok');
    const { session_id: sid, session_token: stok } = red.response;

    await fetch(`${baseUrl}/api/sessions/${sid}/turns`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '聊聊有效期。' }),
    });

    const apState = (await (
      await fetch(`${baseUrl}/api/sessions/${sid}/approval`, {
        headers: { Authorization: `Bearer ${stok}` },
      })
    ).json()) as { state_version: number; nodes: Array<{ node_key: string }> };

    const sub = await fetch(`${baseUrl}/api/sessions/${sid}/approval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        explicit_consent: true,
        expected_state_version: apState.state_version,
        node_decisions: [{ node_key: apState.nodes[0]!.node_key, share_approved: true }],
      }),
    });
    assert.equal(sub.status, 200);

    // 1. Within validity window (2026-12-10T10:00Z): brief 200, dashboard delivered, search returns 1
    clock = '2026-12-10T10:00:00.000Z';
    const briefValid = await fetch(`${baseUrl}/api/probes/${probe.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(briefValid.status, 200);

    const dashValid = (await (
      await fetch(`${baseUrl}/api/dashboard/probes`, {
        headers: { Authorization: `Bearer ${initA.api_key}` },
      })
    ).json()) as { probes: Array<{ progress_status: string; progress_label: string; has_approved_brief: boolean }> };
    assert.equal(dashValid.probes[0]!.progress_status, 'delivered');
    assert.equal(dashValid.probes[0]!.has_approved_brief, true);

    const searchValid = (await (
      await fetch(`${baseUrl}/api/dashboard/search`, {
        headers: { Authorization: `Bearer ${initA.api_key}` },
      })
    ).json()) as { results: unknown[] };
    assert.equal(searchValid.results.length, 1);

    // 2. AFTER expires_at (+2h), BEFORE purge_after (2026-12-19T12:00:00Z):
    // MUST immediately become invisible across brief (404), dashboard (expired, has_approved_brief=false), and search ([])!
    clock = '2026-12-19T12:00:00.000Z';
    const briefExpired = await fetch(`${baseUrl}/api/probes/${probe.probe.id}/brief`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(briefExpired.status, 404, 'Brief MUST return 404 immediately after expires_at (no 24h leak window)');

    const dashExpired = (await (
      await fetch(`${baseUrl}/api/dashboard/probes`, {
        headers: { Authorization: `Bearer ${initA.api_key}` },
      })
    ).json()) as {
      probes: Array<{
        progress_status: string;
        progress_label: string;
        has_approved_brief: boolean;
        approved_at: string | null;
      }>;
    };
    assert.equal(dashExpired.probes[0]!.progress_status, 'expired');
    assert.equal(dashExpired.probes[0]!.progress_label, '已过期');
    assert.equal(dashExpired.probes[0]!.has_approved_brief, false);
    assert.equal(dashExpired.probes[0]!.approved_at, null);

    const searchExpired = (await (
      await fetch(`${baseUrl}/api/dashboard/search`, {
        headers: { Authorization: `Bearer ${initA.api_key}` },
      })
    ).json()) as { results: unknown[]; has_more: boolean };
    assert.equal(searchExpired.results.length, 0);
    assert.equal(searchExpired.has_more, false);

    // Not yet past purge_after -> hard purge deletes 0 rows
    assert.equal(srv.db.purgeExpiredApprovedDeliveries(clock), 0);

    // 3. AFTER purge_after (2026-12-20T12:00:00Z): hard purge scrubs DB cleanly!
    clock = '2026-12-20T12:00:00.000Z';
    assert.equal(srv.db.purgeExpiredApprovedDeliveries(clock), 1);
    const raw = srv.db.getTestOnlyRawHandle();
    const sesAfterPurge = raw
      .prepare('SELECT approved_brief_json FROM sessions WHERE id = ?')
      .get(sid) as { approved_brief_json: string | null };
    const delivAfterPurge = raw
      .prepare('SELECT status FROM approved_brief_deliveries WHERE session_id = ?')
      .get(sid) as { status: string };
    assert.equal(sesAfterPurge.approved_brief_json, null);
    assert.equal(delivAfterPurge.status, 'purged');
  } finally {
    await srv.close();
  }
});

// ============================================================================
// Group C (#3): SQL-Pushed-Down Search & Cursor Pagination
// ============================================================================
test('Group C (#3): Search pushes probe_id/time/keyword/expires_at to SQL and enforces LIMIT + keyset cursor pagination', async () => {
  let clock = '2026-12-05T10:00:00.000Z';
  const keywords = ['架构演进', '排期对齐', '绩效透明', '排期对齐', '跨团队协作'];
  let idx = 0;

  const srv = createIcebergServer({
    provider: makeMockProvider(() => {
      const kw = keywords[idx] ?? '其他议题';
      idx += 1;
      return `核心诉求_${idx}：聚焦${kw}与资源边界`;
    }),
    quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 },
    nowIso: () => clock,
  });
  const { baseUrl } = await srv.listen(0);

  try {
    const initA = srv.db.createInitiatorWithKey({ display_name: 'Alice' });
    const initB = srv.db.createInitiatorWithKey({ display_name: 'Bob' });

    const createdProbeIds: string[] = [];
    const approvedTimestamps: string[] = [];

    // Create & approve 5 distinct probes for Alice at staggered timestamps (10:01..10:05)
    for (let i = 1; i <= 5; i++) {
      clock = `2026-12-05T10:0${i}:00.000Z`;
      const probe = srv.db.forInitiator(initA.initiator.id).createProbe({ topic: `项目协同议题 ${i}` });
      createdProbeIds.push(probe.probe.id);
      const red = srv.db.redeemShortLink(probe.short_link.token);
      if (!red.ok) throw new Error('expected ok');

      await fetch(`${baseUrl}/api/sessions/${red.response.session_id}/turns`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${red.response.session_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: `议题 ${i}` }),
      });

      const ap = (await (
        await fetch(`${baseUrl}/api/sessions/${red.response.session_id}/approval`, {
          headers: { Authorization: `Bearer ${red.response.session_token}` },
        })
      ).json()) as { state_version: number; nodes: Array<{ node_key: string }> };

      const sub = await fetch(`${baseUrl}/api/sessions/${red.response.session_id}/approval`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${red.response.session_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          explicit_consent: true,
          expected_state_version: ap.state_version,
          node_decisions: [{ node_key: ap.nodes[0]!.node_key, share_approved: true }],
        }),
      });
      assert.equal(sub.status, 200);
      const subJson = (await sub.json()) as { approved_at: string };
      approvedTimestamps.push(subJson.approved_at);
    }

    // Create & approve 1 probe for Bob with overlapping keyword ("排期对齐") -> MUST NEVER appear for Alice!
    clock = '2026-12-05T10:06:00.000Z';
    const probeB = srv.db.forInitiator(initB.initiator.id).createProbe({ topic: '另一租户排期对齐' });
    const redB = srv.db.redeemShortLink(probeB.short_link.token);
    if (!redB.ok) throw new Error('expected ok');
    await fetch(`${baseUrl}/api/sessions/${redB.response.session_id}/turns`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${redB.response.session_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Bob 的议题' }),
    });
    const apB = (await (
      await fetch(`${baseUrl}/api/sessions/${redB.response.session_id}/approval`, {
        headers: { Authorization: `Bearer ${redB.response.session_token}` },
      })
    ).json()) as { state_version: number; nodes: Array<{ node_key: string }> };
    await fetch(`${baseUrl}/api/sessions/${redB.response.session_id}/approval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${redB.response.session_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        explicit_consent: true,
        expected_state_version: apB.state_version,
        node_decisions: [{ node_key: apB.nodes[0]!.node_key, share_approved: true }],
      }),
    });

    // 1. Paginate Alice's 5 deliveries with limit=2 across 3 pages -> exact ordering, has_more, next_cursor, zero Bob leakage!
    const p1 = (await (
      await fetch(`${baseUrl}/api/dashboard/search?limit=2`, {
        headers: { Authorization: `Bearer ${initA.api_key}` },
      })
    ).json()) as { results: Array<{ probe_id: string }>; limit: number; has_more: boolean; next_cursor: string | null };
    assert.equal(p1.limit, 2);
    assert.equal(p1.results.length, 2);
    assert.equal(p1.has_more, true);
    assert.ok(p1.next_cursor !== null);

    const p2 = (await (
      await fetch(`${baseUrl}/api/dashboard/search?limit=2&cursor=${encodeURIComponent(p1.next_cursor!)}`, {
        headers: { Authorization: `Bearer ${initA.api_key}` },
      })
    ).json()) as { results: Array<{ probe_id: string }>; has_more: boolean; next_cursor: string | null };
    assert.equal(p2.results.length, 2);
    assert.equal(p2.has_more, true);
    assert.ok(p2.next_cursor !== null);

    const p3 = (await (
      await fetch(`${baseUrl}/api/dashboard/search?limit=2&cursor=${encodeURIComponent(p2.next_cursor!)}`, {
        headers: { Authorization: `Bearer ${initA.api_key}` },
      })
    ).json()) as { results: Array<{ probe_id: string }>; has_more: boolean; next_cursor: string | null };
    assert.equal(p3.results.length, 1);
    assert.equal(p3.has_more, false);
    assert.equal(p3.next_cursor, null);

    const allPaginatedIds = [...p1.results, ...p2.results, ...p3.results].map((r) => r.probe_id);
    assert.deepEqual(allPaginatedIds, [...createdProbeIds].reverse());
    assert.ok(!allPaginatedIds.includes(probeB.probe.id));

    // 2. Filter by probe_id -> returns ONLY that probe
    const byProbe = (await (
      await fetch(`${baseUrl}/api/dashboard/search?probe_id=${encodeURIComponent(createdProbeIds[2]!)}`, {
        headers: { Authorization: `Bearer ${initA.api_key}` },
      })
    ).json()) as { results: Array<{ probe_id: string }>; has_more: boolean };
    assert.equal(byProbe.results.length, 1);
    assert.equal(byProbe.results[0]!.probe_id, createdProbeIds[2]);
    assert.equal(byProbe.has_more, false);

    // 3. Keyword search (`q=排期对齐`) -> hits ONLY Alice's 2 matching probes (NOT Bob's!)
    const byKw = (await (
      await fetch(`${baseUrl}/api/dashboard/search?q=${encodeURIComponent('排期对齐')}`, {
        headers: { Authorization: `Bearer ${initA.api_key}` },
      })
    ).json()) as { results: Array<{ probe_id: string }> };
    assert.equal(byKw.results.length, 2);
    assert.deepEqual(
      byKw.results.map((r) => r.probe_id),
      [createdProbeIds[3], createdProbeIds[1]],
    );

    // 4. Time window filter (`from`..`to`) -> returns ONLY probes 2, 3, 4
    const byTime = (await (
      await fetch(
        `${baseUrl}/api/dashboard/search?from=${encodeURIComponent(approvedTimestamps[1]!)}&to=${encodeURIComponent(approvedTimestamps[3]!)}`,
        { headers: { Authorization: `Bearer ${initA.api_key}` } },
      )
    ).json()) as { results: Array<{ probe_id: string }> };
    assert.deepEqual(
      byTime.results.map((r) => r.probe_id),
      [createdProbeIds[3], createdProbeIds[2], createdProbeIds[1]],
    );

    // 5. Invalid limit & invalid cursor -> 400 invalid_request
    const badLimit = await fetch(`${baseUrl}/api/dashboard/search?limit=500`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(badLimit.status, 400);

    const badCursor = await fetch(`${baseUrl}/api/dashboard/search?cursor=not-valid-json`, {
      headers: { Authorization: `Bearer ${initA.api_key}` },
    });
    assert.equal(badCursor.status, 400);
  } finally {
    await srv.close();
  }
});
