'use strict';
// related.js: entries stay backward compatible; role and refs are optional.
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, sh, write } = require('./helpers');
const { resolveRelated } = require('../src/lib/related');

function repoWithTags() {
  const dir = tmpDir('arw-related-');
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, 'a.txt', 'one\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'one']);
  sh(dir, ['tag', 'v3.2']);
  const v32 = sh(dir, ['rev-parse', 'HEAD']);
  write(dir, 'a.txt', 'two\n');
  sh(dir, ['commit', '-q', '-am', 'two']);
  const head = sh(dir, ['rev-parse', 'HEAD']);
  return { dir, v32, head };
}

test('the existing entry forms resolve exactly as before, with no role or resolved_refs keys', () => {
  const r = repoWithTags();
  const repos = { 'acme/web': { checkout: r.dir } };
  const [byName, byPath, pinned] = resolveRelated(['acme/web', r.dir, { repo: 'acme/web', ref: 'v3.2' }], repos);
  assert.deepEqual(byName, { name: 'acme/web', dir: r.dir, sha: r.head });
  assert.equal(byPath.sha, r.head);
  assert.deepEqual(pinned, { name: 'acme/web', dir: r.dir, ref: 'v3.2', sha: r.v32 });
});

test('role is carried through, and refs are resolved to full shas while sha stays the primary ref', () => {
  const r = repoWithTags();
  const repos = { 'acme/web': { checkout: r.dir } };
  const [up, down] = resolveRelated([
    { repo: 'acme/web', role: 'upstream' },
    { repo: 'acme/web', role: 'downstream', refs: ['HEAD', 'v3.2'] },
  ], repos);
  assert.equal(up.role, 'upstream');
  assert.equal('resolved_refs' in up, false);
  assert.equal(down.role, 'downstream');
  assert.equal(down.sha, r.head, 'top-level sha is the first ref, so existing callers keep working');
  assert.deepEqual(down.resolved_refs, [{ ref: 'HEAD', sha: r.head }, { ref: 'v3.2', sha: r.v32 }]);
  for (const x of down.resolved_refs) assert.match(x.sha, /^[0-9a-f]{40}$/);
});

test('an explicit ref stays the primary one when refs also lists others', () => {
  const r = repoWithTags();
  const [x] = resolveRelated([{ repo: 'acme/web', ref: 'v3.2', refs: ['HEAD'] }], { 'acme/web': { checkout: r.dir } });
  assert.equal(x.sha, r.v32);
  assert.deepEqual(x.resolved_refs, [{ ref: 'HEAD', sha: r.head }]);
});

test('a bad role, a bad refs list or a ref that does not resolve is an error entry', () => {
  const r = repoWithTags();
  const repos = { 'acme/web': { checkout: r.dir } };
  const out = resolveRelated([
    { repo: 'acme/web', role: 'sideways' },
    { repo: 'acme/web', refs: 'v3.2' },
    { repo: 'acme/web', refs: ['HEAD', 'no-such-tag'] },
  ], repos);
  assert.match(out[0].error, /role "sideways" must be upstream or downstream/);
  assert.match(out[1].error, /refs must be a list/);
  assert.match(out[2].error, /ref "no-such-tag" does not resolve/);
});
