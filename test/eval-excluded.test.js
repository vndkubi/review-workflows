'use strict';
// Incident: on 20261124-221513Z-anchor-luna-multi, martian-sentry-5 M1 ("the
// endpoint returns HttpResponse objects") was scored as missed, but the PR
// itself replaces HttpResponse with Response: at the reviewed head the code is
// already right, and the reviewer's "pass" was correct. A label a person finds
// wrong for the case's commits is kept with its reason, not deleted, and is
// left out of recall instead of counting as a miss.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');

process.env.ARW_EVAL_DIR = tmpDir('arw-excluded-eval-');
const evals = require('../src/lib/eval');

const REASON = 'the PR replaces HttpResponse with Response: the head is already right';
const finding = (id, file) => ({ id, severity: 'P2', title: `defect in ${file}`, asis: '', tobe: '', evidence: [{ kind: 'code', path: file, start_line: 1, end_line: 1, quote: 'x' }] });

function rawRun(findings) {
  const dir = tmpDir('arw-excluded-run-');
  fs.writeFileSync(path.join(dir, 'raw-review.json'), JSON.stringify({
    status: 'EXECUTED_PASS', findings, receipts: [{ model: 'fake', usage: { input_tokens: 1, output_tokens: 1 }, elapsed_ms: 1 }],
  }));
  return dir;
}

test('an excluded label needs its reason', () => {
  const labelErrors = (l) => evals.validateCase({ id: 'c', repo: '/nope', base: 'b', head: 'h', expected: [l] }).filter((e) => e.startsWith('expected[0]'));
  assert.deepEqual(labelErrors({ id: 'E1', path: 'a.py', excluded: REASON }), []);
  assert.equal(labelErrors({ id: 'E1', path: 'a.py', excluded: '' }).length, 1);
  assert.equal(labelErrors({ id: 'E1', path: 'a.py', excluded: true }).length, 1);
});

test('an excluded label is left out of recall and listed with its reason', () => {
  const repo = tmpDir('arw-excluded-repo-');
  const c = { id: 'c', repo, base: 'b', head: 'h', expected: [{ id: 'E1', path: 'a.py', excluded: REASON }, { id: 'E2', path: 'b.py' }] };
  const s = evals.scoreCase(c, rawRun([finding('F1', 'a.py')]));
  assert.equal(s.expected, 1);
  assert.equal(s.scored_expected, 1);
  assert.equal(s.recall, 0, 'only E2 is scored, and it was missed');
  assert.deepEqual(s.details.expected.map((e) => e.id), ['E2']);
  assert.deepEqual(s.excluded, [{ id: 'E1', reason: REASON }]);
  assert.equal(s.details.findings[0].verdict, 'unlabelled', 'a finding at an excluded label is not a true positive');

  const gap = evals.scoreCase(c, null);
  assert.equal(gap.expected, 1, 'a gap counts only the scored labels');

  const card = evals.finalize({ id: 'x', repeat: 1, tool_sha256: 'a'.repeat(64), started_at: 't', cases: [{ ...s, run_dir: 'cases/c' }] });
  const md = evals.renderScorecard(card);
  assert.match(md, /## Labels not scored/);
  assert.ok(md.includes(`c · E1: ${REASON}`));
});
