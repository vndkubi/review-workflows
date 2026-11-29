'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tmpDir, sh, write } = require('./helpers');
const git = require('../src/lib/git');
const indexCache = require('../src/lib/index-cache');

test('git.readBlobs, treeEntries and dirtyFiles read repo state in batched calls', () => {
  const repo = tmpDir('arw-git-batch-');
  sh(repo, ['init', '-b', 'main']);
  write(repo, 'src/A.java', 'package demo;\nclass A { void run() {} }\n');
  write(repo, 'src/B.java', 'package demo;\nclass B { void go() {} }\n');
  sh(repo, ['add', '.']);
  sh(repo, ['commit', '-m', 'init']);
  const head = git.revParse(repo, 'HEAD');

  const blobs = git.readBlobs(repo, head, ['src/A.java', 'src/Missing.java', 'src/B.java']);
  assert.equal(blobs.size, 2);
  assert.match(blobs.get('src/A.java'), /class A/);
  assert.match(blobs.get('src/B.java'), /class B/);
  assert.equal(blobs.has('src/Missing.java'), false);

  const tree = git.treeEntries(repo, head);
  assert.ok(tree.has('src/A.java'));
  assert.match(tree.get('src/A.java').sha, /^[0-9a-f]{40}$/);
  assert.ok(tree.get('src/A.java').bytes > 10);
  assert.equal(git.dirtyFiles(repo).size, 0);

  // Dirty edit + untracked file are detected.
  fs.writeFileSync(path.join(repo, 'src/A.java'), 'package demo;\nclass A { void changed() {} }\n');
  fs.writeFileSync(path.join(repo, 'src/Untracked.java'), 'class Untracked {}\n');
  const dirty = git.dirtyFiles(repo);
  assert.ok(dirty.has('src/A.java'));
  assert.ok(dirty.has('src/Untracked.java'));
  assert.equal(dirty.has('src/B.java'), false);
});

test('index-cache round-trips FileIndex (including Map<Set> vars), isolates keys and prunes stale dirs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-idx-cache-'));
  const keyA = indexCache.cacheKey('tool-digest-aaaa');
  const keyB = indexCache.cacheKey('tool-digest-bbbb');
  assert.notEqual(keyA, keyB);

  const sample = {
    lang: 'java',
    path: 'src/A.java',
    text: 'package demo;\nclass A { void run() {} }\n',
    pkg: 'demo',
    imports: ['demo.B'],
    types: [{ name: 'A', supers: ['Base'], start: 2, end: 2 }],
    methods: [{ name: 'run', owner: 'A', start: 2, end: 2, params: 0, varargs: false }],
    vars: new Map([['svc', new Set(['OrderService', 'Service'])]]),
  };

  const blobSha = 'a'.repeat(40);
  assert.equal(indexCache.getCached(keyA, blobSha, { root }), null);

  indexCache.putCached(keyA, blobSha, sample, { root });
  const hit = indexCache.getCached(keyA, blobSha, { root });
  assert.ok(hit);
  assert.equal(hit.lang, 'java');
  assert.equal(hit.path, 'src/A.java');
  assert.deepEqual(hit.methods, sample.methods);
  assert.ok(hit.vars instanceof Map);
  assert.ok(hit.vars.get('svc') instanceof Set);
  assert.deepEqual([...hit.vars.get('svc')].sort(), ['OrderService', 'Service']);

  // Different tool digest misses.
  assert.equal(indexCache.getCached(keyB, blobSha, { root }), null);

  // ARW_INDEX_CACHE=off disables reads/writes.
  assert.equal(indexCache.getCached(keyA, blobSha, { root, env: { ARW_INDEX_CACHE: 'off' } }), null);

  // Pruning stale digests removes keyA when keyB is current.
  indexCache.putCached(keyB, blobSha, sample, { root });
  const pruned = indexCache.pruneStaleCache(keyB, { root });
  assert.equal(pruned.removed, 1);
  assert.equal(indexCache.getCached(keyA, blobSha, { root }), null);
  assert.ok(indexCache.getCached(keyB, blobSha, { root }));

  // Single gzipped repo pack round-trips Map<blobSha, serializedIndex>.
  const packMap = new Map([[blobSha, indexCache.serializeIndex(sample)]]);
  assert.equal(indexCache.saveRepoPack(keyB, '/repo/sentry', packMap, { root }), true);
  const loaded = indexCache.loadRepoPack(keyB, '/repo/sentry', { root });
  assert.equal(loaded.size, 1);
  const restored = indexCache.deserializeIndex(loaded.get(blobSha), 'src/A.java');
  assert.deepEqual(restored.methods, sample.methods);
  assert.ok(restored.vars instanceof Map);
});
