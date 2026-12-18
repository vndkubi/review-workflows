'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { fixture } = require('./fixtures/reviewer-repo');
const { tmpDir } = require('./helpers');
process.env.ARW_RUNS_DIR = tmpDir('reviewer-tests-');
const session = require('../src/lib/reviewer-session');
const snap = require('../src/lib/reviewer-snapshot');
const { acquire, withOwner } = require('../src/lib/review-owner');
const { readJson, writeJsonAtomic } = require('../src/lib/util');
const repo = 'acme/shop';
const request = { repo, pr: 7, requestId: session.newId() };
const json = (dir, name) => readJson(path.join(dir, name + '.json'));

test('AT04–08: same head, retarget or new target tip is stale, network is unknown', () => {
  const info = { url: 'https://github.com/acme/shop/pull/7', number: 7, headRefOid: 'a'.repeat(40), baseRef: { name: 'main', target: { oid: 'b'.repeat(40) } },
    headRefName: 'topic', baseRefName: 'main', state: 'OPEN', isDraft: false, title: 'title' };
  const snapshot = { remote: snap.observe(repo, 7, info) };
  assert.equal(snap.freshness(snapshot, () => info).status, 'current_at_check');
  for (const patch of [{ baseRefName: 'next' }, { baseRef: { name: 'main', target: { oid: 'c'.repeat(40) } } }, { headRefOid: 'd'.repeat(40) },
    { isDraft: true }, { state: 'CLOSED' }, { state: 'MERGED' }, { number: 8 }, { body: 'new description' }])
    assert.equal(snap.freshness(snapshot, () => ({ ...info, ...patch })).status, 'stale');
  assert.equal(snap.freshness(snapshot, () => { throw Error('offline'); }).status, 'unknown');
  assert.throws(() => snap.checkRemote('git@github.com:other/shop.git', repo), /does not match/);
  snap.checkRemote('git@github.com:acme/shop.git', repo);
});

test('AT10,13–16: explicit scope, missing paths, jobs, caller and requirements cannot disappear', () => {
  assert.deepEqual(snap.authority({ repo, pr: 7 }).scope, { mode: 'diff-only' });
  assert.throws(() => snap.authority({ repo, pr: 7, ticket: 'PRSHOP-7' }));
  const c = snap.coverage([{ path: 'a' }, { path: 'gone', unsupported: 'deleted' }, { path: 'b' }],
    { units: [{ id: 'U', roles: ['technical', 'business'] }] },
    [{ unit_id: 'U', role: 'technical', packet: { coverage: [{ id: 'file:a', disposition: 'reviewed' }] } }],
    { checks: [], impacts: [{ caller: 'C', verdict: 'not_answered' }], leads: [], items: [{ id: 'R', result: 'not_graded' }] });
  assert.deepEqual([c.reviewed, c.skipped, c.gaps.length], [1, 2, 5]);
});

test('AT17–19: reserve before dispatch, include retries and preflight, stop after wake', async () => {
  const dir = tmpDir('rv-quota-');
  const lease = acquire(dir, 'test');
  let now = 0;
  const opts = { nonce: lease.owner.nonce, maxCalls: 2, workUntil: 500 };
  const budget = session.limits(opts, dir, () => now);
  let calls = 0;
  const execute = async () => { calls++; return { ok: true }; };
  const go = label => budget.invoke(label, execute, {});
  const results = await Promise.allSettled([go('preflight'), go('unit'), go('repair')]);
  assert.equal(results[2].reason.message, 'BUDGET_EXHAUSTED');
  assert.equal(calls, 2);
  const retry = session.limits({ ...opts, maxCalls: 10 }, dir, () => now);
  await retry.invoke('a', execute, {});
  await retry.invoke('a', execute, {});
  await assert.rejects(retry.invoke('a', execute, {}), /NO_PROGRESS/);
  now = 501;
  await assert.rejects(retry.invoke('b', execute, {}), /DEADLINE/);
  assert.equal(calls, 4);
  lease.release();
  for (const p of [{ maxCalls: 0 }, { minutes: 0 }, { maxTokens: 3 }, { pr: '7,9' }, { pr: -1 }, { requestId: '../' }])
    assert.throws(() => session.request({ ...request, ...p }));
});

test('AT20: second process cannot prepare while the first owns the PR, including from an attempt', () => {
  const root = tmpDir('rv-owner-');
  const dir = session.attemptDir(root, request.requestId);
  withOwner(root, 'review', () => {
    assert.throws(() => acquire(dir, 'validate'), /busy/);
    const code = "require('./src/lib/review-owner').acquire(process.argv[1], 'test')";
    const result = cp.spawnSync(process.execPath, ['-e', code, dir], { encoding: 'utf8' });
    assert.match(result.stderr, /busy/);
  });
  assert.equal(fs.existsSync(path.join(root, 'owner.lock')), false);
});

test('AT22–25: orphaned owner is never stolen, missing receipt never falls back', async () => {
  const first = await session.start(request, {}, async () => ({ status: 'failed', reason: 'PROVIDER_UNAVAILABLE' }));
  const proof = require('../src/lib/reviewer-proof');
  assert.equal(proof.view(first.dir).status, 'failed');
  const second = await session.start({ ...request, requestId: session.newId() }, {}, async () =>
    ({ status: 'interrupted', reason: 'WORKER_LOST', quarantine: true }));
  assert.equal(proof.view(second.dir).status, 'interrupted');
  assert.equal(proof.view(first.dir).writable, false);
  await assert.rejects(session.start(request, {}), /busy/);
  fs.unlinkSync(path.join(second.dir, 'result.json'));
  assert.equal(proof.view(second.dir).writable, false);
});

test('AT09: empty PR returns no_changes without fallback or model calls', () => {
  const f = fixture();
  f.git('update-ref', 'refs/pull/7/head', f.base);
  writeJsonAtomic(f.env.ARW_TEST_PR, { ...f.info, headRefOid: f.base });
  const r = f.start();
  assert.equal(r.status, 2, r.stderr + r.stdout);
  assert.equal(json(f.attempt, 'result').status, 'no_changes');
  assert.equal(json(f.attempt, 'ledger').calls.length, 0);
});

test('AT01–05,13,21–23,26–27,30–31: real Git, isolated child, sealed decision and no publish', () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.dir, 'price.js'), 'staged');
  f.git('add', 'price.js');
  fs.writeFileSync(path.join(f.dir, 'price.js'), 'unstaged');
  const r = f.start();
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const result = json(f.attempt, 'result');
  assert.equal(result.outcome, 'zero_findings');
  assert.equal(json(f.attempt, 'snapshot').scope.mode, 'diff-only');
  assert.equal(f.git('show', ':price.js'), 'staged');
  assert.equal(fs.readFileSync(path.join(f.dir, 'price.js'), 'utf8'), 'unstaged');
  const again = f.start();
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(json(f.attempt, 'result'), result);
  const gate = (verb, ...args) => f.cli('gate', verb, '--run', f.attempt, '--gate', 'REVIEW', '--yes', ...args);
  const status = gate('status');
  assert.match(status.stdout, /current_at_check/);
  const version = status.stdout.match(/Review version: (\w+)/)[1];
  assert.notEqual(gate('approve').status, 0);
  writeJsonAtomic(f.env.ARW_TEST_PR, { ...f.info, baseRefName: 'other' });
  assert.match(gate('approve', '--expected', version).stderr, /PR changed/);
  fs.unlinkSync(f.env.ARW_TEST_PR);
  assert.match(gate('reject', '--expected', version).stderr, /Cannot verify GitHub/);
  writeJsonAtomic(f.env.ARW_TEST_PR, f.info);
  const ok = gate('approve', '--expected', version);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(gate('reject', '--expected', version).stderr, /changed/);
  assert.match(f.cli('publish', '--run', f.attempt).stderr, /disabled/);
  assert.match(f.cli('validate', '--run', f.attempt).stderr, /read-only/);
  fs.appendFileSync(path.join(f.attempt, 'report.md'), 'tampered');
  assert.match(gate('status').stdout, /interrupted/);
  assert.equal(json(f.attempt, 'gates/REVIEW').decision, 'approved');
  assert.equal(fs.existsSync(path.join(f.attempt, 'published.json')), false);
});

test('AT15–16: unresolved checks survive synthesis, hold approval and allow local rejection', () => {
  const f = fixture();
  f.env.ARW_TEST_REPLY = 'unresolved';
  const r = f.start();
  assert.equal(r.status, 1, r.stdout);
  const res = json(f.attempt, 'result');
  assert.equal(res.status, 'partial', r.stderr);
  assert.equal(res.outcome, 'undetermined');
  const p = json(f.attempt, 'review/context');
  const v = json(f.attempt, 'review/revisions/' + p.context_id + '/validation');
  assert.equal(v.synthesis.valid, true);
  assert.match(v.gaps.join(' '), /Unresolved obligation/);
  const gate = (verb, ...args) => f.cli('gate', verb, '--run', f.attempt, '--gate', 'REVIEW', '--yes', ...args);
  const version = gate('status').stdout.match(/Review version: (\w+)/)[1];
  assert.notEqual(gate('approve', '--expected', version).status, 0);
  const rejected = gate('reject', '--expected', version);
  assert.equal(rejected.status, 0, rejected.stderr);
});

test('AT07–08: target changed between gh and fetch stops before model dispatch', () => {
  const f = fixture();
  writeJsonAtomic(f.env.ARW_TEST_PR, { ...f.info, baseRefOid: f.head });
  const r = f.start();
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(json(f.attempt, 'result').status, 'blocked');
  assert.equal(json(f.attempt, 'ledger').calls.length, 0);
});

test('AT14: Git manifest preserves rename, deletion, binary and both blob ids', () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.dir, 'delete.js'), 'remove this');
  f.git('add', 'delete.js');
  f.git('commit', '-qm', 'another file');
  const base = f.git('rev-parse', 'HEAD');
  f.git('mv', 'price.js', 'renamed.js');
  f.git('rm', '-q', 'delete.js');
  fs.writeFileSync(path.join(f.dir, 'binary'), Buffer.from([0, 1, 2]));
  f.git('add', 'binary');
  f.git('commit', '-qm', 'scope');
  const rows = snap.manifest(f.dir, base, f.git('rev-parse', 'HEAD'));
  const rename = rows.find(r => r.path === 'renamed.js');
  assert.equal(rename.old_path, 'price.js');
  assert.equal(rename.after, rename.before);
  assert.deepEqual(rows.map(x => x.unsupported).sort(), ['binary', 'deleted', null]);
});

test('AT17: a one-call cap is global across plan and concurrent review jobs', () => {
  const f = fixture();
  const r = f.start('--max-calls', '1');
  assert.notEqual(r.status, 0, r.stdout);
  const ledger = json(f.attempt, 'ledger');
  assert.equal(ledger.calls.length, 1);
  assert.equal(ledger.stop, 'BUDGET_EXHAUSTED');
  assert.equal(json(f.attempt, 'result').outcome, 'undetermined');
});

test('AT19: invalid replies stop within two attempts per job', () => {
  const f = fixture();
  f.env.ARW_TEST_REPLY = 'invalid';
  const r = f.start();
  assert.notEqual(r.status, 0, r.stdout);
  const rows = json(f.attempt, 'ledger').calls;
  assert.ok(rows.length > 0);
  // No independent work exists if planning itself produced no usable plan.
  assert.equal(json(f.attempt,'result').status, 'failed', r.stderr);
  assert.equal(json(f.attempt,'ledger').stop, null);
  assert.deepEqual(json(f.attempt,'ledger').exhausted,['plan']);
  for (const row of rows) assert.ok(rows.filter(x => x.label === row.label).length <= 2);
  assert.equal(json(f.attempt, 'result').outcome, 'undetermined');
});

test('AT18,25: cancel a running stand-in which never answers, release after child exits', { timeout: 90000 }, async () => {
  const f = fixture();
  const child = cp.spawn(process.execPath, ['src/cli/arw.js', 'review', '--reviewer', '--repo', repo,
    '--pr', '7', '--request-id', f.id], { windowsHide: true, env: { ...f.env, ARW_TEST_REPLY: 'hang' }, stdio: 'ignore' });
  const done = new Promise(resolve => child.once('exit', resolve));
  const until = Date.now() + 60000;
  const ledger = path.join(f.attempt, 'ledger.json');
  try {
    while (Date.now() < until && child.exitCode == null && !(fs.existsSync(ledger) && readJson(ledger).calls.length))
      await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(readJson(ledger).calls.length);
  } finally { if (fs.existsSync(f.attempt)) fs.writeFileSync(path.join(f.attempt, 'cancel'), 'requested'); }
  assert.notEqual(await done, 0);
  assert.equal(json(f.attempt, 'result').status, 'cancelled');
  assert.equal(fs.existsSync(path.join(f.root, 'owner.lock')), false);
});

test('one malformed reviewer packet leaves the independent unit available and blocks approval', () => {
  const f = fixture();
  f.env.ARW_TEST_REPLY = 'mixed';
  const r = f.start('--workers','1');
  const ledger = json(f.attempt,'ledger');
  assert.equal(json(f.attempt,'result').status,'partial',r.stderr);
  assert.equal(ledger.stop,null);
  assert.equal(ledger.calls.filter(c=>c.label==='V0-technical').length,2);
  assert.ok(ledger.calls.findIndex(c=>c.label==='T1-technical') > ledger.calls.findLastIndex(c=>c.label==='V0-technical'));
  const ctx = json(f.attempt,'review/context');
  const rev = path.join(f.attempt,'review/revisions',ctx.context_id);
  const v = json(rev,'validation');
  assert.ok(v.reviewer_coverage.gaps.length);
  assert.equal(json(rev,'jobs')['T1/technical'].status,'EXECUTED_PASS');
  const check = cp.spawnSync(process.execPath,['-e',
    "require('./src/lib/reviewer-proof').checkDecision(process.argv[1],'approved')", f.attempt],
    {env:f.env,encoding:'utf8',windowsHide:true});
  assert.notEqual(check.status,0);
  assert.match(check.stderr,/Error: Cannot decide on this result/);
});

test('progress sharing violations retry the same receipts and jobs without repeating a model call', () => {
  const f=fixture();
  f.env.ARW_TEST_REPLY='progress-busy';
  const r=f.start('--workers','1');
  assert.equal(r.status,0,r.stderr);
  assert.match(r.stderr,/Retried receipts\.json/);
  assert.match(r.stderr,/Retried jobs\.json/);
  assert.equal(json(f.attempt,'ledger').calls.filter(c=>c.label==='V0-technical').length,1);
  const dir=path.join(f.attempt,'review/revisions',json(f.attempt,'review/context').context_id);
  assert.equal(json(dir,'jobs')['V0/technical'].status,'EXECUTED_PASS');
  assert.equal(json(dir,'receipts')['packets/technical/V0.json'].length,1);
  assert.ok(json(f.attempt,'result').digest);
});

test('budget stop survives a ledger sharing violation and seals the available report', () => {
  const f=fixture();
  f.env.ARW_TEST_REPLY='ledger-busy';
  const r=f.start('--workers','1','--input-budget','50000');
  assert.equal(r.status,1,r.stderr);
  assert.match(r.stderr,/Fixture ledger sharing violation/);
  const result=json(f.attempt,'result');
  assert.equal(result.status,'partial');
  assert.equal(result.reason,'INPUT_BUDGET');
  assert.ok(result.digest && result.report);
  assert.deepEqual(json(f.attempt,'ledger').calls.map(c=>c.label),['plan','V0-technical']);
  const dir=path.join(f.attempt,'review/revisions',json(f.attempt,'review/context').context_id);
  assert.equal(json(dir,'jobs')['T1/technical'].status,'BUDGET_EXCEEDED');
  assert.equal(json(dir,'validation').artifacts.packets.length,1);
});
