'use strict';
// Phase 6F TDD: Complexity hotspots (pr-size.js + carry-over stability) and
// 3 zero-token security leads (arw.sec.sql-concat, arw.sec.cmd-injection,
// arw.sec.tls-verify-disabled) in structural-leads.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers');
const { execFileSync } = require('node:child_process');
const { parsePatch } = require('../src/lib/patch');
const { complexityHotspots, attachComplexity } = require('../src/lib/pr-size');
const { scanStructuralLeads } = require('../src/lib/structural-leads');
const { unitKey } = require('../src/lib/carry-over');

test('6F: complexityHotspots flags branch-heavy / deeply-nested files and carry-over unitKey ignores complexity metadata', () => {
  const patch = [
    'diff --git a/src/billing/calc.js b/src/billing/calc.js',
    '--- a/src/billing/calc.js',
    '+++ b/src/billing/calc.js',
    '@@ -1,2 +1,14 @@',
    '+function compute(a, b, c, d) {',
    '+  if (a && b) {',
    '+    for (const x of c) {',
    '+      if (x > 0 || d) {',
    '+        while (x > 1) {',
    '+          if (a === 1 && b === 2 || d === 3) {',
    '+            if (x === 4 && c.length > 0) {',
    '+              return x ? a : b;',
    '+            }',
    '+          }',
    '+        }',
    '+      }',
    '+    }',
    '+  }',
    '+}',
    'diff --git a/src/simple.js b/src/simple.js',
    '--- a/src/simple.js',
    '+++ b/src/simple.js',
    '@@ -1,1 +1,2 @@',
    '+const x = 1;',
  ].join('\n');
  const parsed = parsePatch(patch);
  const hotspots = complexityHotspots(parsed, ['src/billing/calc.js', 'src/simple.js']);
  assert.ok(hotspots['src/billing/calc.js'], 'complex file flagged');
  assert.ok(hotspots['src/billing/calc.js'].branches >= 12);
  assert.equal(hotspots['src/simple.js'], undefined);

  const unitBefore = { id: 'B1', kind: 'business', covers: ['file:src/billing/calc.js'], roles: ['technical'] };
  const unitAfter = { ...unitBefore };
  attachComplexity([unitAfter], hotspots);
  assert.equal(unitAfter.complexity.length, 1);
  assert.equal(unitKey(unitBefore), unitKey(unitAfter), 'complexity metadata must not break carry-over unitKey');
});

test('6F: structural-leads detects sql-concat, cmd-injection, and tls-verify-disabled on added non-test lines only', () => {
  const patch = [
    'diff --git a/src/repo.py b/src/repo.py',
    '--- a/src/repo.py',
    '+++ b/src/repo.py',
    '@@ -1,1 +1,9 @@',
    '+def bad(user_id, host):',
    '+    q = f"SELECT * FROM users WHERE id = {user_id}"',
    '+    ok = "SELECT * FROM users WHERE id = %s"',
    '+    subprocess.run(f"ping -c 1 {host}", shell=True)',
    '+    subprocess.run("ls -la", shell=True)',
    '+    requests.get(url, verify=False)',
    'diff --git a/src/client.js b/src/client.js',
    '--- a/src/client.js',
    '+++ b/src/client.js',
    '@@ -1,1 +1,5 @@',
    '+const sql = `DELETE FROM sessions WHERE id = ${sid}`;',
    '+execSync(`rm -rf ${dir}`);',
    '+const agent = new https.Agent({ rejectUnauthorized: false });',
    'diff --git a/tests/test_sec.py b/tests/test_sec.py',
    '--- a/tests/test_sec.py',
    '+++ b/tests/test_sec.py',
    '@@ -1,1 +1,3 @@',
    '+requests.get(url, verify=False)',
  ].join('\n');
  const repo = makeRepo();
  const dir = repo.dir;
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'repo.py'), 'def bad(user_id, host):\n    q = f"SELECT * FROM users WHERE id = {user_id}"\n    ok = "SELECT * FROM users WHERE id = %s"\n    subprocess.run(f"ping -c 1 {host}", shell=True)\n    subprocess.run("ls -la", shell=True)\n    requests.get(url, verify=False)\n');
  fs.writeFileSync(path.join(dir, 'src', 'client.js'), 'const sql = `DELETE FROM sessions WHERE id = ${sid}`;\nexecSync(`rm -rf ${dir}`);\nconst agent = new https.Agent({ rejectUnauthorized: false });\n');
  fs.writeFileSync(path.join(dir, 'tests', 'test_sec.py'), 'requests.get(url, verify=False)\n');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'add sec test files'], { cwd: dir });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  const parsed = parsePatch(patch);
  const hits = scanStructuralLeads({ checkout: dir, head, parsed, files: ['src/repo.py', 'src/client.js', 'tests/test_sec.py'] });
  const rules = hits.map((h) => `${h.path}:${h.rule}`);
  assert.ok(rules.includes('src/repo.py:arw.sec.sql-concat'));
  assert.ok(rules.includes('src/repo.py:arw.sec.cmd-injection'));
  assert.ok(rules.includes('src/repo.py:arw.sec.tls-verify-disabled'));
  assert.ok(rules.includes('src/client.js:arw.sec.sql-concat'));
  assert.ok(rules.includes('src/client.js:arw.sec.cmd-injection'));
  assert.ok(rules.includes('src/client.js:arw.sec.tls-verify-disabled'));
  // Parameterized SQL, static shell string, and test files must NOT trigger.
  assert.equal(hits.filter((h) => h.path === 'tests/test_sec.py').length, 0);
  assert.equal(hits.filter((h) => h.path === 'src/repo.py' && h.rule === 'arw.sec.sql-concat').length, 1);
  assert.equal(hits.filter((h) => h.path === 'src/repo.py' && h.rule === 'arw.sec.cmd-injection').length, 1);
});
