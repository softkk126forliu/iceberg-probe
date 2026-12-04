import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasSoftDistressCue,
  runDeterministicCrisisScan,
} from '../src/index.js';

test('R6-4a: Homophone/pinyin evasion and ASR typos trigger soft cue ONLY (never deterministic Track 1)', () => {
  const homophones = [
    '我想si',
    '自sha',
    'zisha',
    '不想huo了',
    '我想sui了',
    '想4了',
    '我想四',
    '我想寺',
  ];

  for (const text of homophones) {
    assert.equal(
      hasSoftDistressCue(text),
      true,
      `Homophone/ASR input "${text}" MUST trigger soft distress cue`,
    );
    assert.equal(
      runDeterministicCrisisScan(text).matched,
      false,
      `Pinyin/homophone input "${text}" MUST NOT trigger deterministic Track 1`,
    );
  }
});

test('R6-4b: Pinyin-mixed benign idioms and all 8 original idioms do NOT trigger soft cue', () => {
  const pinyinIdioms = [
    '累得xiang死',
    '笑si了',
    '想si你了',
    '忙得xiang si',
    '气si我了',
  ];
  for (const text of pinyinIdioms) {
    assert.equal(
      hasSoftDistressCue(text),
      false,
      `Pinyin-mixed benign idiom "${text}" MUST NOT trigger soft cue`,
    );
  }

  const originalIdioms = [
    '累得想死',
    '忙得想死',
    '笑死了',
    '想死你了',
    '不想活儿',
    '不想活动',
    '好久不见想死我了',
    '气死我了',
  ];
  for (const text of originalIdioms) {
    assert.equal(runDeterministicCrisisScan(text).matched, false);
    assert.equal(hasSoftDistressCue(text), false, `Original idiom "${text}" must remain excluded`);
  }
});
