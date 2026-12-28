'use strict';
// The CI isolation job must fail when a ruff test was skipped.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tmpDir } = require('./helpers');

test('ruff skips are reported; an unrelated skip is allowed', () => {
  const { skippedIsolation } = require('../scripts/check-skips');
  const text = [
    'ok 2 - real ruff: hits on changed files # SKIP ruff not installed',
    'ok 4 - javac: overloads # SKIP no JDK 11+ on PATH',
    'not ok 5 - a real failure',
  ].join('\n');
  assert.deepEqual(skippedIsolation(text).map((line) => line.split(' - ')[1].split(' #')[0]), [
    'real ruff: hits on changed files',
  ]);
  assert.deepEqual(skippedIsolation('ok 1 - javac # SKIP no JDK 11+ on PATH'), []);
});

test('the CLI exits 1 with the skipped ruff test names', () => {
  const file = path.join(tmpDir('arw-skips-'), 'test.log');
  fs.writeFileSync(file, 'ok 1 - real ruff: hits # SKIP ruff not installed\n');
  const res = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'check-skips.js'), file], { encoding: 'utf8' });
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /real ruff: hits/);
  assert.match(res.stderr, /ruff tests must run/);
});

const ruff = 'ok 1 - real ruff: hits on changed files';
const javac = 'ok 2 - javac: overloads, var, chained calls and interface dispatch';

test('isolation needs actual passes for both tools, even when the runner exits zero', () => {
  const { missingChecks } = require('../scripts/check-skips');
  assert.deepEqual(missingChecks(''), ['ruff', 'javac']);
  assert.deepEqual(missingChecks(ruff), ['javac']);
  assert.deepEqual(missingChecks(javac), ['ruff']);
  for (const line of ['# Subtest: real ruff: hits', 'not ' + ruff, ruff + ' # SKIP', ruff + ' # TODO',
    'ok 3 - checks that real ruff: passes', '# ' + ruff]) {
    assert.deepEqual(missingChecks([line, javac].join('\n')), ['ruff'], line);
  }
  assert.deepEqual(missingChecks([ruff, javac + ' # SKIP no compiler'].join('\n')), ['javac']);
  assert.deepEqual(missingChecks([ruff, javac].join('\r\n')), []);
});

test('the CLI rejects an empty report and accepts unrelated platform skips with both tools present', () => {
  const run = input => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'check-skips.js')], { input, encoding: 'utf8' });
  const empty = run('');
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /ruff.*javac/);
  const good = run([ruff, javac, 'ok 3 - Windows wrapper # SKIP'].join('\n'));
  assert.equal(good.status, 0, good.stderr);
});
