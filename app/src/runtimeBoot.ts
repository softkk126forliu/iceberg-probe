/**
 * Capacitor App Shell Boot Orchestrator (§5.3, §6.2, §6.3, §6.4, §7.2, §7.3).
 *
 * Strict execution sequence (§5.3):
 *  1. SYNCHRONOUS (before any `await`): replace `globalThis.fetch` with `nativeFetch`,
 *     register system `backButton` + warm `appUrlOpen` + keyboard inset + share bridge.
 *  2. ASYNC (with hard 1500ms timeout): resolve cold-start `App.getLaunchUrl()` and apply
 *     `history.replaceState` (blocking `/observer` -> `/`).
 *  3. FINALLY: `await import(entryModulePath)` so Vite's SPA entry mounts ONLY after
 *     `globalThis.fetch` and `window.location` are ready.
 */

import {
  COLD_LAUNCH_URL_TIMEOUT_MS,
  resolveDeepLink,
  resolveWarmDeepLink,
} from './deepLink.js';
import { validateApiOrigin } from './httpAdapter.js';
import { createNativeFetch, type CapacitorHttpPluginLike } from './nativeFetch.js';
import { installAppShareEnhancer, type CapacitorSharePluginLike } from './shareBridge.js';

export interface PluginListenerHandleLike {
  remove(): Promise<void> | void;
}

export interface CapacitorAppPluginLike {
  getLaunchUrl(): Promise<{ url?: string } | undefined>;
  addListener(
    eventName: 'backButton',
    listenerFunc: (event: { canGoBack: boolean }) => void,
  ): Promise<PluginListenerHandleLike> | PluginListenerHandleLike;
  addListener(
    eventName: 'appUrlOpen',
    listenerFunc: (event: { url: string }) => void,
  ): Promise<PluginListenerHandleLike> | PluginListenerHandleLike;
  exitApp(): Promise<void> | void;
}

export interface CapacitorKeyboardPluginLike {
  addListener?(
    eventName: 'keyboardWillShow' | 'keyboardDidShow',
    listenerFunc: (info: { keyboardHeight: number }) => void,
  ): Promise<PluginListenerHandleLike> | PluginListenerHandleLike;
  addListener?(
    eventName: 'keyboardWillHide' | 'keyboardDidHide',
    listenerFunc: () => void,
  ): Promise<PluginListenerHandleLike> | PluginListenerHandleLike;
}

export interface CapacitorGlobalLike {
  getPlatform?: () => string;
  Plugins?: {
    CapacitorHttp?: CapacitorHttpPluginLike;
    IcebergHttp?: CapacitorHttpPluginLike;
    App?: CapacitorAppPluginLike;
    Share?: CapacitorSharePluginLike;
    Keyboard?: CapacitorKeyboardPluginLike;
  };
}

declare global {
  interface Window {
    Capacitor?: CapacitorGlobalLike;
  }
  // eslint-disable-next-line no-var
  var Capacitor: CapacitorGlobalLike | undefined;
}

export interface BootAppShellConfig {
  apiOrigin: string;
  entryModulePath: string;
  launchUrlTimeoutMs?: number;
}

function getCapacitorPlugins(): NonNullable<CapacitorGlobalLike['Plugins']> {
  return globalThis.Capacitor?.Plugins ?? {};
}

function scrubObserverFromCurrentLocation(): void {
  if (typeof window === 'undefined') return;
  const pathname = window.location.pathname;
  if (
    pathname === '/observer' ||
    pathname === '/observer/' ||
    pathname.startsWith('/observer/')
  ) {
    window.history.replaceState(null, '', '/');
  }
}

function installBackButtonAndHistoryTracker(): { resetSpaDepth: () => void } {
  let spaDepth = 0;

  if (typeof window !== 'undefined' && window.history) {
    const origPushState = window.history.pushState.bind(window.history);
    window.history.pushState = function patchedPushState(
      data: unknown,
      unused: string,
      url?: string | URL | null,
    ): void {
      spaDepth += 1;
      origPushState(data, unused, url);
    };

    window.addEventListener('popstate', () => {
      if (spaDepth > 0) {
        spaDepth -= 1;
      }
      scrubObserverFromCurrentLocation();
    });
  }

  const appPlugin = getCapacitorPlugins().App;
  if (appPlugin && typeof appPlugin.addListener === 'function') {
    void Promise.resolve(
      appPlugin.addListener('backButton', ({ canGoBack }) => {
        if (typeof window === 'undefined') return;

        // §6.4: Subviews pushed via `pushState` (or WebView history) navigate back instead of exiting
        if (canGoBack || spaDepth > 0) {
          window.history.back();
          return;
        }

        // If cold-started directly into `/initiator/briefs/:id` or `/initiator/probes/:id`
        // (`spaDepth === 0`, `canGoBack === false`), step back to `/initiator` board first!
        const pathname = window.location.pathname;
        if (pathname.startsWith('/initiator/') && pathname.length > '/initiator/'.length) {
          window.history.replaceState(null, '', '/initiator');
          window.dispatchEvent(new PopStateEvent('popstate'));
          return;
        }

        void appPlugin.exitApp();
      }),
    ).catch(() => {});
  }

  return {
    resetSpaDepth: () => {
      spaDepth = 0;
    },
  };
}

function installWarmDeepLinkListener(resetSpaDepth: () => void): void {
  const appPlugin = getCapacitorPlugins().App;
  if (!appPlugin || typeof appPlugin.addListener !== 'function') {
    return;
  }

  void Promise.resolve(
    appPlugin.addListener('appUrlOpen', ({ url }) => {
      if (typeof window === 'undefined' || typeof url !== 'string') return;
      const decision = resolveWarmDeepLink(url);
      if (decision.action === 'navigate_popstate') {
        resetSpaDepth();
        window.history.replaceState(null, '', decision.targetPath);
        window.dispatchEvent(new PopStateEvent('popstate'));
      } else if (decision.action === 'blocked_observer') {
        scrubObserverFromCurrentLocation();
      }
    }),
  ).catch(() => {});
}

function installKeyboardViewportHandling(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const setKeyboardInset = (px: number) => {
    const clamped = Math.max(0, Math.round(px));
    document.documentElement.style.setProperty('--app-keyboard-inset', `${clamped}px`);
  };

  const scrollFocusedFieldIntoView = () => {
    const active = document.activeElement;
    if (
      active instanceof HTMLTextAreaElement ||
      active instanceof HTMLInputElement ||
      active instanceof HTMLSelectElement
    ) {
      active.scrollIntoView({ block: 'nearest', behavior: 'instant' as ScrollBehavior });
    }
  };

  if (window.visualViewport) {
    const onViewportResize = () => {
      const vv = window.visualViewport;
      if (!vv) return;
      const occluded = window.innerHeight - vv.height - vv.offsetTop;
      setKeyboardInset(occluded > 40 ? occluded : 0);
      if (occluded > 40) {
        scrollFocusedFieldIntoView();
      }
    };
    window.visualViewport.addEventListener('resize', onViewportResize);
  }

  const kbPlugin = getCapacitorPlugins().Keyboard;
  if (kbPlugin && typeof kbPlugin.addListener === 'function') {
    void Promise.resolve(
      kbPlugin.addListener('keyboardWillShow', (info) => {
        setKeyboardInset(info?.keyboardHeight ?? 0);
        scrollFocusedFieldIntoView();
      }),
    ).catch(() => {});
    void Promise.resolve(
      kbPlugin.addListener('keyboardWillHide', () => {
        setKeyboardInset(0);
      }),
    ).catch(() => {});
  }
}

async function resolveColdLaunchDeepLink(
  timeoutMs: number,
  resetSpaDepth: () => void,
): Promise<void> {
  if (typeof window === 'undefined') return;

  // Always block direct `/observer` entry on cold start (§0 #5, §6.2 #3)
  scrubObserverFromCurrentLocation();

  const appPlugin = getCapacitorPlugins().App;
  if (!appPlugin || typeof appPlugin.getLaunchUrl !== 'function') {
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const launchResult = await Promise.race([
      appPlugin.getLaunchUrl(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);

    if (!launchResult || typeof launchResult.url !== 'string' || !launchResult.url) {
      return;
    }

    const decision = resolveDeepLink(launchResult.url);
    if (decision.action === 'apply') {
      resetSpaDepth();
      window.history.replaceState(null, '', decision.targetPath);
    } else if (decision.action === 'reject_to_root') {
      resetSpaDepth();
      window.history.replaceState(null, '', '/');
    }
  } catch {
    // Timeout or bridge failure falls back to no deep link without logging sensitive URLs (§6.2 #1)
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function bootAppShell(config: BootAppShellConfig): Promise<void> {
  // 1. SYNCHRONOUS: validate build-time API_ORIGIN & install nativeFetch BEFORE any await (§5.3 #1)
  const validatedOrigin = validateApiOrigin(config.apiOrigin);
  const originalFetch = globalThis.fetch.bind(globalThis);

  globalThis.fetch = createNativeFetch({
    apiOrigin: validatedOrigin,
    originalFetch,
    getHttpPlugin: () => globalThis.Capacitor?.getPlatform?.() === 'ios'
      ? getCapacitorPlugins().IcebergHttp
      : getCapacitorPlugins().CapacitorHttp,
  });

  const { resetSpaDepth } = installBackButtonAndHistoryTracker();
  installWarmDeepLinkListener(resetSpaDepth);
  installKeyboardViewportHandling();

  if (typeof document !== 'undefined') {
    installAppShareEnhancer(document, () => getCapacitorPlugins().Share);
  }

  // 2. ASYNC: resolve cold-start deep link with hard timeout BEFORE importing SPA entry (§5.3 #2, §6.2)
  const timeoutMs = config.launchUrlTimeoutMs ?? COLD_LAUNCH_URL_TIMEOUT_MS;
  await resolveColdLaunchDeepLink(timeoutMs, resetSpaDepth);

  // 3. FINALLY: dynamically import Vite entry bundle (§5.3 #3)
  await import(config.entryModulePath);
}
