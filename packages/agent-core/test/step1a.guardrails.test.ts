import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSafeFallbackOutput,
  checkBriefGuardrails,
  checkWorkerGuardrails,
  redactPII,
} from '../src/guardrails.js';
import { RouteDecision, WorkerOutput } from '../src/types.js';

function makeRoute(node: RouteDecision['node'], allowed_questions: 0 | 1): RouteDecision {
  return {
    node,
    allowed_questions,
    reason: 'test',
    matched_rule: 'TEST',
    miti_rq_ratio: 2.0,
    fallback_used: false,
  };
}

test('Blocks structured question when allowed_questions === 0 (Acceptance #1, R4)', () => {
  const route = makeRoute('DE_ARMOR', 0);
  const badDraft: WorkerOutput = {
    reflection: '听起来这件事让你很委屈。',
    question: '你觉得他为什么会这样对你？',
    candidate_chips: [],
    node_updates: [],
  };

  const result = checkWorkerGuardrails(badDraft, route);
  assert.equal(result.passed, false);
  assert.ok(result.violations.some((v) => v.code === 'FORBIDDEN_QUESTION'));
  assert.match(result.retry_hint, /question.*null/);
});

test('Does NOT false-block when quoting user exact question inside reflection (R4)', () => {
  const route = makeRoute('DE_ARMOR', 0);
  const validDraft: WorkerOutput = {
    reflection: '你刚才反复提到「他凭什么这么安排？」，能感受到那种不被尊重的压抑感。',
    question: null,
    candidate_chips: [],
    node_updates: [],
  };

  const result = checkWorkerGuardrails(validDraft, route);
  assert.equal(result.passed, true);
});

test('Blocks overly long replies, prescriptive phrases, and labeling phrases', () => {
  const route = makeRoute('CLEAN_LADDER', 1);
  const badDraft: WorkerOutput = {
    reflection: '你应该立刻找老板谈，这说明你自卑且太敏感。' + '很长的内容'.repeat(60),
    question: '你什么时候去找他？',
    candidate_chips: [],
    node_updates: [],
  };

  const result = checkWorkerGuardrails(badDraft, route);
  assert.equal(result.passed, false);
  const codes = new Set(result.violations.map((v) => v.code));
  assert.ok(codes.has('TOO_LONG'));
  assert.ok(codes.has('FORBIDDEN_PHRASE'));
  assert.ok(codes.has('LABELING_PHRASE'));
});

test('Deterministic safe fallback always passes worker guardrails (R5)', () => {
  const routes: RouteDecision[] = [
    makeRoute('DE_ARMOR', 0),
    makeRoute('SCAFFOLD_CHIPS', 0),
    makeRoute('CONVERGE_BRIEF', 0),
  ];
  for (const r of routes) {
    const fb = buildSafeFallbackOutput(r, ['不被尊重']);
    const check = checkWorkerGuardrails(fb, r);
    assert.equal(check.passed, true, `fallback failed for ${r.node}: ${check.retry_hint}`);
  }
});

test('redactPII removes phone, email, company, and titled names; checkBriefGuardrails catches leaks and clinical labels (R6, R8, R10)', () => {
  const raw =
    '我在星辰科技有限公司跟张经理汇报时，把手机号 13812345678 和邮箱 alice@example.com 发给了他。';
  const { redacted_text, redactions } = redactPII(raw);
  assert.ok(!redacted_text.includes('13812345678'));
  assert.ok(!redacted_text.includes('alice@example.com'));
  assert.ok(!redacted_text.includes('星辰科技有限公司'));
  assert.ok(!redacted_text.includes('张经理'));
  assert.equal(redactions.length, 4);

  assert.equal(checkBriefGuardrails(redacted_text).passed, true);

  const leakyLabeledBrief =
    '受访者呈现典型的指责姿态和讨好型人格，联系邮箱 bob@test.com，建议直接解雇。';
  const briefCheck = checkBriefGuardrails(leakyLabeledBrief);
  assert.equal(briefCheck.passed, false);
  const codes = new Set(briefCheck.violations.map((v) => v.code));
  assert.ok(codes.has('UNAPPROVED_LABEL'));
  assert.ok(codes.has('PII_LEAK'));
  assert.ok(codes.has('LEADING_SUGGESTION'));
});
