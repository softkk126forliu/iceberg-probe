import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_DEEP_LINK_LENGTH,
  isSpaEntryRoute,
  resolveDeepLink,
  resolveWarmDeepLink,
} from '../src/deepLink.js';
import {
  formatSelfInsightShareText,
  sanitizeShareText,
} from '../src/shareBridge.js';

test('§6.1 & §6.2: resolveDeepLink accepts whitelisted respondent and initiator cold-start routes', () => {
  assert.deepEqual(resolveDeepLink('https://app.example.com/'), {
    action: 'apply',
    targetPath: '/',
    surface: 'respondent',
  });

  assert.deepEqual(resolveDeepLink('https://app.example.com/s/tok_Abc-123_xyz'), {
    action: 'apply',
    targetPath: '/s/tok_Abc-123_xyz',
    surface: 'respondent',
  });

  assert.deepEqual(resolveDeepLink('icebergprobe://app/s/tok_custom_scheme'), {
    action: 'apply',
    targetPath: '/s/tok_custom_scheme',
    surface: 'respondent',
  });

  assert.deepEqual(resolveDeepLink('https://app.example.com/initiator'), {
    action: 'apply',
    targetPath: '/initiator',
    surface: 'initiator',
  });

  assert.deepEqual(resolveDeepLink('https://app.example.com/initiator/briefs/probe_42/'), {
    action: 'apply',
    targetPath: '/initiator/briefs/probe_42',
    surface: 'initiator',
  });

  assert.deepEqual(resolveDeepLink('icebergprobe://app/initiator/probes/probe_99'), {
    action: 'apply',
    targetPath: '/initiator/probes/probe_99',
    surface: 'initiator',
  });
});

test('§0 #5 & §6.2 #3: resolveDeepLink rejects /observer and /observer/* to /', () => {
  const observerLinks = [
    '/observer',
    '/observer/',
    '/observer/sub',
    'https://app.example.com/observer',
    'https://app.example.com/observer/',
    'icebergprobe://app/observer',
    'icebergprobe://observer/',
  ];

  for (const link of observerLinks) {
    assert.deepEqual(
      resolveDeepLink(link),
      {
        action: 'reject_to_root',
        targetPath: '/',
        reason: 'observer_blocked',
      },
      `Expected /observer rejection for: ${link}`,
    );
  }

  // Note: isSpaEntryRoute itself still mirrors web/server.mjs
  assert.equal(isSpaEntryRoute('/observer'), true);
  assert.equal(isSpaEntryRoute('/observer/'), true);
});

test('§6.2 #5: resolveDeepLink ignores non-whitelisted, traversal (..), encoded, overlong, and null-byte inputs', () => {
  assert.deepEqual(resolveDeepLink(''), { action: 'ignore', reason: 'empty' });
  assert.deepEqual(resolveDeepLink('   '), { action: 'ignore', reason: 'empty' });

  const overlong = `https://app.example.com/s/${'a'.repeat(MAX_DEEP_LINK_LENGTH)}`;
  assert.deepEqual(resolveDeepLink(overlong), { action: 'ignore', reason: 'too_long' });

  assert.deepEqual(resolveDeepLink('https://app.example.com/s/tok\0bad'), {
    action: 'ignore',
    reason: 'control_or_null_byte',
  });
  assert.deepEqual(resolveDeepLink('https://app.example.com/s/tok%00bad'), {
    action: 'ignore',
    reason: 'control_or_null_byte',
  });

  const traversalCases = [
    'https://app.example.com/initiator/../observer',
    'https://app.example.com/s/..',
    'https://app.example.com/s/%2e%2e',
    'https://app.example.com/initiator/%2fobserver',
    'https://app.example.com/initiator\\briefs\\p1',
    '//evil.example.com/s/tok_1',
  ];
  for (const bad of traversalCases) {
    const res = resolveDeepLink(bad);
    assert.equal(res.action, 'ignore', `Expected ignore for traversal input: ${bad}`);
  }

  const nonWhitelisted = [
    'https://app.example.com/admin',
    'https://app.example.com/api/usage',
    'https://app.example.com/s/tok/extra/seg',
    'https://app.example.com/initiator/bad$char',
  ];
  for (const nonWl of nonWhitelisted) {
    assert.deepEqual(resolveDeepLink(nonWl), {
      action: 'ignore',
      reason: 'not_whitelisted',
    });
  }
});

test('§6.3: resolveWarmDeepLink routes initiator via popstate, blocks observer, and defers warm /s/:token', () => {
  assert.deepEqual(resolveWarmDeepLink('https://app.example.com/initiator/briefs/p1'), {
    action: 'navigate_popstate',
    targetPath: '/initiator/briefs/p1',
  });
  assert.deepEqual(resolveWarmDeepLink('https://app.example.com/observer'), {
    action: 'blocked_observer',
  });
  assert.deepEqual(resolveWarmDeepLink('https://app.example.com/s/tok_warm_1'), {
    action: 'defer_warm_short_link',
  });
});

test('§7.3: sanitizeShareText strips ics_, icb_, and /s/:token credentials from shared content', () => {
  const dirty = [
    '核心诉求：对齐季度边界',
    '会话令牌 ics_secret_session_999',
    '发起人凭证 icb_initiator_secret_888',
    '短链 https://probe.example/s/slk_once_777 与相对 /s/slk_rel_666 及 ?t=slk_query_555',
  ].join('\n');

  const sanitized = sanitizeShareText(dirty);
  assert.ok(sanitized.includes('核心诉求：对齐季度边界'));
  assert.ok(!sanitized.includes('ics_'));
  assert.ok(!sanitized.includes('icb_'));
  assert.ok(!sanitized.includes('slk_once_777'));
  assert.ok(!sanitized.includes('slk_rel_666'));
  assert.ok(!sanitized.includes('slk_query_555'));

  const cardText = formatSelfInsightShareText({
    badge: '已触底收敛',
    surfaceA: ['希望确认排期'],
    protectiveShell: ['习惯先讲客观困难'],
    assumptions: ['担心提资源不足被误解'],
    coreB: ['明确目标优先级 (确信度 88%) ics_leak_check'],
    disclaimer: '非医疗声明',
  });
  assert.ok(cardText.includes('# 自我通透卡 · Iceberg Probe'));
  assert.ok(cardText.includes('明确目标优先级'));
  assert.ok(!cardText.includes('ics_leak_check'));
});
