'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { indexFile, callSites, referenceSites } = require('../src/lib/impact');

function scan(files) {
  const index = indexFile('lib.py', 'def go(x):\n    return x\n');
  return callSites({ ...index.methods[0], path: index.path, index }, files);
}

function callers(n) {
  return Array.from({ length: n }, (_, i) => ({
    lang: 'python', path: 'mod' + i + '.py', module: 'mod' + i, imports: [], types: [], methods: [],
    text: 'from lib import go\r\n' + '\n'.repeat(i % 11) + 'go(' + i + ')\n',
  }));
}

test('scanning 258 callers twice does not rebuild a text-keyed index', () => {
  const files = callers(258);
  const first = scan(files);
  assert.deepEqual(first.map(s => [s.file, s.line]), files.map((f, i) => [f.path, 2 + i % 11]));
  const texts = new Set(files.map(f => f.text));
  const set = Map.prototype.set;
  let rebuilt = 0;
  let next;
  try {
    Map.prototype.set = function (key, value) {
      if (texts.has(key)) rebuilt += 1;
      return set.call(this, key, value);
    };
    next = scan(files);
  } finally {
    Map.prototype.set = set;
  }
  assert.deepEqual(next, first);
  assert.equal(rebuilt, 0);
});

test('large scans never apply stale line offsets to changed contents at the same path', () => {
  const files = callers(1100);
  const expected = scan(files);
  assert.deepEqual(scan(files), expected);
  files[0].text = '\n\n' + files[0].text;
  assert.equal(scan(files)[0].line, 4);
});

test('a delimiter can be a newline, several matches can share a line, and blank lines count', () => {
  const [file] = callers(1);
  file.text = 'go(0)\r\ngo(1); go(2)\n\n\n    go(3)';
  assert.deepEqual(scan([file]).map(s => s.line), [1, 2, 5]);
  file.text = 'limitX\n\nlimitX\r\nlimitX';
  const target = { path: 'lib.py', index: file, name: 'limitX' };
  assert.deepEqual(referenceSites(target, [file]).map(s => s.line), [1, 3, 4]);
});
