'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pilot, LIMIT, evidence, verifyReceipts, replay } = require('../scripts/security-pilot');
const { sha256Value } = require('../src/lib/util');
const { report, metrics, diagnose } = require('../scripts/security-pilot-report');

const order = Array.from({ length: 12 }, (_, i) => ({
  id: 'case-' + i, pair_id: 'pair-' + Math.floor(i / 2), clean: Boolean(i % 2),
  base: 'b', head: 'h', labels: 'l', check: 'CK-SC-1',
}));
const plan = { order, limits: LIMIT };
test('only an unrelated dashboard change qualifies for preflight recovery', () => {
  const { dashboardOnly } = require('../scripts/security-pilot');
  assert.ok(dashboardOnly(['src/web/server.js', 'test/web-perf.test.js']));
  for (const f of ['src/lib/eval.js', 'config/policies/checklist.md', 'scripts/security-benchmark.js']) {
    assert.equal(dashboardOnly(['src/web/server.js', f]), false);
  }
  assert.equal(dashboardOnly([]), false);
});
function fake(c, remaining, row) {
  row.evidence = { checks: [{ unit: 'T1', verdict: 'cannot_determine' }] };
  row.score = {
    id: c.id, clean: c.clean, exit_code: 0, status: 'EXECUTED_PASS', complete: true,
    inputs: { base: 'b', head: 'h', labels_sha256: 'l' }, usage_complete: true,
    cost: { calls: 4, input_tokens: 125000, cached_input_tokens: 100, output_tokens: 5000 },
    expected: c.clean ? 0 : 1, found: 0, tp: 0, fp: c.clean ? 1 : 0, clean_alarm: c.clean,
    details: { expected: c.clean ? [] : [{ id: 'E1', found: false }], findings: [] },
  };
}

test('a fake executor continues across all misses, false alarms and inconclusive checks', async t => {
  const snapshots = [];
  const state = await pilot(plan, fake, s => snapshots.push(JSON.stringify(s)));
  assert.equal(state.status, 'COMPLETED');
  assert.equal(state.rows.length, 12);
  assert.deepEqual(state.rows.map(r => r.input_limit), Array(6).fill([600000,475000]).flat());
  const summary = metrics(state.rows, 12);
  assert.deepEqual(summary.cases, { tp: 0, fn: 6, fp: 6, tn: 0, pending: 0 });
  assert.equal(summary.pair_accuracy.n, 6);
  assert.equal(summary.conclusive.k, 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-m4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(report(dir, JSON.parse(snapshots.at(-1))), report(dir, state));
  const partial = report(dir, JSON.parse(snapshots[1]));
  assert.equal(partial.completed, 0);
  assert.equal(partial.cost.accounted, false);
  const checkpoint = path.join(dir, 'm4-1', 'checkpoint.json');
  fs.mkdirSync(path.dirname(checkpoint));
  const digest = sha256Value(state);
  fs.writeFileSync(checkpoint, JSON.stringify({ state, digest }));
  assert.equal(replay('m4-1', dir).completed, 12);
  state.rows[0].valid = false;
  fs.writeFileSync(checkpoint, JSON.stringify({ state, digest }));
  assert.throws(() => replay('m4-1', dir), /Checkpoint changed/);
});

test('the canary counts toward usage and only the canary can omit its model', () => {
  const model = 'gpt-6-luna';
  const config = { executor: 'codex', model, judge_model: model, effort: 'max' };
  const usage = { input_tokens: 5, cached_input_tokens: 3, output_tokens: 2 };
  const cost = { calls: 2, input_tokens: 10, cached_input_tokens: 6, output_tokens: 4 };
  const receipts = [{ label: 'preflight', model: null, usage }, { label: 'T1', model, usage }];
  verifyReceipts(config, receipts, { cost });
  assert.throws(() => verifyReceipts(config, receipts.slice(1), { cost }), /Incomplete/);
  assert.throws(() => verifyReceipts(config, receipts, { cost: { ...cost, input_tokens: 9 } }), /mismatch/);
  for (const other of [null, 'different']) {
    receipts[1].model = other;
    assert.throws(() => verifyReceipts(config, receipts, { cost }), /model/);
  }
});

for (const [name, change, valid] of [
  ['input threshold', s => { s.cost.input_tokens = 600000; }, true],
  ['output overshoot', s => { s.cost.output_tokens = 30001; }, true],
  ['missing usage', s => { s.usage_complete = false; }, false],
  ['call ceiling exceeded', s => { s.cost.calls = 13; }, false],
  ['revision drift', s => { s.inputs.head = 'changed'; }, false],
  ['label drift', s => { s.inputs.labels_sha256 = 'changed'; }, false],
  ['invalid review', s => { s.status = 'EXECUTED_FAIL'; }, false],
  ['quota', () => { throw Error('usage limit'); }, false],
]) {
  test('pilot stops without retry on ' + name, async () => {
    const result = await pilot(plan, (...args) => { fake(...args); change(args[2].score); }, () => {});
    assert.equal(result.status, 'STOPPED');
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].valid, valid);
  });
}

test('pair token thresholds use both cases and prevent the next pair', async () => {
  const state = await pilot(plan, (...args) => { fake(...args); args[2].score.cost.output_tokens = 15000; }, () => {});
  assert.equal(state.rows.length, 2);
  assert.match(state.reason, /30000 output/);
  assert.throws(() => evidence(order[0], { stopped: 'usage limit' }), /usage limit/);
});

test('explicit continuation skips the completed case and keeps the call and quota stops', async () => {
  const first = await pilot(plan, (...args) => { fake(...args); args[2].score.cost.output_tokens = 36919; }, () => {});
  const executed = [];
  const resumed = await pilot(plan, (c, input, row) => {
    executed.push(c.id);
    fake(c, input, row);
    row.score.cost.input_tokens = 700000;
    row.score.cost.output_tokens = 35000;
  }, () => {}, first);
  assert.deepEqual(executed, order.slice(1).map(c => c.id));
  assert.equal(resumed.status, 'COMPLETED');
  assert.equal(first.rows.length, 1);
  assert.ok(resumed.rows.slice(1).every(r => r.token_warning && r.input_limit === 0));
  const over = await pilot(plan, (...args) => { fake(...args); args[2].score.cost.calls = 13; }, () => {}, first);
  assert.equal(over.status, 'STOPPED');
  assert.equal(over.rows.length, 2);
  const quota = await pilot(plan, () => { throw Error('quota'); }, () => {}, first);
  assert.equal(quota.reason, 'quota');
  await assert.rejects(pilot(plan, fake, () => {}, quota), /matching token stop/);
  await assert.rejects(pilot({ ...plan, tool: 'changed' }, fake, () => {}, first), /matching token stop/);
});

test('a partial pair has no accuracy denominator and unlabelled findings remain separate', () => {
  const row = { ...order[0] };
  fake(row, LIMIT.input, row);
  Object.assign(row.score, { found: 1, tp: 1, unlabelled: 2 });
  const a = metrics([row], 12);
  assert.equal(a.pair_accuracy.interval, null);
  assert.equal(a.findings.unlabelled, 2);
  assert.equal(a.precision.interval, null);
  assert.equal(a.complete.k, 1);
});

test('a matched question without a negative control does not establish precision or a confirmed defect', () => {
  const row = { ...order[0], valid: true };
  fake(row, LIMIT.input, row);
  Object.assign(row.score, { found: 1, tp: 1 });
  row.score.details.findings = [{ id: 'F1', verdict: 'tp', kind: 'question' }];
  const a = metrics([row], 12);
  assert.equal(a.precision.interval, null);
  assert.equal(a.findings.question_hits, 1);
  assert.match(diagnose(row), /question/);
  const control = { ...order[1], valid: true };
  fake(control, LIMIT.input, control);
  Object.assign(control.score, { fp: 0, unlabelled: 1, not_expected: 1 });
  const b = metrics([row, control], 12);
  assert.equal(b.cases.fp, 0);
  assert.equal(b.cases.tn, 0);
  assert.equal(b.cases.pending, 1);
  assert.equal(b.clean_alarm.k, 1);
  Object.assign(control.score, { fp: 1, clean_alarm: false, unlabelled: 0 });
  control.score.details.findings = [{ id: 'F2', kind: 'test_gap', verdict: 'fp' }];
  const gap = metrics([row, control], 12);
  assert.equal(gap.findings.test_gap_fp, 1);
  assert.equal(gap.clean_alarm.k, 0);
  assert.equal(gap.pair_accuracy.k, 0);
});
