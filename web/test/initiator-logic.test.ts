import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INITIATOR_SERVER_ERROR_MESSAGE,
  INITIATOR_UNAUTHORIZED_MESSAGE,
  INITIATOR_UNIFORM_NOT_FOUND_MESSAGE,
  InitiatorApiClient,
  InitiatorApiError,
  validateCreateProbeInputClient,
} from '../src/initiator/initiatorClient.js';
import {
  QR_QUIET_ZONE_MODULES,
  buildModalQrCode,
  encodeQrMatrix,
} from '../src/initiator/qrCodeSvg.js';

test('qrCodeSvg: encodes short-link URLs offline with valid ISO/IEC 18004 finder patterns and SVG path', () => {
  const url = 'https://example.com/s/AbCdEfGhIjKlMnOpQrStUvWxYz012345';
  const qr = encodeQrMatrix(url, QR_QUIET_ZONE_MODULES);

  assert.ok(qr.version >= 3 && qr.version <= 10);
  assert.equal(qr.size, 17 + qr.version * 4);
  assert.equal(qr.quietZone, QR_QUIET_ZONE_MODULES);
  assert.equal(qr.viewBoxSize, qr.size + 2 * QR_QUIET_ZONE_MODULES);
  assert.ok(qr.svgPath.startsWith('M'));

  // Verify 7x7 finder pattern outer corners and center (3,3) are dark on top-left, top-right, bottom-left
  for (const [topR, leftC] of [
    [0, 0],
    [0, qr.size - 7],
    [qr.size - 7, 0],
  ] as const) {
    assert.equal(qr.modules[topR]![leftC], true);
    assert.equal(qr.modules[topR + 6]![leftC + 6], true);
    assert.equal(qr.modules[topR + 3]![leftC + 3], true);
    assert.equal(qr.modules[topR + 1]![leftC + 1], false);
  }
});

test('buildModalQrCode: enforces ISO/IEC 18004 4-module quiet zone (viewBoxSize === matrixSize + 2 * 4)', () => {
  assert.equal(QR_QUIET_ZONE_MODULES, 4);
  const modalQr = buildModalQrCode('http://127.0.0.1:4173/s/OneTimeTokenExample1234567890ab');
  assert.equal(modalQr.quietZone, QR_QUIET_ZONE_MODULES);
  assert.equal(modalQr.quietZone, 4);
  assert.equal(modalQr.viewBoxSize, modalQr.size + 2 * 4);
  // Top-left finder corner (0,0) shifted by quietZone=4 starts at SVG coordinate M4,4
  assert.ok(modalQr.svgPath.startsWith('M4,4h1v1h-1z'));
});

test('InitiatorApiClient: blocks respondent ics_ tokens, enforces field bounds, uniform 404, and redacts 500 bodies', async () => {
  const calls: Array<{ url: string; method: string; auth: string | undefined }> = [];

  const client = new InitiatorApiClient({
    fetchImpl: async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, method: init?.method ?? 'GET', auth: headers.Authorization });

      if (url.endsWith('/api/usage') && headers.Authorization === 'Bearer icb_bad_key_1234567890') {
        return new Response(JSON.stringify({ error: 'unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/foreign_or_missing')) {
        return new Response(JSON.stringify({ error: 'not_found', message: 'Resource not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/boom')) {
        return new Response(
          JSON.stringify({ error: 'internal_error', message: 'SECRET_STACK_TRACE_LEAK' }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  // 1. Respondent `ics_` token rejected client-side BEFORE network (§5.1)
  await assert.rejects(
    () => client.getUsage('ics_respondent_token_should_never_be_sent'),
    (err: unknown) => {
      assert.ok(err instanceof InitiatorApiError);
      assert.equal(err.kind, 'unauthorized');
      assert.equal(err.message, INITIATOR_UNAUTHORIZED_MESSAGE);
      return true;
    },
  );
  assert.equal(calls.length, 0);

  // 2. Invalid `icb_` key maps HTTP 401 cleanly
  await assert.rejects(
    () => client.getUsage('icb_bad_key_1234567890'),
    (err: unknown) => {
      assert.ok(err instanceof InitiatorApiError);
      assert.equal(err.kind, 'unauthorized');
      assert.equal(err.status, 401);
      return true;
    },
  );

  // 3. Uniform 404 for missing or foreign probe
  await assert.rejects(
    () => client.getApprovedBrief('icb_valid_key_1234567890', 'foreign_or_missing'),
    (err: unknown) => {
      assert.ok(err instanceof InitiatorApiError);
      assert.equal(err.kind, 'not_found');
      assert.equal(err.message, INITIATOR_UNIFORM_NOT_FOUND_MESSAGE);
      return true;
    },
  );

  // 4. HTTP 500 never leaks server raw text
  await assert.rejects(
    () => client.getProbeDetail('icb_valid_key_1234567890', 'boom'),
    (err: unknown) => {
      assert.ok(err instanceof InitiatorApiError);
      assert.equal(err.kind, 'server_error');
      assert.equal(err.message, INITIATOR_SERVER_ERROR_MESSAGE);
      assert.ok(!err.message.includes('SECRET_STACK_TRACE_LEAK'));
      return true;
    },
  );

  // 5. Client-side createProbe constraint validation
  assert.equal(validateCreateProbeInputClient({ topic: '' }).ok, false);
  assert.equal(
    validateCreateProbeInputClient({ topic: '合规主题', max_turns: 31 }).ok,
    false,
  );
  assert.equal(
    validateCreateProbeInputClient({
      topic: '留存期小于有效期',
      expires_in_hours: 48,
      retention_days: 1,
    }).ok,
    false,
  );
  assert.equal(
    validateCreateProbeInputClient({
      topic: '正常探针',
      max_turns: 8,
      max_tokens: 20000,
      expires_in_hours: 24,
      retention_days: 30,
    }).ok,
    true,
  );
});
