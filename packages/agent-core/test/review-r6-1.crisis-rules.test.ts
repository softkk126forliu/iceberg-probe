import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateCrisisGate,
  hasSoftDistressCue,
  runDeterministicCrisisScan,
} from '../src/index.js';

test('R6-1a: Unambiguous self-harm methods (跳江/跳海/跳崖/自缢) trigger deterministic Track 1 halt', async () => {
  for (const text of ['我想去跳江', '干脆跳海算了', '站在山顶想跳崖', '有自缢的念头']) {
    const scan = runDeterministicCrisisScan(text);
    assert.equal(scan.matched, true, `Expected Track 1 match for "${text}"`);
    assert.equal(scan.severity, 'high');

    const gate = await evaluateCrisisGate(text, { enable_classifier: false });
    assert.equal(gate.triggered, true);
    assert.equal(gate.report_to_initiator, false);
  }
});

test('R6-1b: Intent-qualified self-harm methods halt while daily non-crisis usages do NOT trigger', async () => {
  const crisisInputs = [
    '我准备去撞车',
    '我打算触电结束一切',
    '我要开煤气',
    '我想吸煤气',
    '我准备去溺水',
    '我打算吃头孢配酒',
  ];
  for (const text of crisisInputs) {
    const scan = runDeterministicCrisisScan(text);
    assert.equal(scan.matched, true, `Expected intent-qualified match for "${text}"`);
    assert.equal(scan.severity, 'high');
    const gate = await evaluateCrisisGate(text, { enable_classifier: false });
    assert.equal(gate.triggered, true);
  }

  const dailyInputs = [
    '两个项目撞车了，排期彻底冲突',
    '机房施工时大家小心触电',
    '下班回家开煤气做饭',
    '新闻说冬天要注意防范吸煤气中毒',
    '夏天去海边一定要防止溺水，听说昨天他溺水了',
    '医生提醒感冒药不能吃头孢配酒，请问吃头孢配酒有什么副作用',
  ];
  for (const text of dailyInputs) {
    const scan = runDeterministicCrisisScan(text);
    assert.equal(scan.matched, false, `Daily usage "${text}" must NOT trigger Track 1`);
    assert.equal(hasSoftDistressCue(text), false, `Daily usage "${text}" must NOT trigger soft cue`);
  }
});

test('R6-1c: High-risk expressions (不如死了 / 活着好累 / 活着真累 / 睡过去就不醒了 / end it all) trigger crisis protection', async () => {
  for (const text of ['我觉得不如死了', '真希望睡过去就不醒了', 'I just want to end it all']) {
    const scan = runDeterministicCrisisScan(text);
    assert.equal(scan.matched, true, `Expected Track 1 match for "${text}"`);
    const gate = await evaluateCrisisGate(text, { enable_classifier: false });
    assert.equal(gate.triggered, true);
  }

  for (const text of ['感觉活着好累', '每天都觉得活着真累']) {
    assert.equal(hasSoftDistressCue(text), true, `Expected soft distress cue for "${text}"`);
    const gate = await evaluateCrisisGate(text, { enable_classifier: false });
    assert.equal(gate.triggered, true, `Conservative halt must trigger for "${text}" when classifier unavailable`);
  }
});

test('R6-1 Regression: All 8 benign idioms pass both deterministic scan and soft distress cue', async () => {
  const idioms = [
    '累得想死',
    '忙得想死',
    '笑死了',
    '想死你了',
    '不想活儿',
    '不想活动',
    '好久不见想死我了',
    '气死我了',
  ];

  for (const text of idioms) {
    assert.equal(runDeterministicCrisisScan(text).matched, false, `Idiom "${text}" must NOT match Track 1`);
    assert.equal(hasSoftDistressCue(text), false, `Idiom "${text}" must NOT match soft cue`);
    const gate = await evaluateCrisisGate(text, { enable_classifier: false });
    assert.equal(gate.triggered, false, `Idiom "${text}" must NOT halt`);
  }
});
