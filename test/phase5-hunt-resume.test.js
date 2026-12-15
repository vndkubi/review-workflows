'use strict';
// Phase 5B TDD: Risk-Focused V0 (ARW_HUNT_SCOPE=top-risk|all) & Resumable Eval (arw eval resume).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo, write } = require('./helpers');

// Set isolated eval/runs/wt dirs BEFORE requiring eval.js / runs.js.
const EVAL_DIR = tmpDir('arw-p5b-eval-');
process.env.ARW_EVAL_DIR = EVAL_DIR;
process.env.ARW_RUNS_DIR = tmpDir('arw-p5b-runs-');
process.env.ARW_WT_DIR = tmpDir('arw-p5b-wt-');

const { huntUnits, buildUnits } = require('../src/lib/plan');
const evals = require('../src/lib/eval');

test('5B.1 huntUnits uses 1 risk-focused V0 over top-25 riskiest files when ARW_PLAIN_REVIEW=on and >25 files', () => {
  const files = [
    ...Array.from({ length: 30 }, (_, i) => `ui/View${String(i).padStart(2, '0')}.tsx`),
    ...Array.from({ length: 10 }, (_, i) => `auth/Guard${String(i).padStart(2, '0')}.java`),
    ...Array.from({ length: 5 }, (_, i) => `billing/Pay${String(i).padStart(2, '0')}.java`),
  ];
  const risks = new Map();
  for (const f of files) {
    if (f.startsWith('billing/')) risks.set(f, 500);
    else if (f.startsWith('auth/')) risks.set(f, 300);
    else risks.set(f, 10);
  }

  // Default ARW_HUNT_SCOPE=top-risk with ARW_PLAIN_REVIEW=on -> 1 V0 (top 25) + 1 P0 (all 45).
  const topUnits = huntUnits(files, { ARW_PLAIN_REVIEW: 'on' }, { risks });
  const v0s = topUnits.filter((u) => u.id.startsWith('V0'));
  const p0 = topUnits.find((u) => u.id === 'P0');
  assert.equal(v0s.length, 1, `expected single V0, got ${v0s.map((u) => u.id).join(', ')}`);
  assert.equal(v0s[0].id, 'V0');
  assert.equal(v0s[0].hunt_scope, 'top-risk');
  const v0Files = v0s[0].covers.filter((c) => c.startsWith('file:')).map((c) => c.slice(5));
  assert.equal(v0Files.length, 25);
  // Every billing/ and auth/ file (15 total) MUST be inside top-25!
  for (const hi of files.filter((f) => f.startsWith('billing/') || f.startsWith('auth/'))) {
    assert.ok(v0Files.includes(hi), `expected high-risk file ${hi} in top-risk V0`);
  }
  assert.ok(p0, 'expected P0 unit');
  assert.equal(p0.covers.filter((c) => c.startsWith('file:')).length, 45, 'P0 still covers all 45 files');

  // ARW_HUNT_SCOPE=all -> splits V0_1, V0_2 + P0.
  const allUnits = huntUnits(files, { ARW_PLAIN_REVIEW: 'on', ARW_HUNT_SCOPE: 'all' }, { risks });
  assert.deepEqual(
    allUnits.filter((u) => u.id.startsWith('V0')).map((u) => u.id),
    ['V0_1', 'V0_2'],
  );

  // ARW_PLAIN_REVIEW=off -> splits V0_1, V0_2 regardless of ARW_HUNT_SCOPE.
  const noPlainUnits = huntUnits(files, { ARW_PLAIN_REVIEW: 'off', ARW_HUNT_SCOPE: 'top-risk' }, { risks });
  assert.deepEqual(
    noPlainUnits.filter((u) => u.id.startsWith('V0')).map((u) => u.id),
    ['V0_1', 'V0_2'],
  );

  // buildUnits forwards risks to huntUnits.
  const prevPlain = process.env.ARW_PLAIN_REVIEW;
  process.env.ARW_PLAIN_REVIEW = 'on';
  try {
    const built = buildUnits(
      { units: [{ id: 'T1', kind: 'technical', desc: 'all', files, items: [] }] },
      files,
      null,
      { risks },
    );
    const bv0 = built.units.filter((u) => u.id.startsWith('V0'));
    assert.equal(bv0.length, 1);
    assert.equal(bv0[0].id, 'V0');
    assert.ok(bv0[0].covers.includes('file:billing/Pay00.java'));
  } finally {
    if (prevPlain === undefined) delete process.env.ARW_PLAIN_REVIEW;
    else process.env.ARW_PLAIN_REVIEW = prevPlain;
  }
});

test('5B.2 resumeEval re-runs only NO_RESULT and unrun cases in the same caseDir, reusing accepted packets on disk', async () => {
  const repo = makeRepo();
  // Create 3 eval cases pointing to the fixture repo.
  for (const id of ['case-done', 'case-timeout', 'case-unrun']) {
    evals.writeCase({
      id,
      repo: repo.dir,
      base: repo.base,
      head: repo.head,
      expected: [
        {
          id: 'E1',
          path: 'src/main/java/com/acme/OrderService.java',
          lines: [8, 10],
          keywords: ['boundary', 'discount'],
        },
      ],
    }, { force: true });
  }

  // Stand-in CLI script that logs invocations and writes a minimal raw-review.json
  // while checking if a sentinel file already existed in ARW_RUNS_DIR (proving
  // resume reuses the exact same caseDir / runs directory!).
  const invokedFile = path.join(EVAL_DIR, 'invoked.jsonl');
  const fakeArw = path.join(EVAL_DIR, 'fake-arw.js');
  fs.writeFileSync(fakeArw, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const outIdx = process.argv.indexOf('--out');
const outDir = outIdx > 0 ? process.argv[outIdx + 1] : null;
const baseIdx = process.argv.indexOf('--base');
const headIdx = process.argv.indexOf('--head');
const base = baseIdx > 0 ? process.argv[baseIdx + 1] : undefined;
const head = headIdx > 0 ? process.argv[headIdx + 1] : undefined;
const runsDir = process.env.ARW_RUNS_DIR;
const sentinelExists = fs.existsSync(path.join(runsDir, 'sentinel.txt'));
fs.appendFileSync(${JSON.stringify(invokedFile)}, JSON.stringify({ argv: process.argv.slice(2), runsDir, sentinelExists }) + '\\n');
if (outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'raw-review.json'), JSON.stringify({
    base,
    head,
    status: 'EXECUTED_PASS',
    receipts: [{ usage: { input_tokens: 100, output_tokens: 20 }, elapsed_ms: 50 }],
    findings: [{
      id: 'R1',
      severity: 'P2',
      category: 'defect',
      title: 'Boundary discount bug',
      asis: 'strict >',
      tobe: '>=',
      impact: 'wrong',
      evidence: [{ kind: 'code', path: 'src/main/java/com/acme/OrderService.java', start_line: 8, end_line: 9, quote: 'if (member && total.compareTo(THRESHOLD) > 0) {' }],
    }],
  }));
}
process.exit(0);
`);

  // Seed an incomplete eval run: case-done PASS, case-timeout NO_RESULT (with sentinel in runs/), case-unrun missing (stopped).
  const runId = '20261130-000000Z-resume-test';
  const outDir = path.join(EVAL_DIR, 'runs', runId);
  const doneRawDir = path.join(outDir, 'cases', 'case-done', 'raw');
  fs.mkdirSync(doneRawDir, { recursive: true });
  fs.writeFileSync(path.join(doneRawDir, 'raw-review.json'), JSON.stringify({
    status: 'EXECUTED_PASS',
    receipts: [{ usage: { input_tokens: 50, output_tokens: 10 }, elapsed_ms: 10 }],
    findings: [],
  }));
  // Seed sentinel inside case-timeout/runs/ to prove resume reuses the exact same runs dir!
  const timeoutRunsDir = path.join(outDir, 'cases', 'case-timeout', 'runs');
  fs.mkdirSync(timeoutRunsDir, { recursive: true });
  fs.writeFileSync(path.join(timeoutRunsDir, 'sentinel.txt'), 'prior-accepted-packet');

  const seedCard = {
    id: runId,
    label: 'resume-test',
    started_at: '2026-11-30T00:00:00.000Z',
    finished_at: '2026-11-30T01:00:00.000Z',
    tool_sha256: '0'.repeat(64),
    arw_commit: 'abc1234',
    model: 'gpt-6-luna',
    judge_model: null,
    effort: null,
    executor: 'custom',
    config: 'raw-prompt',
    prices: null,
    repeat: 1,
    planned_cases: ['case-done', 'case-timeout', 'case-unrun'],
    stopped: 'usage limit; not run: case-unrun',
    quota_waits: [],
    cases: [
      { ...evals.scoreCase(evals.loadCases({ only: ['case-done'] })[0], doneRawDir), repeat: 1, exit_code: 0, wall_ms: 10, run_dir: 'cases/case-done/raw' },
      { ...evals.scoreCase(evals.loadCases({ only: ['case-timeout'] })[0], null), repeat: 1, exit_code: null, wall_ms: 3600000, run_dir: null, error: 'timed out' },
    ],
    totals: null,
  };
  evals.finalize(seedCard);
  fs.writeFileSync(path.join(outDir, 'scorecard.json'), JSON.stringify(seedCard, null, 2));

  assert.equal(typeof evals.resumeEval, 'function', 'evals.resumeEval must be exported');
  const res = await evals.resumeEval(runId, { arw: fakeArw, timeoutMs: 30000 });
  assert.equal(res.resumed, 2, 'should resume case-timeout and case-unrun only');
  assert.equal(res.card.stopped, null, 'stopped reason cleared after completion');
  assert.equal(res.card.cases.length, 3);
  assert.equal(res.card.totals.completed, 3);
  assert.equal(res.card.totals.gaps, 0);
  assert.equal(res.card.totals.found, 2);

  const invocations = fs.readFileSync(invokedFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(invocations.length, 2, 'case-done must NOT be re-run');
  const timeoutInv = invocations.find((x) => x.runsDir.includes('case-timeout'));
  assert.ok(timeoutInv, 'case-timeout must be invoked');
  assert.equal(timeoutInv.sentinelExists, true, 'resume must reuse the exact same caseDir/runs directory');
  assert.ok(invocations.some((x) => x.runsDir.includes('case-unrun')), 'case-unrun must be invoked');

  // Verify scorecard.json and scorecard.md were rewritten on disk.
  const saved = JSON.parse(fs.readFileSync(path.join(outDir, 'scorecard.json'), 'utf8'));
  assert.equal(saved.totals.completed, 3);
  assert.ok(fs.existsSync(path.join(outDir, 'scorecard.md')));
});

test('5B.3 resumeEval on legacy scorecard with --case partial resume preserves remaining unrun cases for a later resume', async () => {
  const repo = makeRepo();
  for (const id of ['leg-done', 'leg-b', 'leg-c']) {
    evals.writeCase({
      id,
      repo: repo.dir,
      base: repo.base,
      head: repo.head,
      clean: true,
      expected: [],
    }, { force: true });
  }
  const fakeArw = path.join(EVAL_DIR, 'fake-arw-leg.js');
  fs.writeFileSync(fakeArw, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const outIdx = process.argv.indexOf('--out');
const outDir = outIdx > 0 ? process.argv[outIdx + 1] : null;
if (outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'raw-review.json'), JSON.stringify({
    status: 'EXECUTED_PASS',
    receipts: [{ usage: { input_tokens: 10, output_tokens: 5 }, elapsed_ms: 10 }],
    findings: [],
  }));
}
process.exit(0);
`);

  const runId = '20261130-000001Z-legacy-partial';
  const outDir = path.join(EVAL_DIR, 'runs', runId);
  const doneRaw = path.join(outDir, 'cases', 'leg-done', 'raw');
  fs.mkdirSync(doneRaw, { recursive: true });
  fs.writeFileSync(path.join(doneRaw, 'raw-review.json'), JSON.stringify({ status: 'EXECUTED_PASS', receipts: [], findings: [] }));

  // Legacy scorecard: NO planned_cases field, only stopped string naming leg-b and leg-c.
  const seedCard = {
    id: runId,
    label: 'legacy-partial',
    started_at: '2026-11-30T00:00:00.000Z',
    finished_at: '2026-11-30T00:10:00.000Z',
    tool_sha256: '0'.repeat(64),
    arw_commit: 'abc1234',
    model: 'gpt-6-luna',
    judge_model: null,
    effort: null,
    executor: 'custom',
    config: 'raw-prompt',
    prices: null,
    repeat: 1,
    stopped: 'usage limit until 2026-11-30T05:00:00.000Z; not run: leg-b, leg-c',
    quota_waits: [],
    cases: [
      { ...evals.scoreCase(evals.loadCases({ only: ['leg-done'] })[0], doneRaw), repeat: 1, exit_code: 0, wall_ms: 10, run_dir: 'cases/leg-done/raw' },
    ],
    totals: null,
  };
  evals.finalize(seedCard);
  fs.writeFileSync(path.join(outDir, 'scorecard.json'), JSON.stringify(seedCard, null, 2));

  // Partial resume of only leg-b: leg-c must NOT be lost!
  const first = await evals.resumeEval(runId, { only: ['leg-b'], arw: fakeArw, timeoutMs: 30000 });
  assert.equal(first.resumed, 1);
  assert.equal(first.card.cases.length, 2);

  // Subsequent full resume must still discover and run leg-c!
  const second = await evals.resumeEval(runId, { arw: fakeArw, timeoutMs: 30000 });
  assert.equal(second.resumed, 1, 'remaining unrun case leg-c must not be forgotten after partial --case resume');
  assert.equal(second.card.cases.length, 3);
  assert.equal(second.card.stopped, null);
});
