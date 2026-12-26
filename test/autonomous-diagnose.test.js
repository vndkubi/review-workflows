'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { diagnose } = require('../scripts/autonomous/diagnose');

const row = (matches = [], fp = 0) => ({
  status: 'EXECUTED_PASS', matches, fp, covered: ['file'], calls: 2, repairs: 1, tokens: 47
});
function sample(expected = [], best = row(), candidate = row()) {
  return { workload: 'repository', repetitions: 1, cases: [
    { repo: 'local/demo', revision: 'a'.repeat(40), expected, required: ['file'] }
  ], rows: [best, candidate].map((v, i) => ({
    ...v, repo: 'local/demo', revision: 'a'.repeat(40), rep: 1,
    arm: i ? 'candidate' : 'best'
  })) };
}

// Q457: v1 rejects both a correctly silent negative and a total miss.
test('silent negative is complete without inventing precision or recall', () => {
  const d = diagnose(sample());
  assert.equal(d.candidate.clean, 1);
  assert.equal(d.candidate.precision, null);
  assert.equal(d.candidate.recall, null);
  assert.equal(d.release, false);
});
test('total miss has zero recall and unknown precision', () => {
  const d = diagnose(sample(['overflow'], row(['overflow'])));
  assert.equal(d.candidate.recall, 0);
  assert.equal(d.candidate.precision, null);
  assert.deepEqual(d.pairs[0].lost, ['overflow']);
  assert.equal(d.candidate.missed, 1);
});
test('negative false positive is a regression', () => {
  const d = diagnose(sample([], row(), row([], 1)));
  assert.equal(d.candidate.clean, 0);
  assert.equal(d.candidate.negativeFP, 1);
  assert.equal(d.regressions, 1);
});
test('gaps and failed attempts never count as correct silence or disappear from usage', () => {
  for (const change of [{covered:[]}, {status:'EXECUTED_FAIL'}, {status:'INCONCLUSIVE'}, {status:'ENVIRONMENT_BLOCKED'}]) {
    const d = diagnose(sample([], row(), {...row(), ...change}));
    assert.equal(d.candidate.clean, 0);
    assert.equal(d.candidate.incomplete, 1);
    assert.equal(d.candidate.tokens, 47);
    assert.equal(d.candidate.repairs, 1);
    assert.equal(d.complete, false);
  }
});
test('an absent row does not become a miss, zero usage or clean outcome', () => {
  const s = sample(['a']);
  s.rows.pop();
  const d = diagnose(s);
  assert.equal(d.candidate.missing, 1);
  assert.equal(d.candidate.missed, 0);
  assert.equal(d.candidate.recall, null);
  assert.equal(d.candidate.tokens, null);
  assert.equal(d.candidate.observed.recall, null);
  assert.equal(d.candidate.observed.coverage, null);
  assert.equal(d.complete, false);
});
test('missing usage never becomes free, and known attempts remain accounted for', () => {
  const s = sample();
  s.repetitions = 2;
  s.rows.push(...s.rows.map(r => ({...r,rep:2,tokens:null})));
  const d = diagnose(s);
  assert.equal(d.candidate.calls, 4);
  assert.equal(d.candidate.tokens, null);
  assert.equal(d.candidate.recorded.tokens, 47);
  assert.equal(d.complete, false);
});
test('absent pairs do not manufacture costs or zero recall', () => {
  const s = sample(['a']);
  s.rows = [];
  s.repetitions = 3;
  const d = diagnose(s);
  assert.equal(d.candidate.missing, 3);
  assert.equal(d.best.missing, 3);
  assert.equal(d.best.observed.recall, null);
  assert.equal(d.best.tokens, null);
  assert.equal(d.complete, false);
});
test('equal totals cannot hide a lost ID or lost file', () => {
  const s = sample(['a','b'], row(['a']), row(['b']));
  s.cases[0].required.push('second');
  s.rows[1].covered = ['second'];
  const d = diagnose(s);
  assert.equal(d.regressions, 1);
  assert.deepEqual(d.pairs[0].lost,['a']);
  assert.deepEqual(d.pairs[0].lostCoverage,['file']);
});
test('repeated runs leave independent case count unchanged', () => {
  const s = sample();
  s.repetitions = 2;
  s.rows.push(...s.rows.map(r => ({...r,rep:2})));
  s.rows[3].fp = 1;
  const d = diagnose(s);
  assert.equal(d.revisions,1);
  assert.equal(d.regressions,1);
  assert.equal(d.pairs.length,2);
});
test('reject ambiguous, out-of-scope or impossible rows', () => {
  for (const mutate of [
    s => s.rows.push(s.rows[0]), s => s.cases.push(s.cases[0]),
    s => s.rows[1].matches.push('unknown'), s => s.rows[1].covered.push('other'),
    s => s.rows[1].matches.push('a','a'), s => s.rows[0].rep = 2,
    s => s.rows[1].arm = 'other', s => s.rows[0].repairs = 4,
    s => s.rows[1].status = 'unknown', s => s.rows[0].tokens = -1,
    s => s.rows[0].revision = 'b'.repeat(40), s => s.rows[0].fp = 1.5
  ]) {
    const s = sample(['a']);
    mutate(s);
    assert.throws(() => diagnose(s));
  }
});
