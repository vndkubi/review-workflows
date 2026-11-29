'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, sh, write } = require('./helpers');
const { analyzeCochange, renderCochange } = require('../src/lib/cochange');
const { fileRisks } = require('../src/lib/pr-size');

test('cochange detects evolutionary coupling partners, ignores bulk commits, and scores fix-churn hotspots', () => {
  const repo = tmpDir('arw-cochange-');
  sh(repo, ['init', '-b', 'main']);
  write(repo, 'src/Order.java', 'class Order { int v = 0; }\n');
  write(repo, 'src/Invoice.java', 'class Invoice { int v = 0; }\n');
  write(repo, 'src/Stable.java', 'class Stable { int v = 0; }\n');
  sh(repo, ['add', '.']);
  sh(repo, ['commit', '-m', 'init']);

  // 4 coupled commits changing Order + Invoice (3 of them are bugfixes).
  for (let i = 1; i <= 4; i += 1) {
    write(repo, 'src/Order.java', `class Order { int v = ${i}; }\n`);
    write(repo, 'src/Invoice.java', `class Invoice { int v = ${i}; }\n`);
    sh(repo, ['add', '.']);
    sh(repo, ['commit', '-m', i <= 3 ? `fix: rounding bug #${i}` : `feat: update ${i}`]);
  }
  // 6 filler commits so history >= 10 commits.
  for (let i = 1; i <= 6; i += 1) {
    write(repo, 'src/Stable.java', `class Stable { int v = ${i}; }\n`);
    sh(repo, ['add', '.']);
    sh(repo, ['commit', '-m', `chore: docs ${i}`]);
  }
  // Bulk commit touching 45 files should be ignored for coupling.
  for (let i = 0; i < 45; i += 1) write(repo, `bulk/F${i}.java`, `class F${i} {}\n`);
  write(repo, 'src/Order.java', 'class Order { int v = 99; }\n');
  sh(repo, ['add', '.']);
  sh(repo, ['commit', '-m', 'chore: bulk format']);

  const res = analyzeCochange({ cwd: repo, head: 'HEAD', reviewable: ['src/Order.java'] });
  assert.equal(res.skipped, false);
  assert.ok(res.partners.length >= 1);
  const partner = res.partners.find((p) => p.file === 'src/Order.java' && p.partner === 'src/Invoice.java');
  assert.ok(partner, 'expected src/Invoice.java as co-change partner of src/Order.java');
  assert.equal(partner.co_commits, 5);
  assert.ok(partner.confidence >= 0.4);
  assert.ok(!res.partners.some((p) => p.partner.startsWith('bulk/')), 'bulk commits must not create coupling');

  const hs = res.hotspots['src/Order.java'];
  assert.ok(hs);
  assert.equal(hs.fix_commits, 3);
  assert.equal(hs.churn_bonus, 1);

  const md = renderCochange(res);
  assert.match(md, /Co-change & churn hotspots/);
  assert.match(md, /src\/Invoice\.java/);

  // Feeds into pr-size.fileRisks cleanly.
  const parsed = [{ path: 'src/Order.java', added: 5, removed: 2, hunks: [] }];
  const baseRisk = fileRisks(parsed, ['src/Order.java'], []);
  const boostedRisk = fileRisks(parsed, ['src/Order.java'], [], res);
  assert.equal(boostedRisk.get('src/Order.java'), baseRisk.get('src/Order.java') + 75);
});

test('cochange gracefully skips shallow or short history repositories', () => {
  const repo = tmpDir('arw-cochange-short-');
  sh(repo, ['init', '-b', 'main']);
  write(repo, 'src/A.java', 'class A {}\n');
  sh(repo, ['add', '.']);
  sh(repo, ['commit', '-m', 'init']);

  const res = analyzeCochange({ cwd: repo, head: 'HEAD', reviewable: ['src/A.java'] });
  assert.equal(res.skipped, true);
  assert.match(res.reason, /fewer than 10 commits/i);
  assert.deepEqual(res.partners, []);
});

test('incident: attachHotspots and coalesceSmallUnits consume analyzeCochange object hotspots and partner.file without throwing', () => {
  const { attachHotspots } = require('../src/lib/pr-review');
  const { coalesceSmallUnits } = require('../src/lib/plan');
  const cochange = {
    skipped: false,
    commits_scanned: 30,
    hotspots: {
      'src/Order.java': { touches: 6, fix_commits: 4, reverts: 0, churn_bonus: 1 },
      'src/Calm.java': { touches: 2, fix_commits: 0, reverts: 0, churn_bonus: 0 },
    },
    partners: [
      { file: 'src/Order.java', partner: 'src/Invoice.java', co_commits: 5, file_commits: 6, confidence: 0.83 },
    ],
  };
  const units = [
    { id: 'B1', kind: 'business', covers: ['file:src/Order.java'], roles: ['business', 'technical'], risk: 20, status: 'NOT_RUN' },
    { id: 'T1', kind: 'technical', covers: ['file:src/Invoice.java'], roles: ['technical'], risk: 20, status: 'NOT_RUN' },
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `T${i + 2}`, kind: 'technical', covers: [`file:src/m${i}/F${i}.java`], roles: ['technical'], risk: 5, status: 'NOT_RUN',
    })),
  ];
  attachHotspots(units, cochange);
  assert.deepEqual(units[0].hotspots, [{ path: 'src/Order.java', fixes: 4, partners: ['src/Invoice.java'] }]);
  assert.equal(units[1].hotspots, undefined);

  const coalesced = coalesceSmallUnits(units, { cochange });
  assert.equal(coalesced.coalesced, true);
  const orderUnit = coalesced.units.find((u) => u.covers.includes('file:src/Order.java'));
  assert.ok(orderUnit.covers.includes('file:src/Invoice.java'), 'cochange partner.file should couple Order and Invoice');
});
