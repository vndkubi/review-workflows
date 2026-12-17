'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluate } = require('../scripts/reviewer-pilot');
const input = { model:'gpt-6-luna', head:'h', base:'m', target:'t', manifest:'d', effort:'high', policy:'p', budget:'b' };
const arm = { input, matched:['one'], falsePositives:0, unknown:0, understood:true, falseApproval:false };
const row = { id:'case', mode:'diff-only', repo:'example/shop', defects:['one'], critical:['one'],
  independent:true, heldOut:true, labelsComplete:true, baseline:arm, reviewer:arm };

test('AT28: the pilot separates cohorts and does not infer a score from missing labels or prices', () => {
  const [diff, spec] = evaluate([{ ...row, reviewer:{ ...arm, matched:[], unknown:1 } }]);
  assert.equal(diff.reviewer.fn, 1);
  assert.ok(diff.reasons.includes('NEW_CRITICAL_MISS'));
  assert.equal(diff.reviewer.recall, null);
  assert.equal(diff.reviewer.cost, null);
  assert.equal(spec.cases, 0);
  assert.equal(spec.status, 'HOLD');
  assert.equal(spec.reviewer, null);
  assert.throws(() => evaluate([row,row]), /Duplicate/);
  assert.throws(() => evaluate([{ ...row, mode:'approved-spec' }]), /Missing/);
  assert.throws(() => evaluate([{ ...row, reviewer: { ...arm, input:{ ...input, target:'other' } } }]), /unmatched/);
});

test('AT29: duplicate labels cannot hide a missed defect or turn a review into approval', () => {
  const [diff] = evaluate([{ ...row, defects:['one','two'], reviewer:{ ...arm, matched:['one','one'], falseApproval:true } }]);
  assert.equal(diff.reviewer.tp, 1);
  assert.equal(diff.reviewer.recall, 0.5);
  assert.equal(diff.reviewer.duplicate_rate, 0.5);
  assert.ok(diff.reasons.includes('DECISION_CHECK'));
});

test('AT28: a positive-only or non-independent sample cannot establish recall or readiness', () => {
  const [group] = evaluate([{ ...row, independent:false }]);
  assert.equal(group.baseline.recall, null);
  assert.equal(group.reviewer.f1, null);
  assert.equal(group.status, 'HOLD');
  assert.ok(group.reasons.includes('INCOMPLETE_READBACK'));
});
