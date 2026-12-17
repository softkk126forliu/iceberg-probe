import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const __dirname = dirname(fileURLToPath(import.meta.url));

const WEB_E2E_PORT = Number(process.env.E2E_APP_PORT || 4177);
const APP_SHELL_PORT = Number(process.env.E2E_APP_SHELL_PORT || 4187);

export default defineConfig({
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  reporter: 'list',
  use: {
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    headless: true,
  },
  projects: [
    {
      name: 'web-e2e',
      testDir: resolve(__dirname, 'web', 'e2e'),
      use: {
        browserName: 'chromium',
        permissions: ['clipboard-read', 'clipboard-write'],
        baseURL: `http://127.0.0.1:${WEB_E2E_PORT}`,
      },
    },
    {
      name: 'app-shell-e2e',
      testDir: resolve(__dirname, 'app', 'e2e'),
      use: {
        browserName: 'chromium',
        permissions: ['clipboard-read', 'clipboard-write'],
        baseURL: `http://127.0.0.1:${APP_SHELL_PORT}`,
      },
    },
    {
      name: 'app-shell-e2e-webkit',
      testDir: resolve(__dirname, 'app', 'e2e'),
      use: {
        browserName: 'webkit',
        baseURL: `http://127.0.0.1:${APP_SHELL_PORT}`,
      },
    },
  ],
  webServer: [
    {
      command: 'node web/e2e/test-harness-server.mjs',
      cwd: __dirname,
      url: `http://127.0.0.1:${WEB_E2E_PORT}/health`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: 'node app/e2e/static-server.mjs',
      cwd: __dirname,
      url: `http://127.0.0.1:${APP_SHELL_PORT}/__shell_health`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
