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

test('iOS capacitor scheme rewrites only the local API origin', () => {
  assert.equal(rewriteApiUrl('/api/usage?q=1', PROD_ORIGIN, 'capacitor://localhost'),
    `${PROD_ORIGIN}/api/usage?q=1`);
  assert.equal(rewriteApiUrl('capacitor://localhost/api/usage', PROD_ORIGIN, 'capacitor://localhost'),
    `${PROD_ORIGIN}/api/usage`);
  assert.equal(rewriteApiUrl('capacitor://evil/api/usage', PROD_ORIGIN, 'capacitor://localhost'), null);
  assert.equal(rewriteApiUrl('custom://localhost/api/usage', PROD_ORIGIN, 'capacitor://localhost'), null);
  assert.equal(rewriteApiUrl('capacitor://user@localhost/api/usage', PROD_ORIGIN, 'capacitor://localhost'), null);
});

test('iOS API rewriting works when WebKit reports an opaque origin', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin: 'null', protocol: 'capacitor:', host: 'localhost' },
  });
  try {
    assert.equal(rewriteApiUrl('/api/usage', PROD_ORIGIN), `${PROD_ORIGIN}/api/usage`);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'location', previous);
    else Reflect.deleteProperty(globalThis, 'location');
  }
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
