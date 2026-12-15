'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { build, verify, scenarios } = require('../scripts/security-benchmark');
const { scoreCase } = require('../src/lib/eval');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-sc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the security corpus rebuilds identically and rejects changed labels, hashes and missing cases', t => {
  const dir = workspace(t);
  const a = path.join(dir, 'a'), b = path.join(dir, 'b');
  const first = build(a);
  assert.deepEqual(build(b), first);
  assert.deepEqual(build(a), first);
  assert.deepEqual(verify(a), first);
  assert.equal(first.cases.length, 12);
  const pairs = new Set(first.cases.map(c => c.pair_id));
  assert.equal(pairs.size, 6);
  for (const id of pairs) {
    const pair = first.cases.filter(c => c.pair_id === id);
    assert.equal(pair.length, 2);
    assert.equal(pair[0].base, pair[1].base);
    assert.notEqual(pair[0].head, pair[1].head);
    assert.notEqual(pair[0].clean, pair[1].clean);
  }
  for (const check of ['CK-SC-1', 'CK-SC-2', 'CK-SC-3']) {
    assert.equal(first.cases.filter(c => c.check === check).length, 4);
  }
  const file = path.join(a, 'cases', first.cases[0].id + '.json');
  const original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(original), expected: [], not_expected: [] }));
  assert.throws(() => verify(a), /case/i);
  assert.throws(() => build(a), /case/i);
  fs.writeFileSync(file, original);
  const manifest = path.join(a, 'manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({ ...first, fingerprint: 'edited' }));
  assert.throws(() => verify(a), /manifest/i);
  fs.writeFileSync(manifest, JSON.stringify(first));
  fs.unlinkSync(file);
  assert.throws(() => verify(a), /case/i);
  assert.throws(() => build(dir), /non-empty/i);
});

test('the eval scorer distinguishes a hit, miss, false alarm and quiet control for each pair', t => {
  const dir = workspace(t);
  for (const c of scenarios()) {
    const label = c.expected[0] || c.not_expected[0];
    const score = findings => {
      fs.writeFileSync(path.join(dir, 'raw-review.json'), JSON.stringify({
        status: 'EXECUTED_PASS', findings, receipts: [], diff_sha256: 'synthetic',
      }));
      return scoreCase(c, dir);
    };
    const hit = { id: 'F1', title: label.keywords[0], severity: 'P2', evidence: [
      { kind: 'code', path: label.path, start_line: label.lines[0], end_line: label.lines[1] },
    ] };
    const alert = score([hit]), quiet = score([]);
    assert.equal(score([{ ...hit, title: 'unrelated formatting' }]).unlabelled, 1);
    if (c.clean) {
      assert.equal(alert.fp, 1);
      assert.equal(alert.clean_alarm, true);
      assert.equal(quiet.clean_alarm, false);
    } else {
      assert.equal(alert.tp, 1);
      assert.equal(alert.found, 1);
      assert.equal(quiet.expected - quiet.found, 1);
    }
  }
});

test('the Java contract distinguishes both heads without exposing the oracle to reviewers', {
  skip: spawnSync('javac', ['-version']).status !== 0 && 'JDK unavailable',
}, t => {
  const dir = workspace(t);
  const files = [];
  const calls = [];
  for (const [i, c] of scenarios().entries()) {
    const name = 'Probe' + i;
    const file = path.join(dir, name + '.java');
    fs.writeFileSync(file, 'package demo' + i + ';\n' + c.sourceText + '\npublic class ' + name +
      ' { public static boolean check() { return ' + c.oracle + '; } }\n');
    files.push(file);
    calls.push('if (demo' + i + '.Probe' + i + '.check() != ' + c.clean + ') throw new AssertionError("' + c.id + '");');
  }
  const main = path.join(dir, 'Main.java');
  fs.writeFileSync(main, 'class Main { public static void main(String[] args) {\n' + calls.join('\n') + '\n} }');
  execFileSync('javac', ['-proc:none', '-d', dir, ...files, main]);
  execFileSync('java', ['-cp', dir, 'Main']);
});
