'use strict';
// The hooks that keep a run's frozen hashes stable and the public repository
// free of private run data. They are scripts; this test invokes them exactly
// as the git/Claude hook wrappers do.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { tmpDir } = require('./helpers');

const ROOT = path.join(__dirname, '..');
const GUARD = path.join(ROOT, 'scripts', 'hooks', 'guard-frozen-edit.js');
const PRE_COMMIT = path.join(ROOT, 'scripts', 'hooks', 'pre-commit.js');

function guard(script, cwd, filePath, env = {}) {
  return spawnSync(process.execPath, [script], {
    cwd,
    encoding: 'utf8',
    input: JSON.stringify({ cwd, tool_input: { file_path: filePath } }),
    timeout: 30000,
    env: { ...process.env, ...env },
  });
}

test('guard-frozen-edit blocks a frozen edit when this checkout runs a review', async (t) => {
  // Run the same script from a temporary root. The allow case reads a stand-in
  // process list: a real review on this machine (`node src/cli/arw.js review`,
  // a relative path that counts for every checkout) would otherwise block it.
  const root = tmpDir('arw-hook-root-');
  fs.mkdirSync(path.join(root, 'scripts', 'hooks'), { recursive: true });
  const script = path.join(root, 'scripts', 'hooks', 'guard-frozen-edit.js');
  fs.copyFileSync(GUARD, script);
  const arw = path.join(root, 'src', 'cli', 'arw.js');
  const list = path.join(root, 'processes.txt');

  fs.writeFileSync(list, `"${process.execPath}" ${path.join(tmpDir('arw-other-'), 'src', 'cli', 'arw.js')} review --repo o/n --pr 1\n`);
  const allowed = guard(script, root, 'src/lib/x.js', { ARW_GUARD_PROCESSES: list });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stderr, '');

  fs.writeFileSync(list, `"${process.execPath}" src/cli/arw.js review --repo o/n --pr 1\n`);
  const relative = guard(script, root, 'src/lib/x.js', { ARW_GUARD_PROCESSES: list });
  assert.equal(relative.status, 2, 'a relative arw.js path cannot be placed, so it counts');

  // A slow process listing can outlive a timer. Keep the stand-in alive
  // until this test closes its pipe (also closed if the parent exits).
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()', arw, 'review'], {
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  try {
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    let blocked = guard(script, root, 'src/lib/x.js');
    assert.equal(blocked.status, 2, blocked.stderr);
    // Even a slow host must refuse the edit. A refusal without a successful
    // lookup does not prove that the live process was actually detected.
    if (blocked.stderr.includes('Could not check for an active run')) {
      t.diagnostic('Process lookup unavailable. Checking the same live process once more.');
      blocked = guard(script, root, 'src/lib/x.js');
      assert.equal(blocked.status, 2, blocked.stderr);
    }
    assert.match(blocked.stderr, /src\/lib\/x\.js/);
    assert.match(blocked.stderr, /run of this checkout is in progress/);
  } finally {
    child.stdin?.end();
    await closed;
  }
});

// Incident: Actions 52588192469 (Windows, Node 26) allowed a frozen edit
// after 15.47 s. A failed lookup also returned the same answer as an idle
// checkout. Exercise the error without relying on the speed of the host.
test('a failed process lookup cannot establish that a frozen edit is safe', () => {
  const list = path.join(tmpDir('arw-hook-probe-'), 'processes.txt');
  const env = { ARW_GUARD_PROCESSES: list };
  const check = file => guard(GUARD, ROOT, file, env);

  const unknown = check('src/lib/x.js');
  assert.equal(unknown.status, 2, unknown.stderr);
  assert.match(unknown.stderr, /src\/lib\/x\.js/);
  assert.match(unknown.stderr, /Could not check for an active run/);
  assert.doesNotMatch(unknown.stderr, /in progress|ENOENT|processes\.txt/);
  assert.equal(check('src/web/data.js').status, 0);
  assert.equal(check('../src/lib/x.js').status, 0);
  const evidence = check('runs/a.json');
  assert.equal(evidence.status, 2);
  assert.match(evidence.stderr, /run data is hash-bound/);

  fs.writeFileSync(list, '');
  assert.equal(check('src/lib/x.js').status, 0);
  fs.writeFileSync(list, `"${process.execPath}" "${path.join(ROOT, 'src', 'cli', 'arw.js')}" review\n`);
  const busy = check('config/schemas/review.schema.json');
  assert.equal(busy.status, 2, busy.stderr);
  assert.match(busy.stderr, /run of this checkout is in progress/);
});

test('pre-commit refuses a staged private path', () => {
  const repo = tmpDir('arw-hooks-');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  fs.mkdirSync(path.join(repo, 'runs'));
  fs.writeFileSync(path.join(repo, 'runs', 'a.json'), '{}\n');
  execFileSync('git', ['add', '-f', 'runs/a.json'], { cwd: repo });
  const refused = spawnSync(process.execPath, [PRE_COMMIT], { cwd: repo, encoding: 'utf8' });
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /runs\/a\.json: run data/);

  execFileSync('git', ['rm', '--cached', 'runs/a.json'], { cwd: repo });
  fs.writeFileSync(path.join(repo, '.env'), 'TOKEN=secret\n');
  execFileSync('git', ['add', '-f', '.env'], { cwd: repo });
  const env = spawnSync(process.execPath, [PRE_COMMIT], { cwd: repo, encoding: 'utf8' });
  assert.equal(env.status, 1, env.stderr);
  assert.match(env.stderr, /\.env: secrets/);
});

test('the test runner drops the GIT_* variables a git hook exports, so fixtures never touch this repository', () => {
  // Incident: the pre-push hook ran `node scripts/test.js` from a linked
  // worktree with GIT_DIR exported; every fixture `git init` / `git config`
  // then wrote to this repository's config (core.bare=true) and 107 tests failed.
  const dir = tmpDir('arw-runner-env-');
  const out = path.join(dir, 'env.json');
  const probe = path.join(dir, 'probe.test.js');
  fs.writeFileSync(probe, `require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(Object.keys(process.env).filter((k) => /^GIT_/.test(k))));\n`);
  // A nested node --test that inherits NODE_TEST_CONTEXT reports to its parent
  // instead of running the file.
  const { NODE_TEST_CONTEXT, ...outer } = process.env;
  const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'test.js'), probe], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...outer, GIT_DIR: path.join(dir, 'not-a-repo'), GIT_WORK_TREE: dir, GIT_INDEX_FILE: path.join(dir, 'index'), GIT_PREFIX: '' },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const left = JSON.parse(fs.readFileSync(out, 'utf8'));
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) assert.ok(!left.includes(key), `${key} reached the tests`);
});
