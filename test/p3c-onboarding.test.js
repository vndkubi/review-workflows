'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli', 'arw.js');

test('P3C-3: setup separates offline_ready from model ready, arw --help lists check/demo, and README documents 3 onboarding paths', () => {
  const setup = require('../src/lib/setup');
  // Existing PRESETS and checkEnvironment().ready semantics stay untouched
  assert.deepEqual(setup.PRESETS.map((p) => p.id), ['fast', 'thorough']);
  const probeNoCodex = (id) => ({ ok: id === 'node' || id === 'git', detail: id === 'node' || id === 'git' ? 'ok' : 'missing' });
  const envCheck = setup.checkEnvironment({ probe: probeNoCodex, platform: 'win32' });
  assert.equal(envCheck.ready, false, 'model ready stays false without codex');
  assert.equal(envCheck.offline_ready, true, 'offline_ready must be true when node + git are available');

  const help = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /\barw check --offline\b/);
  assert.match(help.stdout, /\barw demo\b/);

  // The Windows runner sometimes spent the entire timeout probing the
  // host before printing anything. setup.test.js exercises those probes.
  const offline = path.join(__dirname, 'fixtures', 'setup-offline-only.js');
  const setupOut = spawnSync(process.execPath, ['--require', offline, CLI, 'setup', '--check'], {
    encoding: 'utf8', timeout: 20000,
  });
  assert.ifError(setupOut.error);
  assert.equal(setupOut.status, 1, setupOut.stderr);
  assert.match(setupOut.stdout, /Offline checks\s+READY\b/i);
  assert.match(setupOut.stdout, /Model review\s+NOT READY\b/i);
  assert.match(setupOut.stdout, /arw demo/i);
  assert.match(setupOut.stdout, /arw check --offline/i);

  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /node src\/cli\/arw\.js demo/);
  assert.match(readme, /node src\/cli\/arw\.js check --offline/);
  assert.match(readme, /thorough/);
});
