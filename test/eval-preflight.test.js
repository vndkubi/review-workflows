'use strict';
// Incident: martian-keycloak-36880 (and 5 sibling Martian cases) had a declared
// base not an ancestor of head. Local/raw review used merge-base while audit
// checked declared base, excluding 124.59M+ tokens of EXECUTED_PASS runs, while
// cases without a merge-base (mindustry-4eed142c) crashed only after eval start.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, sh, write } = require('./helpers');

const evalBase = tmpDir('arw-eval-preflight-');
process.env.ARW_EVAL_DIR = evalBase;

const evals = require('../src/lib/eval');
const git = require('../src/lib/git');
const { comparableDiff } = require('../src/lib/eval-patch');
const { sha256, writeJsonAtomic, ensureDir } = require('../src/lib/util');
const audit = require('../scripts/quality/audit');

function initRepo(prefix) {
  const dir = tmpDir(prefix);
  sh(dir, ['init', '-q', '-b', 'main']);
  sh(dir, ['config', 'user.email', 'test@example.com']);
  sh(dir, ['config', 'user.name', 'Test User']);
  write(dir, 'src/app.js', 'function calc(x) {\n  return x + 1;\n}\nmodule.exports = { calc };\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'root']);
  return dir;
}

test('C01: divergent base resolves effective merge-base across preflight, scoreCase, and audit', () => {
  const repo = initRepo('arw-div-repo-');
  const mergeBase = git.revParse(repo, 'HEAD');
  // Branch PR off mergeBase
  sh(repo, ['checkout', '-q', '-b', 'pr']);
  write(repo, 'src/app.js', 'function calc(x) {\n  return x * 2;\n}\nmodule.exports = { calc };\n');
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '-m', 'pr change']);
  const head = git.revParse(repo, 'HEAD');
  // Advance main independently so declared base is NOT an ancestor of head
  sh(repo, ['checkout', '-q', 'main']);
  write(repo, 'src/unrelated.js', 'exports.noise = 1;\n');
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '-m', 'main moves ahead']);
  const declaredBase = git.revParse(repo, 'HEAD');
  assert.notEqual(declaredBase, mergeBase);

  const c = {
    id: 'div-case',
    repo,
    base: declaredBase,
    head,
    expected: [{ id: 'E1', path: 'src/app.js', lines: [2, 2] }],
    not_expected: [],
    clean: false,
  };
  assert.equal(typeof evals.preflightCase, 'function', 'eval.preflightCase must exist');
  const pre = evals.preflightCase(c);
  assert.equal(pre.ok, true, JSON.stringify(pre));
  assert.equal(pre.requested_base, declaredBase);
  assert.equal(pre.effective_base, mergeBase);
  assert.equal(pre.base, mergeBase);
  assert.equal(pre.head, head);
  assert.equal(pre.base_resolution, 'merge-base-v1');
  const expectedPatch = git.diffPatch(repo, mergeBase, head);
  assert.equal(pre.diff_sha256, sha256(expectedPatch));
  assert.equal(pre.comparable_sha256, comparableDiff(expectedPatch));

  // Verify audit inventory & inspectRun accept effective_base and verify base quotes at effective_base
  const caseDir = ensureDir(path.join(tmpDir('arw-audit-cases-')));
  writeJsonAtomic(path.join(caseDir, 'div-case.json'), c);
  const inv = audit.inventory(caseDir);
  const entry = inv.get('div-case');
  assert.equal(entry.info.effective_base, mergeBase);
  assert.equal(entry.info.diff, comparableDiff(expectedPatch));

  // Synthetic raw run executed on effective_base (mergeBase) with a base quote must be ELIGIBLE
  const runRoot = tmpDir('arw-audit-run-');
  const rawDir = ensureDir(path.join(runRoot, 'cases', 'div-case', 'raw'));
  writeJsonAtomic(path.join(rawDir, 'raw-review.json'), {
    base: mergeBase,
    head,
    status: 'EXECUTED_PASS',
    model: 'gpt-6-luna',
    effort: 'high',
    diff_sha256: sha256(expectedPatch),
    comparable_sha256: comparableDiff(expectedPatch),
    findings: [{
      id: 'R1',
      severity: 'P2',
      title: 'Changed formula',
      asis: 'return x * 2;',
      tobe: 'return x + 1;',
      impact: 'wrong value',
      evidence: [
        { kind: 'code', path: 'src/app.js', revision: 'reviewed', start_line: 2, end_line: 2, quote: '  return x * 2;' },
        { kind: 'code', path: 'src/app.js', revision: 'base', start_line: 2, end_line: 2, quote: '  return x + 1;' },
      ],
    }],
    receipts: [{ usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 20 }, elapsed_ms: 1000 }],
  });
  const card = { id: 'run-1', tool_sha256: 't'.repeat(64), model: 'gpt-6-luna', effort: 'high', executor: 'codex', config: 'raw-prompt' };
  const s = {
    id: 'div-case',
    repeat: 1,
    status: 'EXECUTED_PASS',
    complete: true,
    run_dir: 'cases/div-case/raw',
    found: 1,
    expected: 1,
    cost: { calls: 1, input_tokens: 100, cached_input_tokens: 50, output_tokens: 20 },
    inputs: { requested_base: declaredBase, effective_base: mergeBase, base: mergeBase, head, diff_sha256: sha256(expectedPatch), comparable_sha256: comparableDiff(expectedPatch) },
    details: { findings: [{ id: 'R1' }] },
  };
  const audited = audit.inspectRun(runRoot, card, s, entry, 'main');
  assert.equal(audited.status, 'ELIGIBLE', JSON.stringify(audited.issues));
  assert.equal(audited.findings[0].evidence, 'VERIFIED');

  // Spoofed/wrong base revision MUST still be rejected as INCOMPATIBLE
  const badRaw = ensureDir(path.join(runRoot, 'cases', 'div-bad', 'raw'));
  writeJsonAtomic(path.join(badRaw, 'raw-review.json'), {
    base: '0'.repeat(40),
    head,
    status: 'EXECUTED_PASS',
    model: 'gpt-6-luna',
    effort: 'high',
    diff_sha256: sha256(expectedPatch),
    findings: [],
    receipts: [{ usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 20 }, elapsed_ms: 1000 }],
  });
  const badAudited = audit.inspectRun(runRoot, card, { ...s, run_dir: 'cases/div-bad/raw', details: { findings: [] } }, entry, 'main');
  assert.equal(badAudited.status, 'INCOMPATIBLE');
});

test('C02: preflight rejects missing merge-base, empty diff, criss-cross merge-base, and invalid pushes with zero model calls', async () => {
  // 1. Unrelated histories (no common ancestor)
  const orphanRepo = initRepo('arw-orphan-');
  const mainHead = git.revParse(orphanRepo, 'HEAD');
  sh(orphanRepo, ['checkout', '--orphan', 'orphan-branch']);
  sh(orphanRepo, ['rm', '-rf', '.']);
  write(orphanRepo, 'other.js', 'module.exports = 42;\n');
  sh(orphanRepo, ['add', '-A']);
  sh(orphanRepo, ['commit', '-q', '-m', 'orphan']);
  const orphanHead = git.revParse(orphanRepo, 'HEAD');

  const noAncestor = evals.preflightCase({
    id: 'no-ancestor',
    repo: orphanRepo,
    base: mainHead,
    head: orphanHead,
    expected: [{ id: 'E1', path: 'other.js', lines: [1, 1] }],
    not_expected: [],
    clean: false,
  });
  assert.equal(noAncestor.ok, false);
  assert.ok(noAncestor.errors.some((e) => /merge-base/i.test(e)), JSON.stringify(noAncestor));

  // 2. Empty diff (effective_base === head)
  const emptyDiff = evals.preflightCase({
    id: 'empty-diff',
    repo: orphanRepo,
    base: mainHead,
    head: mainHead,
    expected: [],
    not_expected: [],
    clean: true,
  });
  assert.equal(emptyDiff.ok, false);
  assert.ok(emptyDiff.errors.some((e) => /empty|equals head|no commits/i.test(e)), JSON.stringify(emptyDiff));

  // 3. Criss-cross merge (multiple merge-bases)
  const crissRepo = initRepo('arw-criss-');
  sh(crissRepo, ['checkout', '-q', '-b', 'b1']);
  write(crissRepo, 'a.txt', 'a1\n');
  sh(crissRepo, ['add', '-A']);
  sh(crissRepo, ['commit', '-q', '-m', 'b1']);
  const cB1 = git.revParse(crissRepo, 'HEAD');
  sh(crissRepo, ['checkout', '-q', 'main']);
  sh(crissRepo, ['checkout', '-q', '-b', 'b2']);
  write(crissRepo, 'b.txt', 'b1\n');
  sh(crissRepo, ['add', '-A']);
  sh(crissRepo, ['commit', '-q', '-m', 'b2']);
  const cB2 = git.revParse(crissRepo, 'HEAD');
  // Merge b2 into b1, and merge b1 into b2 -> criss-cross
  sh(crissRepo, ['checkout', '-q', 'b1']);
  sh(crissRepo, ['merge', '-q', '--no-edit', cB2]);
  const tip1 = git.revParse(crissRepo, 'HEAD');
  sh(crissRepo, ['checkout', '-q', 'b2']);
  sh(crissRepo, ['merge', '-q', '--no-edit', cB1]);
  const tip2 = git.revParse(crissRepo, 'HEAD');

  const multiMb = evals.preflightCase({
    id: 'criss-cross',
    repo: crissRepo,
    base: tip1,
    head: tip2,
    expected: [],
    not_expected: [],
    clean: true,
  });
  assert.equal(multiMb.ok, false);
  assert.ok(multiMb.errors.some((e) => /multiple merge-bases/i.test(e)), JSON.stringify(multiMb));

  // 4. runEval refuses broken case BEFORE spawning arw / making any model calls
  const casesDir = ensureDir(path.join(evalBase, 'cases'));
  writeJsonAtomic(path.join(casesDir, 'bad-orphan.json'), {
    id: 'bad-orphan',
    repo: orphanRepo,
    base: mainHead,
    head: orphanHead,
    expected: [{ id: 'E1', path: 'other.js', lines: [1, 1] }],
  });
  let spawned = 0;
  const fakeArw = path.join(tmpDir('arw-fake-cli-'), 'fake.js');
  fs.writeFileSync(fakeArw, 'process.exit(99);\n');
  await assert.rejects(
    () => evals.runEval({ only: ['bad-orphan'], arw: fakeArw, log: () => { spawned += 1; } }),
    /preflight|merge-base/i,
  );
  assert.equal(spawned, 0, 'preflight must fail before any case logs or model calls');
});

test('C02b: scoreCase verifies base quotes at effective_base and rescore preserves provenance', () => {
  const repo = initRepo('arw-score-eff-');
  const mb = git.revParse(repo, 'HEAD');
  sh(repo, ['checkout', '-q', '-b', 'pr']);
  write(repo, 'src/app.js', 'function calc(x) {\n  return x * 2;\n}\nmodule.exports = { calc };\n');
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '-m', 'pr']);
  const head = git.revParse(repo, 'HEAD');
  sh(repo, ['checkout', '-q', 'main']);
  write(repo, 'src/app.js', 'function calc(x) {\n  return x + 999;\n}\nmodule.exports = { calc };\n');
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '-m', 'main changed app.js']);
  const declaredBase = git.revParse(repo, 'HEAD');

  const c = {
    id: 'base-quote-eff',
    repo,
    base: declaredBase,
    head,
    expected: [{ id: 'E1', path: 'src/app.js', lines: [2, 2] }],
    not_expected: [],
    clean: false,
  };
  const pre = evals.preflightCase(c);
  assert.equal(pre.ok, true);
  const runDir = tmpDir('arw-raw-score-');
  const patch = git.diffPatch(repo, mb, head);
  writeJsonAtomic(path.join(runDir, 'raw-review.json'), {
    base: mb,
    head,
    status: 'EXECUTED_PASS',
    model: 'gpt-6-luna',
    effort: 'high',
    diff_sha256: sha256(patch),
    comparable_sha256: comparableDiff(patch),
    findings: [{
      id: 'R1',
      severity: 'P2',
      title: 'Changed formula',
      asis: 'return x * 2;',
      tobe: 'return x + 1;',
      impact: 'wrong',
      evidence: [
        { kind: 'code', path: 'src/app.js', revision: 'reviewed', start_line: 2, end_line: 2, quote: '  return x * 2;' },
        { kind: 'code', path: 'src/app.js', revision: 'base', start_line: 2, end_line: 2, quote: '  return x + 1;' },
      ],
    }],
    receipts: [{ usage: { input_tokens: 10, output_tokens: 5 }, elapsed_ms: 50 }],
  });
  const scored = evals.scoreCase(c, runDir, { preflight: pre });
  // Base quote 'return x + 1;' exists at effective_base (mb), NOT at declaredBase ('return x + 999;')!
  assert.equal(scored.evidence.final.fabricated, 0, 'base quote at effective_base must not be marked fabricated');
  assert.equal(scored.inputs.effective_base, mb);
  assert.equal(scored.inputs.requested_base, declaredBase);
  assert.equal(scored.inputs.base, mb);
  assert.equal(scored.inputs.base_resolution, 'merge-base-v1');
  assert.equal(scored.inputs.preflight_drift, false);

  // Observed revision mismatch against preflight sets preflight_drift: true
  const driftRun = tmpDir('arw-raw-drift-');
  writeJsonAtomic(path.join(driftRun, 'raw-review.json'), {
    base: declaredBase,
    head,
    status: 'EXECUTED_PASS',
    model: 'gpt-6-luna',
    effort: 'high',
    diff_sha256: sha256(patch),
    comparable_sha256: comparableDiff(patch),
    findings: [],
    receipts: [{ usage: { input_tokens: 10, output_tokens: 5 }, elapsed_ms: 50 }],
  });
  const drifted = evals.scoreCase(c, driftRun, { preflight: pre });
  assert.equal(drifted.inputs.preflight_drift, true);
  assert.equal(drifted.inputs.base, declaredBase, 'must preserve observed base, never overwrite with preflight');
});

test('C02c: resumeEval rejects preflight drift and invalid pushes before spawning', async () => {
  const repo = initRepo('arw-resume-drift-');
  const base = git.revParse(repo, 'HEAD');
  write(repo, 'src/app.js', 'function calc(x) {\n  return x * 3;\n}\nmodule.exports = { calc };\n');
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '-m', 'change']);
  const head = git.revParse(repo, 'HEAD');

  // Invalid push (push[0] === base -> empty diff)
  const badPush = evals.preflightCase({
    id: 'bad-push',
    repo,
    base,
    head,
    pushes: [base, head],
    expected: [{ id: 'E1', path: 'src/app.js', lines: [2, 2] }],
    not_expected: [],
    clean: false,
  });
  assert.equal(badPush.ok, false);
  assert.ok(badPush.errors.some((e) => /pushes\[0\]/.test(e)), JSON.stringify(badPush));

  // Resume drift detection: card recorded preflight with different labels_sha256
  const cObj = {
    id: 'resume-drift-case',
    repo,
    base,
    head,
    expected: [{ id: 'E1', path: 'src/app.js', lines: [2, 2] }],
  };
  writeJsonAtomic(path.join(evalBase, 'cases', 'resume-drift-case.json'), cObj);
  const runId = '20261215-resume-drift';
  const runRoot = ensureDir(path.join(evalBase, 'runs', runId));
  const pre = evals.preflightCase(cObj);
  writeJsonAtomic(path.join(runRoot, 'scorecard.json'), {
    id: runId,
    config: 'raw-prompt',
    repeat: 1,
    planned_cases: ['resume-drift-case'],
    preflight: { 'resume-drift-case': { ...pre, labels_sha256: '0'.repeat(64) } },
    cases: [],
  });
  await assert.rejects(
    () => evals.resumeEval(runId, { arw: path.join(tmpDir('arw-fake-'), 'nope.js') }),
    /preflight drift/i,
  );
});

test('C03: drift and unverified runs are excluded from aggregate, exclusion, and paired comparison while keeping actual costs', () => {
  const repo = initRepo('arw-c03-');
  const base = git.revParse(repo, 'HEAD');
  write(repo, 'src/app.js', 'function calc(x) {\n  return x * 5;\n}\nmodule.exports = { calc };\n');
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '-m', 'change']);
  const head = git.revParse(repo, 'HEAD');
  const c = { id: 'c03-case', repo, base, head, expected: [{ id: 'E1', path: 'src/app.js', lines: [2, 2] }], not_expected: [], clean: false };
  const pre = evals.preflightCase(c);

  // 1. Observed mismatch against preflight -> DRIFT -> excluded from aggregate recall
  const driftDir = tmpDir('arw-c03-drift-');
  writeJsonAtomic(path.join(driftDir, 'raw-review.json'), {
    base: 'f'.repeat(40),
    head,
    status: 'EXECUTED_PASS',
    model: 'gpt-6-luna',
    effort: 'high',
    diff_sha256: pre.diff_sha256,
    comparable_sha256: pre.comparable_sha256,
    findings: [{ id: 'R1', severity: 'P2', title: 'bug', asis: 'a', tobe: 'b', impact: 'i', evidence: [{ kind: 'code', path: 'src/app.js', revision: 'reviewed', start_line: 2, end_line: 2, quote: '  return x * 5;' }] }],
    receipts: [{ usage: { input_tokens: 123, output_tokens: 45 }, elapsed_ms: 50 }],
  });
  const drifted = evals.scoreCase(c, driftDir, { preflight: pre });
  assert.equal(drifted.inputs.verification_status, 'DRIFT');
  assert.equal(drifted.inputs.preflight_drift, true);
  const aggDrift = evals.aggregate([drifted]);
  assert.equal(aggDrift.scored_expected, 0, 'drifted run must be excluded from scored_expected');
  assert.equal(aggDrift.found, 0, 'drifted run must be excluded from found');
  assert.equal(aggDrift.input_tokens, 123, 'actual spent cost must still be accounted');

  // 2. Missing observed revision & diff -> UNVERIFIED (must NOT backfill observed from preflight and report drift=false!)
  const unvDir = tmpDir('arw-c03-unv-');
  writeJsonAtomic(path.join(unvDir, 'raw-review.json'), {
    status: 'EXECUTED_PASS',
    model: 'gpt-6-luna',
    effort: 'high',
    findings: [],
    receipts: [{ usage: { input_tokens: 50, output_tokens: 10 }, elapsed_ms: 10 }],
  });
  const unv = evals.scoreCase(c, unvDir, { preflight: pre });
  assert.equal(unv.inputs.verification_status, 'UNVERIFIED');
  assert.equal(unv.inputs.observed_base, null);
  assert.equal(evals.aggregate([unv]).scored_expected, 0, 'unverified run must be excluded from scored_expected');

  // 3. Two runs that BOTH drifted to the same wrong revision MUST still be excluded from paired comparison
  const rA = '20261215-c03-a', rB = '20261215-c03-b';
  writeJsonAtomic(path.join(evalBase, 'cases', 'c03-case.json'), c);
  for (const rid of [rA, rB]) {
    const rDir = ensureDir(path.join(evalBase, 'runs', rid));
    const sub = ensureDir(path.join(rDir, 'cases', 'c03-case', 'raw'));
    fs.copyFileSync(path.join(driftDir, 'raw-review.json'), path.join(sub, 'raw-review.json'));
    writeJsonAtomic(path.join(rDir, 'scorecard.json'), {
      id: rid, tool_sha256: 't'.repeat(64), model: 'gpt-6-luna', config: 'raw-prompt', repeat: 1,
      preflight: { 'c03-case': pre },
      cases: [{ ...drifted, repeat: 1, run_dir: 'cases/c03-case/raw' }],
    });
  }
  const cmp = evals.compare(rA, rB);
  assert.ok(cmp.rows[0].excluded, 'two runs that both drifted must be excluded from paired comparison');
});

test('C04: rescore preserves immutable execution provenance, detects tampered artifact drift, and uses unified labelsDigest', () => {
  const repo = initRepo('arw-c04-');
  const base = git.revParse(repo, 'HEAD');
  write(repo, 'src/app.js', 'function calc(x) {\n  return x * 6;\n}\nmodule.exports = { calc };\n');
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '-m', 'change']);
  const head = git.revParse(repo, 'HEAD');
  // Case omits clean and not_expected -> must still produce identical labelsDigest across preflight & scoreCase!
  const c = { id: 'c04-case', repo, base, head, expected: [{ id: 'E1', path: 'src/app.js', lines: [2, 2] }] };
  writeJsonAtomic(path.join(evalBase, 'cases', 'c04-case.json'), c);
  const pre = evals.preflightCase(c);
  const rid = '20261215-c04-rescore';
  const rDir = ensureDir(path.join(evalBase, 'runs', rid));
  const rawDir = ensureDir(path.join(rDir, 'cases', 'c04-case', 'raw'));
  writeJsonAtomic(path.join(rawDir, 'raw-review.json'), {
    base, head, status: 'EXECUTED_PASS', model: 'gpt-6-luna', effort: 'high',
    diff_sha256: pre.diff_sha256, comparable_sha256: pre.comparable_sha256,
    findings: [], receipts: [{ usage: { input_tokens: 10, output_tokens: 5 }, elapsed_ms: 10 }],
  });
  const initialScore = evals.scoreCase(c, rawDir, { preflight: pre });
  assert.equal(initialScore.inputs.labels_sha256, pre.labels_sha256, 'preflight and scoreCase must agree on labelsDigest even when clean/not_expected omitted');
  writeJsonAtomic(path.join(rDir, 'scorecard.json'), {
    id: rid, tool_sha256: 't'.repeat(64), model: 'gpt-6-luna', config: 'raw-prompt', repeat: 1,
    preflight: { 'c04-case': pre },
    cases: [{ ...initialScore, repeat: 1, run_dir: 'cases/c04-case/raw' }],
  });

  // Tamper artifact on disk with a different base SHA -> rescore MUST preserve original base AND flag drift!
  writeJsonAtomic(path.join(rawDir, 'raw-review.json'), {
    base: 'f'.repeat(40), head, status: 'EXECUTED_PASS', model: 'gpt-6-luna', effort: 'high',
    diff_sha256: 'e'.repeat(64),
    findings: [], receipts: [{ usage: { input_tokens: 10, output_tokens: 5 }, elapsed_ms: 10 }],
  });
  const rescored = evals.rescore(rid);
  const s = rescored.cases[0];
  assert.equal(s.inputs.base, base, 'rescore must NOT overwrite original execution base provenance');
  assert.equal(s.inputs.diff_sha256, pre.diff_sha256, 'rescore must NOT overwrite original diff_sha256');
  assert.equal(s.inputs.preflight_drift, true, 'tampered artifact must set drift on rescore');
  assert.equal(s.inputs.verification_status, 'DRIFT');
});

test('C05: preflight validates final push equals head, locks resolved SHAs into runOne, and resumeEval rejects intermediate push drift', async () => {
  const repo = initRepo('arw-c05-');
  const base = git.revParse(repo, 'HEAD');
  write(repo, 'src/app.js', 'function calc(x) {\n  return x * 2;\n}\nmodule.exports = { calc };\n');
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '-m', 'push1']);
  const push1 = git.revParse(repo, 'HEAD');
  write(repo, 'src/app.js', 'function calc(x) {\n  return x * 3;\n}\nmodule.exports = { calc };\n');
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '-m', 'push2']);
  const push2 = git.revParse(repo, 'HEAD');

  // 1. Final push does not match head -> preflight fails
  const badEnd = evals.preflightCase({
    id: 'c05-bad-end', repo, base, head: push2, pushes: [push1, push1],
    expected: [{ id: 'E1', path: 'src/app.js', lines: [2, 2] }],
  });
  assert.equal(badEnd.ok, false);
  assert.ok(badEnd.errors.some((e) => /final push|pushes/i.test(e)), JSON.stringify(badEnd));

  // 2. Resume rejects intermediate push change even when final head/diff are identical
  const cObj = {
    id: 'c05-pushes', repo, base, head: push2, pushes: [push1, push2],
    expected: [{ id: 'E1', path: 'src/app.js', lines: [2, 2] }],
  };
  writeJsonAtomic(path.join(evalBase, 'cases', 'c05-pushes.json'), cObj);
  const pre = evals.preflightCase(cObj);
  assert.equal(pre.ok, true);
  const rid = '20261215-c05-push-drift';
  const rDir = ensureDir(path.join(evalBase, 'runs', rid));
  writeJsonAtomic(path.join(rDir, 'scorecard.json'), {
    id: rid, config: 'single-agent', repeat: 1, planned_cases: ['c05-pushes'],
    preflight: { 'c05-pushes': { ...pre, pushes: [{ ...pre.pushes[0], head: '1'.repeat(40) }, pre.pushes[1]] } },
    cases: [],
  });
  await assert.rejects(() => evals.resumeEval(rid, { arw: path.join(tmpDir('arw-fake-'), 'nope.js') }), /preflight drift/i);

  // 3. runEval locks preflight-resolved 40-hex SHAs into runOne even when case uses branch/symbolic refs
  sh(repo, ['checkout', '-q', '-B', 'feature-branch']);
  const cSym = {
    id: 'c05-symbolic', repo, base: 'HEAD~2', head: 'feature-branch',
    expected: [{ id: 'E1', path: 'src/app.js', lines: [2, 2] }],
  };
  writeJsonAtomic(path.join(evalBase, 'cases', 'c05-symbolic.json'), cSym);
  const argCapture = path.join(tmpDir('arw-c05-args-'), 'args.json');
  const fakeArw = path.join(tmpDir('arw-c05-arw-'), 'fake-arw.js');
  fs.writeFileSync(fakeArw, `
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(argCapture)}, JSON.stringify(process.argv.slice(2)));
    process.exit(0);
  `);
  await evals.runEval({ only: ['c05-symbolic'], config: 'single-agent', arw: fakeArw });
  const passedArgs = JSON.parse(fs.readFileSync(argCapture, 'utf8'));
  const baseIdx = passedArgs.indexOf('--base');
  const headIdx = passedArgs.indexOf('--head');
  assert.equal(passedArgs[baseIdx + 1], base, 'runOne must receive 40-hex preflight base SHA, not HEAD~2');
  assert.equal(passedArgs[headIdx + 1], push2, 'runOne must receive 40-hex preflight head SHA, not feature-branch');
});

test('C06: finalize excludes DRIFT repeats from case_spread and stability while keeping actual cost totals', () => {
  const verified = {
    id: 'c06', repeat: 1, status: 'EXECUTED_PASS', complete: true, expected: 1, scored_expected: 1,
    not_expected: 1, found: 1, recall: 1, tp: 1, fp: 0, unlabelled: 0, precision: 1,
    inputs: { verification_status: 'VERIFIED', preflight_drift: false },
    cost: { calls: 1, input_tokens: 123, output_tokens: 10 },
    details: { expected: [{ id: 'E1', found: true }], findings: [{ id: 'F1', path: 'a.js', lines: [2, 2] }] },
  };
  const drifted = {
    id: 'c06', repeat: 2, status: 'EXECUTED_PASS', complete: true, expected: 1, scored_expected: 1,
    not_expected: 1, found: 0, recall: 0, tp: 0, fp: 1, unlabelled: 0, precision: 0,
    inputs: { verification_status: 'DRIFT', preflight_drift: true },
    cost: { calls: 1, input_tokens: 123, output_tokens: 10 },
    details: { expected: [{ id: 'E1', found: false }], findings: [] },
  };
  const card = evals.finalize({
    id: 'c06-card', tool_sha256: 't'.repeat(64), repeat: 2, started_at: '2026-12-15T00:00:00.000Z',
    cases: [verified, drifted],
  });
  assert.equal(card.totals.recall, 1);
  assert.equal(card.totals.precision, 1);
  assert.equal(card.totals.input_tokens, 246, 'actual spent cost across all repeats must be kept');
  assert.equal(card.case_spread.length, 1);
  assert.equal(card.case_spread[0].n, 1, 'drifted repeat must be excluded from case_spread');
  assert.deepEqual(card.case_spread[0].recall, { mean: 1, sd: 0 });
  assert.deepEqual(card.case_spread[0].precision, { mean: 1, sd: 0 });
  assert.equal(card.stability, null, 'must not fabricate stability pair from 1 valid + 1 drifted repeat');
});

test('C07: reconstruction never overwrites a conflicting observed comparable_sha256 or masks missing execution hash on rescore', () => {
  const repo = initRepo('arw-c07-');
  const base = git.revParse(repo, 'HEAD');
  write(repo, 'src/app.js', 'function calc(x) {\n  return x * 7;\n}\nmodule.exports = { calc };\n');
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '-m', 'change']);
  const head = git.revParse(repo, 'HEAD');
  const c = { id: 'c07-case', repo, base, head, expected: [{ id: 'E1', path: 'src/app.js', lines: [2, 2] }] };
  writeJsonAtomic(path.join(evalBase, 'cases', 'c07-case.json'), c);
  const pre = evals.preflightCase(c);
  const rid = '20261215-c07-reconstruct-tamper';
  const rDir = ensureDir(path.join(evalBase, 'runs', rid));
  const rawDir = ensureDir(path.join(rDir, 'cases', 'c07-case', 'raw'));
  writeJsonAtomic(path.join(rawDir, 'raw-review.json'), {
    base, head, status: 'EXECUTED_PASS', model: 'gpt-6-luna', effort: 'high',
    diff_sha256: pre.diff_sha256, comparable_sha256: pre.comparable_sha256,
    findings: [{ id: 'R1', severity: 'P2', title: 'bug', asis: 'a', tobe: 'b', impact: 'i', evidence: [{ kind: 'code', path: 'src/app.js', revision: 'reviewed', start_line: 2, end_line: 2, quote: '  return x * 7;' }] }],
    receipts: [{ usage: { input_tokens: 99, output_tokens: 11 }, elapsed_ms: 10 }],
  });
  const initial = evals.scoreCase(c, rawDir, { preflight: pre });
  assert.equal(initial.inputs.verification_status, 'VERIFIED');
  writeJsonAtomic(path.join(rDir, 'scorecard.json'), {
    id: rid, tool_sha256: 't'.repeat(64), model: 'gpt-6-luna', config: 'raw-prompt', repeat: 1,
    preflight: { 'c07-case': pre },
    cases: [{ ...initial, repeat: 1, run_dir: 'cases/c07-case/raw' }],
  });

  // Tamper: REMOVE diff_sha256 AND replace comparable_sha256 with a wrong hash!
  writeJsonAtomic(path.join(rawDir, 'raw-review.json'), {
    base, head, status: 'EXECUTED_PASS', model: 'gpt-6-luna', effort: 'high',
    comparable_sha256: '9'.repeat(64),
    findings: [{ id: 'R1', severity: 'P2', title: 'bug', asis: 'a', tobe: 'b', impact: 'i', evidence: [{ kind: 'code', path: 'src/app.js', revision: 'reviewed', start_line: 2, end_line: 2, quote: '  return x * 7;' }] }],
    receipts: [{ usage: { input_tokens: 99, output_tokens: 11 }, elapsed_ms: 10 }],
  });
  const rescored = evals.rescore(rid);
  const s = rescored.cases[0];
  assert.equal(s.inputs.verification_status, 'DRIFT', 'conflicting comparable_sha256 must NOT be overwritten by git reconstruction');
  assert.equal(s.inputs.artifact_drift, true);
  assert.equal(s.inputs.observed_comparable_sha256, '9'.repeat(64), 'observed comparable_sha256 must remain the raw artifact value');
  assert.equal(rescored.totals.scored_expected, 0);
  assert.equal(rescored.totals.input_tokens, 99);

  // Also test deleting BOTH hashes after execution provenance already recorded diff_sha256 -> DRIFT + artifact_drift!
  writeJsonAtomic(path.join(rawDir, 'raw-review.json'), {
    base, head, status: 'EXECUTED_PASS', model: 'gpt-6-luna', effort: 'high',
    findings: [],
    receipts: [{ usage: { input_tokens: 99, output_tokens: 11 }, elapsed_ms: 10 }],
  });
  // Restore clean scorecard first so rescore sees original valid provenance -> deleted hashes
  writeJsonAtomic(path.join(rDir, 'scorecard.json'), {
    id: rid, tool_sha256: 't'.repeat(64), model: 'gpt-6-luna', config: 'raw-prompt', repeat: 1,
    preflight: { 'c07-case': pre },
    cases: [{ ...initial, repeat: 1, run_dir: 'cases/c07-case/raw' }],
  });
  const stripped = evals.rescore(rid);
  assert.equal(stripped.cases[0].inputs.verification_status, 'DRIFT', 'stripping previously-recorded diff_sha256 from artifact on rescore must flag DRIFT');
  assert.equal(stripped.cases[0].inputs.artifact_drift, true);
});

test('C08-C10: rescore flags removing comparable_sha256 or mutating diff_sha256 as DRIFT without false DRIFT on legacy diff-only artifacts', () => {
  const repo = initRepo('arw-c08-');
  const base = git.revParse(repo, 'HEAD');
  write(repo, 'src/app.js', 'function calc(x) {\n  return x * 8;\n}\nmodule.exports = { calc };\n');
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '-m', 'change']);
  const head = git.revParse(repo, 'HEAD');
  const c = { id: 'c08-case', repo, base, head, expected: [{ id: 'E1', path: 'src/app.js', lines: [2, 2] }] };
  writeJsonAtomic(path.join(evalBase, 'cases', 'c08-case.json'), c);
  const pre = evals.preflightCase(c);
  const finding = { id: 'R1', severity: 'P2', title: 'bug', asis: 'a', tobe: 'b', impact: 'i', evidence: [{ kind: 'code', path: 'src/app.js', revision: 'reviewed', start_line: 2, end_line: 2, quote: '  return x * 8;' }] };

  const makeRun = (rid, rawObj) => {
    const rDir = ensureDir(path.join(evalBase, 'runs', rid));
    const rawDir = ensureDir(path.join(rDir, 'cases', 'c08-case', 'raw'));
    writeJsonAtomic(path.join(rawDir, 'raw-review.json'), rawObj);
    const initial = evals.scoreCase(c, rawDir, { preflight: pre });
    assert.equal(initial.inputs.verification_status, 'VERIFIED');
    writeJsonAtomic(path.join(rDir, 'scorecard.json'), {
      id: rid, tool_sha256: 't'.repeat(64), model: 'gpt-6-luna', config: 'raw-prompt', repeat: 1,
      preflight: { 'c08-case': pre },
      cases: [{ ...initial, repeat: 1, run_dir: 'cases/c08-case/raw' }],
    });
    return { rDir, rawDir };
  };

  // C08: artifact recorded comparable_sha256, then comparable_sha256 is deleted -> DRIFT!
  const r8 = makeRun('20261215-c08', {
    base, head, status: 'EXECUTED_PASS', model: 'gpt-6-luna', effort: 'high',
    diff_sha256: pre.diff_sha256, comparable_sha256: pre.comparable_sha256,
    findings: [finding], receipts: [{ usage: { input_tokens: 99, output_tokens: 11 }, elapsed_ms: 10 }],
  });
  writeJsonAtomic(path.join(r8.rawDir, 'raw-review.json'), {
    base, head, status: 'EXECUTED_PASS', model: 'gpt-6-luna', effort: 'high',
    diff_sha256: pre.diff_sha256,
    findings: [finding], receipts: [{ usage: { input_tokens: 99, output_tokens: 11 }, elapsed_ms: 10 }],
  });
  const res8 = evals.rescore('20261215-c08');
  assert.equal(res8.cases[0].inputs.verification_status, 'DRIFT', 'C08: deleting recorded comparable_sha256 must flag DRIFT');
  assert.equal(res8.cases[0].inputs.artifact_drift, true);
  assert.equal(res8.totals.scored_expected, 0);
  assert.equal(res8.totals.input_tokens, 99);

  // C09: artifact diff_sha256 mutated while comparable_sha256 stays unchanged -> DRIFT!
  const r9 = makeRun('20261215-c09', {
    base, head, status: 'EXECUTED_PASS', model: 'gpt-6-luna', effort: 'high',
    diff_sha256: pre.diff_sha256, comparable_sha256: pre.comparable_sha256,
    findings: [finding], receipts: [{ usage: { input_tokens: 99, output_tokens: 11 }, elapsed_ms: 10 }],
  });
  writeJsonAtomic(path.join(r9.rawDir, 'raw-review.json'), {
    base, head, status: 'EXECUTED_PASS', model: 'gpt-6-luna', effort: 'high',
    diff_sha256: 'e'.repeat(64), comparable_sha256: pre.comparable_sha256,
    findings: [finding], receipts: [{ usage: { input_tokens: 99, output_tokens: 11 }, elapsed_ms: 10 }],
  });
  const res9 = evals.rescore('20261215-c09');
  assert.equal(res9.cases[0].inputs.verification_status, 'DRIFT', 'C09: mutating recorded diff_sha256 must flag DRIFT even when comparable matches');
  assert.equal(res9.cases[0].inputs.artifact_drift, true);
  assert.equal(res9.totals.scored_expected, 0);
  assert.equal(res9.totals.input_tokens, 99);

  // C10: legacy/standard artifact that ONLY recorded diff_sha256 (comparable derived via git) -> rescore stays VERIFIED!
  makeRun('20261215-c10', {
    base, head, status: 'EXECUTED_PASS', model: 'gpt-6-luna', effort: 'high',
    diff_sha256: pre.diff_sha256,
    findings: [finding], receipts: [{ usage: { input_tokens: 99, output_tokens: 11 }, elapsed_ms: 10 }],
  });
  const res10 = evals.rescore('20261215-c10');
  assert.equal(res10.cases[0].inputs.verification_status, 'VERIFIED', 'C10: unchanged diff-only artifact must remain VERIFIED on rescore');
  assert.equal(res10.cases[0].inputs.artifact_drift, undefined);
  assert.equal(res10.totals.scored_expected, 1);
  assert.equal(res10.totals.found, 1);
});


