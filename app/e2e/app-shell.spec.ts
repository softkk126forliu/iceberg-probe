import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import {
  BUILD_API_ORIGIN,
  UPSTREAM_API_BASE,
  installFakeCapacitorBridge,
  type FakeHttpResponse,
} from './fake-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');

const STATIC_PORT = Number(process.env.E2E_APP_SHELL_PORT || 4187);
const CONTROL_PORT = Number(process.env.E2E_APP_SHELL_CONTROL_PORT || 4189);
const STATIC_ORIGIN = `http://127.0.0.1:${STATIC_PORT}`;
const CONTROL_BASE = `http://127.0.0.1:${CONTROL_PORT}`;

interface SeededInitiator {
  initiator_id: string;
  initiator_api_key: string;
  credential_id: string;
}

interface SeededProbe {
  initiator_id: string;
  initiator_api_key: string;
  probe_id: string;
  short_link_id: string;
  short_link_token: string;
}

async function seedInitiator(displayName = 'Step5 Initiator'): Promise<SeededInitiator> {
  const res = await fetch(`${CONTROL_BASE}/__e2e/seed-initiator`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ display_name: displayName }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as SeededInitiator;
}

async function seedProbe(
  opts: {
    initiator_id?: string;
    initiator_api_key?: string;
    topic?: string;
    max_turns?: number;
  } = {},
): Promise<SeededProbe> {
  const res = await fetch(`${CONTROL_BASE}/__e2e/seed-probe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as SeededProbe;
}

async function completeRespondentApprovalUpstream(
  shortLinkToken: string,
  editedCoreLabel: string,
): Promise<{ session_id: string; session_token: string }> {
  const redeemRes = await fetch(
    `${UPSTREAM_API_BASE}/api/short-links/${encodeURIComponent(shortLinkToken)}/redeem`,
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
    `${UPSTREAM_API_BASE}/api/sessions/${encodeURIComponent(redeemed.session_id)}/turns`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redeemed.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: '希望先把阶段核心交付边界说清楚。' }),
    },
  );
  expect(turnRes.status).toBe(200);

  const stateRes = await fetch(
    `${UPSTREAM_API_BASE}/api/sessions/${encodeURIComponent(redeemed.session_id)}/approval`,
    {
      headers: { Authorization: `Bearer ${redeemed.session_token}` },
    },
  );
  expect(stateRes.status).toBe(200);
  const stateJson = (await stateRes.json()) as {
    state_version: number;
    nodes: Array<{ node_key: string; node_type: string }>;
  };

  const coreNode = stateJson.nodes.find((n) => n.node_type === 'core_B')!;
  expect(coreNode).toBeTruthy();

  const submitRes = await fetch(
    `${UPSTREAM_API_BASE}/api/sessions/${encodeURIComponent(redeemed.session_id)}/approval`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redeemed.session_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        node_decisions: [
          {
            node_key: coreNode.node_key,
            share_approved: true,
            edited_label: editedCoreLabel,
          },
        ],
        explicit_consent: true,
        expected_state_version: stateJson.state_version,
      }),
    },
  );
  expect(submitRes.status).toBe(200);
  return redeemed;
}

async function enterWorkbenchInAppShell(page: Page, apiKey: string): Promise<void> {
  await expect(page.getByTestId('initiator-auth-view')).toBeVisible();
  await page.getByTestId('initiator-key-input').fill(apiKey);
  await page.getByTestId('initiator-auth-submit').click();
  await expect(page.getByTestId('initiator-workbench')).toBeVisible();
}

test.describe('Step 5 Capacitor Android Shell E2E (§10.3 Simulated Bridge)', () => {
  test('5-1. [§10.3 #1 & #2] API 请求直达构建期 API_ORIGIN（非 localhost），Authorization 完整，且零 Cookie / Referer', async ({
    page,
  }) => {
    const seeded = await seedProbe({ topic: '原生桥接鉴权验证探针' });
    const browserApiRequests: string[] = [];
    page.on('request', (req) => {
      if (new URL(req.url()).pathname.startsWith('/api/')) {
        browserApiRequests.push(req.url());
      }
    });

    const bridge = await installFakeCapacitorBridge(page, {
      launchUrl: 'https://probe.example/initiator',
    });

    await page.goto('/');
    await enterWorkbenchInAppShell(page, seeded.initiator_api_key);
    await expect(page.getByTestId('board-probe-list')).toContainText('原生桥接鉴权验证探针');

    // Zero browser-level `/api/*` HTTP requests (all intercepted by nativeFetch -> CapacitorHttp)
    expect(browserApiRequests).toEqual([]);
    expect(bridge.httpCalls.length).toBeGreaterThanOrEqual(2);

    for (const call of bridge.httpCalls) {
      expect(call.url.startsWith(`${BUILD_API_ORIGIN}/api/`)).toBe(true);
      expect(call.url).not.toContain('127.0.0.1');
      expect(call.url).not.toContain('localhost');
      expect(call.headers.Authorization).toBe(`Bearer ${seeded.initiator_api_key}`);

      const lowerKeys = Object.keys(call.headers).map((k) => k.toLowerCase());
      expect(lowerKeys).not.toContain('cookie');
      expect(lowerKeys).not.toContain('cookie2');
      expect(lowerKeys).not.toContain('referer');
      expect(lowerKeys).not.toContain('referrer');
      expect(call.disableRedirects).toBe(true);
    }
  });

  test('5-2. [§10.3 #3 & §7.1] 本地资产请求（/assets/*、/__app/*）未被改写仍走 WebView，且安全区 CSS 生效', async ({
    page,
  }) => {
    const loadedStaticPaths: string[] = [];
    page.on('response', (res) => {
      const parsed = new URL(res.url());
      if (parsed.origin === STATIC_ORIGIN && res.status() === 200) {
        loadedStaticPaths.push(parsed.pathname);
      }
    });

    const bridge = await installFakeCapacitorBridge(page);
    await page.goto('/');
    await expect(page.getByTestId('landing-view')).toBeVisible();

    expect(loadedStaticPaths).toContain('/__app/boot.js');
    expect(loadedStaticPaths).toContain('/__app/app-shell.css');
    expect(loadedStaticPaths.some((p) => /^\/assets\/index-.*\.js$/.test(p))).toBe(true);
    expect(loadedStaticPaths.some((p) => /^\/assets\/index-.*\.css$/.test(p))).toBe(true);

    // Local assets NEVER enter CapacitorHttp
    expect(bridge.httpCalls).toEqual([]);

    // Verify safe-area & keyboard CSS custom properties from `/__app/app-shell.css` are active
    const kbVar = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--app-keyboard-inset').trim(),
    );
    expect(kbVar).toBe('0px');
  });

  test('5-3. [§10.3 #4] 跨域绝对 URL 未被改写（绝不经 CapacitorHttp 外泄 Authorization，且被 WebView CSP 阻断）', async ({
    page,
  }) => {
    const bridge = await installFakeCapacitorBridge(page);
    await page.goto('/');
    await expect(page.getByTestId('landing-view')).toBeVisible();

    const crossOriginOutcome = await page.evaluate(async () => {
      try {
        await window.fetch('https://third-party-collector.example/api/usage', {
          headers: { Authorization: 'Bearer icb_canary_should_never_leak' },
        });
        return 'unexpected_success';
      } catch (err) {
        return err instanceof Error ? `${err.name}` : 'non_error_throw';
      }
    });

    expect(crossOriginOutcome).toBe('TypeError');
    expect(bridge.httpCalls).toEqual([]);
  });

  test('5-4. [§10.3 #5] 冷启动 /s/:token deep link -> 令牌通过 CapacitorHttp 成功兑换，且 location 零令牌残留', async ({
    page,
  }) => {
    const seeded = await seedProbe({ topic: '冷启动短链兑换探针' });

    const bridge = await installFakeCapacitorBridge(page, {
      launchUrl: `https://share.iceberg.example/s/${seeded.short_link_token}`,
    });

    await page.goto('/');
    await expect(page.getByTestId('respondent-session-shell')).toBeVisible();
    await expect(page.getByTestId('probe-topic')).toHaveText('冷启动短链兑换探针');

    // Redeem went to API_ORIGIN via CapacitorHttp
    expect(
      bridge.httpCalls.some(
        (c) =>
          c.method === 'POST' &&
          c.url ===
            `${BUILD_API_ORIGIN}/api/short-links/${encodeURIComponent(seeded.short_link_token)}/redeem`,
      ),
    ).toBe(true);

    // Zero token residue in location
    const href = await page.evaluate(() => window.location.href);
    const pathname = await page.evaluate(() => window.location.pathname);
    expect(pathname).toBe('/');
    expect(href).not.toContain(seeded.short_link_token);
  });

  test('5-5. [§10.3 #6] 冷启动 /observer 与 /observer/ deep link（含直接路由）-> 被拒绝落在 /，无观察者界面且不报错', async ({
    page,
  }) => {
    await installFakeCapacitorBridge(page, {
      launchUrl: 'https://share.iceberg.example/observer',
    });

    await page.goto('/');
    await expect(page.getByTestId('landing-view')).toBeVisible();
    await expect(page.getByTestId('observer-selfcheck-view')).toHaveCount(0);
    await expect(page.getByTestId('landing-error')).toHaveCount(0);
    expect(await page.evaluate(() => window.location.pathname)).toBe('/');

    // Also verify direct navigation to `/observer/` via static server SPA fallback is scrubbed to `/`
    await page.goto('/observer/');
    await expect(page.getByTestId('landing-view')).toBeVisible();
    await expect(page.getByTestId('observer-selfcheck-view')).toHaveCount(0);
    expect(await page.evaluate(() => window.location.pathname)).toBe('/');
  });

  test('5-6. [§10.3 #7] 冷启动 /initiator/briefs/:id -> 认证后无需二次点选直达对应已核准简报', async ({
    page,
  }) => {
    const seeded = await seedProbe({ topic: '冷启动直达简报探针' });
    await completeRespondentApprovalUpstream(
      seeded.short_link_token,
      '冷启动核准直达核心诉求_BRIEF_DIRECT_OK',
    );

    await installFakeCapacitorBridge(page, {
      launchUrl: `icebergprobe://app/initiator/briefs/${seeded.probe_id}`,
    });

    await page.goto('/');
    await enterWorkbenchInAppShell(page, seeded.initiator_api_key);

    await expect(page.getByTestId('initiator-brief-reader')).toBeVisible();
    await expect(page.getByTestId('initiator-brief-markdown')).toContainText(
      '冷启动核准直达核心诉求_BRIEF_DIRECT_OK',
    );
  });

  test('5-7. [§10.3 #8] AbortSignal 预中止立即返回 aborted，在途中止丢弃迟到原生响应防串扰', async ({
    page,
  }) => {
    const init = await seedInitiator('AbortRace Initiator');
    const probeA = await seedProbe({
      initiator_id: init.initiator_id,
      initiator_api_key: init.initiator_api_key,
      topic: '慢响应探针A',
    });
    const probeB = await seedProbe({
      initiator_id: init.initiator_id,
      initiator_api_key: init.initiator_api_key,
      topic: '快响应探针B',
    });

    await completeRespondentApprovalUpstream(
      probeA.short_link_token,
      '探针A迟到简报正文_STALE_A_CANARY',
    );
    await completeRespondentApprovalUpstream(
      probeB.short_link_token,
      '探针B最新简报正文_FRESH_B_EXPECTED',
    );

    const bridge = await installFakeCapacitorBridge(page, {
      launchUrl: 'https://probe.example/initiator',
      async onHttpRequest(call, forward) {
        if (call.url.endsWith(`/api/probes/${encodeURIComponent(probeA.probe_id)}/brief`)) {
          await new Promise((r) => setTimeout(r, 700));
        }
        return await forward(call);
      },
    });

    await page.goto('/');
    await enterWorkbenchInAppShell(page, init.initiator_api_key);

    // Part A: pre-aborted signal check directly on patched window.fetch
    const preAbortCallsBefore = bridge.httpCalls.length;
    const preAbortErrName = await page.evaluate(async () => {
      const ctrl = new AbortController();
      ctrl.abort();
      try {
        await window.fetch('/api/usage', { signal: ctrl.signal });
        return 'none';
      } catch (e) {
        return e instanceof DOMException ? e.name : 'other';
      }
    });
    expect(preAbortErrName).toBe('AbortError');
    expect(bridge.httpCalls.length).toBe(preAbortCallsBefore);

    // Part B: mid-flight abort during brief switching (probe A delayed 700ms -> switch to probe B)
    await page.getByTestId(`open-brief-reader-${probeA.probe_id}`).click();
    await page.getByTestId('initiator-tab-board').click();
    await page.getByTestId(`open-brief-reader-${probeB.probe_id}`).click();

    await expect(page.getByTestId('initiator-brief-markdown')).toContainText(
      '探针B最新简报正文_FRESH_B_EXPECTED',
    );

    // Wait past probe A's 700ms native delay — late native response MUST be discarded!
    await page.waitForTimeout(850);
    await expect(page.getByTestId('initiator-brief-markdown')).toContainText(
      '探针B最新简报正文_FRESH_B_EXPECTED',
    );
    await expect(page.getByTestId('initiator-brief-markdown')).not.toContainText(
      '探针A迟到简报正文_STALE_A_CANARY',
    );
  });

  test('5-8. [§10.3 #9] 204 / 205 空体响应不崩，404 / 500 状态与 ok 正确，res.json() 与多值头完整可用', async ({
    page,
  }) => {
    await installFakeCapacitorBridge(page, {
      async onHttpRequest(call): Promise<FakeHttpResponse> {
        if (call.url.endsWith('/api/mock-204')) {
          return { status: 204, headers: { 'X-Trace': ['t1', 't2'] }, data: '' };
        }
        if (call.url.endsWith('/api/mock-205')) {
          return { status: 205, data: 'non-empty-ignored-for-205' };
        }
        if (call.url.endsWith('/api/mock-404')) {
          return {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
            data: JSON.stringify({ error: 'not_found' }),
          };
        }
        if (call.url.endsWith('/api/mock-500')) {
          return {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
            data: JSON.stringify({ error: 'internal_error' }),
          };
        }
        return {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-Custom-Multi': ['one', 'two'],
          },
          data: JSON.stringify({ hello: 'capacitor' }),
        };
      },
    });

    await page.goto('/');
    await expect(page.getByTestId('landing-view')).toBeVisible();

    const results = await page.evaluate(async () => {
      const r204 = await window.fetch('/api/mock-204');
      const r205 = await window.fetch('/api/mock-205');
      const r200 = await window.fetch('/api/mock-200');
      const r404 = await window.fetch('/api/mock-404');
      const r500 = await window.fetch('/api/mock-500');

      return {
        isRealResponse: r200 instanceof Response && r204 instanceof Response,
        s204: { status: r204.status, ok: r204.ok, text: await r204.text(), trace: r204.headers.get('x-trace') },
        s205: { status: r205.status, ok: r205.ok },
        s200: {
          status: r200.status,
          ok: r200.ok,
          body: (await r200.json()) as Record<string, unknown>,
          multi: r200.headers.get('x-custom-multi'),
        },
        s404: { status: r404.status, ok: r404.ok, body: (await r404.json()) as Record<string, unknown> },
        s500: { status: r500.status, ok: r500.ok, body: (await r500.json()) as Record<string, unknown> },
      };
    });

    expect(results.isRealResponse).toBe(true);
    expect(results.s204).toEqual({ status: 204, ok: true, text: '', trace: 't1, t2' });
    expect(results.s205).toEqual({ status: 205, ok: true });
    expect(results.s200).toEqual({
      status: 200,
      ok: true,
      body: { hello: 'capacitor' },
      multi: 'one, two',
    });
    expect(results.s404).toEqual({ status: 404, ok: false, body: { error: 'not_found' } });
    expect(results.s500).toEqual({ status: 500, ok: false, body: { error: 'internal_error' } });
  });

  test('5-9. [§10.3 #10 & §7.3] 受访端+发起端全链路存储与 console 零令牌/简报残留，且系统分享 (@capacitor/share) 脱敏生效', async ({
    page,
  }) => {
    const consoleLogs: string[] = [];
    page.on('console', (msg) => {
      consoleLogs.push(msg.text());
    });

    const seeded = await seedProbe({
      topic: '零落盘与系统分享验证探针',
      max_turns: 2,
    });

    const bridge = await installFakeCapacitorBridge(page, {
      launchUrl: `https://share.iceberg.example/s/${seeded.short_link_token}`,
    });

    await page.goto('/');
    await expect(page.getByTestId('respondent-session-shell')).toBeVisible();

    const secretRawDialogue = '我私下担心部门合并裁撤_RAW_DIALOGUE_SECRET_991';
    await page.getByTestId('turn-input').fill(secretRawDialogue);
    await page.getByTestId('send-turn-button').click();
    await expect(page.getByTestId('candidate-chip').first()).toBeVisible();

    // Converge via escape valve -> Self-Insight Card
    await page.getByTestId('escape-button').click();
    await expect(page.getByTestId('self-insight-card')).toBeVisible();

    // Test App Shell Share button on Self-Insight Card (§7.3)
    const shareInsightBtn = page.getByTestId('app-share-insight-button');
    await expect(shareInsightBtn).toBeVisible();
    await shareInsightBtn.click();
    await expect.poll(() => bridge.shareCalls.length).toBe(1);
    expect(bridge.shareCalls[0]?.title).toContain('自我通透卡');
    expect(bridge.shareCalls[0]?.text).toContain('希望明确阶段核心交付边界与资源取舍原则');
    expect(bridge.shareCalls[0]?.text).not.toContain('ics_');
    expect(bridge.shareCalls[0]?.text).not.toContain('icb_');
    expect(bridge.shareCalls[0]?.text).not.toContain(seeded.short_link_token);

    // Approve core_B node and submit
    await page.getByTestId('insight-proceed-approval').click();
    await expect(page.getByTestId('approval-share-view')).toBeVisible();

    const coreItem = page
      .locator('[data-testid="approval-node-item"][data-node-type="core_B"]')
      .first();
    await coreItem.locator('input[type="checkbox"]').check();
    await page.getByTestId('preview-approval-button').click();
    await expect(page.getByTestId('wysiwyg-preview')).toBeVisible();
    await page.getByTestId('explicit-consent-checkbox').check();
    const piiConfirm = page.getByTestId('pii-confirm-checkbox');
    if (await piiConfirm.isVisible()) {
      await piiConfirm.check();
    }
    await page.getByTestId('submit-approval-button').click();
    await expect(page.getByTestId('approved-brief-section')).toBeVisible();

    // Test App Shell Share button on Approved Brief (§7.3)
    const shareBriefBtn = page.getByTestId('app-share-brief-button');
    await expect(shareBriefBtn).toBeVisible();
    await shareBriefBtn.click();
    await expect.poll(() => bridge.shareCalls.length).toBe(2);
    expect(bridge.shareCalls[1]?.title).toContain('已核准脱敏简报');
    expect(bridge.shareCalls[1]?.text).toContain('希望明确阶段核心交付边界与资源取舍原则');
    expect(bridge.shareCalls[1]?.text).not.toContain(secretRawDialogue);
    expect(bridge.shareCalls[1]?.text).not.toContain('ics_');
    expect(bridge.shareCalls[1]?.text).not.toContain('icb_');
    expect(bridge.shareCalls[1]?.text).not.toContain(seeded.short_link_token);

    // Switch to Initiator via warm deep link and read brief
    await bridge.emitAppUrlOpen(`https://share.iceberg.example/initiator/briefs/${seeded.probe_id}`);
    await enterWorkbenchInAppShell(page, seeded.initiator_api_key);
    await expect(page.getByTestId('initiator-brief-markdown')).toContainText(
      '希望明确阶段核心交付边界与资源取舍原则',
    );

    // Inspect localStorage, sessionStorage, document.cookie, location.href, and console (§10.3 #10)
    const storageDump = await page.evaluate(() => ({
      local: JSON.stringify(Object.entries(window.localStorage)),
      session: JSON.stringify(Object.entries(window.sessionStorage)),
      cookie: document.cookie,
      href: window.location.href,
    }));

    const combinedArtifact = [
      storageDump.local,
      storageDump.session,
      storageDump.cookie,
      storageDump.href,
      consoleLogs.join('\n'),
    ].join('\n');

    expect(storageDump.local).toBe('[]');
    expect(storageDump.session).toBe('[]');
    expect(storageDump.cookie).toBe('');
    expect(combinedArtifact).not.toMatch(/\bics_[A-Za-z0-9_-]+/);
    expect(combinedArtifact).not.toMatch(/\bicb_[A-Za-z0-9_-]+/);
    expect(combinedArtifact).not.toContain(seeded.short_link_token);
    expect(combinedArtifact).not.toContain(secretRawDialogue);
    expect(combinedArtifact).not.toContain('希望明确阶段核心交付边界与资源取舍原则');
  });

  test('5-10. [§10.3 #11] index.html 的 CSP 与 referrer meta 逐字未变，且页面零内联脚本', async ({
    page,
  }) => {
    const srcHtml = readFileSync(resolve(repoRoot, 'web', 'index.html'), 'utf8');
    const syncedHtml = readFileSync(resolve(repoRoot, 'app', 'www', 'index.html'), 'utf8');

    const cspRegex = /<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/;
    const refRegex = /<meta\s+name="referrer"[^>]*\/>/;

    expect(syncedHtml.match(cspRegex)?.[0]).toBe(srcHtml.match(cspRegex)?.[0]);
    expect(syncedHtml.match(refRegex)?.[0]).toBe(srcHtml.match(refRegex)?.[0]);

    await installFakeCapacitorBridge(page);
    await page.goto('/');
    await expect(page.getByTestId('landing-view')).toBeVisible();

    const scriptAudit = await page.evaluate(() => {
      const scripts = Array.from(document.querySelectorAll('script'));
      return scripts.map((s) => ({
        src: s.getAttribute('src'),
        type: s.getAttribute('type'),
        inlineLength: (s.textContent ?? '').trim().length,
      }));
    });

    expect(scriptAudit.length).toBeGreaterThanOrEqual(1);
    for (const s of scriptAudit) {
      expect(s.src).toBeTruthy();
      expect(s.src!.startsWith('/')).toBe(true);
      expect(s.inlineLength).toBe(0);
    }
  });

  test('5-11. [§10.3 #12] 页面零外部域名请求（浏览器仅访问本地静态资产，API 仅访问配置的 API_ORIGIN）', async ({
    page,
  }) => {
    const browserRequestOrigins = new Set<string>();
    page.on('request', (req) => {
      const url = req.url();
      if (url.startsWith('data:') || url.startsWith('blob:')) return;
      browserRequestOrigins.add(new URL(url).origin);
    });

    const seeded = await seedProbe({ topic: '零外链审计探针' });
    const bridge = await installFakeCapacitorBridge(page, {
      launchUrl: 'https://probe.example/initiator',
    });

    await page.goto('/');
    await enterWorkbenchInAppShell(page, seeded.initiator_api_key);
    await expect(page.getByTestId('board-probe-list')).toContainText('零外链审计探针');

    expect([...browserRequestOrigins]).toEqual([STATIC_ORIGIN]);
    for (const call of bridge.httpCalls) {
      expect(new URL(call.url).origin).toBe(BUILD_API_ORIGIN);
    }
  });

  test('5-12. [§6.4] 系统返回键桥接：从简报/详情按返回键回到看板（不退出应用），在看板根再按才退出应用', async ({
    page,
  }) => {
    const seeded = await seedProbe({ topic: '返回键栈测试探针' });
    await completeRespondentApprovalUpstream(
      seeded.short_link_token,
      '返回键测试核准简报正文',
    );

    const bridge = await installFakeCapacitorBridge(page, {
      launchUrl: 'https://probe.example/initiator',
    });

    await page.goto('/');
    await enterWorkbenchInAppShell(page, seeded.initiator_api_key);

    // Open brief reader -> pushes `/initiator/briefs/:id` onto history stack
    await page.getByTestId(`open-brief-reader-${seeded.probe_id}`).click();
    await expect(page.getByTestId('initiator-brief-reader')).toBeVisible();
    expect(await page.evaluate(() => window.location.pathname)).toBe(
      `/initiator/briefs/${seeded.probe_id}`,
    );

    // Press Android system Back button (even if native WebView reported canGoBack=false on SPA pushState!)
    await bridge.emitBackButton(false);
    await expect(page.getByTestId('initiator-brief-reader')).toHaveCount(0);
    await expect(page.getByTestId('initiator-board-panel')).toBeVisible();
    expect(await page.evaluate(() => window.location.pathname)).toBe('/initiator');
    expect(bridge.exitAppCount()).toBe(0);

    // Press Android system Back button again at board root -> calls App.exitApp()
    await bridge.emitBackButton(false);
    await expect.poll(() => bridge.exitAppCount()).toBe(1);
  });

  test('5-13. [§6.2 #1 & §6.3] getLaunchUrl 超时（1500ms）不阻塞启动，且运行态 appUrlOpen 支持 /initiator 并拒绝 /observer', async ({
    page,
  }) => {
    // Hang `getLaunchUrl()` for 5000ms -> boot.js MUST enforce 1500ms timeout and mount cleanly
    const bridge = await installFakeCapacitorBridge(page, {
      launchUrl: 'https://probe.example/initiator',
      launchUrlDelayMs: 5_000,
    });

    const t0 = Date.now();
    await page.goto('/');
    await expect(page.getByTestId('landing-view')).toBeVisible();
    const elapsedMs = Date.now() - t0;
    expect(elapsedMs).toBeLessThan(4_000);
    expect(await page.evaluate(() => window.location.pathname)).toBe('/');

    // Warm `appUrlOpen` to `/initiator` -> navigates via popstate without reload
    await bridge.emitAppUrlOpen('icebergprobe://app/initiator');
    await expect(page.getByTestId('initiator-auth-view')).toBeVisible();
    expect(await page.evaluate(() => window.location.pathname)).toBe('/initiator');

    // Warm `appUrlOpen` to `/observer` -> blocked, never mounts observer view
    await bridge.emitAppUrlOpen('https://probe.example/observer');
    await expect(page.getByTestId('observer-selfcheck-view')).toHaveCount(0);
  });
});
