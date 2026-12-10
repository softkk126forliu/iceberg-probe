/**
 * Simulated Capacitor Native Bridge for Chromium Playwright E2E (`app/e2e/fake-bridge.ts`, §10.3).
 *
 * Injects `window.Capacitor.Plugins.{CapacitorHttp, App, Share, Keyboard}` BEFORE `/__app/boot.js`
 * runs, using Playwright CDP `exposeFunction` bindings so:
 *  - Native HTTP calls do NOT traverse WebView `fetch` or trigger browser network requests.
 *  - Every `CapacitorHttp.request`, `Share.share`, and `App.exitApp` invocation is recorded verbatim.
 *  - Real upstream requests to `https://api.iceberg-probe.example/api/*` are dispatched from Node
 *    to the standalone `@iceberg/server` running on `127.0.0.1:4188`.
 */

import type { Page } from '@playwright/test';

export const BUILD_API_ORIGIN = 'https://api.iceberg-probe.example';
export const UPSTREAM_API_BASE = `http://127.0.0.1:${Number(process.env.E2E_APP_SHELL_UPSTREAM_PORT || 4188)}`;

export interface RecordedHttpCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  data?: string;
  connectTimeout?: number;
  readTimeout?: number;
  disableRedirects?: boolean;
  responseType?: string;
}

export interface FakeHttpResponse {
  status: number;
  headers?: Record<string, string | string[]>;
  data?: unknown;
}

export interface RecordedShareCall {
  title?: string;
  text?: string;
  dialogTitle?: string;
}

export interface FakeBridgeOptions {
  platform?: 'android' | 'ios';
  launchUrl?: string;
  launchUrlDelayMs?: number;
  onHttpRequest?: (
    call: RecordedHttpCall,
    forwardToRealServer: (call: RecordedHttpCall) => Promise<FakeHttpResponse>,
  ) => Promise<FakeHttpResponse>;
}

export interface FakeBridgeController {
  readonly httpCalls: RecordedHttpCall[];
  readonly shareCalls: RecordedShareCall[];
  readonly exitAppCount: () => number;
  setHttpInterceptor(
    fn: FakeBridgeOptions['onHttpRequest'] | undefined,
  ): void;
  emitBackButton(canGoBack: boolean): Promise<void>;
  emitAppUrlOpen(url: string): Promise<void>;
}

async function forwardCallToRealUpstream(
  call: RecordedHttpCall,
): Promise<FakeHttpResponse> {
  if (!call.url.startsWith(`${BUILD_API_ORIGIN}/`)) {
    throw new Error(
      `Fake CapacitorHttp refused unexpected non-API_ORIGIN URL: ${call.url}`,
    );
  }

  const pathAndQuery = call.url.slice(BUILD_API_ORIGIN.length);
  const targetUrl = `${UPSTREAM_API_BASE}${pathAndQuery}`;

  const upstreamRes = await fetch(targetUrl, {
    method: call.method || 'GET',
    headers: call.headers,
    body:
      call.data !== undefined && call.method !== 'GET' && call.method !== 'HEAD'
        ? call.data
        : undefined,
    redirect: 'manual',
  });

  const headersObj: Record<string, string> = {};
  upstreamRes.headers.forEach((val, key) => {
    headersObj[key] = val;
  });

  const textBody = await upstreamRes.text();
  return {
    status: upstreamRes.status,
    headers: headersObj,
    data: textBody,
  };
}

export async function installFakeCapacitorBridge(
  page: Page,
  options: FakeBridgeOptions = {},
): Promise<FakeBridgeController> {
  const httpCalls: RecordedHttpCall[] = [];
  const shareCalls: RecordedShareCall[] = [];
  let exitCount = 0;
  let interceptor = options.onHttpRequest;

  await page.exposeFunction(
    '__e2eCapHttpRequest',
    async (rawOpts: RecordedHttpCall): Promise<FakeHttpResponse> => {
      const normalized: RecordedHttpCall = {
        url: String(rawOpts.url ?? ''),
        method: String(rawOpts.method ?? 'GET').toUpperCase(),
        headers: { ...(rawOpts.headers ?? {}) },
        ...(rawOpts.data !== undefined ? { data: String(rawOpts.data) } : {}),
        ...(rawOpts.connectTimeout !== undefined
          ? { connectTimeout: rawOpts.connectTimeout }
          : {}),
        ...(rawOpts.readTimeout !== undefined ? { readTimeout: rawOpts.readTimeout } : {}),
        ...(rawOpts.disableRedirects !== undefined
          ? { disableRedirects: rawOpts.disableRedirects }
          : {}),
        ...(rawOpts.responseType !== undefined
          ? { responseType: rawOpts.responseType }
          : {}),
      };

      httpCalls.push(normalized);

      if (interceptor) {
        return await interceptor(normalized, forwardCallToRealUpstream);
      }
      return await forwardCallToRealUpstream(normalized);
    },
  );

  await page.exposeFunction('__e2eCapRecordShare', (payload: RecordedShareCall) => {
    shareCalls.push({ ...payload });
  });

  await page.exposeFunction('__e2eCapRecordExitApp', () => {
    exitCount += 1;
  });

  await page.addInitScript(
    (initCfg: { platform?: 'android' | 'ios'; launchUrl?: string; launchUrlDelayMs?: number }) => {
      const listeners: Record<string, Array<(payload: unknown) => void>> = {
        backButton: [],
        appUrlOpen: [],
        keyboardWillShow: [],
        keyboardWillHide: [],
      };

      const w = window as unknown as Record<string, unknown>;

      w.__e2eTriggerCapEvent = (eventName: string, payload: unknown) => {
        const list = listeners[eventName] ?? [];
        for (const fn of [...list]) {
          fn(payload);
        }
      };

      w.Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => initCfg.platform ?? 'android',
        Plugins: {
          ...(initCfg.platform === 'ios'
            ? { IcebergHttp: { request: (opts: unknown) =>
                (w.__e2eCapHttpRequest as (o: unknown) => Promise<unknown>)(opts) } }
            : { CapacitorHttp: { request: (opts: unknown) =>
                (w.__e2eCapHttpRequest as (o: unknown) => Promise<unknown>)(opts) } }),
          App: {
            getLaunchUrl: () =>
              new Promise<{ url?: string } | undefined>((resolve) => {
                const finish = () => {
                  if (initCfg.launchUrl) {
                    resolve({ url: initCfg.launchUrl });
                  } else {
                    resolve(undefined);
                  }
                };
                if (initCfg.launchUrlDelayMs && initCfg.launchUrlDelayMs > 0) {
                  setTimeout(finish, initCfg.launchUrlDelayMs);
                } else {
                  finish();
                }
              }),
            addListener: (eventName: string, cb: (payload: unknown) => void) => {
              if (!listeners[eventName]) {
                listeners[eventName] = [];
              }
              listeners[eventName]!.push(cb);
              return Promise.resolve({
                remove: () => {
                  const arr = listeners[eventName];
                  if (arr) {
                    const idx = arr.indexOf(cb);
                    if (idx !== -1) arr.splice(idx, 1);
                  }
                },
              });
            },
            exitApp: () => {
              void (w.__e2eCapRecordExitApp as () => Promise<void>)();
            },
          },
          Share: {
            share: async (payload: unknown) => {
              await (w.__e2eCapRecordShare as (p: unknown) => Promise<void>)(payload);
              return { activityType: 'android.intent.action.SEND' };
            },
          },
          Keyboard: {
            addListener: (eventName: string, cb: (payload: unknown) => void) => {
              if (!listeners[eventName]) {
                listeners[eventName] = [];
              }
              listeners[eventName]!.push(cb);
              return Promise.resolve({ remove: () => {} });
            },
          },
        },
      };
    },
    {
      platform: options.platform,
      launchUrl: options.launchUrl,
      launchUrlDelayMs: options.launchUrlDelayMs,
    },
  );

  return {
    httpCalls,
    shareCalls,
    exitAppCount: () => exitCount,
    setHttpInterceptor(fn) {
      interceptor = fn;
    },
    async emitBackButton(canGoBack: boolean) {
      await page.evaluate((cgb) => {
        const w = window as unknown as {
          __e2eTriggerCapEvent?: (name: string, payload: unknown) => void;
        };
        w.__e2eTriggerCapEvent?.('backButton', { canGoBack: cgb });
      }, canGoBack);
    },
    async emitAppUrlOpen(url: string) {
      await page.evaluate((u) => {
        const w = window as unknown as {
          __e2eTriggerCapEvent?: (name: string, payload: unknown) => void;
        };
        w.__e2eTriggerCapEvent?.('appUrlOpen', { url: u });
      }, url);
    },
  };
}
