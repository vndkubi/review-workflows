'use strict';
// D5: a person may reject an invalid or incomplete review, but cannot approve
// it. The gate must remain unrecorded after the refused approval.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');
const { recordGate, gateState, reviewVersion } = require('../src/lib/runs');

const CONTEXT = '0123456789abcdef';
const DIGEST = 'd'.repeat(64);

function runWith(validation) {
  const dir = tmpDir('arw-gate-');
  fs.mkdirSync(path.join(dir, 'review', 'revisions', CONTEXT), { recursive: true });
  fs.writeFileSync(path.join(dir, 'review', 'context.json'), JSON.stringify({ context_id: CONTEXT, context_digest: DIGEST }));
  fs.writeFileSync(path.join(dir, 'review', 'revisions', CONTEXT, 'validation.json'), JSON.stringify({
    context_id: CONTEXT,
    context_digest: DIGEST,
    recommendation: 'no_blocking_findings',
    findings: [],
    jobs: [],
    ...validation,
  }));
  const file = path.join(dir, 'review', 'revisions', CONTEXT, 'validation.json');
  const v = { ...JSON.parse(fs.readFileSync(file)), artifacts: { packets: [] } };
  fs.writeFileSync(file, JSON.stringify(v));
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ validation_sha256: require('../src/lib/artifacts').validationDigest(v) }));
  return dir;
}

test('approving an INVALIDATED, incomplete or drifted review is refused', () => {
  const cases = [
    { status: 'INVALIDATED', complete: true, drift: ['tool changed'] },
    { status: 'EXECUTED_PASS', complete: false, drift: [] },
    { status: 'EXECUTED_PASS', complete: true, drift: ['input changed'] },
  ];
  for (const validation of cases) {
    const dir = runWith(validation);
    assert.throws(() => recordGate(dir, 'REVIEW', 'approved'), /cannot approve REVIEW/);
    assert.equal(gateState(dir, 'REVIEW').decision, 'NOT_RECORDED');
  }
});

test('rejecting an invalid review is allowed', () => {
  const dir = runWith({ status: 'INVALIDATED', complete: false, drift: ['tool changed'] });
  const record = recordGate(dir, 'REVIEW', 'rejected', { note: 'the context is stale', expected: reviewVersion(dir) });
  assert.equal(record.decision, 'rejected');
  assert.equal(gateState(dir, 'REVIEW').decision, 'rejected');
  assert.equal(gateState(dir, 'REVIEW').valid, true);
});

test('AT02–03: request replay, competing tabs, report mutation and missing version', () => {
  const dir = runWith({ status: 'EXECUTED_PASS', complete: true, drift: [] });
  const decide = opts => recordGate(dir, 'REVIEW', 'approved', opts);
  const expected = reviewVersion(dir);
  assert.throws(() => decide({}), /version required/);
  const opts = { expected, requestId: 'decision_1' };
  const record = decide(opts);
  assert.equal(decide(opts).replayed, true);
  assert.throws(() => decide({ ...opts, note: 'different' }), /request changed/);
  assert.throws(() => recordGate(dir, 'REVIEW', 'rejected', { expected }), /changed/);
  const next = reviewVersion(dir);
  fs.writeFileSync(path.join(dir, 'review', 'revisions', CONTEXT, 'report.md'), 'changed');
  assert.throws(() => decide({ expected: next }), /changed/);
  assert.equal(gateState(dir, 'REVIEW').record.at, record.at);
});

for (const decision of ['approved', 'rejected']) {
  test('M03: a tab showing A cannot record ' + decision + ' for revision B', () => {
    const dir = runWith({ status: 'EXECUTED_PASS', complete: true, drift: [] });
    const seen = reviewVersion(dir);
    const b = 'b'.repeat(16);
    const rev = path.join(dir, 'review', 'revisions');
    fs.mkdirSync(path.join(rev, b));
    const pointer = { context_id: b, context_digest: 'b'.repeat(64) };
    const v = JSON.parse(fs.readFileSync(path.join(rev, CONTEXT, 'validation.json')));
    fs.writeFileSync(path.join(rev, b, 'validation.json'), JSON.stringify({ ...v, ...pointer }));
    fs.writeFileSync(path.join(dir, 'review', 'context.json'), JSON.stringify(pointer));
    assert.throws(() => recordGate(dir, 'REVIEW', decision, { expected: seen }), /changed/);
    assert.equal(gateState(dir, 'REVIEW').decision, 'NOT_RECORDED');
  });
}

test('a valid EXECUTED_PASS review can be approved', () => {
  const dir = runWith({ status: 'EXECUTED_PASS', complete: true, drift: [] });
  assert.throws(() => recordGate(dir, 'REVIEW', 'approved'), /version required/);
  const record = recordGate(dir, 'REVIEW', 'approved', { note: 'read it', expected: reviewVersion(dir) });
  assert.equal(record.decision, 'approved');
  assert.equal(gateState(dir, 'REVIEW').decision, 'approved');
  assert.equal(gateState(dir, 'REVIEW').valid, true);
});
