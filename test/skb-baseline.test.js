'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { fixture, cartConsumers } = require('./fixtures/skb');

test('SKB control: legacy grep does not establish HTTP method, code usage or multi-version coverage', t => {
  const { root, server, client } = fixture(t);
  process.env.ARW_RUNS_DIR = path.join(root, 'runs');
  process.env.ARW_JAVA_AST = 'off';
  const { analyzeImpact } = require('../src/lib/impact');
  const { resolveRelated } = require('../src/lib/related');
  const { parsePatch } = require('../src/lib/patch');
  const git = require('../src/lib/git');
  const parsed = parsePatch(git.diffPatch(server.dir, server.base, server.head));
  function probe(refs) {
    const related = resolveRelated([{ path: client.dir, role: 'downstream', refs }]);
    const result = analyzeImpact({ cwd: server.dir, base: server.base, parsed, related });
    return result.edges.filter(e => e.confidence === 'http').map(e => e.from.path).sort();
  }
  const latest = probe(['HEAD', 'v1']);
  const older = probe(['v1', 'HEAD']);
  const tp = latest.filter(p => cartConsumers.includes(p)).length;
  t.diagnostic(JSON.stringify({ latest, older, tp, fp: latest.length - tp, fn: cartConsumers.length - tp }));
  assert.ok(latest.includes('Web.ts'));
  assert.ok(older.includes('Old.swift'));
  assert.ok(latest.includes('Post.ts') && latest.includes('README.md'));
  assert.ok(!latest.includes('Split.ts') && !latest.includes('Old.swift'));
});

test('SKB control: inventory and cache must distinguish source, contracts and unsupported files', t => {
  const { root, server } = fixture(t);
  process.env.ARW_RUNS_DIR = path.join(root, 'runs');
  const { treeEntries } = require('../src/lib/git');
  const { indexAll } = require('../src/lib/impact');
  const tree = treeEntries(server.dir, server.head);
  assert.equal(tree.size, 8);
  assert.ok(tree.has('unknown.xyz') && tree.has('migration.sql'));
  const runs = [];
  for (const rev of [server.base, server.base, server.head]) {
    const start = performance.now();
    const { indexes, index } = indexAll(server.dir, { ...process.env, ARW_INDEX_CACHE: 'on' }, { rev });
    runs.push({ ms: Math.round(performance.now() - start), indexed: index.indexed, ...indexes._brainStats });
  }
  t.diagnostic(JSON.stringify({ inventory: tree.size, runs, peakKiB: process.resourceUsage().maxRSS }));
  assert.equal(runs[0].indexed, 5);
  assert.equal(runs[1].cache_misses, 0);
  assert.equal(runs[2].cache_misses, 1);
});
