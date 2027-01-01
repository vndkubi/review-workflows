'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { tmpDir, sh, write } = require('./helpers');

test('pinned reads retain one copy of unchanged source and respect each revision', () => {
  const cwd = tmpDir('arw-pinned-');
  sh(cwd, ['init', '-q']);
  write(cwd, 'stable.txt', 'x'.repeat(2 ** 20));
  const revs = [];
  for (let i = 0; i < 8; i += 1) {
    write(cwd, 'version.txt', 'v' + i + ' café\r\n');
    sh(cwd, ['add', '--', '*.txt']);
    sh(cwd, ['commit', '-qm', 'fixture']);
    revs.push(sh(cwd, ['rev-parse', 'HEAD']));
  }

  // Measure retained strings in an isolated heap after collection, without
  // including git buffers, the fixture writer or the test runner.
  const probe = String.raw`
    const assert = require('node:assert/strict');
    const git = require(process.argv[1]);
    const revs = process.argv.slice(2);
    const heap = () => { global.gc(); global.gc(); return process.memoryUsage().heapUsed; };
    const before = heap();
    for (const rev of revs) {
      assert.equal(git.warmBlobs(process.cwd(), rev, ['stable.txt', 'version.txt']), 2);
    }
    const growth = heap() - before;
    for (const [i, rev] of revs.entries()) {
      assert.equal(git.warmBlobs(process.cwd(), rev, ['stable.txt']), 0);
      assert.equal(git.showFile(process.cwd(), rev, 'stable.txt'), 'x'.repeat(2 ** 20));
      assert.equal(git.showFile(process.cwd(), rev, 'version.txt'), 'v' + i + ' café\r\n');
    }
    process.stdout.write(String(growth));
  `;
  const growth = Number(execFileSync(process.execPath, ['--expose-gc', '-e', probe,
    require.resolve('../src/lib/git'), ...revs], { cwd, encoding: 'utf8', windowsHide: true }));
  assert.ok(growth < 4 * 2 ** 20, 'retained bytes = ' + growth);
});
