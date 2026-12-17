import assert from 'node:assert/strict';
import test from 'node:test';
import {
  API_ORIGIN,
  rewriteApiUrl,
  validateApiOrigin,
} from '../src/httpAdapter.js';

const PROD_ORIGIN = 'https://api.iceberg-probe.example';

test('§5.1 #6: API_ORIGIN is a validated https:// build-time constant', () => {
  assert.equal(typeof API_ORIGIN, 'string');
  assert.ok(API_ORIGIN.startsWith('https://'));
  assert.equal(validateApiOrigin(API_ORIGIN), API_ORIGIN);
});

test('§5.1 #1: rewrites relative /api/* URLs (preserving path and query string)', () => {
  assert.equal(
    rewriteApiUrl('/api/usage', PROD_ORIGIN),
    'https://api.iceberg-probe.example/api/usage',
  );
  assert.equal(
    rewriteApiUrl('/api/dashboard/search?q=priority&limit=20', PROD_ORIGIN),
    'https://api.iceberg-probe.example/api/dashboard/search?q=priority&limit=20',
  );
  assert.equal(
    rewriteApiUrl('/api/short-links/tok_123/redeem', 'https://api.example.com:8443'),
    'https://api.example.com:8443/api/short-links/tok_123/redeem',
  );
});

test('§5.1 #1: rewrites same-origin absolute URLs whose pathname starts with /api/', () => {
  assert.equal(
    rewriteApiUrl(
      'https://localhost/api/probes/probe_01/brief',
      PROD_ORIGIN,
      'https://localhost',
    ),
    'https://api.iceberg-probe.example/api/probes/probe_01/brief',
  );
  assert.equal(
    rewriteApiUrl(
      'http://127.0.0.1:4187/api/sessions/s1?foo=bar',
      PROD_ORIGIN,
      'http://127.0.0.1:4187',
    ),
    'https://api.iceberg-probe.example/api/sessions/s1?foo=bar',
  );
});

test('§5.1 #2: returns null for non-/api/ local assets and SPA routes', () => {
  assert.equal(rewriteApiUrl('', PROD_ORIGIN), null);
  assert.equal(rewriteApiUrl('/', PROD_ORIGIN), null);
  assert.equal(rewriteApiUrl('/initiator', PROD_ORIGIN), null);
  assert.equal(rewriteApiUrl('/assets/index-BhPXRIbF.js', PROD_ORIGIN), null);
  assert.equal(rewriteApiUrl('/__app/boot.js', PROD_ORIGIN), null);
  assert.equal(rewriteApiUrl('/api', PROD_ORIGIN), null);
  assert.equal(rewriteApiUrl('/apifake/test', PROD_ORIGIN), null);
  assert.equal(rewriteApiUrl('api/probes', PROD_ORIGIN), null);
  assert.equal(
    rewriteApiUrl('https://localhost/assets/main.css', PROD_ORIGIN, 'https://localhost'),
    null,
  );
});

test('§5.1 #3: returns null for all cross-origin absolute and protocol-relative URLs', () => {
  assert.equal(
    rewriteApiUrl('https://evil.example.com/api/usage', PROD_ORIGIN, 'https://localhost'),
    null,
  );
  assert.equal(
    rewriteApiUrl('http://evil.example.com/api/probes', PROD_ORIGIN, 'https://localhost'),
    null,
  );
  assert.equal(
    rewriteApiUrl('//evil.example.com/api/probes', PROD_ORIGIN, 'https://localhost'),
    null,
  );
});

test('§5.1 #4: throws on .., %2e, %2f, %5c, backslashes, and null bytes', () => {
  const maliciousInputs = [
    '/api/probes/../admin',
    '/api/..',
    '/api/%2e%2e/secret',
    '/api/%2E/secret',
    '/api/probes%2fbypass',
    '/api/probes%2Fbypass',
    '/api/probes%5cbypass',
    '/api/probes%5Cbypass',
    '/api/probes\\bypass',
    '/api/probes\0',
    '/api/probes%00',
    '/api/./probes',
    'https://localhost/api/./probes',
  ];

  for (const bad of maliciousInputs) {
    assert.throws(
      () => rewriteApiUrl(bad, PROD_ORIGIN, 'https://localhost'),
      /Blocked unsafe URL/,
      `Expected rewriteApiUrl to throw for: ${JSON.stringify(bad)}`,
    );
  }
});

test('§5.1 #5: validateApiOrigin & rewriteApiUrl strictly reject http://, paths, query, hash, and trailing slash', () => {
  const invalidOrigins = [
    '',
    'http://api.iceberg-probe.example',
    'http://localhost:3000',
    'https://api.iceberg-probe.example/',
    'https://api.iceberg-probe.example/api',
    'https://api.iceberg-probe.example/v1',
    'https://api.iceberg-probe.example?key=1',
    'https://api.iceberg-probe.example#hash',
    'https://user:pass@api.iceberg-probe.example',
    ' https://api.iceberg-probe.example ',
    'capacitor://localhost',
  ];

  for (const badOrigin of invalidOrigins) {
    assert.throws(
      () => validateApiOrigin(badOrigin),
      /Invalid apiOrigin/,
      `Expected validateApiOrigin to reject: ${JSON.stringify(badOrigin)}`,
    );
    assert.throws(
      () => rewriteApiUrl('/api/usage', badOrigin),
      /Invalid apiOrigin/,
      `Expected rewriteApiUrl to reject bad origin: ${JSON.stringify(badOrigin)}`,
    );
  }
});

test('§5.1 iOS/WKWebView custom app schemes (capacitor://localhost): rewrites same-origin /api/* and blocks cross-origin/malformed URLs', () => {
  // Relative `/api/*` under `capacitor://localhost` (WHATWG `new URL(...).origin` is `'null'`)
  assert.equal(
    rewriteApiUrl('/api/usage', PROD_ORIGIN, 'capacitor://localhost'),
    'https://api.iceberg-probe.example/api/usage',
  );
  assert.equal(
    rewriteApiUrl('/api/probes/p1/brief?v=2', PROD_ORIGIN, 'capacitor://localhost'),
    'https://api.iceberg-probe.example/api/probes/p1/brief?v=2',
  );
  assert.equal(
    rewriteApiUrl('/api/usage', PROD_ORIGIN, 'icebergprobe://localhost'),
    'https://api.iceberg-probe.example/api/usage',
  );

  // Same-origin absolute URLs under `capacitor://localhost`
  assert.equal(
    rewriteApiUrl(
      'capacitor://localhost/api/short-links/tok_1/redeem?x=1',
      PROD_ORIGIN,
      'capacitor://localhost',
    ),
    'https://api.iceberg-probe.example/api/short-links/tok_1/redeem?x=1',
  );
  assert.equal(
    rewriteApiUrl(
      'capacitor://LOCALHOST/api/usage',
      PROD_ORIGIN,
      'capacitor://localhost',
    ),
    'https://api.iceberg-probe.example/api/usage',
  );

  // Non-API local assets under `capacitor://localhost` stay local (`null`)
  assert.equal(
    rewriteApiUrl('/assets/index.js', PROD_ORIGIN, 'capacitor://localhost'),
    null,
  );
  assert.equal(
    rewriteApiUrl('capacitor://localhost/assets/index.js', PROD_ORIGIN, 'capacitor://localhost'),
    null,
  );

  // Cross-origin, cross-scheme, port mismatch, empty-host, credentials, and opaque schemes MUST return `null`
  const blockedUrls = [
    'capacitor://evil.example/api/usage',
    'capacitor://localhost:8080/api/usage',
    'https://localhost/api/usage',
    'http://localhost/api/usage',
    'capacitor:///api/usage',
    'capacitor:/api/usage',
    'capacitor://user:pass@localhost/api/usage',
    'data:text/plain,/api/usage',
    'javascript:alert(1)',
    'blob:https://localhost/api/usage',
  ];
  for (const url of blockedUrls) {
    assert.equal(
      rewriteApiUrl(url, PROD_ORIGIN, 'capacitor://localhost'),
      null,
      `Expected null under capacitor://localhost for: ${url}`,
    );
  }

  // `capacitor://localhost` is cross-origin when app runs on `https://localhost`
  assert.equal(
    rewriteApiUrl('capacitor://localhost/api/usage', PROD_ORIGIN, 'https://localhost'),
    null,
  );

  // Fail-closed when `currentAppOrigin` itself is opaque/forbidden/malformed
  for (const badAppOrigin of ['file://', 'file:///app', 'null', 'javascript:void(0)', 'data:text/html,x']) {
    assert.equal(
      rewriteApiUrl('/api/usage', PROD_ORIGIN, badAppOrigin),
      null,
      `Expected fail-closed null for bad currentAppOrigin: ${badAppOrigin}`,
    );
  }

  // Path traversal / dot segments still throw on custom scheme
  assert.throws(
    () => rewriteApiUrl('capacitor://localhost/api/./probes', PROD_ORIGIN, 'capacitor://localhost'),
    /Blocked unsafe URL/,
  );
});

test('§5.1 iOS/WKWebView fallback: resolves protocol + host when globalThis.location.origin is opaque "null"', () => {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: {
      origin: 'null',
      protocol: 'capacitor:',
      host: 'localhost',
    },
  });
  try {
    assert.equal(
      rewriteApiUrl('/api/usage', PROD_ORIGIN),
      'https://api.iceberg-probe.example/api/usage',
    );
    assert.equal(
      rewriteApiUrl('capacitor://localhost/api/probes', PROD_ORIGIN),
      'https://api.iceberg-probe.example/api/probes',
    );
    assert.equal(
      rewriteApiUrl('capacitor://evil.example/api/probes', PROD_ORIGIN),
      null,
    );
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, 'location', prevDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).location;
    }
  }
});
