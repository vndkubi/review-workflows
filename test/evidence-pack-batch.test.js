'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const { tmpDir, sh, write } = require('./helpers');

test('evidence reads pinned blobs once, with the Git deadline and per-file fallback', (t) => {
  Object.assign(process.env, {
    ARW_RUNS_DIR: tmpDir('arw-pack-runs-'), ARW_IMPACT: 'off', ARW_FULL_FLOW: 'off',
    ARW_MAX_CALLEE_CARDS: '0', ARW_SCHEMA_READER: 'off', ARW_IMPLICIT_SPEC: 'off',
  });
  const cwd = tmpDir('arw-pack-');
  sh(cwd, ['init', '-q']);
  write(cwd, 'a b.md', 'first\r\nsecond\r\n');
  write(cwd, 'renamed.md', 'café\nlast');
  write(cwd, 'empty.md', '');
  sh(cwd, ['add', '--', 'a b.md', 'renamed.md', 'empty.md']);
  sh(cwd, ['commit', '-qm', 'fixture']);
  const head = sh(cwd, ['rev-parse', 'HEAD']);
  const exec = cp.execFileSync;
  const batches = [], shows = [];
  let fail = false;
  t.mock.method(cp, 'execFileSync', (bin, args, opts) => {
    if (bin === 'git' && args[0] === 'cat-file' && opts.input.includes('a b.md')) {
      batches.push(opts);
      if (fail) throw Error('batch unavailable');
    }
    if (bin === 'git' && args[0] === 'show') shows.push(args[1]);
    return exec(bin, args, opts);
  });
  const git = require('../src/lib/git');
  const { buildEvidencePack } = require('../src/lib/evidence-pack');
  const changed = [
    { status: 'M', path: 'a b.md' }, { status: 'D', path: 'gone.md' },
    { status: 'R', old_path: 'old.md', path: 'renamed.md' }, { status: 'A', path: 'empty.md' },
    { status: 'M', path: 'missing.md' }, { status: 'M', path: 'yarn.lock' },
  ];
  const read = (dir, files = changed, rev = head) => git.boundedRead(Date.now() + 30000, () =>
    buildEvidencePack({ cwd: dir, head: rev, base: head, changed: files, parsed: [] }).text);
  const expected = read(cwd);
  assert.equal(batches.length, 1);
  const [batch] = batches;
  assert.equal(batch.input, ['a b.md', 'renamed.md', 'empty.md', 'missing.md'].map(p => head + ':' + p + '\n').join(''));
  assert.ok(batch.timeout > 0 && batch.timeout <= 30000);
  assert.equal(batch.env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(batch.env.GCM_INTERACTIVE, 'never');
  assert.deepEqual(shows, [head + ':missing.md']);
  assert.match(expected, /M a b\.md \[2 lines at head\]/);
  assert.match(expected, /R renamed\.md \(from old\.md\) \[2 lines at head\]/);
  // The renderer counts an empty string as one line and an absent blob as zero.
  assert.match(expected, /A empty\.md \[1 lines at head\]/);
  assert.match(expected, /M missing\.md \[0 lines at head\]/);
  assert.equal(read(cwd), expected);
  assert.equal(batches.length, 1);
  assert.equal(shows.length, 1);

  // Distinct cache keys for the same repository exercise a cold fallback.
  fail = true;
  const alternate = cwd + '/.';
  assert.equal(read(alternate), expected);
  assert.equal(batches.length, 2);
  assert.deepEqual(shows.slice(1), ['a b.md', 'renamed.md', 'empty.md', 'missing.md'].map(p => head + ':' + p));
  read(cwd + '/./.', changed.slice(0, 1));
  read(cwd, changed, 'HEAD');
  assert.equal(batches.length, 2);
});
