'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { comparableDiff } = require('../src/lib/eval-patch');
test('paired diff ignores git abbreviation width only in index headers', () => {
  const old = 'index 0000000..aabbccd 100644\n+index 0000000..aabbccd\n';
  const full = old.replace('0000000..aabbccd','000000000..aabbccdee');
  assert.equal(comparableDiff(old),comparableDiff(full));
  assert.notEqual(comparableDiff(old),comparableDiff(old.replace('+index','-index')));
  assert.notEqual(comparableDiff(old),comparableDiff(old.replace('aabbccd','aabbcce')));
  assert.notEqual(comparableDiff(old),comparableDiff(old.replace('644','755')));
});
