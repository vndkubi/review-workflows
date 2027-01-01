'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { planGraphCommunities } = require('../src/lib/graph-plan');

test('directory affinity respects whole components, filenames, nested and Unicode paths', (t) => {
  const key = 'ARW_MAX_COMMUNITIES';
  const old = process.env[key];
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  process.env[key] = '6';
  const groups = [
    ['pkg/a/deep/q.js', 'pkg/a/deep2/w.js', 'pkg/a/z.js'],
    ['pkg/a2/next/a.js', 'pkg/ab/deep/r.js', 'pkg/ab/x.js'],
    ['b.js', 'pkg/a'],
    ['pkg/a/中文/x.js', 'pkg/a/中文/y.js'],
    ['pkg/b/c.js', 'pkg/b/z/b.js'],
    ['pkg/b3/k.js'],
  ];
  const plan = planGraphCommunities({ reviewable: groups.flat().reverse() });
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.plan.units.map(u => u.files), groups);
});

test('merging many directories does not tokenize paths once per pair', () => {
  const reviewable = Array.from({ length: 60 }, (_, i) => 'lib/d' + i + '/main.js');
  const paths = new Set(reviewable);
  const split = String.prototype.split;
  let count = 0;
  try {
    String.prototype.split = function (sep, ...rest) {
      if (sep === '/' && paths.has(this)) count += 1;
      return split.call(this, sep, ...rest);
    };
    planGraphCommunities({ reviewable });
  } finally {
    String.prototype.split = split;
  }
  assert.ok(count < 5 * reviewable.length, 'path splits = ' + count);
});
