import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createNativeFetch,
  type CapacitorHttpRequestOptions,
  type CapacitorHttpResponseLike,
} from '../src/nativeFetch.js';

const TEST_ORIGIN = 'https://api.iceberg-probe.example';

test('§5.2 #1: pre-aborted AbortSignal rejects immediately with AbortError without touching bridges', async () => {
  let nativeCalled = 0;
  let webFetchCalled = 0;

  const fetchFn = createNativeFetch({
    apiOrigin: TEST_ORIGIN,
    originalFetch: async () => {
      webFetchCalled += 1;
      return new Response('ok');
    },
    getHttpPlugin: () => ({
      async request() {
        nativeCalled += 1;
        return { status: 200, data: '{}' };
      },
    }),
  });

  const ctrl = new AbortController();
  ctrl.abort();

  await assert.rejects(
    () => fetchFn('/api/usage', { signal: ctrl.signal }),
    (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
  );
  assert.equal(nativeCalled, 0);
  assert.equal(webFetchCalled, 0);
});

test('§5.2 #2: non-API local asset and cross-origin URLs delegate verbatim to originalFetch', async () => {
  const delegatedUrls: string[] = [];
  let nativeCalled = 0;

  const fetchFn = createNativeFetch({
    apiOrigin: TEST_ORIGIN,
    currentAppOrigin: 'https://localhost',
    originalFetch: async (input) => {
      delegatedUrls.push(String(input));
      return new Response('asset-content', { status: 200 });
    },
    getHttpPlugin: () => ({
      async request() {
        nativeCalled += 1;
        return { status: 200, data: '{}' };
      },
    }),
  });

  const resAsset = await fetchFn('/assets/index-123.js');
  assert.equal(await resAsset.text(), 'asset-content');

  const resCross = await fetchFn('https://evil.example/api/usage', {
    headers: { Authorization: 'Bearer icb_secret' },
  });
  assert.equal(resCross.status, 200);
  assert.equal(nativeCalled, 0);
  assert.deepEqual(delegatedUrls, ['/assets/index-123.js', 'https://evil.example/api/usage']);
});

test('§5.2 #3 & #4: forwards /api/* to CapacitorHttp, strips Cookie/Referer, enforces no-store, and returns real Response', async () => {
  const capturedCalls: CapacitorHttpRequestOptions[] = [];

  const fetchFn = createNativeFetch({
    apiOrigin: TEST_ORIGIN,
    currentAppOrigin: 'https://localhost',
    originalFetch: async () => {
      throw new Error('Should not call originalFetch for /api/*');
    },
    getHttpPlugin: () => ({
      async request(opts) {
        capturedCalls.push(opts);
        return {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Multi': ['alpha', 'beta'],
            ':status': '200',
            null: 'HTTP/1.1 200 OK',
            'Set-Cookie': 'sid=should_be_dropped',
          },
          data: JSON.stringify({ ok: true, count: 3 }),
        };
      },
    }),
  });

  const res = await fetchFn('/api/probes', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer icb_live_test_key',
      'Content-Type': 'application/json',
      Cookie: 'leak=1',
      Referer: 'https://localhost/s/secret',
    },
    body: JSON.stringify({ topic: '会前对齐' }),
    cache: 'no-store',
  });

  assert.equal(capturedCalls.length, 1);
  const call = capturedCalls[0]!;
  assert.equal(call.url, 'https://api.iceberg-probe.example/api/probes');
  assert.equal(call.method, 'POST');
  assert.equal(call.data, '{"topic":"会前对齐"}');
  assert.equal(call.disableRedirects, true);
  assert.equal(call.headers?.Authorization, 'Bearer icb_live_test_key');
  assert.equal(call.headers?.Cookie, undefined);
  assert.equal(call.headers?.cookie, undefined);
  assert.equal(call.headers?.Referer, undefined);
  assert.equal(call.headers?.referer, undefined);
  assert.equal(call.headers?.['Cache-Control'], 'no-store, no-cache, must-revalidate');

  assert.ok(res instanceof Response);
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-multi'), 'alpha, beta');
  assert.equal(res.headers.get('set-cookie'), null);
  assert.deepEqual(await res.json(), { ok: true, count: 3 });
});

test('§5.2 #3: handles 204/205 null-body responses, object data, 404/500 errors, and rejects out-of-range status codes', async () => {
  let nextResponse: CapacitorHttpResponseLike = { status: 204, data: '' };

  const fetchFn = createNativeFetch({
    apiOrigin: TEST_ORIGIN,
    originalFetch: async () => new Response(),
    getHttpPlugin: () => ({
      async request() {
        return nextResponse;
      },
    }),
  });

  const res204 = await fetchFn('/api/sessions/s1');
  assert.equal(res204.status, 204);
  assert.equal(await res204.text(), '');

  nextResponse = { status: 205, data: 'ignored' };
  const res205 = await fetchFn('/api/sessions/s1');
  assert.equal(res205.status, 205);

  nextResponse = { status: 404, data: { error: 'not_found' } };
  const res404 = await fetchFn('/api/probes/p_missing/brief');
  assert.equal(res404.ok, false);
  assert.equal(res404.status, 404);
  assert.deepEqual(await res404.json(), { error: 'not_found' });

  nextResponse = { status: 500, data: { error: 'internal_error' } };
  const res500 = await fetchFn('/api/usage');
  assert.equal(res500.ok, false);
  assert.equal(res500.status, 500);

  nextResponse = { status: 0, data: '' };
  await assert.rejects(() => fetchFn('/api/usage'), TypeError);

  nextResponse = { status: 600, data: '' };
  await assert.rejects(() => fetchFn('/api/usage'), TypeError);
});

test('§5.2 #5, #6, #7: mid-flight abort rejects immediately and discards late native response; timeout rejects with TypeError', async () => {
  let resolveNative: ((value: CapacitorHttpResponseLike) => void) | undefined;

  const fetchFn = createNativeFetch({
    apiOrigin: TEST_ORIGIN,
    timeoutMs: 60,
    originalFetch: async () => new Response(),
    getHttpPlugin: () => ({
      request() {
        return new Promise<CapacitorHttpResponseLike>((resolve) => {
          resolveNative = resolve;
        });
      },
    }),
  });

  const ctrl = new AbortController();
  let resolvedAfterAbort = false;
  const inFlight = fetchFn('/api/probes/p_slow', { signal: ctrl.signal }).then(() => {
    resolvedAfterAbort = true;
  });

  setTimeout(() => ctrl.abort(), 10);

  await assert.rejects(
    () => inFlight,
    (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
  );

  // Late response arrives AFTER abort — must be completely ignored
  resolveNative?.({ status: 200, data: { stale: true } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resolvedAfterAbort, false);

  // Timeout check (no abort, native hangs past 60ms)
  await assert.rejects(() => fetchFn('/api/probes/p_timeout'), TypeError);
});

test('§5.2 #4 (PR #11 Rework #5): unconditionally overrides caller Cache-Control/Pragma headers and init.cache modes with strict no-store', async () => {
  const capturedCalls: CapacitorHttpRequestOptions[] = [];

  const fetchFn = createNativeFetch({
    apiOrigin: TEST_ORIGIN,
    currentAppOrigin: 'https://localhost',
    originalFetch: async () => new Response(),
    getHttpPlugin: () => ({
      async request(opts) {
        capturedCalls.push(opts);
        return { status: 200, data: '{"ok":true}' };
      },
    }),
  });

  const cacheModes: Array<RequestCache | undefined> = [
    undefined,
    'default',
    'reload',
    'force-cache',
    'only-if-cached',
    'no-cache',
    'no-store',
  ];

  for (const mode of cacheModes) {
    await fetchFn('/api/usage', {
      method: 'GET',
      headers: {
        'Cache-Control': 'public, max-age=60',
        Pragma: 'cache',
        Authorization: 'Bearer icb_test_cache_override',
      },
      ...(mode !== undefined ? { cache: mode } : {}),
    });
  }

  // Also verify lowercase `cache-control` / `pragma` carried inside a `Request` object are stripped
  const reqObj = new Request('https://localhost/api/probes', {
    headers: {
      'cache-control': 'max-age=3600',
      pragma: 'public',
    },
  });
  await fetchFn(reqObj);

  assert.equal(capturedCalls.length, cacheModes.length + 1);
  for (const call of capturedCalls) {
    const headers = call.headers ?? {};
    const keys = Object.keys(headers);
    assert.deepEqual(
      keys.filter((k) => k.toLowerCase() === 'cache-control'),
      ['Cache-Control'],
    );
    assert.deepEqual(
      keys.filter((k) => k.toLowerCase() === 'pragma'),
      ['Pragma'],
    );
    assert.equal(headers['Cache-Control'], 'no-store, no-cache, must-revalidate');
    assert.equal(headers.Pragma, 'no-cache');
    assert.ok(!JSON.stringify(headers).includes('max-age'));
  }
});

test('§5.2 iOS/WKWebView: nativeFetch under capacitor://localhost routes /api/* via CapacitorHttp and delegates cross-origin/assets to originalFetch', async () => {
  const capturedCalls: CapacitorHttpRequestOptions[] = [];
  const delegatedUrls: string[] = [];

  const fetchFn = createNativeFetch({
    apiOrigin: TEST_ORIGIN,
    currentAppOrigin: 'capacitor://localhost',
    originalFetch: async (input) => {
      delegatedUrls.push(String(input));
      return new Response('local-or-blocked', { status: 200 });
    },
    getHttpPlugin: () => ({
      async request(opts) {
        capturedCalls.push(opts);
        return {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
          data: JSON.stringify({ via: 'capacitor-ios' }),
        };
      },
    }),
  });

  const relRes = await fetchFn('/api/usage', {
    headers: { Authorization: 'Bearer icb_ios_test' },
  });
  assert.equal(relRes.status, 200);
  assert.deepEqual(await relRes.json(), { via: 'capacitor-ios' });

  const absRes = await fetchFn('capacitor://localhost/api/probes?limit=5');
  assert.equal(absRes.status, 200);

  await fetchFn('/assets/main.js');
  await fetchFn('capacitor://evil.example/api/usage', {
    headers: { Authorization: 'Bearer icb_must_not_forward' },
  });
  await fetchFn('https://localhost/api/usage', {
    headers: { Authorization: 'Bearer icb_must_not_forward' },
  });

  assert.deepEqual(
    capturedCalls.map((c) => c.url),
    [
      `${TEST_ORIGIN}/api/usage`,
      `${TEST_ORIGIN}/api/probes?limit=5`,
    ],
  );
  assert.equal(capturedCalls[0]?.headers?.Authorization, 'Bearer icb_ios_test');
  assert.deepEqual(delegatedUrls, [
    '/assets/main.js',
    'capacitor://evil.example/api/usage',
    'https://localhost/api/usage',
  ]);
});

