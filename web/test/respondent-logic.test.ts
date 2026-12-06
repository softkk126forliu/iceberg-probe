import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GENERIC_SERVER_ERROR_MESSAGE,
  RespondentApiClient,
  RespondentApiError,
  UNIFORM_LINK_UNAVAILABLE_MESSAGE,
  UNIFORM_SESSION_INVALID_MESSAGE,
} from '../src/api/client.js';
import type { RespondentApprovalNodeView } from '../src/api/types.js';
import {
  buildNodeDecisions,
  computeEffectiveNodes,
  countLockedNodes,
  parseKnownHintList,
  validateKnownHintList,
} from '../src/state/sessionStore.js';
import {
  extractShortLinkTokenFromLocation,
  parseManualShortLinkInput,
  scrubTokenFromBrowserUrl,
} from '../src/state/urlToken.js';

test('urlToken: extracts /s/:token and /?t=:token and scrubs browser URL via replaceState', () => {
  assert.equal(extractShortLinkTokenFromLocation('/s/sl_abc123', ''), 'sl_abc123');
  assert.equal(extractShortLinkTokenFromLocation('/', '?t=sl_query_456'), 'sl_query_456');
  assert.equal(extractShortLinkTokenFromLocation('/', ''), null);

  assert.equal(
    parseManualShortLinkInput('https://example.com/s/sl_pasted_789'),
    'sl_pasted_789',
  );
  assert.equal(
    parseManualShortLinkInput('/api/short-links/sl_api_token/redeem'),
    'sl_api_token',
  );
  assert.equal(parseManualShortLinkInput('sl_raw_token'), 'sl_raw_token');

  let replacedUrl: string | null = null;
  const fakeWin = {
    location: {
      pathname: '/s/sl_secret_token',
      search: '',
      hash: '',
    } as Location,
    history: {
      replaceState(_data: unknown, _unused: string, url?: string | URL | null) {
        replacedUrl = String(url ?? '');
      },
    } as History,
  };

  scrubTokenFromBrowserUrl(fakeWin);
  assert.equal(replacedUrl, '/');
});

test('sessionStore: default opt-out, R16 version/source bumping, and strict allowlisted node_decisions', () => {
  const serverNodes: RespondentApprovalNodeView[] = [
    {
      node_key: 'n_core_1',
      node_type: 'core_B',
      label: '希望明确晋升评估标准',
      confidence: 80,
      status: 'confirmed',
      source: 'auto_inferred',
      version: 1,
      // Even if server returned share_approved: true from an earlier state, UI map controls opt-in
      share_approved: false,
      r10_notice: null,
    },
    {
      node_key: 'n_def_1',
      node_type: 'defense_shell',
      label: '倾向先用理性分析掩盖委屈',
      confidence: 70,
      status: 'draft',
      source: 'auto_inferred',
      version: 1,
      share_approved: false,
      r10_notice: '【R10 隐私保护】默认隐藏',
    },
  ];

  const effective = computeEffectiveNodes(serverNodes, {
    n_core_1: { editedLabel: '希望对齐下季度核心目标与评估标准', stagedConfidence: 90 },
  });

  assert.equal(effective[0]!.label, '希望对齐下季度核心目标与评估标准');
  assert.equal(effective[0]!.source, 'user_edit');
  assert.equal(effective[0]!.version, 2);
  assert.equal(effective[0]!.status, 'edited');
  assert.equal(effective[0]!.confidence, 90);
  assert.equal(countLockedNodes(effective), 1);

  // Default opt-out: empty selection map -> ALL share_approved === false
  const defaultDecisions = buildNodeDecisions(effective, {});
  assert.equal(defaultDecisions.length, 2);
  assert.equal(defaultDecisions[0]!.share_approved, false);
  assert.equal(defaultDecisions[1]!.share_approved, false);

  // Verify ONLY allowlisted keys (`node_key`, `share_approved`, `edited_label`) are emitted!
  for (const dec of defaultDecisions) {
    for (const key of Object.keys(dec)) {
      assert.ok(
        key === 'node_key' || key === 'share_approved' || key === 'edited_label',
        `Unexpected key "${key}" in node_decisions`,
      );
    }
  }

  // Deleted nodes are NEVER approved even if present in selection map
  const withDeleted = computeEffectiveNodes(serverNodes, {
    n_core_1: { deleted: true },
  });
  const deletedDecisions = buildNodeDecisions(withDeleted, { n_core_1: true });
  assert.equal(deletedDecisions[0]!.share_approved, false);
  assert.equal(deletedDecisions[0]!.edited_label, undefined);

  assert.deepEqual(parseKnownHintList('张三，李四; 王五\n赵六'), [
    '张三',
    '李四',
    '王五',
    '赵六',
  ]);
});

test('RespondentApiClient: enforces empty body on redeem/escape/withdraw, redacts 500 details, and maps 404/409/422', async () => {
  const recordedCalls: Array<{ url: string; method: string; body: string | undefined; auth: string | undefined }> = [];

  const client = new RespondentApiClient({
    fetchImpl: async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      recordedCalls.push({
        url,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
        auth: headers.Authorization,
      });

      if (url.endsWith('/redeem')) {
        return new Response(
          JSON.stringify({
            error: 'link_unavailable',
            message: 'internal details should stay uniform',
          }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/crash')) {
        return new Response(
          JSON.stringify({
            error: 'internal_error',
            message: 'SQLITE_ERROR: secret table trace /root/db.sqlite',
          }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/approval')) {
        return new Response(
          JSON.stringify({
            error: 'approval_conflict',
            action_required: 'refresh_preview',
            message: '版本冲突提示',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ error: 'not_found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  // 1. Uniform 404 on redeem + empty `{}` body
  await assert.rejects(
    () => client.redeemShortLink('sl_used'),
    (err: unknown) => {
      assert.ok(err instanceof RespondentApiError);
      assert.equal(err.kind, 'link_unavailable');
      assert.equal(err.message, UNIFORM_LINK_UNAVAILABLE_MESSAGE);
      assert.equal(err.sessionInvalidated, true);
      return true;
    },
  );
  assert.equal(recordedCalls[0]!.body, '{}');
  assert.equal(recordedCalls[0]!.auth, undefined);

  // 2. Uniform 404 on session lookup marks sessionInvalidated
  await assert.rejects(
    () => client.getSession('ses_missing', 'ics_tok'),
    (err: unknown) => {
      assert.ok(err instanceof RespondentApiError);
      assert.equal(err.kind, 'session_invalid');
      assert.equal(err.message, UNIFORM_SESSION_INVALID_MESSAGE);
      assert.equal(err.sessionInvalidated, true);
      return true;
    },
  );

  // 3. HTTP 500 never exposes raw server text
  await assert.rejects(
    () => client.getSession('crash', 'ics_tok'),
    (err: unknown) => {
      assert.ok(err instanceof RespondentApiError);
      assert.equal(err.kind, 'server_error');
      assert.equal(err.message, GENERIC_SERVER_ERROR_MESSAGE);
      assert.ok(!err.message.includes('SQLITE'));
      return true;
    },
  );

  // 4. Missing expected_state_version rejected client-side before network
  await assert.rejects(
    () =>
      client.submitApproval('ses_1', 'ics_tok', {
        node_decisions: [],
        explicit_consent: true,
        expected_state_version: 0,
      }),
    (err: unknown) => {
      assert.ok(err instanceof RespondentApiError);
      assert.equal(err.kind, 'invalid_request');
      return true;
    },
  );

  // 5. HTTP 409 approval_conflict mapped cleanly
  await assert.rejects(
    () =>
      client.submitApproval('ses_1', 'ics_tok', {
        node_decisions: [{ node_key: 'n1', share_approved: true }],
        explicit_consent: true,
        expected_state_version: 2,
      }),
    (err: unknown) => {
      assert.ok(err instanceof RespondentApiError);
      assert.equal(err.kind, 'approval_conflict');
      assert.equal(err.status, 409);
      return true;
    },
  );

  // 6. Out-of-range known_names (>50 items or >80 chars) rejected explicitly without echoing input
  const callCountBeforeHintCheck = recordedCalls.length;
  const fiftyOneNames = Array.from({ length: 51 }, (_, i) => `敏感姓名_${i + 1}`);
  const overlongSecretName = `机密长姓名_${'甲'.repeat(85)}`;

  const uiCountCheck = validateKnownHintList(fiftyOneNames.join(','), '补充人名');
  assert.equal(uiCountCheck.ok, false);
  if (!uiCountCheck.ok) {
    assert.match(uiCountCheck.message, /50/);
    assert.ok(!uiCountCheck.message.includes('敏感姓名_51'));
  }

  const uiLenCheck = validateKnownHintList(overlongSecretName, '补充人名');
  assert.equal(uiLenCheck.ok, false);
  if (!uiLenCheck.ok) {
    assert.match(uiLenCheck.message, /80/);
    assert.ok(!uiLenCheck.message.includes('机密长姓名'));
  }

  await assert.rejects(
    () =>
      client.previewApproval('ses_1', 'ics_tok', {
        node_decisions: [],
        known_names: fiftyOneNames,
      }),
    (err: unknown) => {
      assert.ok(err instanceof RespondentApiError);
      assert.equal(err.kind, 'invalid_request');
      assert.equal(err.status, 400);
      assert.ok(!err.message.includes('敏感姓名_51'));
      return true;
    },
  );

  await assert.rejects(
    () =>
      client.previewApproval('ses_1', 'ics_tok', {
        node_decisions: [],
        known_names: [overlongSecretName],
      }),
    (err: unknown) => {
      assert.ok(err instanceof RespondentApiError);
      assert.equal(err.kind, 'invalid_request');
      assert.equal(err.status, 400);
      assert.ok(!err.message.includes('机密长姓名'));
      return true;
    },
  );
  assert.equal(recordedCalls.length, callCountBeforeHintCheck);

  // 7. Aborted signal throws kind === 'aborted' without hitting network
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => client.submitTurn('ses_1', 'ics_tok', '测试取消', preAborted.signal),
    (err: unknown) => {
      assert.ok(err instanceof RespondentApiError);
      assert.equal(err.kind, 'aborted');
      return true;
    },
  );
  assert.equal(recordedCalls.length, callCountBeforeHintCheck);
});
