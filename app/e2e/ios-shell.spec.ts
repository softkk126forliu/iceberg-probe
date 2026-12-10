import { expect, test } from '@playwright/test';
import { BUILD_API_ORIGIN, installFakeCapacitorBridge } from './fake-bridge.js';

test('iOS shell routes API requests through the dedicated native bridge', async ({ page }) => {
  const bridge = await installFakeCapacitorBridge(page, {
    platform: 'ios',
    onHttpRequest: async () => ({ status: 200, data: '{"ok":true}' }),
  });
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const response = await fetch('/api/ios-test', {
      headers: { Authorization: 'Bearer test-token' },
    });
    return { status: response.status, body: await response.json() };
  });
  expect(result).toEqual({ status: 200, body: { ok: true } });
  const request = bridge.httpCalls.find(call => call.url === `${BUILD_API_ORIGIN}/api/ios-test`);
  expect(request?.headers.Authorization ?? request?.headers.authorization).toBe('Bearer test-token');
  expect(request?.disableRedirects).toBe(true);
});

test('iOS shell opens a cold initiator deep link', async ({ page }) => {
  await installFakeCapacitorBridge(page, {
    platform: 'ios',
    launchUrl: 'icebergprobe://app/initiator',
  });
  await page.goto('/');
  await expect(page).toHaveURL(/\/initiator$/);
  await expect(page.getByTestId('initiator-auth-view')).toBeVisible();
});
