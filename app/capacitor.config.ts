import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Capacitor 6 mobile shell configuration.
 *
 * Security invariants:
 *  - `server.androidScheme: 'https'` + `cleartext: false`: WebView runs on `https://localhost`,
 *    preserving Secure Context, strict CSP (`connect-src 'self'`), and zero cleartext HTTP.
 *  - `plugins.CapacitorHttp.enabled: false`: disables Capacitor's blanket auto-patching of ALL
 *    `fetch`/`XMLHttpRequest` calls so cross-origin URLs remain blocked by WebView CSP, while our
 *    explicit `nativeFetch` adapter selectively invokes `CapacitorHttp.request` ONLY for
 *    validated `/api/*` endpoints targeting the build-time `API_ORIGIN`.
 *  - `plugins.CapacitorCookies.enabled: false`: disables automatic cookie syncing (`credentials: 'omit'`).
 *  - `loggingBehavior: 'none'`: prevents native bridge call payloads (`Authorization`, query strings,
 *    or bodies) from ever being written to Android Logcat (§5.2 #8).
 */
const config: CapacitorConfig = {
  appId: 'app.icebergprobe.mobile',
  appName: 'Iceberg Probe',
  webDir: 'www',
  loggingBehavior: 'none',
  server: {
    androidScheme: 'https',
    iosScheme: 'capacitor',
    cleartext: false,
  },
  android: {
    allowMixedContent: false,
    loggingBehavior: 'none',
    webContentsDebuggingEnabled: false,
  },
  plugins: {
    CapacitorHttp: {
      enabled: false,
    },
    CapacitorCookies: {
      enabled: false,
    },
    Keyboard: {
      resize: 'body',
      resizeOnFullScreen: true,
    },
  },
};

export default config;
