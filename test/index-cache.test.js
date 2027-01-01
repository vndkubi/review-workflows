'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tmpDir, sh, write } = require('./helpers');
const git = require('../src/lib/git');
const indexCache = require('../src/lib/index-cache');

// A warm Appsmith index classified an empty .ts file as Java. The same blob
// under a new Python path also kept its old module and lost a resolved caller.
for (const backend of ['pack', 'sqlite']) {
  test('impact cache binds language, module and flags to each path in ' + backend, t => {
    const { indexAll, callSites } = require('../src/lib/impact');
    const root = tmpDir('arw-identity-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const env = { ARW_RUNS_DIR: path.join(root, 'runs'), ARW_BRAIN_BACKEND: backend, ARW_INDEX_CACHE: 'on' };
    const cwd = path.join(root, 'a');
    fs.mkdirSync(cwd);
    sh(cwd, ['init', '-b', 'main']);
    const text = 'def total(value):\n    return value + 1\n';
    write(cwd, 'domain/amount.py', text);
    write(cwd, 'ui.js', 'export function read() { return 0; }\n');
    write(cwd, 'client.py', 'from api.price import total\n\ndef charge():\n    return total(2)\n');
    sh(cwd, ['add', '--', 'domain/amount.py', 'ui.js', 'client.py']);
    sh(cwd, ['commit', '-qm', 'base']);
    const load = (dir = cwd, rev = 'HEAD') => indexAll(dir, env, { rev }).indexes;
    const first = load();
    assert.equal(first._brainStats.cache_hits, 0);
    fs.mkdirSync(path.join(cwd, 'api'));
    sh(cwd, ['mv', 'domain/amount.py', 'api/price.py']);
    sh(cwd, ['mv', 'ui.js', 'ui.ts']);
    sh(cwd, ['commit', '-qm', 'moves']);
    const moved = load();
    const price = moved.find(x => x.path === 'api/price.py');
    assert.equal(price.module, 'api.price');
    assert.equal(price.flags.domain, false);
    assert.equal(price.flags.controller, true);
    assert.equal(moved.find(x => x.path === 'ui.ts').lang, 'typescript');
    assert.equal(moved._brainStats.cache_hits, 1);
    const target = { ...price.methods[0], path: price.path, index: price };
    assert.deepEqual(callSites(target, moved).map(x => [x.file, x.line, x.confidence]), [['client.py', 4, 'resolved']]);
    const warm = load();
    assert.equal(warm._brainStats.cache_hits, 3);
    assert.match(warm.find(x => x.path === price.path).text, /def total/);

    // A linked worktree shares the repository. A separate clone does not.
    const linked = path.join(root, 'linked');
    sh(cwd, ['worktree', 'add', '--detach', linked, 'HEAD']);
    assert.equal(load(linked)._brainStats.cache_hits, 3);
    const clone = path.join(root, 'clone');
    sh(root, ['clone', '--no-hardlinks', cwd, clone]);
    assert.equal(load(clone)._brainStats.cache_hits, 0);
    assert.equal(load(clone)._brainStats.cache_hits, 3);
  });
}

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
