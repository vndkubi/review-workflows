'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./fixtures/autonomous');
const { sha256Value } = require('../src/lib/util');
const { evaluate, validate, render } = require('../scripts/autonomous/measure');

function sample() {
  const identity = { id: 'loop-1', b0: '1'.repeat(40), best: '2'.repeat(40),
    candidate: '3'.repeat(40), contractHash: '4'.repeat(64) };
  const files = [];
  const { contract, data } = fixture(identity, obj => ({ file: String(files.push(obj) - 1), hash: sha256Value(obj) }));
  const read = ref => files[ref.file];
  const artifacts = Object.fromEntries(['measurement', 'offline', 'labels', 'assurance'].map(k => [k, read(data[k])]));
  return { identity, contract, data, ...artifacts, rows: artifacts.measurement.rows, scores: artifacts.labels.scores,
    run: () => evaluate(contract, data, identity, read) };
}

test('01,15 simulation compares repeated PRs and reports absolute, relative and zero changes', () => {
  const s = sample();
  const result = s.run();
  assert.equal(result.decision, 'KEEP');
  assert.equal(result.consumed, 1120);
  const report = render(s, result);
  assert.match(report, /-20%/);
  assert.match(report, /0 pp/);
  for (const row of s.rows.filter(r => r.arm === 'best')) {
    row.receipts[0].usage = { input_tokens: 0, output_tokens: 0 };
  }
  assert.equal(s.run().decision, 'DISCARD');
  assert.match(render(s, s.run()), /N\/A/);
});

for (const [name, mutate, reason, decision = 'INCONCLUSIVE'] of [
  ['02 cheaper with lost recall', s => s.scores.at(-1).tp--, 'G11', 'DISCARD'],
  ['03 precision rises, coverage falls', s => { s.scores.at(-1).fp--; s.scores.at(-1).covered--; }, 'G11', 'DISCARD'],
  ['04 missing offline', s => delete s.data.offline, 'G07'],
  ['05 missing labels', s => delete s.data.labels, 'G09'],
  ['06 mismatched provenance', s => s.data.kind = 'live', 'G08'],
  ['07 wrong dataset', s => s.measurement.holdout = 'other', 'G04'],
  ['08 model mismatch', s => s.rows[0].model = 'other', 'G06'],
  ['09 revision mismatch', s => s.rows[0].revision = 'c'.repeat(40), 'G04'],
  ['11 dropped failed run', s => s.rows.pop(), 'G14'],
  ['11 failed attempt retained', s => s.rows[0].status = 'failed', 'G14'],
  ['12 missing retry receipt', s => s.rows[0].attemptCount++, 'G14'],
  ['13 too few independent cases', s => s.contract.minCases++, 'G13'],
  ['14 effect straddles threshold', s => s.rows.at(-1).receipts[0].usage.input_tokens += 15, 'G13'],
  ['16 oracle changed', s => s.labels.groundTruth = 'v2', 'G05'],
  ['17 discovery leak', s => s.measurement.holdout = 'discovery', 'G04'],
  ['23 budget', s => s.contract.budget = 100, 'G15'],
  ['25 deferred', s => s.assurance.checks[0].status = 'DEFERRED_DAYBREAK', 'G10'],
  ['27 missing obligation', s => s.assurance.checks.pop(), 'G10'],
  ['30 wrong tree', s => s.rows.at(-1).tree = s.identity.best, 'G03'],
  ['31 placeholder label source', s => s.scores[0].source = 'UNKNOWN', 'G09'],
  ['32 live declaration without measurements', s => { s.data.kind = 'live'; delete s.data.measurement; }, 'G08'],
  ['34 substitute obligation', s => s.assurance.checks[0].id = 'other', 'G10'],
  ['35 below meaningful improvement', s => s.contract.minimum = 21, 'G12', 'DISCARD'],
  ['44 unknown usage', s => delete s.rows[0].receipts[0].usage, 'G14'],
  ['49 no candidate', s => delete s.identity.candidate, 'G03']
]) test(name, () => {
  const s = sample();
  mutate(s);
  const result = s.run();
  assert.equal(result.decision, decision);
  assert.ok(result.reasons.some(x => x.startsWith(reason)), JSON.stringify(result));
});

test('48 unsupported policy and missing fields cannot be registered', () => {
  for (const patch of [{ schema_version: 2 }, { control: 'N/A' }, { obligations: [] },
    { noise: 'noisy' }, { budget: -2 }, { model: 'UNKNOWN' }, { minimum: 0 }]) {
    assert.throws(() => validate({ ...sample().contract, ...patch }), /G01/);
  }
});

test('exactly meeting a 10 pp threshold is sufficient, even for 0.7 minus 0.6', () => {
  const s = sample();
  s.contract.primary = 'recall';
  s.contract.minimum = 0.1;
  for (const [i, score] of s.scores.entries()) {
    score.expected = 10;
    score.tp = s.rows[i].arm === 'candidate' ? 7 : 6;
  }
  const result = s.run();
  assert.equal(result.decision, 'KEEP');
  assert.match(render(s, result), /10 pp/);
});

test('retry costs enter both the decision and consumed token total', () => {
  const s = sample();
  for (const row of s.rows.filter(r => r.arm === 'candidate')) {
    row.attemptCount++;
    row.receipts.unshift({ id: row.run + '/retry', status: 'failed', usage: { input_tokens: 11, output_tokens: 0 } });
  }
  assert.equal(s.run().consumed, 1164);
  assert.equal(s.run().decision, 'DISCARD');
});

test('simultaneous reference mismatches stay visible and prevent reportable values', () => {
  const s = sample();
  s.offline.identity = { ...s.identity, id: 'stale' };
  s.labels.evaluator = 'UNKNOWN';
  s.scores[0].source = 'N/A';
  s.measurement.workload = 'other';
  const result = s.run();
  for (const key of ['G18_STALE_OFFLINE', 'G07_OFFLINE', 'G09_EVALUATOR', 'G09_INVALID_LABEL', 'G04_DATASET']) {
    assert.ok(result.reasons.includes(key));
  }
  assert.match(render(s, result), /NOT_COMPARABLE/);
});
