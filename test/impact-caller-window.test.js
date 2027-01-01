'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, sh, write } = require('./helpers');
process.env.ARW_RUNS_DIR = tmpDir('arw-frontier-');
process.env.ARW_INDEX_CACHE = 'on';
const git = require('../src/lib/git');
const { parsePatch } = require('../src/lib/patch');
const { analyzeImpact } = require('../src/lib/impact');

test('a warm index reads independent callers together and preserves graph order on a batch miss', (t) => {
  const cwd = tmpDir('arw-callers-');
  const names = Array.from({ length: 35 }, (_, i) => `fee${String(i).padStart(2, '0')}`);
  const api = value => names.map(n => 'def ' + n + '():\n    return ' + value + '\n').join('\n');
  sh(cwd, ['init', '-q']);
  write(cwd, 'fees.py', api(1));
  for (const n of names) write(cwd, n + '.py', 'from fees import ' + n + '\n\ndef wrapper():\n    return ' + n + '()\n');
  sh(cwd, ['add', '--', '*.py']);
  sh(cwd, ['commit', '-qm', 'base']);
  const base = sh(cwd, ['rev-parse', 'HEAD']);
  write(cwd, 'fees.py', api(2));
  sh(cwd, ['commit', '-qam', 'head']);
  const parsed = parsePatch(git.diffPatch(cwd, base, 'HEAD'));
  const run = () => analyzeImpact({ cwd, base, parsed, depth: 1 });
  const expected = run();
  assert.deepEqual(expected.edges.map(e => e.from.path).sort(), names.map(n => n + '.py'));

  const read = git.readBlobs;
  const batches = [];
  let fail = false;
  t.mock.method(git, 'readBlobs', (dir, rev, files, ...options) => {
    if (rev === 'HEAD' && files.some(p => p !== 'fees.py')) {
      batches.push({ files, options });
      if (fail && files.length > 1) {
        fail = false;
        throw Error('batch unavailable');
      }
    }
    return read(dir, rev, files, ...options);
  });
  assert.deepEqual(run(), expected);
  assert.ok(batches.length < names.length / 2, `got ${batches.length} reads`);
  assert.deepEqual(batches.flatMap(b => b.files).filter(f => f !== 'fees.py').sort(), names.map(n => n + '.py'));
  for (const { files, options } of batches) {
    assert.ok(files.length <= 32);
    if (files.length > 1) assert.deepEqual(options, [16 * 1024 * 1024, { bounded: true }]);
  }
  batches.length = 0;
  fail = true;
  assert.deepEqual(run(), expected);
  assert.ok(batches.some(b => b.files.length > 1));
  assert.ok(batches.some(b => b.files.length === 1));
  batches.length = 0;
  write(cwd, 'fee00.py', 'def wrapper():\n    return 0\n');
  const dirty = run();
  assert.deepEqual(dirty.edges, expected.edges.filter(e => e.from.path !== 'fee00.py'));
  assert.ok(!batches.some(b => b.files.includes('fee00.py')));
});
