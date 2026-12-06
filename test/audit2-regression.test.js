'use strict';
// Findings of the second external deep review (2026-10-14): N2 host-side writes
// and reads following symlinks out of the worktree, N3 stale-lock reclaim
// deleting a live lock, N4 executor module inside the frozen execution manifest,
// and worktree git isolation when .git is removed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { tmpDir, sh, write, makeRepo } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-audit2-runs-');

const { acquireLock } = require('../src/lib/driver');

// A directory link that needs no admin rights on Windows (a junction); a
// symlink elsewhere.
function link(target, at) {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, 'junction');
}

test('N2: confined write preserves worktree boundaries and never follows a directory link out of the worktree', () => {
  const { writeNewFile } = require('../src/lib/confine');
  const root = tmpDir('arw-audit2-n2-');
  const outside = tmpDir('arw-audit2-outside-');
  link(outside, path.join(root, 'tests'));
  assert.throws(() => writeNewFile(root, 'tests/test_new.py', 'x'), /link/);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing was written outside');
  writeNewFile(root, 'other/deep/test_new.py', 'ok');
  assert.equal(fs.readFileSync(path.join(root, 'other', 'deep', 'test_new.py'), 'utf8'), 'ok');
  assert.throws(() => writeNewFile(root, 'other/deep/test_new.py', 'again'), /exists/, 'a new test never overwrites a file');
});

test('N2: a JUnit report that is a link out of the worktree is not read', () => {
  const { readConfined } = require('../src/lib/confine');
  const root = tmpDir('arw-audit2-n2r-');
  const outside = tmpDir('arw-audit2-secret-');
  fs.writeFileSync(path.join(outside, 'TEST-x.xml'), 'SECRET');
  link(outside, path.join(root, 'target', 'surefire-reports'));
  assert.equal(readConfined(root, path.join(root, 'target', 'surefire-reports', 'TEST-x.xml')), null);
  write(root, 'build/r.xml', '<testsuite/>');
  assert.equal(readConfined(root, path.join(root, 'build', 'r.xml')), '<testsuite/>');
});

test('N3: a reclaimer that judged a lock stale does not delete the lock another driver took since', () => {
  const { reclaimStale } = require('../src/lib/driver');
  const runDir = tmpDir('arw-audit2-n3-');
  const lock = path.join(runDir, 'review', 'driver.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const stale = JSON.stringify({ pid: 999999, at: 'x', token: 'old' });
  fs.writeFileSync(lock, stale);
  // B read the stale lock. Meanwhile A reclaimed it and now holds a live one.
  const live = JSON.stringify({ pid: process.ppid, at: 'y', token: 'a' });
  fs.writeFileSync(lock, live);
  assert.equal(reclaimStale(lock, stale), false, 'B must not reclaim');
  assert.equal(fs.readFileSync(lock, 'utf8'), live, "A's lock is intact");
  // The lock B judged is still there: B may take it.
  fs.writeFileSync(lock, stale);
  assert.equal(reclaimStale(lock, stale), true);
  assert.ok(!fs.existsSync(lock));
});

test('N3: many drivers starting together on a stale lock: never two owners at once', async () => {
  const runDir = tmpDir('arw-audit2-n3s-');
  const lock = path.join(runDir, 'review', 'driver.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, at: 'x' }));
  const script = `const { acquireLock } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'lib', 'driver.js'))});
let release; try { release = acquireLock(process.argv[1]); } catch { process.stdout.write('lost'); process.exit(0); }
const start = Date.now(); setTimeout(() => { release(); process.stdout.write('won ' + start + ' ' + Date.now()); }, 400);`;
  const runs = await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', script, runDir], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', () => resolve(out));
  })));
  const held = runs.filter((r) => r.startsWith('won')).map((r) => r.split(' ').slice(1).map(Number));
  assert.ok(held.length >= 1, `someone reclaims the stale lock: ${runs.join(' | ')}`);
  for (let i = 0; i < held.length; i += 1) {
    for (let j = i + 1; j < held.length; j += 1) assert.ok(held[i][1] <= held[j][0] || held[j][1] <= held[i][0], `two drivers held the lock at once: ${JSON.stringify(held)}`);
  }
});

test('N4: the executor module is part of the frozen execution manifest', () => {
  const { freezeContext, verifyContext } = require('../src/lib/freeze');
  const repo = makeRepo();
  const runDir = tmpDir('arw-audit2-n4-');
  const review = { units: [] };
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ review }));
  const saved = { ...process.env };
  try {
    const context = freezeContext({ runDir, checkout: repo.dir, base: repo.base, head: repo.head, changed: [], reviewable: [], patch: '', review, inputs: [] });
    assert.deepEqual(verifyContext(runDir, context), []);
    const mod = path.join(tmpDir('arw-audit2-exec-'), 'exec.js');
    fs.writeFileSync(mod, 'module.exports = async () => ({});\n');
    process.env.ARW_EXECUTOR_MODULE = mod;
    const custom = freezeContext({ runDir, checkout: repo.dir, base: repo.base, head: repo.head, changed: [], reviewable: [], patch: '', review, inputs: [] });
    fs.writeFileSync(mod, 'module.exports = async () => ({ changed: true });\n');
    assert.match(verifyContext(runDir, custom).join('\n'), /executor/, 'the executor module was edited');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('a worktree whose .git file is gone is not mistaken for the repository around it', () => {
  const git = require('../src/lib/git');
  const outer = tmpDir('arw-audit2-outer-');
  sh(outer, ['init', '-q', '-b', 'main']);
  write(outer, 'tool.txt', 'the tool repository\n');
  sh(outer, ['add', '-A']);
  sh(outer, ['commit', '-q', '-m', 'outer']);
  const repo = makeRepo();
  const wt = path.join(outer, 'runs', 'wt');
  sh(repo.dir, ['worktree', 'add', '--detach', wt, repo.head]);
  assert.equal(git.worktreeGit(repo.dir, wt, ['rev-parse', 'HEAD']).trim(), repo.head);
  fs.rmSync(path.join(wt, '.git'), { force: true });
  fs.writeFileSync(path.join(outer, 'tool.txt'), 'edited\n');
  git.worktreeGit(repo.dir, wt, ['checkout', '--', '.'], { allowFail: true });
  assert.equal(fs.readFileSync(path.join(outer, 'tool.txt'), 'utf8'), 'edited\n', 'git did not act on the outer repository');
  assert.equal(git.worktreeGit(repo.dir, wt, ['rev-parse', 'HEAD']).trim(), repo.head, 'the git dir comes from the main repository');
  assert.equal(git.worktreeGit(repo.dir, tmpDir('arw-audit2-notwt-'), ['status'], { allowFail: true }), null);
});
