'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tmpDir } = require('./helpers');
const base = tmpDir('arw-diagnostics-');
process.env.ARW_EVAL_DIR = base;
const { writeJsonAtomic } = require('../src/lib/util');
const evals = require('../src/lib/eval');
const root = path.join(base, 'runs', 'sample');
const row = {
  id: 'demo', status: 'EXECUTED_PASS', expected: 5, repeat: 1,
  details: {
    expected: [
      { id: 'A', found: true, by: ['F1', 'F2'], approx: true },
      { id: 'B', found: true, by: ['F1'] },
      { id: 'C', found: true, by: ['F1'] },
      { id: 'D', found: false, near: ['F3'], withdrawn_by: ['W'] },
      { id: 'E', found: false, near: ['F3'] },
    ],
    findings: ['F1', 'F2', 'F3'].map(id => ({ id })),
  },
};
const gap = { id: 'empty', status: 'NO_RESULT', expected: 2, scored_expected: 0 };
writeJsonAtomic(path.join(root, 'scorecard.json'), {
  id: 'sample', totals: { found: 6, scored_expected: 10, expected: 12, recall: 0.6 },
  cases: [row, { ...row, repeat: 2, run_dir: 'second' }, gap],
});
test('audit reassigns overlapping matches per repeat, preserves official totals, and excludes gaps', () => {
  const audit = evals.auditEvalRun('sample');
  const a = audit.calibration;
  assert.equal(audit.totals.recall, 0.6);
  assert.equal(a.one_to_one_hits, 4);
  assert.equal(a.one_to_one_recall, 0.4);
  assert.equal(a.distinct_matched_findings, 4);
  assert.equal(a.distinct_near_findings, 2);
  assert.equal(a.near_labels, 4);
  assert.equal(a.gaps, 1);
  for (const code of ['MULTI_LABEL_HIT', 'MULTI_FINDING_HIT', 'SHARED_NEAR_MISS', 'APPROX_MATCH']) {
    assert.deepEqual(a.warnings.filter(w => w.code === code).map(w => w.repeat), [1, 2]);
    assert.match(evals.renderAudit(audit), new RegExp(code));
  }
});
test('old scorecards with missing edges do not fabricate zero recall or clean results', () => {
  writeJsonAtomic(path.join(base, 'runs', 'old', 'scorecard.json'), {
    cases: [{ id: 'legacy', expected: 3, found: 2 }, gap],
  });
  assert.equal(evals.auditEvalRun('old').calibration.one_to_one_recall, null);
  assert.equal(evals.diagnoseEvalRun('old').cases[0].missing_labels, 3);
  assert.equal(evals.diagnoseEvalRun('old').cases[1].gap, true);
});
test('diagnosis distinguishes a recorded withdrawal from proximity and respects case filters', () => {
  const report = evals.diagnoseEvalRun('sample', 'demo');
  assert.equal(report.cases.length, 2);
  const [d, e] = report.cases[0].misses;
  assert.equal(d.attribution, 'REDTEAM_LOSS');
  assert.deepEqual(d.withdrawn_by, ['W']);
  assert.equal(e.attribution, 'UNKNOWN');
  assert.deepEqual(e.near, ['F3']);
  assert.throws(() => evals.diagnoseEvalRun('sample', 'absent'), /no case/);
  assert.match(evals.renderDiagnosis(report), /UNKNOWN/);
});
test('only the referenced validation contributes job evidence, never a label-level guess', () => {
  const dir = path.join(root, 'second', 'review');
  const pointer = { context_id: 'abc', context_digest: 'abc123' };
  writeJsonAtomic(path.join(dir, 'context.json'), pointer);
  const file = path.join(dir, 'revisions', 'abc', 'validation.json');
  const job = { unit_id: 'B1', role: 'technical', status: 'EXECUTED_FAIL', errors: ['budget exceeded: 10 model calls'] };
  writeJsonAtomic(file, { ...pointer, context_digest: 'other', jobs: [job] });
  assert.equal(evals.diagnoseEvalRun('sample').cases[1].trace.status, 'MISMATCH');
  writeJsonAtomic(file, { ...pointer, jobs: [job] });
  const c = evals.diagnoseEvalRun('sample').cases[1];
  assert.equal(c.trace.jobs[0].signal, 'BUDGET_GAP');
  assert.equal(c.misses[1].attribution, 'UNKNOWN');
});
test('diagnose CLI returns JSON for one case including all repeats', () => {
  const p = spawnSync(process.execPath, ['src/cli/arw.js', 'eval', 'diagnose', 'sample', '--case', 'demo', '--json'], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout).cases.map(c => c.repeat), [1, 2]);
});

test('stage signals expose rejected, hidden and rescored candidates without inventing an attribution', () => {
  const runId = 'stages';
  const expected = [
    { id:'V', found:false, rejected_by:[{id:'F1',attempt:'attempts/T-1'}] },
    { id:'S', found:false, aliased_by:['F2'] },
    { id:'A', found:false, near:['F3'] },
  ];
  writeJsonAtomic(path.join(base,'runs',runId,'scorecard.json'), { id:runId, cases:[{id:'sample',expected:3,details:{expected}}] });
  const report = evals.diagnoseEvalRun(runId);
  const [v,s,a] = report.cases[0].misses;
  assert.equal(v.attribution,'VALIDATION_LOSS');
  assert.equal(s.attribution,'SYNTHESIS_LOSS');
  assert.equal(a.attribution,'UNKNOWN');
  assert.match(evals.renderDiagnosis(report), /attempts\/T-1/);
});

test('a validation error records the attempt but never awards a hit', () => {
  const dir = path.join(base,'attempts-run');
  const rev = path.join(dir,'review','revisions','abc');
  writeJsonAtomic(path.join(dir,'review','context.json'),{context_id:'abc'});
  writeJsonAtomic(path.join(rev,'validation.json'),{status:'EXECUTED_FAIL',jobs:[],findings:[]});
  writeJsonAtomic(path.join(rev,'receipts.json'),{'packets/technical/T.json':[{attempt_dir:'attempts/T-1',validation_errors:1}]});
  writeJsonAtomic(path.join(rev,'attempts','T-1','raw-candidate.txt'),{findings:[
    {id:'F1',evidence:[{kind:'code',path:'x.java',start_line:2,end_line:2}]},
  ]});
  const score = evals.scoreCase({id:'demo',repo:dir,expected:[{id:'E',path:'x.java',lines:[2,2]}]},dir);
  assert.equal(score.found,0);
  assert.deepEqual(score.details.expected[0].rejected_by,[{id:'F1',attempt:'attempts/T-1'}]);
});

test('a renamed run keeps its directory ID and compares paths only at matching revisions', () => {
  const { sha256Value } = require('../src/lib/util');
  const { planDigest } = require('../src/lib/freeze');
  const plan = { units: [{ id: 'U', covers: ['file:x.js'] }] };
  const body = { source: { base_sha: 'a', head_sha: 'b', reviewable: ['x.js'] }, plan_sha256: planDigest(plan) };
  const pointer = { context_id: '123', context_digest: sha256Value(body) };
  const dir = path.join(base, 'runs', 'renamed');
  const rev = path.join(dir, 'demo', 'review', 'revisions', '123');
  writeJsonAtomic(path.join(dir, 'scorecard.json'), { id: 'former', cases: [{ ...row, run_dir: 'demo' }] });
  writeJsonAtomic(path.join(dir, 'demo', 'review', 'context.json'), pointer);
  writeJsonAtomic(path.join(rev, 'context.json'), { ...body, ...pointer });
  writeJsonAtomic(path.join(rev, 'units.json'), plan);
  writeJsonAtomic(path.join(rev, 'validation.json'), { ...pointer, jobs: [] });
  const file = path.join(base, 'cases', 'demo.json');
  const def = { id: 'demo', base: 'a', head: 'b', expected: [{ id: 'D', path: 'x.js' }] };
  writeJsonAtomic(file, def);
  const report = evals.diagnoseEvalRun('renamed');
  assert.equal(report.run_id, 'renamed');
  assert.equal(report.stored_run_id, 'former');
  assert.deepEqual(report.cases[0].misses[0].current_scope, [{ path: 'x.js', reviewable: true, units: ['U'] }]);
  writeJsonAtomic(file, { ...def, base: 'different' });
  const changed = evals.diagnoseEvalRun('renamed').cases[0];
  assert.equal(changed.trace.case_revision, 'MISMATCH');
  assert.equal(changed.misses[0].current_scope, undefined);
});
