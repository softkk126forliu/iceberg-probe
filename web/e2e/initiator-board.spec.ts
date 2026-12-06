import { request as rawHttpRequest } from 'node:http';
import { expect, test, type Page } from '@playwright/test';

const APP_PORT = Number(process.env.E2E_APP_PORT || 4177);
const APP_BASE = `http://127.0.0.1:${APP_PORT}`;
const CONTROL_BASE = `http://127.0.0.1:${process.env.E2E_CONTROL_PORT || 4178}`;

interface SeededInitiator {
  initiator_id: string;
  initiator_api_key: string;
  credential_id: string;
}

async function seedInitiator(
  options: { display_name?: string; role_context?: string } = {},
): Promise<SeededInitiator> {
  const res = await fetch(`${CONTROL_BASE}/__e2e/seed-initiator`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as SeededInitiator;
}

async function createProbeViaApi(
  apiKey: string,
  input: {
    topic: string;
    opening_prompt?: string;
    workplace_delegated?: boolean;
    max_turns?: number;
    expires_in_hours?: number;
    retention_days?: number;
  },
) {
  const res = await fetch(`${APP_BASE}/api/probes`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as {
    probe: { id: string; topic: string; workplace_delegated: boolean };
    short_link: { id: string; token: string; expires_at: string };
  };
}

/**
 * Drive a real respondent session through redeem -> turn -> approve on the real backend,
 * returning `{ session_id, session_token }` so withdrawal / visibility can be tested live.
 */
async function redeemTurnAndApproveViaApi(
  shortLinkToken: string,
  options: {
    userText?: string;
    editedCoreLabel?: string;
    workplaceDelegated?: boolean;
  } = {},
): Promise<{ session_id: string; session_token: string }> {
  const redeemRes = await fetch(
    `${APP_BASE}/api/short-links/${encodeURIComponent(shortLinkToken)}/redeem`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    },
  );
  expect(redeemRes.status).toBe(200);
  const redeemed = (await redeemRes.json()) as {
    session_id: string;
    session_token: string;
  };

  const turnRes = await fetch(
    `${APP_BASE}/api/sessions/${encodeURIComponent(redeemed.session_id)}/turns`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redeemed.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: options.userText ?? '希望先把阶段性核心目标边界对齐。' }),
    },
  );
  expect(turnRes.status).toBe(200);

  const stateRes = await fetch(
    `${APP_BASE}/api/sessions/${encodeURIComponent(redeemed.session_id)}/approval`,
    {
      headers: { Authorization: `Bearer ${redeemed.session_token}` },
    },
  );
  expect(stateRes.status).toBe(200);
  const approvalState = (await stateRes.json()) as {
    state_version: number;
    nodes: Array<{ node_key: string; node_type: string }>;
  };

  const coreNode = approvalState.nodes.find((n) => n.node_type === 'core_B')!;
  expect(coreNode).toBeTruthy();

  const submitBody: Record<string, unknown> = {
    node_decisions: [
      {
        node_key: coreNode.node_key,
        share_approved: true,
        ...(options.editedCoreLabel ? { edited_label: options.editedCoreLabel } : {}),
      },
    ],
    explicit_consent: true,
    expected_state_version: approvalState.state_version,
    ...(options.workplaceDelegated ? { workplace_double_confirm: true } : {}),
  };

  let submitRes = await fetch(
    `${APP_BASE}/api/sessions/${encodeURIComponent(redeemed.session_id)}/approval`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redeemed.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(submitBody),
    },
  );

  if (submitRes.status === 422) {
    const piiJson = (await submitRes.json()) as {
      error: string;
      state_version: number;
    };
    expect(piiJson.error).toBe('pii_review_required');
    submitRes = await fetch(
      `${APP_BASE}/api/sessions/${encodeURIComponent(redeemed.session_id)}/approval`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${redeemed.session_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ...submitBody,
          expected_state_version: piiJson.state_version,
          confirm_pii_redactions: true,
        }),
      },
    );
  }

  expect(submitRes.status).toBe(200);
  return redeemed;
}

async function enterWorkbenchWithKey(page: Page, apiKey: string) {
  await page.goto('/initiator');
  await expect(page.getByTestId('initiator-auth-view')).toBeVisible();
  await page.getByTestId('initiator-key-input').fill(apiKey);
  await page.getByTestId('initiator-auth-submit').click();
  await expect(page.getByTestId('initiator-workbench')).toBeVisible();
}

function sendRawGet(rawPath: string): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = rawHttpRequest(
      { host: '127.0.0.1', port: APP_PORT, method: 'GET', path: rawPath },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', rejectPromise);
    req.end();
  });
}

test.describe('Step 4b Initiator Workbench, X-Ray Lite, Observer & §6.2 Cleanup E2E', () => {
  test('4b-0. [§6.2.3 滑块清理验证] 受访端节点抽屉已彻底移除 drawer-slider-* 与 drawer-confidence-*，且改字与删除/恢复仍正常', async ({
    page,
  }) => {
    const init = await seedInitiator();
    const created = await createProbeViaApi(init.initiator_api_key, {
      topic: '节点抽屉滑块移除核验',
      max_turns: 4,
    });

    await page.goto(`/s/${created.short_link.token}`);
    await page.getByTestId('turn-input').fill('想先把这次沟通的核心边界梳理清楚。');
    await page.getByTestId('send-turn-button').click();
    await expect(page.getByTestId('candidate-chip').first()).toBeVisible();

    await page.getByTestId('iceberg-capsule-toggle').click();
    await expect(page.getByTestId('node-drawer')).toBeVisible();

    // Strictly ZERO slider or local confidence controls inside drawer
    await expect(page.locator('[data-testid^="drawer-slider-"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="drawer-confidence-"]')).toHaveCount(0);
    await expect(page.locator('#iceberg-node-drawer input[type="range"]')).toHaveCount(0);

    // Edit label & delete/restore node still work with R16 provenance
    const firstCard = page.locator('[data-testid^="drawer-node-"]').first();
    await firstCard.getByRole('button', { name: '改写文案' }).click();
    await firstCard.locator('textarea').fill('手改后的明确议题表述');
    await firstCard.getByRole('button', { name: '暂存改写' }).click();
    await expect(firstCard).toContainText('手改后的明确议题表述');
    await expect(firstCard).toContainText('来源：用户手改');

    await firstCard.getByRole('button', { name: '删除误判节点' }).click();
    await expect(firstCard).toContainText('已排除');
    await firstCard.getByRole('button', { name: '恢复该节点' }).click();
    await expect(firstCard).toContainText('已改写');
  });

  test('4b-1. [§10.2 #1 发起人认证] 无效 icb_ 凭证收到真实 401 -> 留在认证入口且零残留；跨角色 ics_ 令牌被拒；有效 icb_ 进入工作台', async ({
    page,
  }) => {
    const init = await seedInitiator();
    await page.goto('/initiator');
    await expect(page.getByTestId('initiator-auth-view')).toBeVisible();
    await expect(page.getByTestId('initiator-key-input')).toHaveAttribute('type', 'password');

    // 1. Invalid `icb_` key hits GET /api/usage -> 401 -> stays on auth view, input cleared
    const badKey = 'icb_invalid_nonexistent_secret_key_999999';
    const usage401Promise = page.waitForResponse(
      (r) => r.url().endsWith('/api/usage') && r.request().method() === 'GET',
    );
    await page.getByTestId('initiator-key-input').fill(badKey);
    await page.getByTestId('initiator-auth-submit').click();
    const usage401Res = await usage401Promise;
    expect(usage401Res.status()).toBe(401);

    await expect(page.getByTestId('initiator-auth-view')).toBeVisible();
    await expect(page.getByTestId('initiator-auth-error')).toBeVisible();
    await expect(page.getByTestId('initiator-key-input')).toHaveValue('');
    expect(await page.content()).not.toContain(badKey);

    // 2. Respondent `ics_` token rejected without entering workbench
    await page.getByTestId('initiator-key-input').fill('ics_respondent_token_attempt_1234567890');
    await page.getByTestId('initiator-auth-submit').click();
    await expect(page.getByTestId('initiator-auth-view')).toBeVisible();
    await expect(page.getByTestId('initiator-auth-error')).toBeVisible();

    // 3. Valid `icb_` key enters workbench & displays restricted perspective notice
    await page.getByTestId('initiator-key-input').fill(init.initiator_api_key);
    await page.getByTestId('initiator-auth-submit').click();
    await expect(page.getByTestId('initiator-workbench')).toBeVisible();
    await expect(page.getByTestId('initiator-restricted-perspective-banner')).toContainText(
      '受限视角',
    );
  });

  test('4b-2. [§10.2 #2 & #8 创建探针 + 短链管理 + 本地二维码零外链] 签发明文与 SVG 二维码一次性展示、可复制、关闭/刷新后不可再见明文，支持续签与吊销', async ({
    page,
  }) => {
    const externalRequests: string[] = [];
    await page.route('**/*', async (route) => {
      const reqUrl = new URL(route.request().url());
      if (reqUrl.origin !== APP_BASE && reqUrl.protocol !== 'data:' && reqUrl.protocol !== 'blob:') {
        externalRequests.push(route.request().url());
        await route.abort();
        return;
      }
      await route.continue();
    });

    const init = await seedInitiator();
    await enterWorkbenchWithKey(page, init.initiator_api_key);

    await page.getByTestId('initiator-tab-create').click();
    await expect(page.getByTestId('initiator-create-panel')).toBeVisible();

    // Instant client-side validation blocks out-of-range max_turns (31) before network
    await page.getByTestId('create-topic-input').fill('跨团队交付复盘');
    await page.getByTestId('create-max-turns-input').fill('31');
    await expect(page.getByTestId('create-probe-validation-error')).toBeVisible();
    await expect(page.getByTestId('create-probe-submit')).toBeDisabled();

    // Workplace checkbox requires secondary acknowledgment before submit enables
    await page.getByTestId('create-max-turns-input').fill('6');
    await page.getByTestId('create-workplace-checkbox').check();
    await expect(page.getByTestId('create-probe-submit')).toBeDisabled();
    await page.getByTestId('create-workplace-ack-checkbox').check();
    await expect(page.getByTestId('create-probe-submit')).toBeEnabled();

    const createResPromise = page.waitForResponse(
      (r) => r.url().endsWith('/api/probes') && r.request().method() === 'POST',
    );
    await page.getByTestId('create-probe-submit').click();
    const createRes = await createResPromise;
    expect(createRes.status()).toBe(201);
    const createdJson = (await createRes.json()) as {
      probe: { id: string };
      short_link: { id: string; token: string };
    };

    // One-time modal shows plaintext link + local SVG QR + copy + one-time warning
    await expect(page.getByTestId('one-time-link-modal')).toBeVisible();
    await expect(page.getByTestId('one-time-link-warning')).toContainText('关闭后无法再查看');
    const displayedUrl = await page.getByTestId('issued-respondent-url').inputValue();
    expect(displayedUrl).toBe(`${APP_BASE}/s/${createdJson.short_link.token}`);

    const qrSvg = page.getByTestId('short-link-qrcode');
    await expect(qrSvg).toBeVisible();
    const qrPathD = await qrSvg.locator('path').getAttribute('d');
    expect(qrPathD).toBeTruthy();
    expect(qrPathD!.startsWith('M')).toBe(true);

    await page.getByTestId('copy-short-link-button').click();
    await expect(page.getByTestId('copy-short-link-feedback')).toContainText('已复制');

    // Dismiss one-time modal -> plaintext token disappears from DOM
    await page.getByTestId('dismiss-one-time-link-button').click();
    await expect(page.getByTestId('one-time-link-modal')).toHaveCount(0);
    expect(await page.content()).not.toContain(createdJson.short_link.token);

    // Reload page -> must re-authenticate (`icb_` was memory-only), and probe detail NEVER shows plaintext token or hash
    await page.reload();
    await expect(page.getByTestId('initiator-auth-view')).toBeVisible();
    await page.getByTestId('initiator-key-input').fill(init.initiator_api_key);
    await page.getByTestId('initiator-auth-submit').click();

    await page.getByTestId(`open-probe-detail-${createdJson.probe.id}`).click();
    await expect(page.getByTestId('initiator-probe-detail')).toBeVisible();
    await expect(page.getByTestId('detail-workplace-badge')).toBeVisible();

    const detailHtml = await page.content();
    expect(detailHtml).not.toContain(createdJson.short_link.token);
    expect(detailHtml).not.toContain('token_hash');

    // Issue an additional short link + revoke it
    await page.getByTestId('issue-short-link-button').click();
    await expect(page.getByTestId('one-time-link-modal')).toBeVisible();
    await page.getByTestId('dismiss-one-time-link-button').click();

    const revokeBtn = page.getByTestId(`revoke-short-link-${createdJson.short_link.id}`);
    await revokeBtn.click();
    await expect(page.getByTestId(`short-link-status-${createdJson.short_link.id}`)).toContainText(
      'revoked',
    );

    // Strictly ZERO external domain requests during QR rendering & probe workflow
    expect(externalRequests).toEqual([]);
  });

  test('4b-3. [§10.2 #3 看板四态与职场委托标注] 待填写 / 梳理中 / 已回传 / 已过期 四态准确渲染且职场委托显著标注', async ({
    page,
  }) => {
    const init = await seedInitiator();

    // 1. 待填写 (pending)
    const pPending = await createProbeViaApi(init.initiator_api_key, {
      topic: '四态测试_待填写探针',
    });

    // 2. 梳理中 (in_progress: redeemed, unapproved)
    const pInProgress = await createProbeViaApi(init.initiator_api_key, {
      topic: '四态测试_梳理中探针',
      workplace_delegated: true,
    });
    const redInProg = await fetch(
      `${APP_BASE}/api/short-links/${encodeURIComponent(pInProgress.short_link.token)}/redeem`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(redInProg.status).toBe(200);

    // 3. 已回传 (delivered: approved)
    const pDelivered = await createProbeViaApi(init.initiator_api_key, {
      topic: '四态测试_已回传探针',
      workplace_delegated: true,
    });
    await redeemTurnAndApproveViaApi(pDelivered.short_link.token, {
      workplaceDelegated: true,
    });

    // 4. 已过期 (expired: short TTL elapsed)
    const pExpired = await createProbeViaApi(init.initiator_api_key, {
      topic: '四态测试_已过期探针',
      expires_in_hours: 0.00005, // ~180ms
      retention_days: 2,
    });
    await new Promise((r) => setTimeout(r, 260));

    await enterWorkbenchWithKey(page, init.initiator_api_key);

    const rowPending = page.locator(
      `[data-testid="board-probe-item"][data-probe-id="${pPending.probe.id}"]`,
    );
    await expect(rowPending.getByTestId('probe-progress-badge')).toHaveText('待填写');

    const rowInProg = page.locator(
      `[data-testid="board-probe-item"][data-probe-id="${pInProgress.probe.id}"]`,
    );
    await expect(rowInProg.getByTestId('probe-progress-badge')).toHaveText('梳理中');
    await expect(rowInProg.getByTestId('board-workplace-badge')).toContainText('职场委托');

    const rowDelivered = page.locator(
      `[data-testid="board-probe-item"][data-probe-id="${pDelivered.probe.id}"]`,
    );
    await expect(rowDelivered.getByTestId('probe-progress-badge')).toHaveText('已回传');
    await expect(rowDelivered.getByTestId('probe-approved-flag')).toContainText('已核准简报可读');
    await expect(rowDelivered.getByTestId('board-workplace-badge')).toContainText('职场委托');

    const rowExpired = page.locator(
      `[data-testid="board-probe-item"][data-probe-id="${pExpired.probe.id}"]`,
    );
    await expect(rowExpired.getByTestId('probe-progress-badge')).toHaveText('已过期');
  });

  test('4b-4. [§10.2 #4 简报读取与撤回即时性] 阅读已核准简报 -> 受访端撤回 -> 刷新即获 404 且旧简报内容零残留，看板退回梳理中', async ({
    page,
  }) => {
    const init = await seedInitiator();
    const probe = await createProbeViaApi(init.initiator_api_key, {
      topic: '撤回即时性验证探针',
      workplace_delegated: true,
    });

    const uniqueBriefCanary = '撤回前可见的核心诉求金丝雀_WITHDRAW_CANARY_7788';
    const session = await redeemTurnAndApproveViaApi(probe.short_link.token, {
      editedCoreLabel: uniqueBriefCanary,
      workplaceDelegated: true,
    });

    await enterWorkbenchWithKey(page, init.initiator_api_key);
    await page.getByTestId(`open-brief-reader-${probe.probe.id}`).click();

    await expect(page.getByTestId('initiator-brief-content')).toBeVisible();
    await expect(page.getByTestId('brief-workplace-badge')).toContainText('职场委托');
    await expect(page.getByTestId('initiator-brief-markdown')).toContainText(uniqueBriefCanary);
    await expect(page.getByTestId('initiator-brief-disclaimer')).toContainText('不属于医疗器械');

    // Respondent withdraws approval on the real server
    const withdrawRes = await fetch(
      `${APP_BASE}/api/sessions/${encodeURIComponent(session.session_id)}/approval/withdraw`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.session_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      },
    );
    expect(withdrawRes.status).toBe(200);

    // Initiator clicks refresh -> GET /brief returns 404 -> brief content immediately cleared from DOM
    const brief404Promise = page.waitForResponse(
      (r) => r.url().endsWith(`/api/probes/${probe.probe.id}/brief`) && r.request().method() === 'GET',
    );
    await page.getByTestId('refresh-brief-button').click();
    const brief404Res = await brief404Promise;
    expect(brief404Res.status()).toBe(404);

    await expect(page.getByTestId('initiator-uniform-404')).toBeVisible();
    await expect(page.getByTestId('initiator-brief-content')).toHaveCount(0);
    expect(await page.content()).not.toContain(uniqueBriefCanary);

    // Returning to board shows updated status (`梳理中`, `暂无可读简报`)
    await page.getByTestId('brief-back-button').click();
    const row = page.locator(
      `[data-testid="board-probe-item"][data-probe-id="${probe.probe.id}"]`,
    );
    await expect(row.getByTestId('probe-progress-badge')).toHaveText('梳理中');
    await expect(row.getByTestId('probe-approved-flag')).toContainText('暂无可读简报');
  });

  test('4b-5. [§10.2 #5 跨探针检索与游标分页] 关键词检索 -> has_more + 原样 next_cursor 加载第二页；limit=51 触发 400 且 UI 提示且不重试', async ({
    page,
  }) => {
    const init = await seedInitiator();

    for (let i = 1; i <= 3; i += 1) {
      const created = await createProbeViaApi(init.initiator_api_key, {
        topic: `检索分页专项议题_${i}`,
      });
      await redeemTurnAndApproveViaApi(created.short_link.token, {
        editedCoreLabel: `统一检索锚点词_第${i}份核准简报`,
      });
    }

    await enterWorkbenchWithKey(page, init.initiator_api_key);
    await page.getByTestId('initiator-tab-search').click();
    await expect(page.getByTestId('initiator-search-panel')).toBeVisible();

    // Verify probe filter is strictly a `<select>` of owned probes (no arbitrary ID text input)
    const selectTag = await page
      .getByTestId('search-probe-select')
      .evaluate((el) => el.tagName.toLowerCase());
    expect(selectTag).toBe('select');

    // Page 1: q="统一检索锚点词", limit=2 -> returns 2 items, has_more=true, next_cursor non-null
    await page.getByTestId('search-q-input').fill('统一检索锚点词');
    await page.getByTestId('search-limit-input').fill('2');

    const page1ResPromise = page.waitForResponse(
      (r) => r.url().includes('/api/dashboard/search') && r.request().method() === 'GET',
    );
    await page.getByTestId('search-submit-button').click();
    const page1Res = await page1ResPromise;
    expect(page1Res.status()).toBe(200);
    const page1Json = (await page1Res.json()) as {
      has_more: boolean;
      next_cursor: string | null;
      results: unknown[];
    };
    expect(page1Json.results).toHaveLength(2);
    expect(page1Json.has_more).toBe(true);
    expect(page1Json.next_cursor).toBeTruthy();

    await expect(page.getByTestId('search-result-item')).toHaveCount(2);
    await expect(page.getByTestId('search-load-more-button')).toBeVisible();

    // Page 2: clicking "加载更多" passes server's `next_cursor` verbatim -> loads 3rd item & hides button
    const page2ResPromise = page.waitForResponse(
      (r) => r.url().includes('/api/dashboard/search') && r.request().method() === 'GET',
    );
    await page.getByTestId('search-load-more-button').click();
    const page2Res = await page2ResPromise;
    expect(page2Res.status()).toBe(200);
    const reqUrl2 = new URL(page2Res.url());
    expect(reqUrl2.searchParams.get('cursor')).toBe(page1Json.next_cursor);

    const page2Json = (await page2Res.json()) as { has_more: boolean; results: unknown[] };
    expect(page2Json.results).toHaveLength(1);
    expect(page2Json.has_more).toBe(false);
    await expect(page.getByTestId('search-result-item')).toHaveCount(3);
    await expect(page.getByTestId('search-load-more-button')).toHaveCount(0);

    // limit=51 -> UI shows inline limit error AND submitting hits HTTP 400 once (zero retries!)
    let search400Count = 0;
    page.on('request', (req) => {
      if (req.url().includes('/api/dashboard/search')) {
        search400Count += 1;
      }
    });

    await page.getByTestId('search-limit-input').fill('51');
    await expect(page.getByTestId('search-limit-error')).toBeVisible();

    const limit400Promise = page.waitForResponse(
      (r) => r.url().includes('/api/dashboard/search') && r.request().method() === 'GET',
    );
    await page.getByTestId('search-submit-button').click();
    const limit400Res = await limit400Promise;
    expect(limit400Res.status()).toBe(400);

    await page.waitForTimeout(250);
    expect(search400Count).toBe(1);
    await expect(page.getByTestId('search-error-banner')).toBeVisible();
    await expect(page.getByTestId('search-error-banner')).toContainText('400');
  });

  test('4b-6. [§10.2 #6 租户隔离] 访问他人 probe_id vs 不存在 probe_id -> 逐字一致统一 404 文案，不区分不存在与无权', async ({
    page,
  }) => {
    const initiatorA = await seedInitiator({ display_name: 'Tenant A' });
    const initiatorB = await seedInitiator({ display_name: 'Tenant B' });

    const foreignProbe = await createProbeViaApi(initiatorB.initiator_api_key, {
      topic: '租户B机密探针主题_严禁向A泄露',
    });
    await redeemTurnAndApproveViaApi(foreignProbe.short_link.token, {
      editedCoreLabel: '租户B机密核心诉求_严禁泄露',
    });

    // 1. Initiator A visits foreign probe brief URL `/initiator/briefs/:foreignId`
    await page.goto(`/initiator/briefs/${foreignProbe.probe.id}`);
    await page.getByTestId('initiator-key-input').fill(initiatorA.initiator_api_key);
    await page.getByTestId('initiator-auth-submit').click();
    await expect(page.getByTestId('initiator-uniform-404')).toBeVisible();
    const foreignBriefMsg = await page
      .getByTestId('initiator-uniform-404')
      .locator('span')
      .textContent();
    expect(await page.content()).not.toContain('租户B机密');

    // 2. Initiator A visits completely non-existent probe brief URL `/initiator/briefs/prb_missing_000`
    await page.goto('/initiator/briefs/prb_missing_000');
    await page.getByTestId('initiator-key-input').fill(initiatorA.initiator_api_key);
    await page.getByTestId('initiator-auth-submit').click();
    await expect(page.getByTestId('initiator-uniform-404')).toBeVisible();
    const missingBriefMsg = await page
      .getByTestId('initiator-uniform-404')
      .locator('span')
      .textContent();

    expect(foreignBriefMsg).toBe(missingBriefMsg);
  });

  test('4b-7. [§10.2 #7 凭证与简报零落盘] 检查 localStorage / sessionStorage / cookie / location.href / console 均无 icb_ 凭证、简报内容与短链明文', async ({
    page,
  }) => {
    const consoleLogs: string[] = [];
    page.on('console', (msg) => consoleLogs.push(msg.text()));

    const init = await seedInitiator();
    const briefSecretCanary = '发起人端不落盘简报正文_NO_STORAGE_CANARY_5566';
    const created = await createProbeViaApi(init.initiator_api_key, {
      topic: '零落盘核验探针',
    });
    await redeemTurnAndApproveViaApi(created.short_link.token, {
      editedCoreLabel: briefSecretCanary,
    });

    await enterWorkbenchWithKey(page, init.initiator_api_key);
    await page.getByTestId(`open-brief-reader-${created.probe.id}`).click();
    await expect(page.getByTestId('initiator-brief-markdown')).toContainText(briefSecretCanary);

    const snapshot = await page.evaluate(async () => {
      const dump = (s: Storage) => {
        const out: Record<string, string | null> = {};
        for (let i = 0; i < s.length; i += 1) {
          const k = s.key(i);
          if (k !== null) out[k] = s.getItem(k);
        }
        return out;
      };
      const regs = navigator.serviceWorker
        ? await navigator.serviceWorker.getRegistrations()
        : [];
      return {
        href: window.location.href,
        localStorage: dump(window.localStorage),
        sessionStorage: dump(window.sessionStorage),
        cookie: document.cookie,
        swCount: regs.length,
      };
    });

    expect(snapshot.swCount).toBe(0);
    const serialized = JSON.stringify({ ...snapshot, consoleLogs });
    expect(serialized).not.toContain(init.initiator_api_key);
    expect(serialized).not.toContain('icb_');
    expect(serialized).not.toContain(briefSecretCanary);
    expect(serialized).not.toContain(created.short_link.token);
  });

  test('4b-8. [§10.2 #9 X-Ray 精简版诚实性] 如实展示护栏拦截不留存与未开放维度不可用说明，零假数据，且 [Cost] 与真实 GET /api/usage 一致', async ({
    page,
  }) => {
    const init = await seedInitiator();
    const created = await createProbeViaApi(init.initiator_api_key, {
      topic: 'X-Ray 诚实性核验',
    });
    await redeemTurnAndApproveViaApi(created.short_link.token);

    await enterWorkbenchWithKey(page, init.initiator_api_key);
    await page.getByTestId('initiator-tab-xray').click();
    await expect(page.getByTestId('xray-lite-panel')).toBeVisible();

    // Honest privacy & unavailability disclosures
    await expect(page.getByTestId('xray-guardrail-privacy-notice')).toContainText(
      '护栏拦截记录不留存（隐私保护）',
    );
    await expect(page.getByTestId('xray-sensor-unavailable')).toContainText('不可用');
    await expect(page.getByTestId('xray-router-unavailable')).toContainText('不可用');
    await expect(page.getByTestId('xray-router-unavailable')).toContainText('R:Q');
    await expect(page.getByTestId('xray-cost-partial-unavailable')).toContainText('不可用');

    // Cost values match real `/api/usage` response (> 0 after 1 turn)
    const usageRes = await fetch(`${APP_BASE}/api/usage`, {
      headers: { Authorization: `Bearer ${init.initiator_api_key}` },
    });
    const usageJson = (await usageRes.json()) as {
      usage: { total_turns_recorded: number; total_tokens: number };
    };
    expect(usageJson.usage.total_turns_recorded).toBe(1);
    await expect(page.getByTestId('xray-cost-values')).toContainText(
      String(usageJson.usage.total_tokens),
    );
  });

  test('4b-9. [§10.2 #10 响应头保护] /initiator、/initiator/briefs/:id 与 /observer 均下发 frame-ancestors none 与 X-Frame-Options DENY', async () => {
    for (const routePath of ['/initiator', '/initiator/briefs/prb_check', '/observer']) {
      const res = await sendRawGet(routePath);
      expect(res.status).toBe(200);
      const csp = String(res.headers['content-security-policy'] ?? '');
      expect(csp).toContain("frame-ancestors 'none'");
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(String(res.headers['cache-control'] ?? '')).toContain('no-store');
    }
  });

  test('4b-10. [§10.2 #11 观察者通道] 明确标注「非产品功能」，仅调用既有只读端点、零外部域名请求、零敏感哈希或明文短链泄露', async ({
    page,
  }) => {
    const init = await seedInitiator();
    const created = await createProbeViaApi(init.initiator_api_key, {
      topic: '观察者通道只读自查探针',
    });
    await redeemTurnAndApproveViaApi(created.short_link.token, {
      editedCoreLabel: '观察者自查可读核准条目',
    });

    const apiRequestsMade: Array<{ method: string; pathname: string; origin: string }> = [];
    page.on('request', (req) => {
      const u = new URL(req.url());
      if (u.pathname.startsWith('/api/')) {
        apiRequestsMade.push({ method: req.method(), pathname: u.pathname, origin: u.origin });
      }
    });

    await page.goto('/observer');
    await expect(page.getByTestId('observer-selfcheck-view')).toBeVisible();
    await expect(page.getByTestId('observer-non-product-banner')).toContainText('非产品功能');

    await page.getByTestId('observer-key-input').fill(init.initiator_api_key);
    await page.getByTestId('observer-enter-button').click();
    await expect(page.getByTestId('observer-readonly-list-panel')).toBeVisible();

    await page.getByTestId(`observer-inspect-brief-${created.probe.id}`).click();
    await expect(page.getByTestId('observer-brief-markdown')).toContainText(
      '观察者自查可读核准条目',
    );

    // Strictly ONLY existing GET endpoints on same origin
    expect(apiRequestsMade.length).toBeGreaterThanOrEqual(2);
    for (const r of apiRequestsMade) {
      expect(r.origin).toBe(APP_BASE);
      expect(r.method).toBe('GET');
      expect(
        r.pathname === '/api/dashboard/probes' ||
          r.pathname === `/api/probes/${created.probe.id}/brief`,
      ).toBe(true);
    }

    const html = await page.content();
    expect(html).not.toContain('token_hash');
    expect(html).not.toContain('key_hash');
    expect(html).not.toContain('session_token_hash');
    expect(html).not.toContain(created.short_link.token);
    expect(html).not.toContain(init.initiator_api_key);
  });

  test('4b-11. [§10.2 #12, #13, #14 负向断言] 无 Arena、无账户/记忆/档案/订阅 UI、无词频/分布图/导出/聚合统计（检索页仅列表）', async ({
    page,
  }) => {
    const init = await seedInitiator();
    const created = await createProbeViaApi(init.initiator_api_key, {
      topic: '负向边界核验探针',
    });
    await redeemTurnAndApproveViaApi(created.short_link.token, {
      editedCoreLabel: '负向断言检索列表单条验证',
    });

    // 1. `/arena` is not a valid SPA route on production server -> 404
    const arenaRouteRes = await sendRawGet('/arena');
    expect(arenaRouteRes.status).toBe(404);

    // 2. Inspect Initiator Workbench tabs & Search results page
    await enterWorkbenchWithKey(page, init.initiator_api_key);
    const navText = (await page.getByTestId('initiator-nav-tabs').textContent()) ?? '';
    expect(navText.toLowerCase()).not.toContain('arena');
    expect(navText).not.toMatch(/对照台|注册|订阅|个人档案|历史回顾|词云|词频|趋势报表|导出/);

    await page.getByTestId('initiator-tab-search').click();
    await page.getByTestId('search-q-input').fill('负向断言');
    await page.getByTestId('search-submit-button').click();
    await expect(page.getByTestId('search-result-item')).toHaveCount(1);

    // Search panel must contain ONLY form + plain `search-results-list` — zero charts, canvas, wordclouds, counts, or export buttons
    const searchPanel = page.getByTestId('initiator-search-panel');
    await expect(searchPanel.locator('canvas')).toHaveCount(0);
    await expect(searchPanel.locator('svg')).toHaveCount(0);
    const searchPanelText = (await searchPanel.textContent()) ?? '';
    expect(searchPanelText).not.toMatch(/词云|词频|分布图|趋势|共\s*\d+\s*条|导出|下载报表/);
  });

  test('4b-12. [§8.1 #8 凭证轮换与吊销] 轮换签发新密钥并自动吊销旧密钥 -> 旧密钥 401，新密钥继续工作，且支持吊销指定自有凭证', async ({
    page,
  }) => {
    const init = await seedInitiator();
    await enterWorkbenchWithKey(page, init.initiator_api_key);

    await page.getByTestId('initiator-tab-credentials').click();
    await expect(page.getByTestId('initiator-credentials-panel')).toBeVisible();

    // 1. Rotate with `revoke_previous = true`
    await page.getByTestId('cred-label-input').fill('轮换主密钥');
    await page.getByTestId('cred-days-input').fill('30');
    await page.getByTestId('cred-revoke-previous-checkbox').check();
    await page.getByTestId('rotate-credential-submit').click();

    await expect(page.getByTestId('rotated-key-reveal')).toBeVisible();
    const rotatedKey = await page.getByTestId('rotated-api-key-value').inputValue();
    expect(rotatedKey).toMatch(/^icb_/);
    expect(rotatedKey).not.toBe(init.initiator_api_key);

    // Old key must now be rejected with 401 on the server
    const oldKeyCheck = await fetch(`${APP_BASE}/api/usage`, {
      headers: { Authorization: `Bearer ${init.initiator_api_key}` },
    });
    expect(oldKeyCheck.status).toBe(401);

    // Dismiss plaintext key reveal -> workbench continues working seamlessly with rotated key in ref
    await page.getByTestId('dismiss-rotated-key-button').click();
    await expect(page.getByTestId('rotated-key-reveal')).toHaveCount(0);

    // 2. Issue a secondary overlap credential (`revoke_previous = false`) and revoke it via UI button
    await page.getByTestId('cred-label-input').fill('临时备用密钥');
    await page.getByTestId('rotate-credential-submit').click();
    await expect(page.getByTestId('rotated-key-reveal')).toBeVisible();
    await page.getByTestId('dismiss-rotated-key-button').click();

    const firstRowRevokeBtn = page
      .getByTestId('session-issued-credentials-list')
      .locator('button', { hasText: '吊销此凭证' })
      .first();
    await firstRowRevokeBtn.click();
    await expect(page.getByTestId('credential-feedback')).toContainText('已吊销');
  });

  // ==========================================================================
  // PR #10 Copilot Review Rework Tests (Defects 1, 4, 5, 3, 2, 6 -> +7 tests)
  // ==========================================================================

  test('4b-13. [PR #10 缺陷 1] 探针详情竞态隔离：打开探针 A 详情在途时切往探针 B 详情 -> 轮换代际并中止旧请求，绝不出现 B 的 URL 配 A 的详情', async ({
    page,
  }) => {
    const init = await seedInitiator();
    const probeA = await createProbeViaApi(init.initiator_api_key, {
      topic: '慢速旧探针详情_RACE_DETAIL_A',
    });
    const probeB = await createProbeViaApi(init.initiator_api_key, {
      topic: '快速当前探针详情_RACE_DETAIL_B',
    });

    await enterWorkbenchWithKey(page, init.initiator_api_key);

    // Hold Probe A's detail response for 700ms so it settles AFTER user switches to Probe B
    await page.route(`**/api/probes/${probeA.probe.id}`, async (route) => {
      await new Promise((r) => setTimeout(r, 700));
      try {
        await route.continue();
      } catch {
        // Request may already be aborted by AbortController
      }
    });

    const reqAPromise = page.waitForRequest(
      (req) => req.url().endsWith(`/api/probes/${probeA.probe.id}`) && req.method() === 'GET',
    );
    await page.getByTestId(`open-probe-detail-${probeA.probe.id}`).click();
    await reqAPromise;

    // Before A resolves, return to board and open Probe B detail
    await page.getByTestId('initiator-tab-board').click();
    await page.getByTestId(`open-probe-detail-${probeB.probe.id}`).click();

    await expect(page.getByTestId('initiator-probe-detail')).toContainText(
      '快速当前探针详情_RACE_DETAIL_B',
    );

    // Wait past Probe A's 700ms window and verify Probe B stays intact with zero Probe A leakage
    await page.waitForTimeout(900);
    expect(new URL(page.url()).pathname).toBe(`/initiator/probes/${probeB.probe.id}`);
    const detailPanel = page.getByTestId('initiator-probe-detail');
    await expect(detailPanel).toContainText('快速当前探针详情_RACE_DETAIL_B');
    await expect(detailPanel).toContainText(probeB.probe.id);
    await expect(detailPanel).toContainText(probeB.short_link.id);
    await expect(detailPanel).not.toContainText('慢速旧探针详情_RACE_DETAIL_A');
    await expect(detailPanel).not.toContainText(probeA.probe.id);
    await expect(detailPanel).not.toContainText(probeA.short_link.id);
    await expect(page.getByTestId('initiator-uniform-404')).toHaveCount(0);
  });

  test('4b-14. [PR #10 缺陷 4] 简报阅读竞态隔离：打开探针 A 简报在途时切往探针 B 简报 -> 绝不出现 B 的 probeId 配 A 的简报正文', async ({
    page,
  }) => {
    const init = await seedInitiator();
    const probeA = await createProbeViaApi(init.initiator_api_key, {
      topic: '旧简报探针_RACE_BRIEF_A',
    });
    await redeemTurnAndApproveViaApi(probeA.short_link.token, {
      editedCoreLabel: '旧简报核心诉求金丝雀_STALE_BRIEF_A_111',
    });

    const probeB = await createProbeViaApi(init.initiator_api_key, {
      topic: '新简报探针_RACE_BRIEF_B',
    });
    await redeemTurnAndApproveViaApi(probeB.short_link.token, {
      editedCoreLabel: '新简报核心诉求金丝雀_ACTIVE_BRIEF_B_222',
    });

    await enterWorkbenchWithKey(page, init.initiator_api_key);

    await page.route(`**/api/probes/${probeA.probe.id}/brief`, async (route) => {
      await new Promise((r) => setTimeout(r, 700));
      try {
        await route.continue();
      } catch {
        // Aborted by AbortController
      }
    });

    const briefReqAPromise = page.waitForRequest(
      (req) =>
        req.url().endsWith(`/api/probes/${probeA.probe.id}/brief`) && req.method() === 'GET',
    );
    await page.getByTestId(`open-brief-reader-${probeA.probe.id}`).click();
    await briefReqAPromise;

    // Immediately switch to board and open Probe B's brief before A finishes
    await page.getByTestId('initiator-tab-board').click();
    await page.getByTestId(`open-brief-reader-${probeB.probe.id}`).click();
    await expect(page.getByTestId('initiator-brief-markdown')).toContainText(
      '新简报核心诉求金丝雀_ACTIVE_BRIEF_B_222',
    );

    // Wait past A's 700ms window -> B's brief remains displayed, zero A content or error state
    await page.waitForTimeout(900);
    expect(new URL(page.url()).pathname).toBe(`/initiator/briefs/${probeB.probe.id}`);
    await expect(page.getByTestId('initiator-brief-markdown')).toContainText(
      '新简报核心诉求金丝雀_ACTIVE_BRIEF_B_222',
    );
    await expect(page.getByTestId('initiator-brief-reader')).not.toContainText(
      '旧简报核心诉求金丝雀_STALE_BRIEF_A_111',
    );
    await expect(page.getByTestId('initiator-uniform-404')).toHaveCount(0);
  });

  test('4b-15. [PR #10 缺陷 5] clearSubViews 轮换代际并中止在途请求：详情加载中途返回或切 tab 时中止旧请求，且新代际看板刷新正常', async ({
    page,
  }) => {
    const init = await seedInitiator();
    const probe = await createProbeViaApi(init.initiator_api_key, {
      topic: '在途详情被清除验证探针_CLEAR_5',
    });

    await enterWorkbenchWithKey(page, init.initiator_api_key);

    let detailAborted = false;
    page.on('requestfailed', (req) => {
      if (req.url().endsWith(`/api/probes/${probe.probe.id}`)) {
        detailAborted = true;
      }
    });

    await page.route(`**/api/probes/${probe.probe.id}`, async (route) => {
      await new Promise((r) => setTimeout(r, 800));
      try {
        await route.continue();
      } catch {
        // Aborted
      }
    });

    const detailReqPromise = page.waitForRequest(
      (req) => req.url().endsWith(`/api/probes/${probe.probe.id}`) && req.method() === 'GET',
    );
    await page.getByTestId(`open-probe-detail-${probe.probe.id}`).click();
    await detailReqPromise;

    // Click "返回看板列表" (`resetToBoardList` -> `clearSubViews` + `loadBoardAndUsage` under new generation)
    const freshBoardPromise = page.waitForResponse(
      (res) => res.url().endsWith('/api/dashboard/probes') && res.status() === 200,
    );
    await page.getByTestId('detail-back-button').click();
    await freshBoardPromise;

    await page.waitForTimeout(900);
    expect(detailAborted).toBe(true);
    expect(new URL(page.url()).pathname).toBe('/initiator');
    await expect(page.getByTestId('initiator-board-panel')).toBeVisible();
    await expect(page.getByTestId('initiator-probe-detail')).toHaveCount(0);
    await expect(page.getByTestId('initiator-global-error')).toHaveCount(0);
  });

  test('4b-16. [PR #10 缺陷 3] 登出彻底清除选中 probe_id：认证打开详情后退出，换另一份凭证重新认证 -> URL 为 /initiator、不自动打开子视图、DOM 零旧 probe_id 残留', async ({
    page,
  }) => {
    const initiatorA = await seedInitiator({ display_name: 'Logout Tenant A' });
    const initiatorB = await seedInitiator({ display_name: 'Logout Tenant B' });

    const probeA = await createProbeViaApi(initiatorA.initiator_api_key, {
      topic: '上一会话探针_LOGOUT_HYGIENE_A',
    });
    const probeB = await createProbeViaApi(initiatorB.initiator_api_key, {
      topic: '新会话自有探针_LOGOUT_HYGIENE_B',
    });

    // 1. Authenticate as Initiator A and open Probe A detail (`/initiator/probes/:id`)
    await enterWorkbenchWithKey(page, initiatorA.initiator_api_key);
    await page.getByTestId(`open-probe-detail-${probeA.probe.id}`).click();
    await expect(page.getByTestId('initiator-probe-detail')).toContainText(probeA.probe.id);
    expect(new URL(page.url()).pathname).toBe(`/initiator/probes/${probeA.probe.id}`);

    // 2. Sign out -> URL immediately resets to `/initiator`
    await page.getByTestId('initiator-signout-button').click();
    await expect(page.getByTestId('initiator-auth-view')).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/initiator');

    // 3. Re-authenticate with Initiator B's credential
    await page.getByTestId('initiator-key-input').fill(initiatorB.initiator_api_key);
    await page.getByTestId('initiator-auth-submit').click();
    await expect(page.getByTestId('initiator-workbench')).toBeVisible();

    // ① URL is `/initiator` (not old subroute)
    expect(new URL(page.url()).pathname).toBe('/initiator');
    // ② No subview auto-opened; board list is shown with Initiator B's probe
    await expect(page.getByTestId('initiator-board-panel')).toBeVisible();
    await expect(page.getByTestId('initiator-probe-detail')).toHaveCount(0);
    await expect(page.getByTestId('initiator-brief-reader')).toHaveCount(0);
    await expect(page.getByTestId('board-probe-list')).toContainText(probeB.probe.topic);
    // ③ Zero trace of Initiator A's `probe_id` or topic in URL or DOM
    expect(page.url()).not.toContain(probeA.probe.id);
    const fullDom = await page.content();
    expect(fullDom).not.toContain(probeA.probe.id);
    expect(fullDom).not.toContain('上一会话探针_LOGOUT_HYGIENE_A');
  });

  test('4b-17. [PR #10 缺陷 2a] 工作台历史栈与浏览器后退/前进：打开详情 -> goBack() 回看板 /initiator -> goForward() 重新进入详情且 URL 与 UI 一致', async ({
    page,
  }) => {
    const init = await seedInitiator();
    const created = await createProbeViaApi(init.initiator_api_key, {
      topic: '浏览器后退前进一致性探针_HISTORY',
    });

    await enterWorkbenchWithKey(page, init.initiator_api_key);
    expect(new URL(page.url()).pathname).toBe('/initiator');

    // Push into Probe Detail
    await page.getByTestId(`open-probe-detail-${created.probe.id}`).click();
    await expect(page.getByTestId('initiator-probe-detail')).toContainText(
      '浏览器后退前进一致性探针_HISTORY',
    );
    expect(new URL(page.url()).pathname).toBe(`/initiator/probes/${created.probe.id}`);

    // Browser Back -> returns to `/initiator` Probe Board
    await page.goBack();
    await expect(page.getByTestId('initiator-board-panel')).toBeVisible();
    await expect(page.getByTestId('initiator-probe-detail')).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe('/initiator');

    // Browser Forward -> re-enters `/initiator/probes/:id` Probe Detail with matching data
    await page.goForward();
    await expect(page.getByTestId('initiator-probe-detail')).toBeVisible();
    await expect(page.getByTestId('initiator-probe-detail')).toContainText(created.probe.id);
    await expect(page.getByTestId('initiator-probe-detail')).toContainText(
      '浏览器后退前进一致性探针_HISTORY',
    );
    expect(new URL(page.url()).pathname).toBe(`/initiator/probes/${created.probe.id}`);
  });

  test('4b-18. [PR #10 缺陷 2b] 深链直接打开 /initiator/briefs/:id -> 认证后直接进入对应已核准简报视图', async ({
    page,
  }) => {
    const init = await seedInitiator();
    const created = await createProbeViaApi(init.initiator_api_key, {
      topic: '深链直达简报探针_DEEPLINK',
    });
    await redeemTurnAndApproveViaApi(created.short_link.token, {
      editedCoreLabel: '深链直达已核准简报核心诉求_DEEPLINK_OK',
    });

    await page.goto(`/initiator/briefs/${created.probe.id}`);
    await expect(page.getByTestId('initiator-auth-view')).toBeVisible();

    await page.getByTestId('initiator-key-input').fill(init.initiator_api_key);
    await page.getByTestId('initiator-auth-submit').click();

    await expect(page.getByTestId('initiator-brief-reader')).toBeVisible();
    await expect(page.getByTestId('initiator-brief-markdown')).toContainText(
      '深链直达已核准简报核心诉求_DEEPLINK_OK',
    );
    expect(new URL(page.url()).pathname).toBe(`/initiator/briefs/${created.probe.id}`);
  });

  test('4b-19. [PR #10 缺陷 6] 签发弹窗二维码静区符合 ISO/IEC 18004（4 模块静区，SVG viewBox = matrixSize + 8）', async ({
    page,
  }) => {
    const init = await seedInitiator();
    await enterWorkbenchWithKey(page, init.initiator_api_key);

    await page.getByTestId('initiator-tab-create').click();
    await page.getByTestId('create-topic-input').fill('二维码四模块静区校验');
    await page.getByTestId('create-probe-submit').click();

    const qrSvg = page.getByTestId('short-link-qrcode');
    await expect(qrSvg).toBeVisible();

    const qrMetrics = await qrSvg.evaluate((svgEl) => {
      const viewBox = svgEl.getAttribute('viewBox') ?? '';
      const matrixSizeAttr = Number(svgEl.getAttribute('data-matrix-size') ?? '0');
      const quietZoneAttr = Number(svgEl.getAttribute('data-quiet-zone') ?? '0');
      const d = svgEl.querySelector('path')?.getAttribute('d') ?? '';
      const coords = Array.from(d.matchAll(/M(\d+),(\d+)/g)).map((m) => ({
        x: Number(m[1]),
        y: Number(m[2]),
      }));
      const xs = coords.map((c) => c.x);
      const ys = coords.map((c) => c.y);
      return {
        viewBox,
        matrixSizeAttr,
        quietZoneAttr,
        minX: Math.min(...xs),
        maxX: Math.max(...xs),
        minY: Math.min(...ys),
        maxY: Math.max(...ys),
      };
    });

    // Finder patterns occupy corners (0,0), (size-1,0), (0,size-1) of the QR symbol,
    // so shifted coordinates span [quietZone .. quietZone + matrixSize - 1].
    const derivedMatrixSize = qrMetrics.maxX - qrMetrics.minX + 1;
    expect(qrMetrics.quietZoneAttr).toBe(4);
    expect(qrMetrics.minX).toBe(4);
    expect(qrMetrics.minY).toBe(4);
    expect(derivedMatrixSize).toBe(qrMetrics.matrixSizeAttr);
    expect(qrMetrics.maxY - qrMetrics.minY + 1).toBe(derivedMatrixSize);
    expect(qrMetrics.viewBox).toBe(
      `0 0 ${derivedMatrixSize + 8} ${derivedMatrixSize + 8}`,
    );
  });
});
