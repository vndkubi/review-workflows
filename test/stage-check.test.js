'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { tmpDir } = require('./helpers');
const { sha256 } = require('../src/lib/util');

function fixture(stage, rules, value) {
  const root = tmpDir('stage-check-');
  const dir = path.join(root, 'acme', 'shop', 'stages');
  fs.mkdirSync(dir, { recursive: true });
  const artifact = path.join(root, 'artifact.json');
  const policy = path.join(dir, stage + '.json');
  fs.writeFileSync(policy, JSON.stringify({ version: 1, rules }));
  fs.writeFileSync(artifact, '  ' + JSON.stringify(value));
  function run(args = [], json = true) {
    const res = spawnSync(process.execPath, [path.resolve(__dirname, '../src/cli/arw.js'), 'check-stage',
      stage, '--repo', 'Acme/Shop', '--artifact', artifact, ...args, ...(json ? ['--json'] : [])],
    { cwd: root, env: { ...process.env, ARW_PROJECTS_DIR: root, ARW_EXECUTOR_MODULE: 'must-not-load' }, encoding: 'utf8' });
    assert.equal(res.signal, null);
    return { code: res.status, text: res.stdout, data: json ? JSON.parse(res.stdout) : null };
  }
  return { artifact, policy, run };
}
const ac = { id: 'AC-1', path: 'requirement_items[].then', check: 'text', message: 'State the expected result' };

test('SPEC checks every AC, reports exact location without values, and binds both files', () => {
  const f = fixture('spec', [ac, { ...ac, id: 'GAPS', path: 'missing_dimensions', check: 'empty' }],
    { requirement_items: [{ then: 'private' }, { then: ' ' }, {}], missing_dimensions: [] });
  const result = f.run();
  assert.equal(result.code, 1);
  assert.equal(result.data.status, 'UNMET');
  assert.equal(result.data.policy_sha256, sha256(fs.readFileSync(f.policy)));
  assert.equal(result.data.artifact_sha256, sha256(fs.readFileSync(f.artifact)));
  assert.deepEqual(result.data.issues.map(i => i.path), ['requirement_items[1].then', 'requirement_items[2].then']);
  assert.doesNotMatch(result.text, /private/);
  assert.match(f.run([], false).text, /AC-1.*requirement_items\[1\].then.*State the expected result/);
  fs.writeFileSync(f.artifact, JSON.stringify({ requirement_items: [{ then: 'Refund' }], missing_dimensions: [] }));
  const ok = f.run();
  assert.equal(ok.code, 0);
  assert.equal(ok.data.status, 'MET');
  assert.notEqual(ok.data.artifact_sha256, result.data.artifact_sha256);
  fs.writeFileSync(f.policy, JSON.stringify({ version: 1, rules: [{ ...ac, path: 'owner' }] }));
  const changed = f.run();
  assert.equal(changed.code, 1);
  assert.notEqual(changed.data.policy_sha256, ok.data.policy_sha256);
});

test('implementation DoD distinguishes a reported pass from missing evidence', () => {
  const f = fixture('implementation', [{ ...ac, id: 'IT', path: 'it.status', check: 'equals', value: 'passed' },
    { ...ac, id: 'LOGS', path: 'reports', check: 'nonempty' }], { it: { status: 'passed' }, reports: ['run/7'] });
  assert.equal(f.run().code, 0);
  fs.writeFileSync(f.artifact, '{"it":{"status":true},"reports":[]}');
  assert.deepEqual(f.run().data.issues.map(x => x.id), ['IT', 'LOGS']);
});

test('no silent success on empty lists, invalid policy, duplicate fields or missing rules', () => {
  const f = fixture('spec', [ac], { requirement_items: [] });
  assert.equal(f.run().code, 1);
  for (const args of [['--repo','other/shop'], ['--unknown']]) assert.equal(f.run(args).code, 2);
  fs.writeFileSync(f.artifact, '{"x":1,"x":2}');
  assert.equal(f.run().code, 2);
  fs.writeFileSync(f.artifact, '{}');
  for (const rules of [[], [ac, ac], [{ ...ac, check: 'typo' }], [{ ...ac, extra: 1 }], [{ ...ac, path: 'a..b' }]]) {
    fs.writeFileSync(f.policy, JSON.stringify({ version: 1, rules }));
    assert.equal(f.run().code, 2);
  }
  fs.unlinkSync(f.policy);
  assert.equal(f.run().data.status, 'INVALID');
});

const covers = { id: 'TRACE', path: 'tests[].scenario', check: 'covers',
  expected: 'features[].scenarios[].id', message: 'Report every planned scenario.' };
function traced() {
  const f = fixture('it', [covers, { id: 'IT', path: 'tests[].status', check: 'equals', value: 'passed', message: 'Fix the test.' }], {});
  const file = path.join(path.dirname(f.artifact), 'plan.json');
  const plan = ids => fs.writeFileSync(file, JSON.stringify({ features: [{ scenarios: ids.map(id => ({ id })) }] }));
  plan(['S1', 'S2']);
  const digest = sha256(fs.readFileSync(file));
  const report = (ids, hash = digest) => fs.writeFileSync(f.artifact, JSON.stringify({
    expected_sha256: hash, tests: ids.map(scenario => ({ scenario, status: 'passed' })),
  }));
  report(['S1', 'S2']);
  return { ...f, plan, report, digest, args: ['--expected', file] };
}

test('coverage counts distinct scenario IDs and reports missing expected paths without exposing submitted values', () => {
  const f = traced();
  f.report(['S2', 'S1', 'S2']);
  const ok = f.run(f.args);
  assert.equal(ok.code, 0);
  assert.equal(ok.data.expected_sha256, f.digest);
  assert.deepEqual(ok.data.coverage, [{ id: 'TRACE', matched: 2, required: 2 }]);
  f.report(['S1', 'S1']);
  const missing = f.run(f.args);
  assert.equal(missing.code, 1);
  assert.equal(missing.data.issues[0].path, 'expected.features[0].scenarios[1].id');
  assert.match(f.run(f.args, false).text, /S2/);
  f.report(['S1', 'private', null]);
  const extra = f.run(f.args);
  assert.equal(extra.data.failed, 3);
  assert.doesNotMatch(extra.text, /private/);
  f.report([]);
  assert.equal(f.run(f.args).code, 1);
});

test('coverage requires a pinned plan and refuses empty, ambiguous or malformed obligations', () => {
  const f = traced();
  assert.equal(f.run().code, 2);
  for (const ids of [[], ['S1', 'S1'], [' '], [1], ['S1', null]]) {
    f.plan(ids);
    assert.equal(f.run(f.args).code, 2);
  }
  f.plan(['S2', 'S1']);
  const stale = f.run(f.args);
  assert.equal(stale.code, 1);
  assert.equal(stale.data.issues[0].path, 'expected_sha256');
  assert.deepEqual(stale.data.coverage, []);
  f.report(['S1', 'S2'], null);
  assert.equal(f.run(f.args).code, 1);
  for (const rule of [ac, { ...covers, expected: 'id' }, { ...covers, expected: 'x..y[]' }, { ...covers, value: true }]) {
    fs.writeFileSync(f.policy, JSON.stringify({ version: 1, rules: [rule] }));
    assert.equal(f.run(f.args).code, 2);
  }
});

const impact = { ...covers, path: 'suites[].tests[]', expected: 'links[]', fields: ['ac', 'decision', 'component', 'scenario'] };
function designFixture() {
  const f = fixture('it', [impact], {});
  const file = path.join(path.dirname(f.artifact), 'design.json');
  const links = [
    { ac: 'AC1', decision: 'D1', component: 'api', scenario: 'SC1' },
    { ac: 'AC1', decision: 'D1', component: 'worker', scenario: 'SC2' },
  ];
  const plan = rows => fs.writeFileSync(file, JSON.stringify({ links: rows }));
  plan(links);
  function check(tests, json = true) {
    fs.writeFileSync(f.artifact, JSON.stringify({ expected_sha256: sha256(fs.readFileSync(file)), suites: [{ tests }] }));
    return f.run(['--expected', file], json);
  }
  return { ...f, links, plan, check };
}

test('design coverage matches the whole link even when independent ID sets agree', () => {
  const { links, check } = designFixture();
  const [api, worker] = links;
  const ok = check([worker, api, worker]);
  assert.equal(ok.code, 0);
  assert.equal(ok.data.coverage[0].matched, 2);
  assert.match(check([worker, api], false).text, /2\/2 links reported/);
  const crossed = check([{ ...api, component: 'worker' }, { ...worker, component: 'api' }]);
  assert.equal(crossed.code, 1);
  assert.equal(crossed.data.coverage[0].matched, 0);
  assert.deepEqual(crossed.data.issues.map(i => i.path),
    ['suites[0].tests[0]', 'suites[0].tests[1]', 'expected.links[0]', 'expected.links[1]']);
  assert.match(crossed.data.issues[2].message, /ac=AC1.*decision=D1.*component=api.*scenario=SC1/);
  const missing = check([api, { ...worker, component: null }]);
  assert.equal(missing.data.issues[0].path, 'suites[0].tests[1].component');
  const extra = check([...links, { ...api, component: 'private-value' }]);
  assert.equal(extra.code, 1);
  assert.doesNotMatch(extra.text, /private-value/);
});

test('design coverage rejects malformed selectors and ambiguous plans without delimiter collisions', () => {
  const { links, plan, check, policy } = designFixture();
  const row = links[0];
  for (const rows of [[row, row], [{ ...row, component: undefined }], [null], [{ ...row, component: ['x'] }]]) {
    plan(rows);
    assert.equal(check(links).code, 2);
  }
  const a = { ...row, ac: 'a:b', decision: 'c' };
  const b = { ...row, ac: 'a', decision: 'b:c' };
  plan([a, b]);
  assert.equal(check([a, b]).code, 0);
  assert.equal(check([a, a]).code, 1);
  for (const fields of [null, 'ac', [], ['ac'], ['ac','ac'], ['ac','x.y'], ['ac','id[]'], ['ac',1], Array(9).fill('x')]) {
    fs.writeFileSync(policy, JSON.stringify({ version: 1, rules: [{ ...impact, fields }] }));
    assert.equal(check(links).code, 2);
  }
});

const revision = { id: 'REV', path: 'tests[].revision', check: 'revision', message: 'Rerun on this revision.' };

test('a fixed policy checks every test against the independent CI revision and pinned plan', () => {
  for (const size of [40, 64]) {
    const head = 'a'.repeat(size), old = 'b'.repeat(size);
    const f = fixture('it', [revision, { ...covers, path: 'tests[].scenario', expected: 'ids[]' }], {});
    const file = path.join(path.dirname(f.artifact), 'plan.json');
    fs.writeFileSync(file, '{"ids":["S1","S2"]}');
    const expected_sha256 = sha256(fs.readFileSync(file));
    const args = ['--revision', head, '--expected', file];
    const write = value => fs.writeFileSync(f.artifact, JSON.stringify({ expected_sha256,
      tests: [{ scenario: 'S1', revision: head }, { scenario: 'S2', revision: value }] }));
    write(head);
    const ok = f.run(args);
    assert.equal(ok.code, 0);
    assert.equal(ok.data.expected_revision, head);
    assert.equal(ok.data.coverage[0].matched, 2);
    for (const value of [old, undefined, head.toUpperCase(), [head], head.slice(0, 12)]) {
      write(value);
      const mismatch = f.run(args);
      assert.equal(mismatch.code, 1);
      assert.equal(mismatch.data.issues[0].path, 'tests[1].revision');
      assert.equal(mismatch.text.includes(old), false);
    }
  }
});

test('revision checks require an explicit full commit ID and reject unused or ambiguous flags', () => {
  const head = 'd'.repeat(40);
  const f = fixture('it', [revision], { tests: [{ revision: head }] });
  assert.equal(f.run(['--revision', head]).code, 0);
  for (const args of [[], ['--revision', head, '--revision', head],
    ...['main', '', '0'.repeat(40), head.toUpperCase(), head + 'a', 'x'.repeat(64)].map(v => ['--revision', v])]) {
    assert.equal(f.run(args).code, 2);
  }
  assert.equal(fixture('spec', [ac], {}).run(['--revision', head]).code, 2);
});
