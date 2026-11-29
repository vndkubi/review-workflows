'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, sh, write } = require('./helpers');

const evalBase = tmpDir('arw-eval-audit-');
process.env.ARW_EVAL_DIR = evalBase;

const evals = require('../src/lib/eval');
const prompts = require('../src/lib/prompts');
const { freezeContext } = require('../src/lib/freeze');
const { writeJsonAtomic, ensureDir } = require('../src/lib/util');
const git = require('../src/lib/git');

test('auditEvalRun summarizes near_found with link commands, unit yield, red-team distribution, and repair rate', () => {
  const runId = '20261129-test-audit';
  const runRoot = ensureDir(path.join(evalBase, 'runs', runId));
  const caseRel = 'cases/demo-case/runs/prs/local__demo__1';
  const revDir = ensureDir(path.join(runRoot, caseRel, 'review', 'revisions', 'ctx1'));

  writeJsonAtomic(path.join(evalBase, 'cases', 'demo-case.json'), {
    id: 'demo-case',
    repo: '/tmp/demo',
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    expected: [
      { id: 'M1', prose: 'Timestamp 0 treated as absent in validator', paths: ['src/v.py'] },
    ],
  });

  writeJsonAtomic(path.join(revDir, 'receipts.json'), {
    'packets/technical/B1.json': [
      { label: 'B1-technical', attempt: 1, validation_errors: 1 },
      { label: 'B1-technical', attempt: 2, validation_errors: 0 },
    ],
    'packets/business/B1.json': [
      { label: 'B1-business', attempt: 1, validation_errors: 0 },
    ],
  });
  writeJsonAtomic(path.join(revDir, 'rebuttals', 'B1-business-F1.json'), { verdict: 'FINDING_STANDS' });
  writeJsonAtomic(path.join(revDir, 'rebuttals', 'B1-technical-F1.json'), { verdict: 'FINDING_WITHDRAWN' });

  writeJsonAtomic(path.join(runRoot, 'scorecard.json'), {
    id: runId,
    totals: { expected: 1, found: 0, near_found: 1, recall: 0, recall_upper: 1, tp: 0, fp: 0, unlabelled: 2, precision_range: { lo: 0, hi: 1 } },
    cases: [
      {
        id: 'demo-case',
        repeat: 1,
        status: 'EXECUTED_PASS',
        run_dir: caseRel,
        details: {
          expected: [{ id: 'M1', found: false, by: [], near: ['B1-business-F1'] }],
          findings: [
            { id: 'B1-business-F1', severity: 'P2', label: 'SUSPECTED', title: 'age=0 and timestamp=0 accepted together', path: 'src/v.py', lines: [10, 14], verdict: 'unlabelled', labels: [] },
            { id: 'B1-technical-F1', severity: 'P3', label: 'SUSPECTED', title: 'Minor nit', path: 'src/v.py', lines: [20, 22], verdict: 'unlabelled', labels: [] },
          ],
        },
      },
    ],
  });

  const audit = evals.auditEvalRun(runId);
  assert.equal(audit.near_misses.length, 1);
  assert.equal(audit.near_misses[0].case_id, 'demo-case');
  assert.equal(audit.near_misses[0].label_id, 'M1');
  assert.match(audit.near_misses[0].candidates[0].link_cmd, /eval label --run 20261129-test-audit --case demo-case --finding B1-business-F1 --as tp --to M1/);
  assert.equal(audit.redteam.FINDING_STANDS, 1);
  assert.equal(audit.redteam.FINDING_WITHDRAWN, 1);
  assert.equal(audit.repairs.total_calls, 3);
  assert.equal(audit.repairs.repair_calls, 1);
  assert.equal(audit.by_unit['B-business'].unlabelled, 1);
  assert.equal(audit.by_unit['B-technical'].unlabelled, 1);

  const text = evals.renderAudit(audit);
  assert.match(text, /NEAR MISSES \(1\)/);
  assert.match(text, /Red-team:/);
  assert.match(text, /Repairs:/);
});

test('packetPrompt injects HIGH-RISK HOTSPOT MANDATE for boosted or fix-churn hotspot units', () => {
  const dir = tmpDir('arw-hotspot-prompt-');
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, 'src/a.py', 'def f():\n    return 1\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = git.revParse(dir, 'HEAD');
  write(dir, 'src/a.py', 'def f():\n    return 2\n');
  sh(dir, ['commit', '-q', '-am', 'head']);
  const head = git.revParse(dir, 'HEAD');
  const runDir = tmpDir('arw-hotspot-run-');
  const unit = {
    id: 'B1',
    kind: 'business',
    desc: 'hot module',
    roles: ['technical'],
    covers: ['file:src/a.py'],
    depends_on: [],
    effort_boost: true,
    hotspots: [{ path: 'src/a.py', fixes: 5, partners: ['src/b.py'] }],
  };
  const context = freezeContext({
    runDir,
    checkout: dir,
    base,
    head,
    changed: git.changedFiles(dir, base, head),
    reviewable: ['src/a.py'],
    patch: git.diffPatch(dir, base, head),
    review: { units: [unit], required_coverage: ['file:src/a.py'] },
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });
  const prompt = prompts.packetPrompt(runDir, context, { unit, role: 'technical', dependencyRefs: [], packetPaths: [] });
  assert.match(prompt, /HIGH-RISK HOTSPOT MANDATE/);
  assert.match(prompt, /src\/a\.py/);
  assert.match(prompt, /src\/b\.py/);
});
