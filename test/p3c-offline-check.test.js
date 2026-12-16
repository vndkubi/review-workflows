'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tmpDir, makeRepo } = require('./helpers');

const CLI = path.join(__dirname, '..', 'src', 'cli', 'arw.js');

function runCli(args, envExtra = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...envExtra },
  });
}

function git(dir, args) {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

function repoStateSnapshot(dir) {
  return {
    head: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim(),
    index: git(dir, ['ls-files', '--stage', '-z']),
    status: git(dir, ['status', '--porcelain=v1', '-z']),
    refs: git(dir, ['show-ref']),
  };
}

function stripTimings(obj) {
  const clone = structuredClone(obj);
  for (const c of clone.checks || []) delete c.elapsed_ms;
  return clone;
}

test('P3C-1a: arw check requires --offline and isolates bootstrap from ARW_EXECUTOR_MODULE sentinel', () => {
  const repo = makeRepo();
  const sentinel = path.join(tmpDir('arw-p3c-sent-'), 'boom-executor.js');
  fs.writeFileSync(sentinel, 'throw new Error("SENTINEL_EXECUTOR_LOADED");\n');

  // Calling `arw check` without --offline must exit 2 and never load sentinel
  const noFlag = runCli(['check', '--local', repo.dir], { ARW_EXECUTOR_MODULE: sentinel });
  assert.equal(noFlag.status, 2);
  assert.doesNotMatch(noFlag.stderr + noFlag.stdout, /SENTINEL_EXECUTOR_LOADED/);
  assert.match(noFlag.stderr, /--offline/);

  // Create a clean docs-only commit (no external linter applicable -> COMPLETE exit 0)
  fs.writeFileSync(path.join(repo.dir, 'notes.txt'), 'hello world\n');
  git(repo.dir, ['add', 'notes.txt']);
  git(repo.dir, ['commit', '-m', 'add notes']);
  const head = git(repo.dir, ['rev-parse', 'HEAD']).trim();
  const base = git(repo.dir, ['rev-parse', 'HEAD~1']).trim();

  const res = runCli(
    ['check', '--offline', '--local', repo.dir, '--base', base, '--head', head, '--format', 'agent-json'],
    { ARW_EXECUTOR_MODULE: sentinel, ARW_SEMGREP_BIN: 'arw-nonexistent-semgrep-bin' },
  );
  assert.ok([0, 3].includes(res.status), `expected exit 0 or 3, got ${res.status}: ${res.stderr}`);
  assert.doesNotMatch(res.stderr + res.stdout, /SENTINEL_EXECUTOR_LOADED/);
  const json = JSON.parse(res.stdout);
  assert.equal(json.schema_version, 'arw.check.v1');
  assert.equal(json.mode, 'offline');
  assert.equal(json.approval, null);
  assert.match(json.tool_sha256, /^[0-9a-f]{64}$/);
  assert.match(json.snapshot_digest, /^[0-9a-f]{64}$/);
});

test('P3C-1b: --mode staged reads strictly from index (never working tree), redacts secret sentinels across all output, and causes zero repo mutation', () => {
  const repo = makeRepo();
  const SECRET_SENTINEL = 'ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';

  // Commit clean HEAD version
  fs.mkdirSync(path.join(repo.dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo.dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, 'src', 'app.py'), 'def get_user(uid):\n    return uid\n');
  fs.writeFileSync(path.join(repo.dir, 'tests', 'test_app.py'), 'def test_ok():\n    assert True\n');
  git(repo.dir, ['add', '.']);
  git(repo.dir, ['commit', '-m', 'clean baseline']);

  // Stage v2 in INDEX: secret sentinel + SQL concat + disabled test
  fs.writeFileSync(path.join(repo.dir, 'src', 'app.py'), [
    'def get_user(uid):',
    `    token = "${SECRET_SENTINEL}"`,
    '    q = f"SELECT * FROM users WHERE id = {uid}"',
    '    return q',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(repo.dir, 'tests', 'test_app.py'), [
    'import pytest',
    '@pytest.mark.skip(reason="flaky")',
    'def test_ok():',
    '    assert True',
    '',
  ].join('\n'));
  git(repo.dir, ['add', 'src/app.py', 'tests/test_app.py']);

  // Mutate WORKING TREE to v3 (adds os.system cmd injection) + add untracked file — MUST NOT be scanned in staged mode!
  fs.writeFileSync(path.join(repo.dir, 'src', 'app.py'), [
    'import os',
    'def get_user(uid):',
    '    os.system(uid)',
    '    return uid',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(repo.dir, 'untracked.txt'), 'leave me alone\n');

  const before = repoStateSnapshot(repo.dir);

  const envNoTools = {
    ARW_RUFF_BIN: 'arw-missing-ruff',
    ARW_SEMGREP_BIN: 'arw-missing-semgrep',
    ARW_PMD_BIN: 'arw-missing-pmd',
  };
  const r1 = runCli(['check', '--offline', '--local', repo.dir, '--mode', 'staged', '--format', 'agent-json'], envNoTools);
  const r2 = runCli(['check', '--offline', '--local', repo.dir, '--mode', 'staged', '--format', 'agent-json'], envNoTools);
  const rSum = runCli(['check', '--offline', '--local', repo.dir, '--mode', 'staged', '--format', 'summary'], envNoTools);

  // Repo state (HEAD, index, staged/unstaged/untracked, refs) must be 100% identical after all runs
  assert.deepEqual(repoStateSnapshot(repo.dir), before, 'offline check must never mutate target repo');

  // Missing ruff/semgrep on Python diff => honest PARTIAL (exit 3)
  assert.equal(r1.status, 3, `expected exit 3 (PARTIAL), got ${r1.status}: ${r1.stderr}`);
  assert.equal(r2.status, 3);

  // Raw secret sentinel MUST NEVER appear in stdout, stderr, json, or summary!
  for (const text of [r1.stdout, r1.stderr, r2.stdout, r2.stderr, rSum.stdout, rSum.stderr]) {
    assert.ok(!text.includes(SECRET_SENTINEL), 'raw secret sentinel leaked into output!');
  }

  const j1 = JSON.parse(r1.stdout);
  const j2 = JSON.parse(r2.stdout);
  assert.deepEqual(stripTimings(j1), stripTimings(j2), 'repeated runs on same snapshot must be 100% deterministic');
  assert.equal(j1.execution_status, 'PARTIAL');
  assert.equal(j1.approval, null);
  assert.equal(j1.repo.mode, 'staged');
  assert.equal(j1.repo.head, null, 'staged mode must not invent a fake head SHA');
  assert.equal(j1.repo.effective_base, before.head);
  assert.ok(j1.leads.every((l) => l.kind === 'LEAD'));

  assert.equal(j1.summary.leads_total, j1.summary.actionable_leads_total + j1.summary.coverage_hints_total);
  assert.equal(j1.summary.coverage_hints_total, j1.test_impact.sources_without_matching_tests.length);
  assert.ok(j1.leads.every(l => l.tier === (l.category === 'test-impact' && l.rule === 'arw.test.no-matching-test'
    ? 'coverage_hint' : 'actionable')));
  const rules = j1.leads.map((l) => l.rule);
  assert.ok(rules.includes('arw.secret.github-token'), 'must detect staged secret');
  assert.ok(rules.includes('arw.sec.sql-concat'), 'must detect staged SQL concat');
  assert.ok(rules.includes('arw.test.disabled'), 'must detect staged @pytest.mark.skip');
  assert.ok(!rules.includes('arw.sec.cmd-injection'), 'must NOT leak working-tree os.system into staged snapshot');

  // Missing ruff/semgrep must be explicitly recorded in checks[] and gaps[]
  const ruffCheck = j1.checks.find((c) => c.id === 'ruff');
  assert.equal(ruffCheck.status, 'NOT_RUN');
  assert.equal(ruffCheck.reason, 'tool_missing');
  assert.ok(j1.gaps.some((g) => g.check === 'ruff' && g.reason === 'tool_missing'));
});

test('P3C-1c: handles initial staged repo without HEAD and fails closed on unmerged index', () => {
  // 1. Fresh repo with NO commits (no HEAD), only staged file
  const freshDir = tmpDir('arw-p3c-nohead-');
  git(freshDir, ['init']);
  git(freshDir, ['config', 'user.name', 'test']);
  git(freshDir, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(freshDir, 'init.txt'), 'first file\n');
  git(freshDir, ['add', 'init.txt']);

  const res = runCli(['check', '--offline', '--local', freshDir, '--mode', 'staged', '--format', 'agent-json'], {
    ARW_SEMGREP_BIN: 'arw-missing-semgrep',
  });
  assert.ok([0, 3].includes(res.status), `expected 0 or 3 on initial staged repo, got ${res.status}: ${res.stderr}`);
  const j = JSON.parse(res.stdout);
  assert.equal(j.repo.effective_base, null);
  assert.equal(j.repo.head, null);
  assert.deepEqual(j.repo.changed_files, ['init.txt']);

  // 2. Unmerged index conflict -> MUST exit 2 (fail closed)
  const conflictDir = tmpDir('arw-p3c-conflict-');
  git(conflictDir, ['init']);
  git(conflictDir, ['config', 'user.name', 'test']);
  git(conflictDir, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(conflictDir, 'f.txt'), 'base\n');
  git(conflictDir, ['add', 'f.txt']);
  git(conflictDir, ['commit', '-m', 'base']);
  git(conflictDir, ['checkout', '-b', 'b1']);
  fs.writeFileSync(path.join(conflictDir, 'f.txt'), 'branch1\n');
  git(conflictDir, ['commit', '-am', 'b1']);
  git(conflictDir, ['checkout', '-']);
  fs.writeFileSync(path.join(conflictDir, 'f.txt'), 'main2\n');
  git(conflictDir, ['commit', '-am', 'main2']);
  spawnSync('git', ['merge', 'b1'], { cwd: conflictDir, encoding: 'utf8' }); // leaves unmerged index

  const cRes = runCli(['check', '--offline', '--local', conflictDir, '--mode', 'staged', '--format', 'agent-json']);
  assert.equal(cRes.status, 2, 'unmerged index must fail closed with exit 2');
  assert.match(cRes.stderr, /unmerged|conflict/i);
});

test('P3C-1d (B3): handles deleted source files, renames, binary blobs, spaces, and Unicode paths without false missing_blob gaps', () => {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo.dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo.dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, 'src', 'removed.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(repo.dir, 'src', 'old_name.txt'), 'hello\n');
  git(repo.dir, ['add', '.']);
  git(repo.dir, ['commit', '-m', 'base commit']);
  const base = git(repo.dir, ['rev-parse', 'HEAD']).trim();

  // Delete src/removed.js, rename old_name.txt -> new name.txt, add binary blob & Unicode file
  fs.unlinkSync(path.join(repo.dir, 'src', 'removed.js'));
  fs.renameSync(path.join(repo.dir, 'src', 'old_name.txt'), path.join(repo.dir, 'src', 'new name.txt'));
  fs.writeFileSync(path.join(repo.dir, 'assets', 'icon.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  fs.writeFileSync(path.join(repo.dir, 'src', 'tính_tiền.txt'), 'v1\n', 'utf8');
  git(repo.dir, ['add', '-A']);
  git(repo.dir, ['commit', '-m', 'delete, rename, binary, space, unicode']);
  const head = git(repo.dir, ['rev-parse', 'HEAD']).trim();

  const res = runCli(
    ['check', '--offline', '--local', repo.dir, '--base', base, '--head', head, '--format', 'agent-json'],
    { ARW_SEMGREP_BIN: 'arw-missing-semgrep', ARW_RUFF_BIN: 'arw-missing-ruff', ARW_PMD_BIN: 'arw-missing-pmd' },
  );
  // No source code files remain (only deleted JS + txt + binary) => COMPLETE (exit 0), ZERO false missing_blob!
  assert.equal(res.status, 0, `expected exit 0 (COMPLETE) for non-source + deleted JS diff, got ${res.status}: ${res.stderr}\n${res.stdout}`);
  const j = JSON.parse(res.stdout);
  assert.equal(j.execution_status, 'COMPLETE');
  assert.equal(j.gaps.length, 0, `unexpected gaps: ${JSON.stringify(j.gaps)}`);
  assert.ok(j.repo.deleted_files.includes('src/removed.js'));
  assert.ok(!j.test_impact.changed_sources.includes('src/removed.js'), 'deleted source must not appear in changed_sources');
  assert.ok(j.repo.changed_files.includes('src/new name.txt'), 'space path must be preserved');
  assert.ok(j.repo.changed_files.includes('assets/icon.bin'), 'binary path must be preserved');
  assert.ok(j.repo.changed_files.includes('src/tính_tiền.txt'), 'Unicode path must be preserved');
});

test('P3C-1e (B4): fails closed with exit 2 when merge-base does not exist between base and head', () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'main branch\n');
  git(repo.dir, ['add', 'a.txt']);
  git(repo.dir, ['commit', '-m', 'main commit']);
  const baseSha = git(repo.dir, ['rev-parse', 'HEAD']).trim();

  // Create an unrelated orphan branch with zero common ancestor
  git(repo.dir, ['checkout', '--orphan', 'unrelated']);
  git(repo.dir, ['rm', '-rf', '.']);
  fs.writeFileSync(path.join(repo.dir, 'b.txt'), 'orphan branch\n');
  git(repo.dir, ['add', 'b.txt']);
  git(repo.dir, ['commit', '-m', 'orphan commit']);
  const headSha = git(repo.dir, ['rev-parse', 'HEAD']).trim();

  const res = runCli(['check', '--offline', '--local', repo.dir, '--base', baseSha, '--head', headSha, '--format', 'agent-json']);
  assert.equal(res.status, 2, 'missing merge-base must fail closed with exit 2');
  assert.match(res.stderr, /merge-base/i);
});

test('P3C-1f (B1 + N4): unreadable blobs force PARTIAL with snapshot gap, and structural exact-cap/zero-cap behave honestly', () => {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo.dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, 'src', 'db.py'), 'def q(uid):\n    return uid\n');
  git(repo.dir, ['add', '.']);
  git(repo.dir, ['commit', '-m', 'base']);
  const base = git(repo.dir, ['rev-parse', 'HEAD']).trim();

  fs.writeFileSync(path.join(repo.dir, 'src', 'db.py'), 'def q(uid):\n    return f"SELECT * FROM users WHERE id = {uid}"\n');
  git(repo.dir, ['add', 'src/db.py']);
  git(repo.dir, ['commit', '-m', 'sql concat']);
  const head = git(repo.dir, ['rev-parse', 'HEAD']).trim();

  // N4a: exact cap = 1 with 1 structural hit -> truncated MUST be false!
  const { runOfflineCheck } = require('../src/lib/offline-check');
  const exactRes = runOfflineCheck({
    dir: repo.dir,
    base,
    head,
    env: { ARW_MAX_STRUCTURAL_LEADS: '1', ARW_RUFF_BIN: 'arw-missing-ruff', ARW_SEMGREP_BIN: 'arw-missing-semgrep' },
  });
  const sExact = exactRes.checks.find((c) => c.id === 'structural');
  assert.equal(sExact.status, 'EXECUTED');
  assert.equal(sExact.leads_count, 1);
  assert.equal(sExact.truncated, false, 'hit count equal to exact cap must not be flagged truncated');

  // N4b: cap = 0 -> NOT_RUN (disabled_by_config) + explicit gap!
  const zeroRes = runOfflineCheck({
    dir: repo.dir,
    base,
    head,
    env: { ARW_MAX_STRUCTURAL_LEADS: '0', ARW_RUFF_BIN: 'arw-missing-ruff', ARW_SEMGREP_BIN: 'arw-missing-semgrep' },
  });
  const sZero = zeroRes.checks.find((c) => c.id === 'structural');
  assert.equal(sZero.status, 'NOT_RUN');
  assert.equal(sZero.reason, 'disabled_by_config');
  assert.ok(zeroRes.gaps.some((g) => g.check === 'structural' && g.reason === 'disabled_by_config'));

  // B1: mock git cat-file --batch failure -> MUST report PARTIAL + snapshot blob_read_error gap, NEVER COMPLETE!
  const cp = require('node:child_process');
  const origSpawnSync = cp.spawnSync;
  cp.spawnSync = function patchedSpawn(cmd, args, opts) {
    if (cmd === 'git' && Array.isArray(args) && args[0] === 'cat-file') {
      return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('fatal: cat-file failed\n'), error: null, signal: null };
    }
    return origSpawnSync.call(this, cmd, args, opts);
  };
  try {
    // Reload offline-check so it binds patched spawnSync
    delete require.cache[require.resolve('../src/lib/offline-check')];
    const freshOffline = require('../src/lib/offline-check');
    const broken = freshOffline.runOfflineCheck({
      dir: repo.dir,
      base,
      head,
      env: { ARW_RUFF_BIN: 'arw-missing-ruff', ARW_SEMGREP_BIN: 'arw-missing-semgrep' },
    });
    assert.equal(broken.execution_status, 'PARTIAL', 'failed cat-file must NEVER produce COMPLETE');
    assert.ok(broken.gaps.some((g) => g.check === 'snapshot' && g.reason === 'blob_read_error'), 'must record snapshot blob_read_error gap');
    const stCheck = broken.checks.find((c) => c.id === 'structural');
    assert.equal(stCheck.coverage.eligible_files, 1);
    assert.equal(stCheck.coverage.scanned_files, 0);
  } finally {
    cp.spawnSync = origSpawnSync;
    delete require.cache[require.resolve('../src/lib/offline-check')];
  }
});

test('P3C-1g (B2): linter non-zero exit or JSON errors force ERROR + PARTIAL and report real scanned_files coverage', () => {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo.dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, 'src', 'a.js'), 'module.exports = 1;\n');
  git(repo.dir, ['add', '.']);
  git(repo.dir, ['commit', '-m', 'base']);
  const base = git(repo.dir, ['rev-parse', 'HEAD']).trim();

  fs.writeFileSync(path.join(repo.dir, 'src', 'a.js'), 'module.exports = 2;\n');
  git(repo.dir, ['add', 'src/a.js']);
  git(repo.dir, ['commit', '-m', 'change a.js']);
  const head = git(repo.dir, ['rev-parse', 'HEAD']).trim();

  // Create fake semgrep binary that passes --version and returns exit 2 + JSON errors + empty paths.scanned on scan
  const binDir = tmpDir('arw-p3c-fakebin-');
  const scriptPath = path.join(binDir, 'fake-semgrep.js');
  fs.writeFileSync(scriptPath, [
    'const args = process.argv.slice(2);',
    'if (args.includes("--version")) { console.log("1.99.0"); process.exit(0); }',
    'console.log(JSON.stringify({',
    '  results: [{ check_id: "demo.rule", path: "./src/a.js", start: { line: 1 }, extra: { message: "valid lead kept" } }],',
    '  errors: [{ type: "FatalError", message: "simulated semgrep crash" }],',
    '  paths: { scanned: [] },',
    '}));',
    'process.exit(2);',
    '',
  ].join('\n'));
  const binPath = process.platform === 'win32'
    ? path.join(binDir, 'fake-semgrep.cmd')
    : path.join(binDir, 'fake-semgrep');
  if (process.platform === 'win32') {
    fs.writeFileSync(binPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
  } else {
    fs.writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
    fs.chmodSync(binPath, 0o755);
  }

  const res = runCli(
    ['check', '--offline', '--local', repo.dir, '--base', base, '--head', head, '--format', 'agent-json'],
    { ARW_SEMGREP_BIN: binPath, ARW_RUFF_BIN: 'arw-missing-ruff', ARW_PMD_BIN: 'arw-missing-pmd' },
  );
  assert.equal(res.status, 3, `failing linter must produce exit 3 (PARTIAL), got ${res.status}: ${res.stderr}`);
  const j = JSON.parse(res.stdout);
  assert.equal(j.execution_status, 'PARTIAL');
  const sg = j.checks.find((c) => c.id === 'semgrep');
  assert.equal(sg.status, 'ERROR', 'semgrep exit 2 must be recorded as ERROR, never EXECUTED');
  assert.equal(sg.coverage.eligible_files, 1);
  assert.equal(sg.coverage.scanned_files, 0, 'scanned_files must reflect paths.scanned (0), not materialized file count (1)');
  assert.ok(j.gaps.some((g) => g.check === 'semgrep' && g.reason === 'error'));
  assert.ok(j.leads.some((l) => l.rule === 'demo.rule'), 'valid leads returned before error should still be preserved');
});

test('P3C-1h (R2-B1): empty linter stdout or JSON missing contract fields must fail as ERROR + PARTIAL (never COMPLETE)', () => {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo.dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, 'src', 'a.js'), 'module.exports = 1;\n');
  git(repo.dir, ['add', '.']);
  git(repo.dir, ['commit', '-m', 'base']);
  const base = git(repo.dir, ['rev-parse', 'HEAD']).trim();

  fs.writeFileSync(path.join(repo.dir, 'src', 'a.js'), 'module.exports = 2;\n');
  git(repo.dir, ['add', 'src/a.js']);
  git(repo.dir, ['commit', '-m', 'change a.js']);
  const head = git(repo.dir, ['rev-parse', 'HEAD']).trim();

  const makeFakeSemgrep = (name, scanBodyJs) => {
    const binDir = tmpDir(`arw-p3c-${name}-`);
    const scriptPath = path.join(binDir, `${name}.js`);
    fs.writeFileSync(scriptPath, `const args = process.argv.slice(2);\nif (args.includes("--version")) { console.log("1.99.0"); process.exit(0); }\n${scanBodyJs}\n`);
    const binPath = process.platform === 'win32' ? path.join(binDir, `${name}.cmd`) : path.join(binDir, name);
    if (process.platform === 'win32') {
      fs.writeFileSync(binPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    } else {
      fs.writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
      fs.chmodSync(binPath, 0o755);
    }
    return binPath;
  };

  // Case 1: Exit 1 with empty stdout -> MUST be ERROR + PARTIAL (exit 3), scanned_files: 0
  const emptyBin = makeFakeSemgrep('empty-semgrep', 'process.exit(1);');
  const rEmpty = runCli(
    ['check', '--offline', '--local', repo.dir, '--base', base, '--head', head, '--format', 'agent-json'],
    { ARW_SEMGREP_BIN: emptyBin, ARW_RUFF_BIN: 'arw-missing-ruff', ARW_PMD_BIN: 'arw-missing-pmd' },
  );
  assert.equal(rEmpty.status, 3, 'empty semgrep stdout with exit 1 must fail as PARTIAL (exit 3)');
  const jEmpty = JSON.parse(rEmpty.stdout);
  assert.equal(jEmpty.execution_status, 'PARTIAL');
  const sgEmpty = jEmpty.checks.find((c) => c.id === 'semgrep');
  assert.equal(sgEmpty.status, 'ERROR');
  assert.equal(sgEmpty.coverage.scanned_files, 0);
  assert.ok(jEmpty.gaps.some((g) => g.check === 'semgrep' && g.reason === 'error'));

  // Case 2: Exit 0 with `{}` (missing results/errors/paths.scanned) -> MUST be ERROR + PARTIAL (exit 3), scanned_files: 0
  const bareObjBin = makeFakeSemgrep('bare-semgrep', 'console.log("{}"); process.exit(0);');
  const rBare = runCli(
    ['check', '--offline', '--local', repo.dir, '--base', base, '--head', head, '--format', 'agent-json'],
    { ARW_SEMGREP_BIN: bareObjBin, ARW_RUFF_BIN: 'arw-missing-ruff', ARW_PMD_BIN: 'arw-missing-pmd' },
  );
  assert.equal(rBare.status, 3, 'semgrep JSON missing contract fields must fail as PARTIAL (exit 3)');
  const jBare = JSON.parse(rBare.stdout);
  assert.equal(jBare.execution_status, 'PARTIAL');
  const sgBare = jBare.checks.find((c) => c.id === 'semgrep');
  assert.equal(sgBare.status, 'ERROR');
  assert.equal(sgBare.coverage.scanned_files, 0);
  assert.ok(jBare.gaps.some((g) => g.check === 'semgrep' && g.reason === 'error'));
});

test('P3C-1i (R2-B2): pins diff prefixes against custom Git diff.dstPrefix/mnemonicPrefix and flags unmapped diff hunks as PARTIAL gap', () => {
  const repo = makeRepo();
  const FAKE_AWS = 'AKIAIOSFODNN7EXAMPLE';
  fs.writeFileSync(path.join(repo.dir, 'cfg.txt'), 'clean\n');
  git(repo.dir, ['add', 'cfg.txt']);
  git(repo.dir, ['commit', '-m', 'base']);
  const base = git(repo.dir, ['rev-parse', 'HEAD']).trim();

  fs.writeFileSync(path.join(repo.dir, 'cfg.txt'), `key = "${FAKE_AWS}"\n`);
  git(repo.dir, ['add', 'cfg.txt']);
  git(repo.dir, ['commit', '-m', 'add key']);
  const head = git(repo.dir, ['rev-parse', 'HEAD']).trim();

  // Baseline without custom prefix
  const rStd = runCli(['check', '--offline', '--local', repo.dir, '--base', base, '--head', head, '--format', 'agent-json']);
  assert.equal(rStd.status, 0);
  const jStd = JSON.parse(rStd.stdout);

  // Configure hostile custom Git diff prefixes in the repo config (branch/range & staged)
  git(repo.dir, ['config', 'diff.dstPrefix', 'review/']);
  git(repo.dir, ['config', 'diff.srcPrefix', 'orig/']);
  git(repo.dir, ['config', 'diff.mnemonicPrefix', 'true']);
  git(repo.dir, ['config', 'diff.noprefix', 'true']);

  const rCustom = runCli(['check', '--offline', '--local', repo.dir, '--base', base, '--head', head, '--format', 'agent-json']);
  assert.equal(rCustom.status, 0);
  const jCustom = JSON.parse(rCustom.stdout);
  assert.equal(jCustom.leads.length, jStd.leads.length, 'custom Git diff prefix config must produce identical leads');
  assert.ok(jCustom.leads.some((l) => l.category === 'secrets' && l.path === 'cfg.txt'), 'secret lead must still be detected under custom diff prefix config');
  assert.ok(!rCustom.stdout.includes(FAKE_AWS), 'sentinel must remain redacted');

  // Also test staged mode under custom prefix config
  fs.writeFileSync(path.join(repo.dir, 'staged_cfg.txt'), `key2 = "${FAKE_AWS}"\n`);
  git(repo.dir, ['add', 'staged_cfg.txt']);
  const rStaged = runCli(['check', '--offline', '--local', repo.dir, '--mode', 'staged', '--format', 'agent-json']);
  assert.equal(rStaged.status, 0);
  const jStaged = JSON.parse(rStaged.stdout);
  assert.ok(jStaged.leads.some((l) => l.category === 'secrets' && l.path === 'staged_cfg.txt'), 'staged mode must detect secret under custom diff prefix config');

  // Verify unquoteGitPath decodes C-quoted paths properly
  const { unquoteGitPath } = require('../src/lib/offline-check');
  assert.equal(unquoteGitPath('"src/a\\"b\\tc.txt"'), 'src/a"b\tc.txt');

  // R3-B1 regression: files literally under a/ or b/ must NEVER be double-stripped or misattributed to cfg.txt!
  const abRepo = makeRepo();
  fs.mkdirSync(path.join(abRepo.dir, 'a'), { recursive: true });
  fs.mkdirSync(path.join(abRepo.dir, 'b'), { recursive: true });
  fs.writeFileSync(path.join(abRepo.dir, 'cfg.txt'), 'root v1\n');
  fs.writeFileSync(path.join(abRepo.dir, 'a', 'cfg.txt'), 'a v1\n');
  fs.writeFileSync(path.join(abRepo.dir, 'b', 'cfg.txt'), 'b v1\n');
  git(abRepo.dir, ['add', '.']);
  git(abRepo.dir, ['commit', '-m', 'base a/ b/ root']);
  const abBase = git(abRepo.dir, ['rev-parse', 'HEAD']).trim();

  // Case A: a/cfg.txt alone
  fs.writeFileSync(path.join(abRepo.dir, 'a', 'cfg.txt'), `key = "${FAKE_AWS}"\n`);
  git(abRepo.dir, ['add', 'a/cfg.txt']);
  git(abRepo.dir, ['commit', '-m', 'secret in a/cfg.txt']);
  const aSoloHead = git(abRepo.dir, ['rev-parse', 'HEAD']).trim();
  const rASolo = runCli(['check', '--offline', '--local', abRepo.dir, '--base', abBase, '--head', aSoloHead, '--format', 'agent-json']);
  assert.equal(rASolo.status, 0, `a/cfg.txt solo failed: ${rASolo.stderr}\n${rASolo.stdout}`);
  const jASolo = JSON.parse(rASolo.stdout);
  assert.equal(jASolo.execution_status, 'COMPLETE');
  assert.equal(jASolo.leads.length, 1);
  assert.equal(jASolo.leads[0].path, 'a/cfg.txt');

  // Case B: b/cfg.txt alone
  git(abRepo.dir, ['checkout', '-q', abBase]);
  git(abRepo.dir, ['checkout', '-q', '-b', 'b-solo']);
  fs.writeFileSync(path.join(abRepo.dir, 'b', 'cfg.txt'), `key = "${FAKE_AWS}"\n`);
  git(abRepo.dir, ['add', 'b/cfg.txt']);
  git(abRepo.dir, ['commit', '-m', 'secret in b/cfg.txt']);
  const bSoloHead = git(abRepo.dir, ['rev-parse', 'HEAD']).trim();
  const rBSolo = runCli(['check', '--offline', '--local', abRepo.dir, '--base', abBase, '--head', bSoloHead, '--format', 'agent-json']);
  assert.equal(rBSolo.status, 0, `b/cfg.txt solo failed: ${rBSolo.stderr}\n${rBSolo.stdout}`);
  const jBSolo = JSON.parse(rBSolo.stdout);
  assert.equal(jBSolo.execution_status, 'COMPLETE');
  assert.equal(jBSolo.leads.length, 1);
  assert.equal(jBSolo.leads[0].path, 'b/cfg.txt');

  // Case C: a/cfg.txt (secret) AND cfg.txt (clean) changed together -> secret MUST attribute to a/cfg.txt, NEVER cfg.txt!
  git(abRepo.dir, ['checkout', '-q', abBase]);
  git(abRepo.dir, ['checkout', '-q', '-b', 'ab-both']);
  fs.writeFileSync(path.join(abRepo.dir, 'a', 'cfg.txt'), `key = "${FAKE_AWS}"\n`);
  fs.writeFileSync(path.join(abRepo.dir, 'cfg.txt'), 'root v2 clean\n');
  git(abRepo.dir, ['add', 'a/cfg.txt', 'cfg.txt']);
  git(abRepo.dir, ['commit', '-m', 'secret in a/cfg.txt + clean cfg.txt']);
  const bothHead = git(abRepo.dir, ['rev-parse', 'HEAD']).trim();
  const rBoth = runCli(['check', '--offline', '--local', abRepo.dir, '--base', abBase, '--head', bothHead, '--format', 'agent-json']);
  assert.equal(rBoth.status, 0, `a/cfg.txt + cfg.txt failed: ${rBoth.stderr}\n${rBoth.stdout}`);
  const jBoth = JSON.parse(rBoth.stdout);
  assert.equal(jBoth.execution_status, 'COMPLETE');
  assert.equal(jBoth.leads.length, 1);
  assert.equal(jBoth.leads[0].path, 'a/cfg.txt', 'lead must stay attributed to a/cfg.txt, never misattributed to cfg.txt');
  const secBoth = jBoth.checks.find((c) => c.id === 'secrets');
  assert.equal(secBoth.coverage.eligible_files, 2);
  assert.equal(secBoth.coverage.scanned_files, 2);

  // Verify unmapped hunk-bearing diff path produces PARTIAL + snapshot:unmapped_diff_path gap (never silent COMPLETE)
  const cp = require('node:child_process');
  const origExecFileSync = cp.execFileSync;
  cp.execFileSync = function patchedExec(cmd, args, opts) {
    const res = origExecFileSync.call(this, cmd, args, opts);
    if (cmd === 'git' && Array.isArray(args) && args.includes('diff') && args.includes('--no-color')) {
      return String(res).replace('+++ b/cfg.txt', '+++ rogue/cfg.txt');
    }
    return res;
  };
  try {
    delete require.cache[require.resolve('../src/lib/offline-check')];
    const freshOffline = require('../src/lib/offline-check');
    const unmapped = freshOffline.runOfflineCheck({ dir: repo.dir, base, head });
    assert.equal(unmapped.execution_status, 'PARTIAL', 'unmapped diff hunk must NEVER report COMPLETE');
    assert.ok(unmapped.gaps.some((g) => g.check === 'snapshot' && g.reason === 'unmapped_diff_path'), 'must record unmapped_diff_path gap');
    const secCheck = unmapped.checks.find((c) => c.id === 'secrets');
    assert.equal(secCheck.coverage.scanned_files, 0, 'secrets coverage must not claim 1/1 when file diff failed to map');
  } finally {
    cp.execFileSync = origExecFileSync;
    delete require.cache[require.resolve('../src/lib/offline-check')];
  }
});
