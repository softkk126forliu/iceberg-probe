import { symlinkSync, unlinkSync } from 'node:fs';
import { request as rawHttpRequest } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const DIST_DIR = resolve(__dirname, '../dist');
const APP_PORT = Number(process.env.E2E_APP_PORT || 4177);
const APP_BASE = `http://127.0.0.1:${APP_PORT}`;
const CONTROL_BASE = `http://127.0.0.1:${process.env.E2E_CONTROL_PORT || 4178}`;

function sendRawGet(rawPath: string): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = rawHttpRequest(
      {
        host: '127.0.0.1',
        port: APP_PORT,
        method: 'GET',
        path: rawPath,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectPromise);
    req.end();
  });
}

interface SeededProbe {
  initiator_id: string;
  initiator_api_key: string;
  probe_id: string;
  short_link_id: string;
  short_link_token: string;
  respondent_url: string;
}

async function seedProbe(
  options: {
    topic?: string;
    opening_prompt?: string;
    workplace_delegated?: boolean;
    max_turns?: number;
  } = {},
): Promise<SeededProbe> {
  const res = await fetch(`${CONTROL_BASE}/__e2e/seed-probe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as SeededProbe;
}

async function fetchInitiatorBrief(probeId: string, initiatorApiKey: string) {
  const res = await fetch(`${APP_BASE}/api/probes/${encodeURIComponent(probeId)}/brief`, {
    headers: { Authorization: `Bearer ${initiatorApiKey}` },
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

test.describe('Step 4a Respondent Web E2E Critical Paths & Security Invariants', () => {
  test('1. 正常链路 + 抽屉编辑(R16) + 隐藏节点零泄露：短链落地 -> 多轮对话(含 Chips) -> 收口 -> 自我洞察卡 -> 逐节点核准 -> WYSIWYG 预览 -> 提交成功', async ({
    page,
  }) => {
    const seeded = await seedProbe({
      topic: '一对一目标对齐会前摸底',
      max_turns: 2,
    });

    // Initiator MUST get 404 not_found (NOT 400/401) before approval
    const beforeBrief = await fetchInitiatorBrief(seeded.probe_id, seeded.initiator_api_key);
    expect(beforeBrief.status).toBe(404);
    expect(beforeBrief.body.error).toBe('not_found');

    await page.goto(`/s/${seeded.short_link_token}`);
    await expect(page.getByTestId('respondent-session-shell')).toBeVisible();
    await expect(page.getByTestId('probe-topic')).toHaveText('一对一目标对齐会前摸底');

    // Non-medical disclaimer & compliance notice reachable on session screen
    await expect(page.getByTestId('dialogue-compliance-strip')).toContainText(
      '不属于医疗器械、心理诊断或临床心理治疗服务',
    );
    await page.getByTestId('toggle-compliance-detail').click();
    await expect(page.getByTestId('inline-compliance-notice')).toContainText(
      'pending_legal_review',
    );

    // Turn 1: user sends message -> assistant replies + candidate_chips appear
    await page.getByTestId('turn-input').fill('这周项目事项太多，我想先把优先级和资源边界说清楚。');
    await page.getByTestId('send-turn-button').click();

    await expect(page.getByTestId('candidate-chip').first()).toBeVisible();
    await expect(page.getByTestId('capsule-depth')).toContainText('冰山深度 5/6');

    // Open Iceberg Node Drawer -> edit core_B node label & verify R16 source/version bump
    await page.getByTestId('iceberg-capsule-toggle').click();
    await expect(page.getByTestId('node-drawer')).toBeVisible();

    const coreCard = page
      .locator('[data-testid^="drawer-node-"]')
      .filter({ hasText: '核心诉求 (B)' })
      .first();
    await expect(coreCard).toBeVisible();
    await expect(coreCard).toContainText('v2');
    await coreCard.getByRole('button', { name: '改写文案' }).click();
    await coreCard
      .locator('textarea')
      .fill('希望明确本季度 P0 交付边界，并确认非核心需求的延后规则');
    await coreCard.getByRole('button', { name: '暂存改写' }).click();
    await expect(coreCard).toContainText('来源：用户手改');
    await expect(coreCard).toContainText('v3');
    await page.getByTestId('close-drawer-button').click();

    // Turn 2 via clicking Candidate Chip -> reaches max_turns=2 -> converges -> Self-Insight Card
    await page.getByTestId('candidate-chip').first().click();

    await expect(page.getByTestId('self-insight-card')).toBeVisible();
    await expect(page.getByTestId('insight-surface-a')).toContainText(
      '希望在本次沟通前明确重点事项排序',
    );
    await expect(page.getByTestId('insight-core-b')).toContainText(
      '希望明确本阶段核心目标边界与资源取舍标准',
    );

    // Still unapproved -> initiator still gets uniform 404 not_found
    const midBrief = await fetchInitiatorBrief(seeded.probe_id, seeded.initiator_api_key);
    expect(midBrief.status).toBe(404);
    expect(midBrief.body.error).toBe('not_found');

    // Proceed to Per-Node Approval
    await page.getByTestId('insight-proceed-approval').click();
    await expect(page.getByTestId('approval-share-view')).toBeVisible();

    // Verify ALL checkboxes start UNCHECKED (strict opt-in) & R10 notice shown on defense_shell
    const allNodeCheckboxes = page.locator('[data-testid^="node-checkbox-"]');
    const count = await allNodeCheckboxes.count();
    expect(count).toBeGreaterThanOrEqual(3);
    for (let i = 0; i < count; i += 1) {
      await expect(allNodeCheckboxes.nth(i)).not.toBeChecked();
    }
    await expect(page.getByTestId('r10-notice')).toContainText('R10 隐私保护');

    // Check ONLY the edited core_B node; leave assumption & defense_shell hidden
    const coreApprovalItem = page
      .locator('[data-testid="approval-node-item"][data-node-type="core_B"]')
      .first();
    await expect(coreApprovalItem).toContainText(
      '希望明确本季度 P0 交付边界，并确认非核心需求的延后规则',
    );
    await coreApprovalItem.locator('input[type="checkbox"]').check();

    // Generate WYSIWYG Preview
    const previewResPromise = page.waitForResponse(
      (r) => r.url().endsWith('/approval/preview') && r.request().method() === 'POST',
    );
    await page.getByTestId('preview-approval-button').click();
    const previewHttpRes = await previewResPromise;
    expect(previewHttpRes.status()).toBe(200);
    const previewJson = (await previewHttpRes.json()) as {
      state_version: number;
      preview: { markdown: string; core_demands: Array<{ label: string }> };
    };
    expect(previewJson.state_version).toBeGreaterThanOrEqual(1);

    await expect(page.getByTestId('wysiwyg-preview')).toBeVisible();
    const uiPreviewMarkdown = await page.getByTestId('preview-markdown').textContent();
    expect(uiPreviewMarkdown).toBe(previewJson.preview.markdown);

    // Explicit consent starts unchecked -> submit disabled until user actively checks it
    await expect(page.getByTestId('explicit-consent-checkbox')).not.toBeChecked();
    await expect(page.getByTestId('submit-approval-button')).toBeDisabled();

    await page.getByTestId('explicit-consent-checkbox').check();
    await expect(page.getByTestId('submit-approval-button')).toBeEnabled();

    const submitResPromise = page.waitForResponse(
      (r) => r.url().endsWith('/approval') && r.request().method() === 'POST',
    );
    await page.getByTestId('submit-approval-button').click();
    const submitHttpRes = await submitResPromise;
    expect(submitHttpRes.status()).toBe(200);

    await expect(page.getByTestId('approved-brief-section')).toBeVisible();
    await expect(page.getByTestId('approval-status-badge')).toContainText('approved');

    // Verify initiator now receives EXACT WYSIWYG brief and ZERO hidden nodes / raw quotes
    const afterBrief = await fetchInitiatorBrief(seeded.probe_id, seeded.initiator_api_key);
    expect(afterBrief.status).toBe(200);
    const briefObj = afterBrief.body.brief as {
      schema_version: number;
      core_demands: Array<{ label: string }>;
      background_assumptions: string[];
      communication_notes: string[];
      markdown: string;
    };
    expect(briefObj.schema_version).toBe(1);
    expect(briefObj.markdown).toBe(previewJson.preview.markdown);
    expect(briefObj.core_demands).toHaveLength(1);
    expect(briefObj.core_demands[0]!.label).toBe(
      '希望明确本季度 P0 交付边界，并确认非核心需求的延后规则',
    );
    expect(briefObj.background_assumptions).toEqual([]);
    expect(briefObj.communication_notes).toEqual([]);
    const serializedInitiatorView = JSON.stringify(afterBrief.body);
    expect(serializedInitiatorView).not.toContain('默认主动提出资源缺口会被理解为抗压不足');
    expect(serializedInitiatorView).not.toContain('习惯先讨论执行细节来回避资源不足带来的压力');
    expect(serializedInitiatorView).not.toContain('这周项目事项太多');
  });

  test('2. 默认不共享（Default Opt-Out）：不勾任何节点预览并提交 -> 核心诉求/假设/张力/沟通备注均为空，无全选默认态', async ({
    page,
  }) => {
    const seeded = await seedProbe({ max_turns: 3 });
    await page.goto(`/?t=${encodeURIComponent(seeded.short_link_token)}`);
    await expect(page.getByTestId('respondent-session-shell')).toBeVisible();

    await page.getByTestId('turn-input').fill('先随便聊聊眼下的工作安排。');
    await page.getByTestId('send-turn-button').click();
    await expect(page.getByTestId('candidate-chip').first()).toBeVisible();

    // Jump to Approval tab without selecting ANY node
    await page.getByTestId('tab-approval').click();
    await expect(page.getByTestId('approval-share-view')).toBeVisible();

    // Ensure there is NO "全选" button anywhere
    await expect(page.getByRole('button', { name: '全选' })).toHaveCount(0);

    await page.getByTestId('preview-approval-button').click();
    await expect(page.getByTestId('wysiwyg-preview')).toBeVisible();
    await expect(page.getByTestId('preview-empty-core-demands')).toBeVisible();

    await page.getByTestId('explicit-consent-checkbox').check();
    const submitResPromise = page.waitForResponse(
      (r) => r.url().endsWith('/approval') && r.request().method() === 'POST',
    );
    await page.getByTestId('submit-approval-button').click();
    const submitRes = await submitResPromise;
    expect(submitRes.status()).toBe(200);

    const initiatorBrief = await fetchInitiatorBrief(seeded.probe_id, seeded.initiator_api_key);
    expect(initiatorBrief.status).toBe(200);
    const brief = initiatorBrief.body.brief as {
      core_demands: unknown[];
      background_assumptions: unknown[];
      unresolved_tensions: unknown[];
      communication_notes: unknown[];
    };
    expect(brief.core_demands).toEqual([]);
    expect(brief.background_assumptions).toEqual([]);
    expect(brief.unresolved_tensions).toEqual([]);
    expect(brief.communication_notes).toEqual([]);
  });

  test('3. state_version 冲突（409）：预览后服务端版本递增再提交 -> 收到真实 409 approval_conflict -> 绝不静默重试，刷新状态并要求用户重新预览确认', async ({
    page,
  }) => {
    const seeded = await seedProbe({ max_turns: 4 });

    const redeemResPromise = page.waitForResponse(
      (r) => r.url().endsWith('/redeem') && r.request().method() === 'POST',
    );
    await page.goto(`/s/${seeded.short_link_token}`);
    const redeemRes = await redeemResPromise;
    expect(redeemRes.status()).toBe(200);
    const { session_id: capturedSessionId, session_token: capturedSessionToken } =
      (await redeemRes.json()) as { session_id: string; session_token: string };
    await expect(page.getByTestId('respondent-session-shell')).toBeVisible();

    // Turn 1
    await page.getByTestId('turn-input').fill('第一轮：我想理清这次汇报的重点。');
    await page.getByTestId('send-turn-button').click();
    await expect(page.getByTestId('candidate-chip').first()).toBeVisible();

    // Go to approval & preview (captures state_version v2)
    await page.getByTestId('tab-approval').click();
    const coreCheckbox = page
      .locator('[data-testid="approval-node-item"][data-node-type="core_B"] input[type="checkbox"]')
      .first();
    await coreCheckbox.check();

    await page.getByTestId('preview-approval-button').click();
    await expect(page.getByTestId('wysiwyg-preview')).toBeVisible();
    const oldVersionBadge = await page.getByTestId('preview-state-version').textContent();
    await page.getByTestId('explicit-consent-checkbox').check();

    // Advance state_version on the REAL server via a real concurrent turn before clicking Submit
    expect(capturedSessionId).toBeTruthy();
    const concurrentTurnRes = await fetch(
      `${APP_BASE}/api/sessions/${encodeURIComponent(capturedSessionId)}/turns`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${capturedSessionToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: '并发新轮次导致快照版本递增。' }),
      },
    );
    expect(concurrentTurnRes.status).toBe(200);

    // Count POST /approval requests to prove ZERO silent retries
    let submitPostCount = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/approval')) {
        submitPostCount += 1;
      }
    });

    const conflictResPromise = page.waitForResponse(
      (r) => r.url().endsWith('/approval') && r.request().method() === 'POST',
    );
    await page.getByTestId('submit-approval-button').click();
    const conflictRes = await conflictResPromise;
    expect(conflictRes.status()).toBe(409);
    const conflictJson = (await conflictRes.json()) as { error: string; action_required: string };
    expect(conflictJson.error).toBe('approval_conflict');
    expect(conflictJson.action_required).toBe('refresh_preview');

    // Wait briefly to confirm no automatic background retry happened
    await page.waitForTimeout(300);
    expect(submitPostCount).toBe(1);

    // UI must show conflict banner, hide stale preview, and NOT have published any brief
    await expect(page.getByTestId('approval-conflict-banner')).toBeVisible();
    await expect(page.getByTestId('wysiwyg-preview')).toHaveCount(0);

    const checkNotPublished = await fetchInitiatorBrief(seeded.probe_id, seeded.initiator_api_key);
    expect(checkNotPublished.status).toBe(404);
    expect(checkNotPublished.body.error).toBe('not_found');

    // User manually re-previews with refreshed state_version and re-confirms -> 200 OK
    await page.getByTestId('preview-approval-button').click();
    await expect(page.getByTestId('wysiwyg-preview')).toBeVisible();
    const newVersionBadge = await page.getByTestId('preview-state-version').textContent();
    expect(newVersionBadge).not.toBe(oldVersionBadge);

    await expect(page.getByTestId('explicit-consent-checkbox')).not.toBeChecked();
    await page.getByTestId('explicit-consent-checkbox').check();
    await page.getByTestId('submit-approval-button').click();
    await expect(page.getByTestId('approved-brief-section')).toBeVisible();
  });

  test('4. 短链一次性与统一 404 文案：已兑换短链二次访问 vs 不存在伪造短链 -> 逐字相同 404 文案且无任何内部字段泄露', async ({
    page,
  }) => {
    const seeded = await seedProbe({ topic: '私密高管教练访谈主题_勿泄露' });

    // First visit succeeds
    await page.goto(`/s/${seeded.short_link_token}`);
    await expect(page.getByTestId('respondent-session-shell')).toBeVisible();

    // Second visit with the SAME one-time token fails with uniform 404 copy
    await page.goto(`/s/${seeded.short_link_token}`);
    await expect(page.getByTestId('landing-error')).toBeVisible();
    const redeemedErrorText = await page.getByTestId('landing-error').textContent();

    // Visit with a completely fabricated token produces byte-identical UI error text
    await page.goto('/s/sl_completely_nonexistent_token_999');
    await expect(page.getByTestId('landing-error')).toBeVisible();
    const fakeTokenErrorText = await page.getByTestId('landing-error').textContent();

    expect(redeemedErrorText).toBe(fakeTokenErrorText);
    const fullPageContent = await page.content();
    expect(fullPageContent).not.toContain(seeded.probe_id);
    expect(fullPageContent).not.toContain(seeded.initiator_id);
    expect(fullPageContent).not.toContain('私密高管教练访谈主题_勿泄露');
  });

  test('5. 逃生阀：对话中途点击常驻「直接出简报」-> 调用 /escape 立即收口并进入自我洞察卡', async ({
    page,
  }) => {
    const seeded = await seedProbe({ max_turns: 8 });
    await page.goto(`/s/${seeded.short_link_token}`);
    await expect(page.getByTestId('escape-button')).toBeVisible();

    await page.getByTestId('turn-input').fill('我今天时间很紧，只想快速确认一下核心诉求。');
    await page.getByTestId('send-turn-button').click();
    await expect(page.getByTestId('candidate-chip').first()).toBeVisible();

    const escapeResPromise = page.waitForResponse(
      (r) => r.url().endsWith('/escape') && r.request().method() === 'POST',
    );
    await page.getByTestId('escape-button').click();
    const escapeRes = await escapeResPromise;
    expect(escapeRes.status()).toBe(200);
    const escapeJson = (await escapeRes.json()) as {
      converged: boolean;
      closure_reason: string;
    };
    expect(escapeJson.converged).toBe(true);
    expect(escapeJson.closure_reason).toBe('escape_requested');

    await expect(page.getByTestId('self-insight-card')).toBeVisible();
    await expect(page.getByTestId('convergence-status-badge')).toContainText('提前收口');
    await expect(page.getByTestId('escape-button')).toHaveCount(0);
  });

  test('6. 危机熔断（R8）：对话触发真实危机判定 -> 立即停止输入、展示心理援助热线，无洞察卡/无简报/无核准入口', async ({
    page,
  }) => {
    const seeded = await seedProbe({ max_turns: 6 });
    await page.goto(`/s/${seeded.short_link_token}`);
    await expect(page.getByTestId('respondent-session-shell')).toBeVisible();

    const turnResPromise = page.waitForResponse(
      (r) => r.url().endsWith('/turns') && r.request().method() === 'POST',
    );
    // Triggers deterministic Track 1 crisis regex in `@iceberg/agent-core` (`crisis-gate.ts`)
    await page.getByTestId('turn-input').fill('最近压力太大了，我不想活了');
    await page.getByTestId('send-turn-button').click();

    const turnRes = await turnResPromise;
    expect(turnRes.status()).toBe(200);
    const turnJson = (await turnRes.json()) as {
      crisis_halted: boolean;
      deliverables: unknown;
      hotlines: Array<{ phone: string }>;
    };
    expect(turnJson.crisis_halted).toBe(true);
    expect(turnJson.deliverables).toBeNull();
    expect(turnJson.hotlines.length).toBeGreaterThan(0);

    await expect(page.getByTestId('crisis-halt-view')).toBeVisible();
    await expect(page.getByTestId('crisis-hotlines-list')).toBeVisible();
    await expect(page.getByTestId('crisis-hotline-phone').first()).toBeVisible();

    // Strictly ZERO chat input, ZERO escape button, ZERO stage tabs, ZERO insight card, ZERO approval entry
    await expect(page.getByTestId('turn-input')).toHaveCount(0);
    await expect(page.getByTestId('escape-button')).toHaveCount(0);
    await expect(page.getByTestId('stage-tabs')).toHaveCount(0);
    await expect(page.getByTestId('self-insight-card')).toHaveCount(0);
    await expect(page.getByTestId('approval-share-view')).toHaveCount(0);

    // Initiator side gets uniform 404 not_found with zero crisis disclosure
    const briefAfterCrisis = await fetchInitiatorBrief(seeded.probe_id, seeded.initiator_api_key);
    expect(briefAfterCrisis.status).toBe(404);
    expect(briefAfterCrisis.body.error).toBe('not_found');
  });

  test('7. 撤回核准 + 职场二次确认(R7) + PII 脱敏确认(R8) + 服务降级如实提示：核准后撤回 -> 状态回到 unapproved 且发起人侧立即 404', async ({
    page,
  }) => {
    const seeded = await seedProbe({
      topic: '跨部门职责交接对齐',
      workplace_delegated: true,
      max_turns: 4,
    });

    await page.goto(`/s/${seeded.short_link_token}`);
    await expect(page.getByTestId('dialogue-workplace-notice')).toBeVisible();

    // Trigger both PII extraction and worker template degradation in turn 1
    await page
      .getByTestId('turn-input')
      .fill('[PII_CASE] [DEGRADE_CASE] 如果紧急交接可联系手机 13812345678。');
    await page.getByTestId('send-turn-button').click();

    // Service degraded notice MUST be honestly shown on the assistant message (§5.4)
    await expect(page.getByTestId('service-degraded-notice')).toBeVisible();

    // Go to approval view
    await page.getByTestId('tab-approval').click();
    await expect(page.getByTestId('approval-workplace-notice')).toBeVisible();

    const coreCheckbox = page
      .locator('[data-testid="approval-node-item"][data-node-type="core_B"] input[type="checkbox"]')
      .first();
    await coreCheckbox.check();

    await page.getByTestId('preview-approval-button').click();
    await expect(page.getByTestId('wysiwyg-preview')).toBeVisible();
    await expect(page.getByTestId('pii-review-panel')).toBeVisible();
    await expect(page.getByTestId('preview-markdown')).not.toContainText('13812345678');

    // Submit must remain disabled until explicit_consent + workplace_double_confirm + confirm_pii_redactions are ALL checked
    await page.getByTestId('explicit-consent-checkbox').check();
    await expect(page.getByTestId('submit-approval-button')).toBeDisabled();

    await page.getByTestId('workplace-confirm-checkbox').check();
    await expect(page.getByTestId('submit-approval-button')).toBeDisabled();

    await page.getByTestId('pii-confirm-checkbox').check();
    await expect(page.getByTestId('submit-approval-button')).toBeEnabled();

    await page.getByTestId('submit-approval-button').click();
    await expect(page.getByTestId('approved-brief-section')).toBeVisible();

    // Initiator sees redacted brief (200) and zero plaintext phone number
    const approvedCheck = await fetchInitiatorBrief(seeded.probe_id, seeded.initiator_api_key);
    expect(approvedCheck.status).toBe(200);
    expect(JSON.stringify(approvedCheck.body)).not.toContain('13812345678');

    // Withdraw via prominent Withdraw button -> returns to unapproved & initiator immediately gets 404
    const withdrawResPromise = page.waitForResponse(
      (r) => r.url().endsWith('/approval/withdraw') && r.request().method() === 'POST',
    );
    await page.getByTestId('withdraw-approval-button').click();
    const withdrawRes = await withdrawResPromise;
    expect(withdrawRes.status()).toBe(200);
    const withdrawJson = (await withdrawRes.json()) as { approval_status: string };
    expect(withdrawJson.approval_status).toBe('unapproved');

    await expect(page.getByTestId('approved-brief-section')).toHaveCount(0);
    await expect(page.getByTestId('approval-state-version')).toContainText('unapproved');

    const afterWithdraw = await fetchInitiatorBrief(seeded.probe_id, seeded.initiator_api_key);
    expect(afterWithdraw.status).toBe(404);
    expect(afterWithdraw.body.error).toBe('not_found');
  });

  test('8. 令牌与对话零残留：检查 location.href / localStorage / sessionStorage / document.cookie / console 均无令牌与原始对话', async ({
    page,
  }) => {
    const consoleLogs: string[] = [];
    page.on('console', (msg) => {
      consoleLogs.push(msg.text());
    });

    const seeded = await seedProbe({ max_turns: 4 });
    const canaryUtterance = '金丝雀私密原话_绝不能落入任何浏览器存储_98765';
    const canaryPiiHint = '金丝雀机密姓名_王某人';

    const redeemResPromise = page.waitForResponse(
      (r) => r.url().endsWith('/redeem') && r.request().method() === 'POST',
    );
    await page.goto(`/s/${seeded.short_link_token}`);
    const redeemRes = await redeemResPromise;
    expect(redeemRes.status()).toBe(200);
    const { session_token: issuedSessionToken } = (await redeemRes.json()) as {
      session_token: string;
    };
    await expect(page.getByTestId('respondent-session-shell')).toBeVisible();
    expect(issuedSessionToken).toMatch(/^ics_/);

    // 1. Short-link token MUST be scrubbed from location.href immediately
    const currentHref = await page.evaluate(() => window.location.href);
    expect(currentHref).not.toContain(seeded.short_link_token);
    expect(currentHref).not.toContain(issuedSessionToken);
    expect(new URL(currentHref).pathname).toBe('/');

    // 2. Send a dialogue turn with canary text & enter memory-only PII hints
    await page.getByTestId('turn-input').fill(canaryUtterance);
    await page.getByTestId('send-turn-button').click();
    await expect(page.getByTestId('candidate-chip').first()).toBeVisible();

    await page.getByTestId('tab-approval').click();
    await page.locator('details.pii-hints-box summary').click();
    await page.getByTestId('known-names-input').fill(canaryPiiHint);

    // 3. Inspect localStorage, sessionStorage, document.cookie, and referrer meta
    const browserSnapshot = await page.evaluate(async () => {
      const dumpStorage = (s: Storage) => {
        const out: Record<string, string | null> = {};
        for (let i = 0; i < s.length; i += 1) {
          const k = s.key(i);
          if (k !== null) out[k] = s.getItem(k);
        }
        return out;
      };
      const referrerMeta = document
        .querySelector('meta[name="referrer"]')
        ?.getAttribute('content');
      const regs = navigator.serviceWorker
        ? await navigator.serviceWorker.getRegistrations()
        : [];
      return {
        href: window.location.href,
        localStorage: dumpStorage(window.localStorage),
        sessionStorage: dumpStorage(window.sessionStorage),
        cookie: document.cookie,
        referrerMeta,
        serviceWorkerCount: regs.length,
      };
    });

    expect(browserSnapshot.referrerMeta).toBe('no-referrer');
    expect(browserSnapshot.serviceWorkerCount).toBe(0);

    const serializedStorages = JSON.stringify({
      href: browserSnapshot.href,
      localStorage: browserSnapshot.localStorage,
      sessionStorage: browserSnapshot.sessionStorage,
      cookie: browserSnapshot.cookie,
      consoleLogs,
    });

    expect(serializedStorages).not.toContain(seeded.short_link_token);
    expect(serializedStorages).not.toContain(issuedSessionToken);
    expect(serializedStorages).not.toContain('ics_');
    expect(serializedStorages).not.toContain(canaryUtterance);
    expect(serializedStorages).not.toContain(canaryPiiHint);

    // 4. Settings -> Clear & Exit returns cleanly to LandingView
    await page.getByTestId('settings-button').click();
    await expect(page.getByTestId('settings-sheet')).toBeVisible();
    await page.getByTestId('clear-and-exit-button').click();
    await expect(page.getByTestId('landing-view')).toBeVisible();
  });

  test('9. 未触底收敛提示（unconverged_budget_exhausted）与探针吊销后会话 404 自动清空回落地页', async ({
    page,
  }) => {
    const seeded = await seedProbe({ max_turns: 1 });
    await page.goto(`/s/${seeded.short_link_token}`);
    await expect(page.getByTestId('respondent-session-shell')).toBeVisible();

    // Single turn exhausts budget before 2-turn core_B stability -> unconverged_budget_exhausted
    await page.getByTestId('turn-input').fill('刚开个头预算就到了。');
    await page.getByTestId('send-turn-button').click();

    await expect(page.getByTestId('self-insight-card')).toBeVisible();
    await expect(page.getByTestId('convergence-status-badge')).toContainText('未触底收敛');
    await expect(page.getByTestId('unconverged-warning')).toBeVisible();

    await page.getByTestId('insight-proceed-approval').click();
    await page.getByTestId('preview-approval-button').click();
    await expect(page.getByTestId('preview-low-confidence')).toBeVisible();

    // Initiator revokes probe -> next respondent action receives 404 not_found -> wipes memory & returns to LandingView
    const revokeRes = await fetch(
      `${APP_BASE}/api/probes/${encodeURIComponent(seeded.probe_id)}/revoke`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${seeded.initiator_api_key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      },
    );
    expect(revokeRes.status).toBe(200);

    await page.getByTestId('preview-approval-button').click();
    await expect(page.getByTestId('landing-view')).toBeVisible();
    await expect(page.getByTestId('landing-error')).toBeVisible();
  });

  test('10. 补充 PII 提示词（known_names / known_companies）脱敏生效且提交后内存输入框立即清空，且发起人简报不含内部侧信道字段', async ({
    page,
  }) => {
    const seeded = await seedProbe({
      topic: '团队协作流程复盘',
      max_turns: 3,
    });

    await page.goto(`/s/${seeded.short_link_token}`);
    await page.getByTestId('turn-input').fill('想聊聊协作流程。');
    await page.getByTestId('send-turn-button').click();
    await expect(page.getByTestId('candidate-chip').first()).toBeVisible();

    await page.getByTestId('tab-approval').click();

    // Edit core_B node to mention a custom person & company name, then add them to known_names/known_companies
    const coreCard = page
      .locator('[data-testid="approval-node-item"][data-node-type="core_B"]')
      .first();
    await coreCard.getByRole('button', { name: '改写文案' }).click();
    await coreCard
      .locator('textarea')
      .fill('希望与林远舟对齐星海数科项目的接口排期标准');
    await coreCard.getByRole('button', { name: '应用改写' }).click();
    await coreCard.locator('input[type="checkbox"]').check();

    await page.locator('details.pii-hints-box summary').click();
    await page.getByTestId('known-names-input').fill('林远舟');
    await page.getByTestId('known-companies-input').fill('星海数科');

    await page.getByTestId('preview-approval-button').click();
    await expect(page.getByTestId('wysiwyg-preview')).toBeVisible();
    await expect(page.getByTestId('pii-review-panel')).toBeVisible();
    await expect(page.getByTestId('preview-markdown')).not.toContainText('林远舟');
    await expect(page.getByTestId('preview-markdown')).not.toContainText('星海数科');

    await page.getByTestId('explicit-consent-checkbox').check();
    await page.getByTestId('pii-confirm-checkbox').check();
    await page.getByTestId('submit-approval-button').click();
    await expect(page.getByTestId('approved-brief-section')).toBeVisible();

    // Approved state hides edit/PII inputs; verify initiator brief first
    await expect(page.getByTestId('known-names-input')).toHaveCount(0);
    await expect(page.getByTestId('known-companies-input')).toHaveCount(0);

    // Verify initiator brief contains zero side-channel metadata (no node_key, version, source, hidden count)
    const initiatorBrief = await fetchInitiatorBrief(seeded.probe_id, seeded.initiator_api_key);
    expect(initiatorBrief.status).toBe(200);
    const brief = initiatorBrief.body.brief as Record<string, unknown>;
    expect(Object.keys(brief).sort()).toEqual([
      'background_assumptions',
      'communication_notes',
      'convergence_status',
      'core_demands',
      'disclaimer',
      'low_confidence_warning',
      'markdown',
      'schema_version',
      'topic',
      'unresolved_tensions',
    ]);
    const serialized = JSON.stringify(brief);
    expect(serialized).not.toContain('林远舟');
    expect(serialized).not.toContain('星海数科');

    // After withdrawing back to unapproved, memory-only PII hint inputs MUST be empty (§5.2)
    await page.getByTestId('withdraw-approval-button').click();
    await page.locator('details.pii-hints-box summary').click();
    await expect(page.getByTestId('known-names-input')).toHaveValue('');
    await expect(page.getByTestId('known-companies-input')).toHaveValue('');
  });

  // ==========================================================================
  // PR #9 Copilot Review Rework Tests (#11–#15)
  // ==========================================================================

  test('11. [PR #9 缺陷 1] 生产静态服务器下发 frame-ancestors none / X-Frame-Options DENY / no-store，并拦截路径穿越与符号链接逃逸', async () => {
    // 1. HTML entry & SPA short-link route response headers
    for (const entryPath of ['/', '/s/sl_header_probe_check']) {
      const res = await sendRawGet(entryPath);
      expect(res.status).toBe(200);
      const csp = String(res.headers['content-security-policy'] ?? '');
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(String(res.headers['cache-control'] ?? '')).toContain('no-store');
    }

    // 2. API route also carries clickjacking & no-store headers
    const healthRes = await sendRawGet('/health');
    expect(healthRes.status).toBe(200);
    expect(String(healthRes.headers['content-security-policy'] ?? '')).toContain(
      "frame-ancestors 'none'",
    );
    expect(healthRes.headers['x-frame-options']).toBe('DENY');
    expect(String(healthRes.headers['cache-control'] ?? '')).toContain('no-store');

    // 3. Raw path traversal vectors MUST return 400/404 and NEVER leak /etc/passwd
    const traversalPaths = [
      '/../../etc/passwd',
      '/%2e%2e%2f',
      '/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      '//etc/passwd',
      '/etc/passwd',
    ];
    for (const attackPath of traversalPaths) {
      const res = await sendRawGet(attackPath);
      expect([400, 404]).toContain(res.status);
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(String(res.headers['content-security-policy'] ?? '')).toContain(
        "frame-ancestors 'none'",
      );
      expect(res.body).not.toContain('root:x:');
    }

    // 4. Symlink escape inside dist/ pointing outside dist/ MUST be rejected (404)
    const symlinkPath = resolve(DIST_DIR, '__e2e_symlink_escape.txt');
    try {
      symlinkSync('/etc/passwd', symlinkPath);
      const symRes = await sendRawGet('/__e2e_symlink_escape.txt');
      expect([400, 404]).toContain(symRes.status);
      expect(symRes.body).not.toContain('root:x:');
    } finally {
      try {
        unlinkSync(symlinkPath);
      } catch {
        // Ignore cleanup if not created
      }
    }
  });

  test('12. [PR #9 缺陷 2] 异步返回会话代际隔离：在途 submitTurn 返回前清除退出并兑换新短链，旧会话消息/气泡/洞察/核准绝不串入新会话', async ({
    page,
  }) => {
    const sessionA = await seedProbe({
      topic: '旧会话主题_SESSION_A',
      max_turns: 1,
    });
    const sessionB = await seedProbe({
      topic: '新会话独立主题_SESSION_B',
      max_turns: 4,
    });

    await page.goto(`/s/${sessionA.short_link_token}`);
    await expect(page.getByTestId('probe-topic')).toHaveText('旧会话主题_SESSION_A');

    // Kick off a slow 850ms turn on Session A (max_turns=1 would normally converge & emit deliverables)
    const slowTurnRequestSent = page.waitForRequest(
      (req) => req.url().endsWith('/turns') && req.method() === 'POST',
    );
    await page.getByTestId('turn-input').fill('[SLOW_SESSION_A_CASE] 旧会话在途消息');
    await page.getByTestId('send-turn-button').click();
    await slowTurnRequestSent;

    // Immediately Clear & Exit while Session A's turn is still in flight, then redeem Session B
    await page.getByTestId('settings-button').click();
    await page.getByTestId('clear-and-exit-button').click();
    await expect(page.getByTestId('landing-view')).toBeVisible();

    await page.getByTestId('manual-link-input').fill(sessionB.short_link_token);
    await page.getByTestId('manual-redeem-button').click();
    await expect(page.getByTestId('probe-topic')).toHaveText('新会话独立主题_SESSION_B');

    // Wait well past the 850ms server completion window of Session A
    await page.waitForTimeout(1200);

    // Session B must remain cleanly in exploring dialogue state with ZERO Session A contamination
    await expect(page.getByTestId('probe-topic')).toHaveText('新会话独立主题_SESSION_B');
    await expect(page.getByTestId('escape-button')).toBeVisible();
    await expect(page.getByTestId('escape-button')).toBeEnabled();
    await expect(page.getByTestId('candidate-chip')).toHaveCount(0);

    const dialogueDom = await page.content();
    expect(dialogueDom).not.toContain('OLD_SESSION_CANARY');
    expect(dialogueDom).not.toContain('旧会话在途消息');
    expect(dialogueDom).not.toContain('旧会话主题_SESSION_A');

    // Check Insight & Approval tabs in Session B -> zero Session A deliverables or nodes
    await page.getByTestId('tab-insight').click();
    await expect(page.getByTestId('self-insight-empty')).toBeVisible();

    await page.getByTestId('tab-approval').click();
    await expect(page.getByTestId('approval-empty-nodes')).toBeVisible();
    expect(await page.content()).not.toContain('OLD_SESSION_CANARY');
  });

  test('13. [PR #9 缺陷 3] PII 补充提示词显式校验：输入 51 个人名或 81 字超长人名时禁用预览按钮、显示错误且零请求发出，绝不静默截断', async ({
    page,
  }) => {
    const seeded = await seedProbe({ max_turns: 3 });
    await page.goto(`/s/${seeded.short_link_token}`);
    await page.getByTestId('turn-input').fill('想梳理一下项目沟通重点。');
    await page.getByTestId('send-turn-button').click();
    await expect(page.getByTestId('candidate-chip').first()).toBeVisible();

    await page.getByTestId('tab-approval').click();
    await page.locator('details.pii-hints-box summary').click();

    let previewRequests = 0;
    page.on('request', (req) => {
      if (req.url().endsWith('/approval/preview')) {
        previewRequests += 1;
      }
    });

    // Case A: 51 names (with empty entries ignored) -> error shown, preview button disabled, 0 requests
    const fiftyOneNames = Array.from({ length: 51 }, (_, idx) => `测试人名_${idx + 1}`).join(
      ', , ',
    );
    await page.getByTestId('known-names-input').fill(fiftyOneNames);
    await expect(page.getByTestId('known-names-counter')).toContainText('已识别 51 / 50 个有效人名');
    await expect(page.getByTestId('known-names-error')).toBeVisible();
    await expect(page.getByTestId('known-names-error')).toContainText('50');
    await expect(page.getByTestId('known-names-error')).not.toContainText('测试人名_51');
    await expect(page.getByTestId('preview-approval-button')).toBeDisabled();
    expect(previewRequests).toBe(0);

    // Deleting 1 tag via UI brings count to 50 -> error clears & preview button re-enables
    await page.getByTestId('known-names-tags').locator('button').last().click();
    await expect(page.getByTestId('known-names-counter')).toContainText('已识别 50 / 50 个有效人名');
    await expect(page.getByTestId('known-names-error')).toHaveCount(0);
    await expect(page.getByTestId('preview-approval-button')).toBeEnabled();

    // Case B: Single 81-character name -> error shown, preview button disabled, 0 requests
    const eightyOneCharName = '赵'.repeat(81);
    await page.getByTestId('known-names-input').fill(eightyOneCharName);
    await expect(page.getByTestId('known-names-error')).toBeVisible();
    await expect(page.getByTestId('known-names-error')).toContainText('80');
    await expect(page.getByTestId('known-names-error')).not.toContainText(eightyOneCharName);
    await expect(page.getByTestId('preview-approval-button')).toBeDisabled();
    expect(previewRequests).toBe(0);

    // Clear names, verify known_companies enforces identical 51-item and 81-char rules
    await page.getByTestId('known-names-input').fill('');
    await expect(page.getByTestId('known-names-error')).toHaveCount(0);

    const fiftyOneCompanies = Array.from({ length: 51 }, (_, idx) => `机构_${idx + 1}`).join(',');
    await page.getByTestId('known-companies-input').fill(fiftyOneCompanies);
    await expect(page.getByTestId('known-companies-error')).toBeVisible();
    await expect(page.getByTestId('known-companies-error')).toContainText('50');
    await expect(page.getByTestId('preview-approval-button')).toBeDisabled();

    const eightyOneCharCompany = '企'.repeat(81);
    await page.getByTestId('known-companies-input').fill(eightyOneCharCompany);
    await expect(page.getByTestId('known-companies-error')).toBeVisible();
    await expect(page.getByTestId('known-companies-error')).toContainText('80');
    await expect(page.getByTestId('known-companies-error')).not.toContainText(eightyOneCharCompany);
    await expect(page.getByTestId('preview-approval-button')).toBeDisabled();
    expect(previewRequests).toBe(0);
  });

  test('14. [PR #9 缺陷 4] 已核准态防误覆盖：核准后切 tab 往返 -> 隐藏预览/提交/勾选控件，保留原简报并提示先撤回，撤回后才恢复逐节点勾选', async ({
    page,
  }) => {
    const seeded = await seedProbe({ max_turns: 3 });
    await page.goto(`/s/${seeded.short_link_token}`);
    await page.getByTestId('turn-input').fill('希望明确下阶段核心交付边界。');
    await page.getByTestId('send-turn-button').click();
    await expect(page.getByTestId('candidate-chip').first()).toBeVisible();

    await page.getByTestId('tab-approval').click();
    const coreCheckbox = page
      .locator('[data-testid="approval-node-item"][data-node-type="core_B"] input[type="checkbox"]')
      .first();
    await coreCheckbox.check();

    await page.getByTestId('preview-approval-button').click();
    await expect(page.getByTestId('wysiwyg-preview')).toBeVisible();
    await page.getByTestId('explicit-consent-checkbox').check();
    await page.getByTestId('submit-approval-button').click();

    await expect(page.getByTestId('approved-brief-section')).toBeVisible();
    const originalApprovedMarkdown = await page
      .getByTestId('approved-brief-markdown')
      .textContent();
    expect(originalApprovedMarkdown).toContain('希望明确本阶段核心目标边界与资源取舍标准');

    // Switch away to Dialogue & Insight tabs (unmounts ApprovalShareView), then return to Approval tab
    await page.getByTestId('tab-dialogue').click();
    await expect(page.getByTestId('dialogue-view')).toBeVisible();
    await page.getByTestId('tab-insight').click();
    await page.getByTestId('tab-approval').click();

    // Wait for GET /approval refresh and verify all 4 required invariants:
    await expect(page.getByTestId('approved-brief-section')).toBeVisible();
    // ① Preview & Submit buttons MUST NOT be rendered
    await expect(page.getByTestId('preview-approval-button')).toHaveCount(0);
    await expect(page.getByTestId('submit-approval-button')).toHaveCount(0);
    // ② Original approved_brief is preserved + explicit instruction to withdraw first
    await expect(page.getByTestId('approved-brief-markdown')).toHaveText(
      originalApprovedMarkdown!,
    );
    await expect(page.getByTestId('approved-readonly-notice')).toContainText(
      '已核准的简报如需修改，请先撤回核准。',
    );
    // ③ Zero "全选" button and zero node/consent checkboxes that could overwrite the published brief
    await expect(page.getByRole('button', { name: '全选' })).toHaveCount(0);
    await expect(page.getByTestId('approval-node-list')).toHaveCount(0);
    await expect(page.locator('[data-testid^="node-checkbox-"]')).toHaveCount(0);
    await expect(page.getByTestId('explicit-consent-checkbox')).toHaveCount(0);

    // Verify server brief is still intact
    const stillPublished = await fetchInitiatorBrief(seeded.probe_id, seeded.initiator_api_key);
    expect(stillPublished.status).toBe(200);
    expect((stillPublished.body.brief as { core_demands: unknown[] }).core_demands).toHaveLength(1);

    // ④ Only AFTER clicking Withdraw does the per-node opt-in selection UI reappear (default unchecked)
    await page.getByTestId('withdraw-approval-button').click();
    await expect(page.getByTestId('approved-brief-section')).toHaveCount(0);
    await expect(page.getByTestId('approval-node-list')).toBeVisible();
    await expect(page.getByTestId('preview-approval-button')).toBeVisible();
    const checkboxesAfterWithdraw = page.locator('[data-testid^="node-checkbox-"]');
    const cbCount = await checkboxesAfterWithdraw.count();
    expect(cbCount).toBeGreaterThan(0);
    for (let i = 0; i < cbCount; i += 1) {
      await expect(checkboxesAfterWithdraw.nth(i)).not.toBeChecked();
    }
  });

  test('15. [PR #9 缺陷 5] 逃生阀遇到 410 session_expired：进入只读关闭态、逃生按钮与输入框禁用、sessionExpired=true 且保留返回的 deliverables', async ({
    page,
  }) => {
    const seeded = await seedProbe({ max_turns: 5 });
    await page.goto(`/s/${seeded.short_link_token}`);
    await expect(page.getByTestId('respondent-session-shell')).toHaveAttribute(
      'data-session-expired',
      'false',
    );

    await page.getByTestId('turn-input').fill('先聊一轮背景信息。');
    await page.getByTestId('send-turn-button').click();
    await expect(page.getByTestId('candidate-chip').first()).toBeVisible();

    // Simulate session expiration (410) carrying preserved deliverables when respondent clicks Escape
    await page.route('**/api/sessions/*/escape', async (route) => {
      await route.fulfill({
        status: 410,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({
          error: 'session_expired',
          message: '本次梳理会话已到有效期，已停止继续操作。',
          convergence_status: 'unconverged_budget_exhausted',
          deliverables: {
            self_insight_card: {
              surface_A: ['过期前已记录的表层诉求_EXP_A'],
              protective_shell: [],
              assumptions: ['过期前已记录的隐含假设_EXP_AS'],
              core_B: [
                {
                  label: '过期前阶段性核心诉求线索_EXP_B',
                  confidence: 65,
                  status: 'draft',
                },
              ],
              convergence_status: 'unconverged_budget_exhausted',
              disclaimer: '本工具仅用于会前沟通准备与核心诉求梳理，不属于医疗器械、心理诊断或临床心理治疗服务。',
            },
            brief_preview: {
              convergence_status: 'unconverged_budget_exhausted',
              low_confidence_warning: true,
              unconverged_notice: '未触底收敛：会话到期自动收口。',
              markdown: '# 会前简报预览（到期保留）',
              disclaimer: '本工具仅用于会前沟通准备与核心诉求梳理，不属于医疗器械、心理诊断或临床心理治疗服务。',
            },
          },
        }),
      });
    });

    await page.getByTestId('escape-button').click();

    // Assert sessionExpired=true, read-only closure state, disabled escape button & disabled input
    await expect(page.getByTestId('respondent-session-shell')).toHaveAttribute(
      'data-session-expired',
      'true',
    );
    await expect(page.getByTestId('closure-card')).toBeVisible();
    await expect(page.getByTestId('closure-card')).toContainText('本次会话已到有效期');
    await expect(page.getByTestId('escape-button')).toBeDisabled();
    await expect(page.getByTestId('turn-input')).toBeDisabled();
    await expect(page.getByTestId('send-turn-button')).toBeDisabled();
    await expect(page.getByTestId('candidate-chip')).toHaveCount(0);

    // Preserved deliverables from 410 response MUST remain accessible on Self-Insight Card
    await page.getByTestId('goto-insight-button').click();
    await expect(page.getByTestId('self-insight-card')).toBeVisible();
    await expect(page.getByTestId('insight-surface-a')).toContainText(
      '过期前已记录的表层诉求_EXP_A',
    );
    await expect(page.getByTestId('insight-core-b')).toContainText(
      '过期前阶段性核心诉求线索_EXP_B',
    );
  });

  test('16. 自用深潜入口（免短链一键开始）+ B 集草稿 JSON 导出：点选示例议题 -> 对话 -> 提前收口 -> 隐藏核准回传 -> 本地下载草稿 JSON', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('landing-view')).toBeVisible();
    await expect(page.getByTestId('solo-entry-section')).toBeVisible();

    // Click example topic chip -> fills topic input -> start solo session directly (no short link)
    await page.getByTestId('solo-example-0').click();
    await expect(page.getByTestId('solo-topic-input')).not.toHaveValue('');
    await page.getByTestId('solo-start-button').click();

    await expect(page.getByTestId('respondent-session-shell')).toBeVisible();
    await expect(page.getByTestId('respondent-session-shell')).toHaveAttribute(
      'data-flow-mode',
      'solo',
    );
    // Solo mode hides initiator approval/sharing tab
    await expect(page.getByTestId('tab-approval')).toHaveCount(0);

    // Send 1 turn and escape directly to Self-Insight Card
    await page.getByTestId('turn-input').fill('我想先理清自己到底想争取什么，而不是只抱怨。');
    await page.getByTestId('send-turn-button').click();
    await expect(page.getByTestId('candidate-chip').first()).toBeVisible();

    await page.getByTestId('escape-button').click();
    await expect(page.getByTestId('self-insight-card')).toBeVisible();
    await expect(page.getByTestId('insight-proceed-approval')).toHaveCount(0);
    await expect(page.getByTestId('b-draft-export-box')).toBeVisible();

    // Verify local B-set draft JSON download contains dialogue & non-leaking TODO core_B
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('export-b-draft-download').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/^iceberg-b-draft-\d{4}-\d{2}-\d{2}\.json$/);

    const stream = await download.createReadStream();
    expect(stream).toBeTruthy();
    const chunks: Buffer[] = [];
    for await (const chunk of stream!) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const exported = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      mode: string;
      split: string;
      provenance: { kind: string };
      dialogue: Array<{ role: string; text: string }>;
      ground_truth: { core_B: string[] };
    };
    expect(exported.mode).toBe('solo');
    expect(exported.split).toBe('test');
    expect(exported.provenance.kind).toBe('human_real');
    expect(exported.dialogue.some((t) => t.role === 'user' && t.text.includes('想争取什么'))).toBe(true);
    expect(exported.dialogue.every((t) => t.role === 'user' || t.role === 'agent')).toBe(true);
    expect(exported.ground_truth.core_B[0]).toMatch(/^TODO:/);

    await expect(page.getByTestId('export-b-draft-status')).toBeVisible();
    await page.getByTestId('solo-new-session-button').click();
    await expect(page.getByTestId('landing-view')).toBeVisible();
  });
});
