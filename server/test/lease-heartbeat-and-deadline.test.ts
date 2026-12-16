import assert from 'node:assert/strict';
import test from 'node:test';
import type { LLMProvider } from '@iceberg/agent-core';
import { ServerDatabase, SessionDialogueService } from '../src/index.js';

test('PR-D #10: renewSessionLease and renewGlobalBudgetReservation extend TTL only for active owner', () => {
  let currentMs = Date.parse('2026-12-15T00:00:00.000Z');
  const db = new ServerDatabase(':memory:', {
    nowIso: () => new Date(currentMs).toISOString(),
  });

  try {
    const init = db.createInitiatorWithKey({ display_name: 'Lease Owner' });
    const probe = db.forInitiator(init.initiator.id).createProbe({ topic: '租约续期测试' });
    const redeemed = db.redeemShortLink(probe.short_link.token);
    assert.equal(redeemed.ok, true);
    if (!redeemed.ok) return;

    const acquired = db.acquireSessionLease({
      session_id: redeemed.response.session_id,
      probe_id: probe.probe.id,
      initiator_id: init.initiator.id,
      lease_owner: 'owner-A',
      ttl_seconds: 30,
    });
    assert.equal(acquired, true);

    const beforeRow = db
      .getTestOnlyRawHandle()
      .prepare('SELECT expires_at FROM session_turn_leases WHERE session_id = ?')
      .get(redeemed.response.session_id) as { expires_at: string };

    // Advance clock by 20s and renew
    currentMs += 20_000;
    assert.equal(db.renewSessionLease(redeemed.response.session_id, 'foreign-owner', 30), false);
    assert.equal(db.renewSessionLease(redeemed.response.session_id, 'owner-A', 30), true);

    const afterRow = db
      .getTestOnlyRawHandle()
      .prepare('SELECT expires_at FROM session_turn_leases WHERE session_id = ?')
      .get(redeemed.response.session_id) as { expires_at: string };
    assert.ok(afterRow.expires_at > beforeRow.expires_at, 'Lease expires_at must be extended');

    const resv = db.reserveGlobalBudget({
      session_id: redeemed.response.session_id,
      probe_id: probe.probe.id,
      initiator_id: init.initiator.id,
      cost_cap_usd: 5.0,
      token_cap: 100_000,
      max_turn_cost_usd: 0.15,
      max_turn_tokens: 15_000,
      ttl_seconds: 30,
    });
    assert.equal(resv.reserved, true);
    if (!resv.reserved) return;

    currentMs += 15_000;
    assert.equal(db.renewGlobalBudgetReservation(resv.reservation_id, 30), true);

    db.releaseGlobalBudgetReservation(resv.reservation_id);
    assert.equal(db.renewGlobalBudgetReservation(resv.reservation_id, 30), false);
  } finally {
    db.close();
  }
});

test('PR-D #10: processTurn heartbeats active lease during slow LLM calls and clamps per-call timeout to turn deadline', async () => {
  let clockMs = Date.parse('2026-12-15T01:00:00.000Z');
  const db = new ServerDatabase(':memory:', {
    nowIso: () => {
      clockMs += 1_000;
      return new Date(clockMs).toISOString();
    },
  });

  try {
    const init = db.createInitiatorWithKey({ display_name: 'Heartbeat Tester' });
    const probe = db.forInitiator(init.initiator.id).createProbe({ topic: '长轮次心跳测试' });
    const redeemed = db.redeemShortLink(probe.short_link.token);
    assert.equal(redeemed.ok, true);
    if (!redeemed.ok) return;

    const observedExpires: string[] = [];
    const observedTimeouts: Array<number | undefined> = [];

    const slowProvider: LLMProvider = {
      name: 'slow-heartbeat-mock',
      async complete(req) {
        observedTimeouts.push(req.timeout_ms);
        if (req.operation === 'crisis_classifier') {
          const beforeRow = db
            .getTestOnlyRawHandle()
            .prepare('SELECT expires_at FROM session_turn_leases WHERE session_id = ?')
            .get(redeemed.response.session_id) as { expires_at: string } | undefined;
          if (beforeRow) observedExpires.push(beforeRow.expires_at);
          await new Promise((r) => setTimeout(r, 90));
          const afterRow = db
            .getTestOnlyRawHandle()
            .prepare('SELECT expires_at FROM session_turn_leases WHERE session_id = ?')
            .get(redeemed.response.session_id) as { expires_at: string } | undefined;
          if (afterRow) observedExpires.push(afterRow.expires_at);
          return {
            content: JSON.stringify({ crisis: false, severity: 'none', signals: [] }),
            model: 'mock/fast-judge',
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, latency_ms: 90, estimated_cost_usd: 0 },
          };
        }
        if (req.operation === 'sensor') {
          const leaseRow = db
            .getTestOnlyRawHandle()
            .prepare('SELECT expires_at FROM session_turn_leases WHERE session_id = ?')
            .get(redeemed.response.session_id) as { expires_at: string } | undefined;
          if (leaseRow) observedExpires.push(leaseRow.expires_at);
          return {
            content: JSON.stringify({
              defense_stance: { primary: 'open', confidence: 0.85, evidence_span: '对齐' },
              fast_thinking_trap: { detected: false, type: 'none' },
              safety_readiness: 0.85,
              llm_depth_hint: 3,
              meta_event: 'normal',
              extracted_candidates: [],
              user_exact_words: ['对齐'],
            }),
            model: 'mock/fast-judge',
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, latency_ms: 5, estimated_cost_usd: 0 },
          };
        }
        if (req.operation === 'worker') {
          return {
            content: JSON.stringify({
              reflection: '听起来你希望先把关键事项的边界对齐。',
              question: null,
              candidate_chips: ['是的'],
              node_updates: [],
            }),
            model: 'mock/deep-guide',
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, latency_ms: 5, estimated_cost_usd: 0 },
          };
        }
        return {
          content: JSON.stringify({ passed: true, issues: [] }),
          model: 'mock/fast-judge',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, latency_ms: 2, estimated_cost_usd: 0 },
        };
      },
    };

    const dialogue = new SessionDialogueService(db, {
      provider: slowProvider,
      quotaConfig: {
        max_turn_cost_usd: 0.15,
        max_turn_tokens: 15_000,
        lease_ttl_seconds: 10,
      },
      leaseHeartbeatIntervalMs: 25,
      maxTurnDurationMs: 5_000,
      nowIso: () => {
        clockMs += 1_000;
        return new Date(clockMs).toISOString();
      },
    });

    const outcome = await dialogue.processTurn(
      redeemed.response.session_id,
      `Bearer ${redeemed.response.session_token}`,
      '我希望先把边界对齐清楚',
    );
    assert.equal(outcome.kind, 'ok');
    assert.ok(observedExpires.length >= 2, 'Should observe active lease across phases');
    assert.ok(
      observedExpires[observedExpires.length - 1]! > observedExpires[0]!,
      'Heartbeat must advance lease expires_at during in-flight turn',
    );
    assert.ok(
      observedTimeouts.every((t) => typeof t === 'number' && t > 0 && t <= 5_000),
      'Every LLM call timeout_ms must be clamped to maxTurnDurationMs',
    );

    // Lease must be cleanly released after turn finishes
    const remainingLease = db
      .getTestOnlyRawHandle()
      .prepare('SELECT COUNT(*) AS c FROM session_turn_leases WHERE session_id = ?')
      .get(redeemed.response.session_id) as { c: number };
    assert.equal(remainingLease.c, 0);
  } finally {
    db.close();
  }
});
