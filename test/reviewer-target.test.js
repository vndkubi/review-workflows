'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { reviewerPrView } = require('../src/lib/github');
const { observe, freshness } = require('../src/lib/reviewer-snapshot');

// Seen on appsmithorg/appsmith#21720. Git advertised d535b1e for
// release while pullRequest.baseRefOid was still 6a8806f.
const repo = 'acme/shop';
const info = {
  number: 7, state: 'OPEN', isDraft: false, url: 'https://github.com/acme/shop/pull/7',
  headRefName: 'topic', headRefOid: 'a'.repeat(40), baseRefName: 'release', baseRefOid: 'b'.repeat(40),
  baseRef: { name: 'release', target: { oid: 'c'.repeat(40) } }, author: { login: 'alice' },
  title: 'Example', body: '',
};
function read(pr) {
  return reviewerPrView(repo, 7, 10000, (args, input, timeout) => {
    assert.deepEqual(args.slice(0, 2), ['api', 'graphql']);
    assert.equal(timeout, 10000);
    assert.ok(args.includes('number=7'));
    assert.match(args.join(' '), /baseRef\s*\{\s*name\s+target\s*\{\s*oid/);
    return JSON.stringify({ data: { repository: { pullRequest: pr } } });
  });
}

test('AT07: snapshot uses the current branch tip from GitHub', () => {
  assert.equal(observe(repo, 7, info).target, info.baseRef.target.oid);
});

test('AT07: pin the actual target ref, even if the PR base OID is historical', () => {
  const remote = observe(repo, 7, read(info));
  assert.equal(remote.target, info.baseRef.target.oid);
  const moved = { ...info, baseRef: { name: 'release', target: { oid: 'd'.repeat(40) } } };
  assert.equal(freshness({ remote }, () => read(moved)).status, 'stale');
  assert.equal(freshness({ remote }, () => read({ ...info, baseRefOid: 'e'.repeat(40) })).status, 'current_at_check');
});

test('AT05: missing or inconsistent live target never falls back to the PR base OID', () => {
  for (const baseRef of [null, { name: 'other', target: info.baseRef.target }, { name: 'release', target: null }])
    assert.throws(() => read({ ...info, baseRef }), /target ref/);
});
