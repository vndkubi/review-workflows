'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, sh, write } = require('./helpers');

const evalRoot = tmpDir('arw-eval-v0-');
process.env.ARW_EVAL_DIR = evalRoot;
process.env.ARW_RUNS_DIR = tmpDir('arw-eval-v0-runs-');
process.env.ARW_WT_DIR = tmpDir('arw-eval-v0-wt-');
process.env.ARW_EXECUTOR_MODULE = path.join(__dirname, 'fixtures', 'fake-review-executor.js');

const stats = require('../src/lib/eval-stats');
const evals = require('../src/lib/eval');
const judge = require('../src/lib/eval-judge');
const { generateArchetypes } = require('../scripts/bench/generate-archetypes');

test('wilsonCI and fBeta compute calibrated intervals and weighted F-scores', () => {
  const ci = stats.wilsonCI(8, 10);
  assert.equal(ci.est, 0.8);
  assert.ok(ci.lo > 0.45 && ci.lo < 0.8);
  assert.ok(ci.hi > 0.8 && ci.hi < 0.98);
  assert.equal(stats.wilsonCI(0, 0), null);
  // F0.5 weights precision 2x; F2 weights recall 2x.
  const f05 = stats.fBeta(0.9, 0.5, 0.5);
  const f2 = stats.fBeta(0.9, 0.5, 2);
  assert.ok(f05 > f2, `expected F0.5 (${f05}) > F2 (${f2}) when precision > recall`);
  assert.equal(stats.fBeta(null, 0.5, 1), null);
});

test('generateArchetypes produces valid 4-archetype cases including clean negative-control PRs', () => {
  const out = tmpDir('arw-arch-bench-');
  const gen = generateArchetypes(out);
  assert.equal(gen.cases.length, 8);
  const archetypes = new Set(gen.cases.map((c) => c.archetype));
  assert.deepEqual([...archetypes].sort(), ['bff-lib', 'core-sdk', 'event-microservice', 'polyglot-monorepo']);
  assert.equal(gen.cases.filter((c) => c.clean).length, 4, 'one clean PR per archetype');
  for (const c of gen.cases) {
    assert.deepEqual(evals.validateCase(c), [], `${c.id} should pass validateCase`);
  }
});

test('clean negative-control PR measures false-alarm rate and per-archetype totals', async () => {
  const dir = tmpDir('arw-clean-repo-');
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, 'calc.py', 'def add(a, b):\n    return a + b\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = sh(dir, ['rev-parse', 'HEAD']);
  write(dir, 'calc.py', 'def add(a, b):\n    # BUG: pretend alarm on clean pr\n    return a + b\n');
  sh(dir, ['commit', '-q', '-am', 'clean change']);
  const head = sh(dir, ['rev-parse', 'HEAD']);

  fs.mkdirSync(path.join(evalRoot, 'cases'), { recursive: true });
  fs.writeFileSync(path.join(evalRoot, 'cases', 'clean1.json'), JSON.stringify({
    id: 'clean1',
    archetype: 'core-sdk',
    clean: true,
    repo: dir,
    base,
    head,
    expected: [],
    not_expected: [],
  }));

  const { card, outDir } = await evals.runEval({ only: ['clean1'], config: 'raw-prompt', label: 'clean-check' });
  assert.equal(card.totals.clean_cases, 1);
  assert.equal(card.totals.clean_alarm_cases, 1);
  assert.equal(card.totals.clean_false_alarm_rate, 1);
  assert.equal(card.totals.by_archetype['core-sdk'].clean_cases, 1);
  const md = fs.readFileSync(path.join(outDir, 'scorecard.md'), 'utf8');
  assert.match(md, /clean negative-control PRs: 1\/1 triggered false alarms/);
  assert.match(md, /## By archetype/);
});

test('eval-judge enforces cross-family model check and double-swap position calibration', async () => {
  assert.throws(() => judge.assertCrossFamily('gpt-6-luna', 'gpt-6.1-sol'), /same-family judge refused/);
  assert.doesNotThrow(() => judge.assertCrossFamily('gpt-6-luna', 'claude-sonnet-4-6'));
  assert.doesNotThrow(() => judge.assertCrossFamily('gpt-6-luna', 'gpt-6.1-sol', { allowSameFamily: true }));

  // Double-swap: pair 1 is consistent (A wins both ways), pair 2 flips (position bias -> tie, flip_rate 50% -> audit fails).
  const execFlip = async ({ label }) => {
    if (label === 'pair-p1-ab') return { output: '{"winner":"A","reason":"better"}' };
    if (label === 'pair-p1-ba') return { output: '{"winner":"B","reason":"better"}' };
    // Position-biased judge always picks slot A!
    return { output: '{"winner":"A","reason":"first slot"}' };
  };
  const res = await judge.judgePairwise(
    [{ id: 'p1', a: 'bug A', b: 'noise B' }, { id: 'p2', a: 'foo', b: 'bar' }],
    { executor: execFlip, judgeModel: 'claude-sonnet-4-6', reviewerModel: 'gpt-6-luna' },
  );
  assert.equal(res.flips, 1);
  assert.equal(res.flip_rate, 0.5);
  assert.equal(res.audit_passed, false);
  assert.equal(res.results[0].winner, 'A');
  assert.equal(res.results[1].winner, 'tie');
});
