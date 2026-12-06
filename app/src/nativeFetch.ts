/**
 * Native HTTP `fetch` Adapter over `CapacitorHttp.request` (§5.2).
 *
 * Security & behavioral invariants:
 *  1. Pre-aborted `init.signal` -> immediately rejects with `DOMException('...', 'AbortError')`.
 *  2. Non-API URLs (`rewriteApiUrl` -> `null`) -> delegated verbatim to `originalFetch` (WebView).
 *  3. API URLs -> dispatched through `CapacitorHttp.request` and wrapped into a real `Response`
 *     (`204` / `205` / `304` constructed with `null` body; status outside `200..599` throws `TypeError`;
 *     multi-value response headers joined with `, `).
 *  4. Never sends `Cookie` or `Referer` (`credentials: 'omit'`, `referrerPolicy: 'no-referrer'`);
 *     enforces `no-store` cache headers and `disableRedirects: true`.
 *  5. Abort isolation: registers `abort` listener to immediately reject with `AbortError`, and
 *     STRICTLY DISCARDS any late-arriving native response after abort/timeout.
 *  6. Explicit timeout (default 30_000 ms, configurable) -> rejects with `TypeError`.
 *  7. Bridge errors -> rejects with `TypeError` unless `signal.aborted` is true (then `AbortError`).
 *  8. Zero `console.*` logging of headers, URL queries, or request/response bodies.
 */

import { API_ORIGIN, rewriteApiUrl, validateApiOrigin } from './httpAdapter.js';

export interface CapacitorHttpRequestOptions {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  data?: string;
  connectTimeout?: number;
  readTimeout?: number;
  disableRedirects?: boolean;
  responseType?: 'text' | 'json';
}

export interface CapacitorHttpResponseLike {
  status: number;
  headers?: Record<string, string | string[]>;
  data?: unknown;
  url?: string;
}

export interface CapacitorHttpPluginLike {
  request(options: CapacitorHttpRequestOptions): Promise<CapacitorHttpResponseLike>;
}

export interface NativeFetchOptions {
  apiOrigin?: string;
  originalFetch: typeof fetch;
  getHttpPlugin: () => CapacitorHttpPluginLike | undefined;
  timeoutMs?: number;
  currentAppOrigin?: string;
}

export const DEFAULT_NATIVE_HTTP_TIMEOUT_MS = 30_000;

const FORBIDDEN_REQUEST_HEADERS = new Set(['cookie', 'cookie2', 'referer', 'referrer']);
const FORBIDDEN_RESPONSE_HEADERS = new Set(['set-cookie', 'set-cookie2']);
const VALID_HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

function createAbortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

function extractRawUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return input.url;
  }
  return String(input);
}

function extractEffectiveSignal(
  input: RequestInfo | URL,
  init?: RequestInit,
): AbortSignal | undefined {
  if (init?.signal) {
    return init.signal;
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return input.signal;
  }
  return undefined;
}

function extractSanitizedRequestHeaders(
  input: RequestInfo | URL,
  init?: RequestInit,
): Record<string, string> {
  const sanitized: Record<string, string> = {};

  const assignHeader = (rawName: string, rawValue: string) => {
    const trimmedName = rawName.trim();
    if (!trimmedName || !VALID_HEADER_NAME_RE.test(trimmedName)) {
      return;
    }
    const lower = trimmedName.toLowerCase();
    if (FORBIDDEN_REQUEST_HEADERS.has(lower)) {
      return;
    }
    // Remove any previous casing of the same header to prevent duplicate keys
    for (const existingKey of Object.keys(sanitized)) {
      if (existingKey.toLowerCase() === lower && existingKey !== trimmedName) {
        delete sanitized[existingKey];
      }
    }
    sanitized[trimmedName] = String(rawValue);
  };

  const applyHeadersSource = (source?: HeadersInit) => {
    if (!source) return;
    if (typeof Headers !== 'undefined' && source instanceof Headers) {
      source.forEach((value, key) => {
        assignHeader(key, value);
      });
      return;
    }
    if (Array.isArray(source)) {
      for (const pair of source) {
        if (Array.isArray(pair) && pair.length >= 2) {
          assignHeader(String(pair[0]), String(pair[1]));
        }
      }
      return;
    }
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined) {
        assignHeader(key, String(value));
      }
    }
  };

  if (typeof Request !== 'undefined' && input instanceof Request) {
    applyHeadersSource(input.headers);
  }
  applyHeadersSource(init?.headers);

  // Enforce no-store cache control on native HTTP requests (§5.2 #4)
  const hasCacheControl = Object.keys(sanitized).some(
    (k) => k.toLowerCase() === 'cache-control',
  );
  if (!hasCacheControl || init?.cache === 'no-store') {
    for (const k of Object.keys(sanitized)) {
      if (k.toLowerCase() === 'cache-control' || k.toLowerCase() === 'pragma') {
        delete sanitized[k];
      }
    }
    sanitized['Cache-Control'] = 'no-store, no-cache, must-revalidate';
    sanitized.Pragma = 'no-cache';
  }

  return sanitized;
}

async function extractRequestBodyString(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<string | undefined> {
  const bodySource = init?.body;
  if (bodySource !== undefined && bodySource !== null) {
    if (typeof bodySource === 'string') {
      return bodySource;
    }
    if (typeof URLSearchParams !== 'undefined' && bodySource instanceof URLSearchParams) {
      return bodySource.toString();
    }
    if (bodySource instanceof ArrayBuffer) {
      return new TextDecoder().decode(new Uint8Array(bodySource));
    }
    if (ArrayBuffer.isView(bodySource)) {
      return new TextDecoder().decode(
        new Uint8Array(bodySource.buffer, bodySource.byteOffset, bodySource.byteLength),
      );
    }
    if (typeof Blob !== 'undefined' && bodySource instanceof Blob) {
      return await bodySource.text();
    }
    return String(bodySource);
  }

  if (
    init?.body === undefined &&
    typeof Request !== 'undefined' &&
    input instanceof Request &&
    input.body !== null
  ) {
    return await input.clone().text();
  }

  return undefined;
}

function buildResponseHeaders(
  rawHeaders?: Record<string, string | string[]>,
): Headers {
  const headers = new Headers();
  if (!rawHeaders || typeof rawHeaders !== 'object') {
    return headers;
  }

  for (const [rawKey, rawValue] of Object.entries(rawHeaders)) {
    const key = rawKey.trim();
    if (!key || !VALID_HEADER_NAME_RE.test(key)) {
      continue;
    }
    const lower = key.toLowerCase();
    // Skip Java HttpURLConnection null status-line artifact and Set-Cookie headers
    if (lower === 'null' || FORBIDDEN_RESPONSE_HEADERS.has(lower)) {
      continue;
    }

    let mergedValue: string;
    if (Array.isArray(rawValue)) {
      mergedValue = rawValue.map((item) => String(item)).join(', ');
    } else if (typeof rawValue === 'string') {
      mergedValue = rawValue;
    } else if (rawValue !== undefined && rawValue !== null) {
      mergedValue = String(rawValue);
    } else {
      continue;
    }

    try {
      headers.set(key, mergedValue);
    } catch {
      // Ignore malformed native header values that violate Fetch Headers grammar
    }
  }

  return headers;
}

function serializeNativeResponseBody(data: unknown): string {
  if (data === undefined || data === null) {
    return '';
  }
  if (typeof data === 'string') {
    return data;
  }
  try {
    return JSON.stringify(data);
  } catch {
    return '';
  }
}

export function createNativeFetch(options: NativeFetchOptions): typeof fetch {
  const validatedOrigin = validateApiOrigin(options.apiOrigin ?? API_ORIGIN);
  const originalFetch = options.originalFetch;
  const getHttpPlugin = options.getHttpPlugin;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_NATIVE_HTTP_TIMEOUT_MS;

  return async function nativeFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const signal = extractEffectiveSignal(input, init);

    // §5.2 #1: Pre-aborted signal MUST immediately reject with AbortError
    if (signal?.aborted) {
      throw createAbortError();
    }

    const rawUrl = extractRawUrl(input);

    let rewrittenUrl: string | null;
    try {
      rewrittenUrl = rewriteApiUrl(rawUrl, validatedOrigin, options.currentAppOrigin);
    } catch {
      if (signal?.aborted) {
        throw createAbortError();
      }
      throw new TypeError('Blocked unsafe request URL');
    }

    // §5.2 #2: Non-API URLs (local assets or cross-origin URLs) delegate verbatim to WebView fetch
    if (rewrittenUrl === null) {
      return originalFetch(input, init);
    }

    const httpPlugin = getHttpPlugin();
    if (!httpPlugin || typeof httpPlugin.request !== 'function') {
      throw new TypeError('Native HTTP bridge unavailable');
    }

    const method = (
      init?.method ??
      (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')
    ).toUpperCase();

    const headers = extractSanitizedRequestHeaders(input, init);
    const bodyData = await extractRequestBodyString(input, init);

    if (signal?.aborted) {
      throw createAbortError();
    }

    const requestPayload: CapacitorHttpRequestOptions = {
      url: rewrittenUrl,
      method,
      headers,
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
      disableRedirects: true,
      responseType: 'text',
    };
    if (bodyData !== undefined && method !== 'GET' && method !== 'HEAD') {
      requestPayload.data = bodyData;
    }

    return await new Promise<Response>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(createAbortError());
      };

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      if (signal) {
        if (signal.aborted) {
          settled = true;
          reject(createAbortError());
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new TypeError('Native HTTP request timed out'));
      }, timeoutMs);

      let nativePromise: Promise<CapacitorHttpResponseLike>;
      try {
        nativePromise = httpPlugin.request(requestPayload);
      } catch {
        if (settled) return;
        settled = true;
        cleanup();
        if (signal?.aborted) {
          reject(createAbortError());
        } else {
          reject(new TypeError('Native HTTP bridge threw synchronously'));
        }
        return;
      }

      nativePromise.then(
        (nativeRes) => {
          // §5.2 #5: Strictly discard any late native response after abort or timeout!
          if (settled) {
            return;
          }
          if (signal?.aborted) {
            settled = true;
            cleanup();
            reject(createAbortError());
            return;
          }

          settled = true;
          cleanup();

          const status = nativeRes?.status;
          if (
            typeof status !== 'number' ||
            !Number.isInteger(status) ||
            status < 200 ||
            status > 599
          ) {
            reject(new TypeError('Native HTTP returned out-of-range status code'));
            return;
          }

          const responseHeaders = buildResponseHeaders(nativeRes.headers);
          const isNullBodyStatus = status === 204 || status === 205 || status === 304;

          try {
            const response = new Response(
              isNullBodyStatus ? null : serializeNativeResponseBody(nativeRes.data),
              {
                status,
                headers: responseHeaders,
              },
            );
            resolve(response);
          } catch {
            reject(new TypeError('Failed to construct Fetch Response'));
          }
        },
        () => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          // §5.2 #7: If signal was aborted concurrently, AbortError takes priority over bridge error
          if (signal?.aborted) {
            reject(createAbortError());
          } else {
            reject(new TypeError('Native HTTP bridge request failed'));
          }
        },
      );
    });
  };
}
