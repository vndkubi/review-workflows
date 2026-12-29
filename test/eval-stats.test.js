'use strict';
// Repeats, stability, paired statistics, the matrix runner and the blind
// labelling export: what turns eval runs into a measurement a person can
// trust (fake executor, no model calls).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { tmpDir, sh, write } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-stats-runs-');
process.env.ARW_EVAL_DIR = tmpDir('arw-stats-eval-');
process.env.ARW_WT_DIR = tmpDir('arw-stats-wt-');
process.env.ARW_ENV_FILE = path.join(tmpDir('arw-stats-env-'), '.env');
process.env.ARW_EXECUTOR_MODULE = path.join(__dirname, 'fixtures', 'fake-review-executor.js');

const evals = require('../src/lib/eval');
const stats = require('../src/lib/eval-stats');

function repoWithBugs() {
  const dir = tmpDir('arw-stats-repo-');
  // Pin only the synthetic commits. The evaluator and any other children
  // still inherit the real environment, including payment isolation.
  const commit = (message, date) => execFileSync('git', ['-c', 'core.autocrlf=false', 'commit', '-qam', message], {
    cwd: dir,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_COMMITTER_DATE: date,
    },
  });
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, 'billing/total.py', 'def total(items):\n    return sum(items)\n');
  sh(dir, ['add', '-A']);
  commit('base', '2020-01-01T00:00:00Z');
  const base = sh(dir, ['rev-parse', 'HEAD']);
  write(dir, 'billing/total.py', 'def total(items):\n    n = len(items) - 1  # BUG: off by one drops the last item\n    y = 2  # BUG: unclear rounding of totals\n    return sum(items[:n]) + y\n');
  commit('change totals', '2020-01-01T00:01:00Z');
  return { dir, base, head: sh(dir, ['rev-parse', 'HEAD']) };
}

function writeCases() {
  const r = repoWithBugs();
  fs.mkdirSync(path.join(process.env.ARW_EVAL_DIR, 'cases'), { recursive: true });
  fs.writeFileSync(path.join(process.env.ARW_EVAL_DIR, 'cases', 'totals.json'), JSON.stringify({ id: 'totals', repo: r.dir, base: r.base, head: r.head, expected: [{ id: 'E1', path: 'billing/total.py', lines: [2, 2], keywords: ['off by one'] }] }));
  return r;
}

// A wall-clock Git ID once triggered payment isolation in all four matrix
// cases. The test then exercised zero calls instead of the three-call budget.
test('the stats fixture keeps the same revisions under different Git clocks', () => {
  const saved = { author: process.env.GIT_AUTHOR_DATE, committer: process.env.GIT_COMMITTER_DATE };
  const at = (date) => {
    process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = date;
    const { base, head } = repoWithBugs();
    assert.equal(process.env.GIT_AUTHOR_DATE, date);
    assert.equal(process.env.GIT_COMMITTER_DATE, date);
    assert.notEqual(base, head);
    return { base, head };
  };
  try {
    assert.deepEqual(at('2026-12-30 02:22:51 +0700'), at('2026-12-30 02:22:34 +0700'));
  } finally {
    if (saved.author == null) delete process.env.GIT_AUTHOR_DATE;
    else process.env.GIT_AUTHOR_DATE = saved.author;
    if (saved.committer == null) delete process.env.GIT_COMMITTER_DATE;
    else process.env.GIT_COMMITTER_DATE = saved.committer;
  }
});

test('McNemar exact test on discordant pairs, two-sided', () => {
  assert.deepEqual(stats.mcnemar(0, 0), { b: 0, c: 0, p: 1 });
  // b=6, c=0: p = 2 * 0.5^6 = 0.03125
  assert.equal(stats.mcnemar(6, 0).p, 0.0313);
  assert.equal(stats.mcnemar(3, 3).p, 1);
});

test('bootstrap: deterministic with a fixed seed, CI around the observed difference', () => {
  const a = [{ found: 1, expected: 2 }, { found: 2, expected: 2 }, { found: 0, expected: 1 }];
  const b = [{ found: 2, expected: 2 }, { found: 2, expected: 2 }, { found: 1, expected: 1 }];
  const metric = (rows) => rows.reduce((n, r) => n + r.found, 0) / rows.reduce((n, r) => n + r.expected, 0);
  const one = stats.bootstrapDiff(a, b, metric, { n: 2000, seed: 7 });
  const two = stats.bootstrapDiff(a, b, metric, { n: 2000, seed: 7 });
  assert.deepEqual(one, two);
  assert.equal(one.est, 0.4);
  assert.ok(one.lo <= one.est && one.est <= one.hi);
});

test('stability: mean pairwise Jaccard of found labels and of finding anchors', () => {
  const run = (labels, anchors) => ({ id: 'c', details: { expected: labels.map((id) => ({ id, found: true })), findings: anchors.map(([p, s, e]) => ({ path: p, lines: [s, e] })) } });
  const s = stats.stability([[run(['E1', 'E2'], [['a.py', 10, 12]])], [run(['E1'], [['a.py', 11, 11], ['b.py', 1, 1]])]]);
  assert.equal(s.labels, 0.5); // {E1,E2} vs {E1}
  assert.equal(s.anchors, 0.5); // one shared anchor of two distinct
  assert.deepEqual(stats.stability([[run([], [])], [run([], [])]]), { labels: 1, anchors: 1, pairs: 1 });
});

test('--repeat k: each case k times in its own runs dir; mean, sd and stability on the card', async () => {
  writeCases();
  const { card, outDir } = await evals.runEval({ config: 'raw-prompt', label: 'rep', repeat: 2 });
  assert.equal(card.repeat, 2);
  assert.deepEqual(card.cases.map((s) => [s.id, s.repeat]), [['totals', 1], ['totals', 2]]);
  assert.notEqual(card.cases[0].run_dir, card.cases[1].run_dir);
  assert.ok(fs.existsSync(path.join(outDir, card.cases[1].run_dir, 'raw-review.json')));
  assert.deepEqual(card.repeats.recall, { mean: 1, sd: 0 });
  assert.deepEqual(card.stability, { labels: 1, anchors: 1, pairs: 1 });
  assert.equal(card.totals.found, 2, 'totals pool every repeat');
});

test('compare: McNemar and bootstrap CIs on the same labels; refused across tool versions', async () => {
  writeCases();
  const a = (await evals.runEval({ config: 'raw-prompt', label: 'a' })).card;
  const b = (await evals.runEval({ config: 'single-agent', label: 'b' })).card;
  const c = evals.compare(a.id, b.id);
  assert.equal(c.stats.tool_mismatch, null);
  assert.deepEqual([c.stats.mcnemar.b, c.stats.mcnemar.c], [0, 0]);
  assert.equal(c.stats.recall_diff.est, 0);
  assert.deepEqual(evals.compare(a.id, b.id).stats, c.stats, 'deterministic');
  assert.equal(c.stats.cases, 1);
  assert.equal(a.cases[0].inputs.diff_sha256, b.cases[0].inputs.diff_sha256);
  assert.match(a.cases[0].inputs.labels_sha256, /^[a-f0-9]{64}$/);
  const rawFile = path.join(process.env.ARW_EVAL_DIR, 'runs', a.id, a.cases[0].run_dir, 'raw-review.json');
  const raw = JSON.parse(fs.readFileSync(rawFile, 'utf8'));
  fs.writeFileSync(rawFile, JSON.stringify({ ...raw, base: 'f'.repeat(40) }));
  const mixed = evals.compare(a.id, b.id);
  assert.equal(mixed.stats.cases, 0);
  assert.equal(mixed.rows[0].excluded, 'revision mismatch');
  assert.deepEqual(mixed.rows[0].recall,[null,null]);
  assert.deepEqual(mixed.rows[0].newly_missed, []);
  fs.writeFileSync(rawFile, JSON.stringify(raw));
  // A run on other tool code is not compared statistically.
  const file = path.join(process.env.ARW_EVAL_DIR, 'runs', b.id, 'scorecard.json');
  const card = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...card, tool_sha256: 'f'.repeat(64) }));
  const refused = evals.compare(a.id, b.id);
  assert.match(refused.stats.tool_mismatch, /tool_sha256 differs/);
  assert.equal(refused.stats.mcnemar, undefined);
});

test('matrix: cells run one after another with their env; a budget stop keeps the partial scorecards', async () => {
  writeCases();
  fs.writeFileSync(path.join(process.env.ARW_EVAL_DIR, 'cases', 'again.json'), fs.readFileSync(path.join(process.env.ARW_EVAL_DIR, 'cases', 'totals.json'), 'utf8').replace('"totals"', '"again"'));
  const cells = [{ name: 'cheap-raw', config: 'raw-prompt', env: { CODEX_MODEL: 'cheap' } }, { name: 'cheap-single', config: 'single-agent', env: { CODEX_MODEL: 'cheap' } }];
  const res = await evals.runMatrix({ cells, label: 'm', budget: { calls: 3 } });
  assert.equal(res.cells[0].card.model, 'cheap');
  assert.deepEqual(res.cells.map(c => c.card.totals.calls), [2, 1]);
  for (const { card } of res.cells) {
    for (const row of card.cases) assert.equal(row.status, 'EXECUTED_PASS', row.error);
  }
  assert.equal(res.cells[0].card.cases.length, 2, 'the first cell completes (2 calls)');
  assert.equal(res.cells[1].card.cases.length, 1, 'stopped before the case that would pass the budget');
  assert.match(res.stopped, /budget: 3 model calls reached/);
  assert.equal(res.cells[1].card.stopped, res.stopped);
  assert.equal(process.env.CODEX_MODEL, undefined, 'the env is restored');
  assert.ok(fs.existsSync(path.join(process.env.ARW_EVAL_DIR, 'runs', res.cells[1].card.id, 'scorecard.json')));
});

test('blind export: every unlabelled finding shuffled with its source hidden; labels come back through labelFinding', async () => {
  writeCases();
  fs.rmSync(path.join(process.env.ARW_EVAL_DIR, 'cases', 'again.json'), { force: true });
  const { card } = await evals.runEval({ config: 'raw-prompt', label: 'blind' });
  const out = tmpDir('arw-blind-');
  const res = evals.blindExport([card.id], { out });
  const exported = JSON.parse(fs.readFileSync(path.join(out,'items.json'),'utf8'));
  assert.ok(exported[0].evidence.every(e => e.revision === 'head' && e.commit === card.cases[0].inputs.head));
  assert.equal(res.items, 1, 'the rounding finding is unlabelled');
  const items = JSON.parse(fs.readFileSync(path.join(out, 'items.json'), 'utf8'));
  assert.deepEqual(Object.keys(items[0]).sort(), ['blind_id', 'case', 'evidence', 'impact', 'severity', 'title', 'asis', 'tobe'].sort(), 'the case gives the labeller its repository and commits; nothing names a model or config');
  assert.ok(!JSON.stringify(items).includes(card.id), 'no run, model or config in the items');
  const key = JSON.parse(fs.readFileSync(path.join(out, 'key.json'), 'utf8'));
  assert.equal(key[items[0].blind_id].run, card.id);
  assert.notEqual(items[0].case,key[items[0].blind_id].case);
  assert.match(items[0].case,/^[a-f0-9-]{36}$/);
  assert.throws(() => evals.blindExport([card.id], { out: path.join(__dirname, '..', 'blind-out') }), /outside the repository/);
  fs.writeFileSync(path.join(out, 'labels.json'), JSON.stringify({ [items[0].blind_id]: 'fp' }));
  const applied = evals.blindImport({ key: path.join(out, 'key.json'), labels: path.join(out, 'labels.json') });
  assert.deepEqual(applied.map((a) => a.as), ['fp']);
  const after = evals.rescore(card.id);
  assert.equal(after.cases[0].fp, 1);
});
