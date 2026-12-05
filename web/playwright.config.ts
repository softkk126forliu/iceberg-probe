import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

const APP_PORT = Number(process.env.E2E_APP_PORT || 4177);

export default defineConfig({
  testDir: resolve(__dirname, 'e2e'),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${APP_PORT}`,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    browserName: 'chromium',
    headless: true,
    permissions: ['clipboard-read', 'clipboard-write'],
  },
  webServer: {
    command: 'npm run build && node web/e2e/test-harness-server.mjs',
    cwd: repoRoot,
    url: `http://127.0.0.1:${APP_PORT}/health`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
