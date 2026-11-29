'use strict';
// Golden equivalence lock for extracting language packs (src/lib/packs/java.js,
// src/lib/packs/python.js, etc.) behind src/lib/adapters/index.js.
// Ensures Java and Python outputs for selectChecks, indexJava/indexPython,
// buildEvidencePack signals, and testImpact stay identical after extraction.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, sh, write } = require('./helpers');
const git = require('../src/lib/git');
const { parsePatch } = require('../src/lib/patch');
const { selectChecks } = require('../src/lib/viewpoint-checks');
const { indexJava, indexPython } = require('../src/lib/impact');
const { buildEvidencePack } = require('../src/lib/evidence-pack');
const { testImpact } = require('../src/lib/static-evidence');

const CHECKLIST = fs.readFileSync(path.join(__dirname, '..', 'config', 'policies', 'checklist.md'), 'utf8');

test('golden: Java viewpoint checks, indexing, boundary signals and testImpact remain identical', () => {
  const dir = tmpDir('arw-golden-java-');
  sh(dir, ['init', '-b', 'main']);
  const baseJava = [
    'package com.acme;',
    'import java.math.BigDecimal;',
    'public class OrderSvc {',
    '  public BigDecimal charge(BigDecimal amount) { return amount; }',
    '}',
  ].join('\n') + '\n';
  const headJava = [
    'package com.acme;',
    'import java.math.BigDecimal;',
    'import org.springframework.transaction.annotation.Transactional;',
    'public class OrderSvc {',
    '  private RestTemplate restTemplate;',
    '  @Transactional',
    '  public BigDecimal charge(BigDecimal amount) {',
    '    if (amount.compareTo(BigDecimal.ZERO) > 0) {',
    '      repo.save(amount);',
    '      restTemplate.postForObject("/pay", amount, String.class);',
    '    }',
    '    return amount;',
    '  }',
    '  @Override public boolean equals(Object o) { return false; }',
    '}',
  ].join('\n') + '\n';
  write(dir, 'src/main/java/com/acme/OrderSvc.java', baseJava);
  write(dir, 'src/test/java/com/acme/OrderSvcTest.java', 'package com.acme;\nclass OrderSvcTest {}\n');
  sh(dir, ['add', '.']);
  sh(dir, ['commit', '-m', 'base']);
  const base = git.revParse(dir, 'HEAD');
  write(dir, 'src/main/java/com/acme/OrderSvc.java', headJava);
  sh(dir, ['add', '.']);
  sh(dir, ['commit', '-m', 'head']);
  const head = git.revParse(dir, 'HEAD');

  const parsed = parsePatch(git.diffPatch(dir, base, head));
  const checks = selectChecks(parsed, CHECKLIST);
  assert.deepEqual(checks, [
    'CK-TX-1', 'CK-TX-2', 'CK-TX-3', 'CK-TX-4',
    'CK-ER-3', 'CK-BZ-1', 'CK-BZ-2', 'CK-CP-5', 'CK-CP-1',
    'CK-TS-1', 'CK-TS-3', 'CK-JV-1', 'CK-JV-2',
  ]);

  const idx = indexJava('src/main/java/com/acme/OrderSvc.java', headJava);
  assert.equal(idx.pkg, 'com.acme');
  assert.deepEqual(idx.methods.map((m) => m.name), ['charge', 'equals']);

  const pack = buildEvidencePack({ cwd: dir, base, head, changed: git.changedFiles(dir, base, head), parsed });
  assert.ok(pack.signals.some((s) => s.kind === 'transaction'));
  assert.ok(pack.signals.some((s) => s.kind === 'http'));

  const ti = testImpact({ checkout: dir, head, changed: ['src/main/java/com/acme/OrderSvc.java'], impact: pack.impact });
  assert.equal(ti.sources.length, 1);
  assert.equal(ti.sources[0].tests[0].path, 'src/test/java/com/acme/OrderSvcTest.java');
});

test('golden: Python viewpoint checks, indexing, boundary signals and testImpact remain identical', () => {
  const dir = tmpDir('arw-golden-py-');
  sh(dir, ['init', '-b', 'main']);
  const basePy = 'def run():\n    return 0\n';
  const headPy = [
    'from datetime import datetime',
    'def run(items=[]):',
    '    now = datetime.utcnow()',
    '    rows = Model.objects.filter(created=now)',
    '    return list(rows)',
  ].join('\n') + '\n';
  write(dir, 'app/jobs.py', basePy);
  write(dir, 'tests/test_jobs.py', 'def test_run():\n    assert True\n');
  sh(dir, ['add', '.']);
  sh(dir, ['commit', '-m', 'base']);
  const base = git.revParse(dir, 'HEAD');
  write(dir, 'app/jobs.py', headPy);
  sh(dir, ['add', '.']);
  sh(dir, ['commit', '-m', 'head']);
  const head = git.revParse(dir, 'HEAD');

  const parsed = parsePatch(git.diffPatch(dir, base, head));
  const checks = selectChecks(parsed, CHECKLIST);
  assert.deepEqual(checks, [
    'CK-BZ-3', 'CK-NL-1', 'CK-CP-1', 'CK-CP-4', 'CK-TS-1', 'CK-PY-1', 'CK-PY-2', 'CK-PY-3',
  ]);

  const idx = indexPython('app/jobs.py', headPy);
  assert.equal(idx.module, 'app.jobs');
  assert.deepEqual(idx.methods.map((m) => m.name), ['run']);

  const pack = buildEvidencePack({ cwd: dir, base, head, changed: git.changedFiles(dir, base, head), parsed });
  assert.ok(pack.signals.some((s) => s.kind === 'persistence'));

  const ti = testImpact({ checkout: dir, head, changed: ['app/jobs.py'], impact: pack.impact });
  assert.equal(ti.sources.length, 1);
  assert.equal(ti.sources[0].tests[0].path, 'tests/test_jobs.py');
});
