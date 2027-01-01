'use strict';
// The dashboard on large runs/ and wt/ directories: read models are cached by
// cheap file signatures (no big JSON read, no git process), a slow disk scan
// never blocks the event loop, and a change shows at once.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, sh, write, makeRepo } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-perf-runs-');
process.env.ARW_WT_DIR = tmpDir('arw-perf-wt-');
process.env.ARW_ENV_FILE = path.join(tmpDir('arw-perf-env-'), '.env');
process.env.ARW_REPOS_FILE = path.join(tmpDir('arw-perf-repos-'), 'repos.json');
process.env.ARW_EVAL_DIR = tmpDir('arw-perf-evals-');

const cache = require('../src/web/cache');
const data = require('../src/web/data');
const { createServer } = require('../src/web/server');
const { prDir, ticketDir, recordGate } = require('../src/lib/runs');

const RUNS = process.env.ARW_RUNS_DIR;
const TOKEN = 'p'.repeat(48);
const fakeQueue = { list: () => [], get: () => null, readLog: () => ({ text: '', next: 0 }), cancel: () => null, enqueue: (j) => ({ id: 'job1', ...j }) };

let tick = 1;
// A distinct, later mtime: file systems round, and two writes in one test can share a millisecond.
function touch(file) {
  const t = new Date(Date.now() + (tick += 2) * 1000);
  fs.utimesSync(file, t, t);
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function mkPr(repo, n, { recommendation = 'no_blocking', at = '2026-11-01T00:00:00.000Z' } = {}) {
  const dir = prDir(repo, n);
  const ctx = 'c0ffee0123456789';
  writeJson(path.join(dir, 'run.json'), { created_at: at, identity: { repo, pr: n, title: `PR ${n}` }, phases: { batch: { status: 'EXECUTED_PASS', at } } });
  writeJson(path.join(dir, 'review', 'context.json'), { context_id: ctx, context_digest: 'd' });
  writeJson(path.join(dir, 'review', 'revisions', ctx, 'validation.json'), { context_id: ctx, status: 'EXECUTED_PASS', recommendation, complete: true, findings: [], items: [], gaps: [], jobs: [] });
  return { dir, ctx, validation: path.join(dir, 'review', 'revisions', ctx, 'validation.json') };
}

function mkTicket(key) {
  const dir = ticketDir(key);
  writeJson(path.join(dir, 'run.json'), { created_at: '2026-11-01T00:00:00.000Z', stages: { spec: { status: 'EXECUTED_PASS', at: '2026-11-01T00:00:00.000Z' } } });
  writeJson(path.join(dir, 'spec.json'), { review_items: [{ id: 'A' }], clean: true });
  return dir;
}

async function serve(t, { queue = fakeQueue } = {}) {
  const probe = createServer({ port: 0, token: TOKEN, queue });
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address();
  probe.close();
  const server = createServer({ port, token: TOKEN, queue });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const call = async (method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { 'Content-Type': 'application/json', 'x-arw-token': TOKEN }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  return { port, call };
}

// ---------- the cache ----------
test('cache: a computation is kept while its signature holds, and recomputed when it changes', () => {
  cache._clear();
  let computed = 0;
  let sig = 'a';
  const get = () => cache.cached('k1', () => sig, () => ({ n: (computed += 1) }));
  assert.equal(get().n, 1);
  assert.equal(get().n, 1, 'same signature: the stored value');
  sig = 'b';
  assert.equal(get().n, 2, 'a new signature recomputes');
  assert.equal(cache.stats().hits, 1);
  cache.invalidate('k');
  assert.equal(get().n, 3, 'invalidate drops by prefix');
  assert.equal(cache.cached('other', () => 'x', () => 'v'), 'v');
  cache.invalidate('k1');
  assert.equal(cache.cached('other', () => 'x', () => 'changed'), 'v', 'another prefix is left alone');
});

test('cache: maxAgeMs expires an entry whose signature did not change', async () => {
  cache._clear();
  let n = 0;
  const get = () => cache.cached('aged', () => 's', () => (n += 1), { maxAgeMs: 30 });
  assert.equal(get(), 1);
  assert.equal(get(), 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(get(), 2);
});

test('cache: concurrent async calls share one computation; invalidation during it keeps its result out of the cache', async () => {
  cache._clear();
  let computed = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = () => cache.cachedAsync('slow', () => 's', async () => {
    computed += 1;
    await gate;
    return computed;
  });
  const first = slow();
  const second = slow();
  release();
  assert.deepEqual(await Promise.all([first, second]), [1, 1]);
  assert.equal(computed, 1, 'two requests, one scan');
  assert.equal(await slow(), 1, 'finished: served from the cache');
  assert.equal(computed, 1);

  cache._clear();
  let release2;
  const gate2 = new Promise((r) => { release2 = r; });
  let runs = 0;
  const compute = async () => {
    runs += 1;
    const mine = runs;
    if (mine === 1) await gate2;
    return mine;
  };
  const inFlight = cache.cachedAsync('inv', () => 's', compute);
  cache.invalidate('inv');
  release2();
  assert.equal(await inFlight, 1);
  assert.equal(await cache.cachedAsync('inv', () => 's', compute), 2, 'the result computed before the invalidation was not kept');
});

test('cache signatures follow files: edit, add and delete', () => {
  const dir = tmpDir('arw-perf-sig-');
  const a = path.join(dir, 'a.json');
  write(dir, 'a.json', '{}');
  const before = cache.filesSig([a, path.join(dir, 'b.json')]);
  assert.equal(cache.filesSig([a, path.join(dir, 'b.json')]), before, 'unchanged');
  fs.writeFileSync(a, '{"x":1}');
  touch(a);
  const edited = cache.filesSig([a, path.join(dir, 'b.json')]);
  assert.notEqual(edited, before, 'edit');
  write(dir, 'b.json', '{}');
  const added = cache.filesSig([a, path.join(dir, 'b.json')]);
  assert.notEqual(added, edited, 'add');
  fs.rmSync(a);
  assert.notEqual(cache.filesSig([a, path.join(dir, 'b.json')]), added, 'delete');
  const names = cache.dirSig(dir);
  write(dir, 'c.json', '{}');
  assert.notEqual(cache.dirSig(dir), names, 'a new entry changes the directory signature');
});

// ---------- the sidebar: listRuns ----------
test('listRuns caches each run by its files and notices every change', () => {
  cache._clear();
  const pr1 = mkPr('acme/perf', 1);
  const pr2 = mkPr('acme/perf', 2, { at: '2026-11-02T00:00:00.000Z' });
  const ticket = mkTicket('PERF-1');
  const first = data.listRuns();
  assert.deepEqual(first.prs.map((p) => p.id), ['acme__perf__2', 'acme__perf__1']);
  assert.equal(first.tickets[0].state, 'AWAIT_GATE_SPEC');
  const misses = cache.stats().misses;
  assert.deepEqual(data.listRuns(), first, 'the same answer');
  assert.equal(cache.stats().misses, misses, 'nothing recomputed: every entry was a hit');

  // a validation rewritten (a re-validation) shows at once
  writeJson(pr1.validation, { context_id: pr1.ctx, status: 'EXECUTED_PASS', recommendation: 'changes_requested', complete: true, findings: [], items: [], gaps: [{ id: 'g' }], jobs: [] });
  touch(pr1.validation);
  const second = data.listRuns();
  assert.equal(second.prs.find((p) => p.id === 'acme__perf__1').recommendation, 'changes_requested');
  assert.equal(second.prs.find((p) => p.id === 'acme__perf__1').gaps, 1);
  assert.equal(cache.stats().misses, misses + 1, 'only the changed run was recomputed');

  const validation = JSON.parse(fs.readFileSync(pr1.validation, 'utf8'));
  validation.findings = [{id:'first',severity:'P2'}, {id:'alias',severity:'P2'}];
  writeJson(path.join(path.dirname(pr1.validation), 'synthesis.json'), {
    aliases: [{id:'alias',duplicate_of:'first'}], unverified:['unknown'],
  });
  for (const valid of [true,false]) {
    writeJson(pr1.validation, {...validation,synthesis:{valid}});
    touch(pr1.validation);
    const row = data.listRuns().prs.find(p => p.id === 'acme__perf__1');
    assert.equal(row.counts.P2, valid ? 1 : 2, 'only validated aliases reduce inbox counts');
    assert.equal(row.unverified, 1);
  }

  // run.json
  const run = JSON.parse(fs.readFileSync(path.join(pr2.dir, 'run.json'), 'utf8'));
  run.identity.title = 'renamed';
  writeJson(path.join(pr2.dir, 'run.json'), run);
  touch(path.join(pr2.dir, 'run.json'));
  assert.equal(data.listRuns().prs.find((p) => p.id === 'acme__perf__2').title, 'renamed');

  // a ticket gate: hashing the spec is skipped until the gate record changes
  recordGate(ticket, 'SPEC', 'approved', { by: 'test' });
  assert.equal(data.listRuns().tickets[0].state, 'SPEC_APPROVED');
  const hits = cache.stats().hits;
  assert.equal(data.listRuns().tickets[0].state, 'SPEC_APPROVED');
  assert.ok(cache.stats().hits > hits);
  writeJson(path.join(ticket, 'spec.json'), { review_items: [{ id: 'A' }, { id: 'B' }], clean: true });
  touch(path.join(ticket, 'spec.json'));
  const changed = data.listRuns().tickets[0];
  assert.equal(changed.items, 2);
  assert.equal(changed.state, 'AWAIT_GATE_SPEC', 'the approval was bound to the old spec');

  // added and removed runs
  mkPr('acme/perf', 3, { at: '2026-11-03T00:00:00.000Z' });
  assert.equal(data.listRuns().prs.length, 3);
  fs.rmSync(pr1.dir, { recursive: true, force: true });
  assert.deepEqual(data.listRuns().prs.map((p) => p.id), ['acme__perf__3', 'acme__perf__2']);
});

// ---------- insights ----------
test('/api/retro, /api/acceptance and /api/checklist/proposals are cached by the runs they read and follow every change', async (t) => {
  cache._clear();
  const { call } = await serve(t);
  const now = new Date().toISOString();
  const pr = mkPr('acme/insights', 7, { at: now });
  const feedback = path.join(pr.dir, 'feedback.json');
  writeJson(feedback, { context_id: pr.ctx, findings: [{ id: 'F1', verdict: 'kept', severity: 'P2' }] });

  const retro = await call('GET', '/api/retro?since=30');
  assert.equal(retro.status, 200);
  const acc = await call('GET', '/api/acceptance');
  assert.equal(acc.json.total.kept, 1);
  const props = await call('GET', '/api/checklist/proposals');
  assert.equal(props.status, 200);
  const misses = cache.stats().misses;
  assert.deepEqual((await call('GET', '/api/acceptance')).json, acc.json);
  assert.deepEqual((await call('GET', '/api/retro?since=30')).json, retro.json);
  await call('GET', '/api/checklist/proposals');
  assert.equal(cache.stats().misses, misses, 'three reads, no recomputation');
  assert.equal((await call('GET', '/api/retro?since=90')).status, 200);
  assert.equal(cache.stats().misses, misses + 1, 'another period is another entry');

  writeJson(feedback, { context_id: pr.ctx, findings: [{ id: 'F1', verdict: 'kept', severity: 'P2' }, { id: 'F2', verdict: 'dropped', severity: 'P3' }] });
  touch(feedback);
  const after = await call('GET', '/api/acceptance');
  assert.equal(after.json.total.kept, 1);
  assert.equal(after.json.total.dropped, 1, 'no stale data after the file changed');

  mkPr('acme/insights', 8, { at: now });
  assert.equal((await call('GET', '/api/retro?since=30')).json.totals.runs, retro.json.totals.runs + 1, 'a new run');
});

test('a write route drops the insights it changes', async (t) => {
  cache._clear();
  const { call } = await serve(t);
  mkPr('acme/insights', 9, { at: new Date().toISOString() });
  fs.mkdirSync(path.join(RUNS, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(RUNS, 'memory', 'rejected.json'), JSON.stringify({ entries: [{ id: 'RJ-abc123', scope: 'acme/insights', run: 'acme__insights__9', finding_id: 'F9', severity: 'P3', title: 't', reason: 'r', source: 'test', at: '2026-11-01T00:00:00Z' }] }));
  await call('GET', '/api/checklist/proposals');
  await call('GET', '/api/acceptance');
  const misses = cache.stats().misses;
  const res = await call('POST', '/api/memory/RJ-abc123/forget', {});
  assert.equal(res.status, 200);
  await call('GET', '/api/checklist/proposals');
  await call('GET', '/api/acceptance');
  assert.equal(cache.stats().misses, misses + 2, 'both were recomputed after the write');
});

// ---------- evals ----------
test('/api/evals reads each case asynchronously, caches while unchanged, and never blocks the event loop', async (t) => {
  cache._clear();
  const evals = require('../src/lib/eval');
  const { call } = await serve(t);
  const repo = makeRepo();
  const casesDir = path.join(process.env.ARW_EVAL_DIR, 'cases');
  const caseFile = path.join(casesDir, 'c1.json');
  writeJson(caseFile, { id: 'c1', repo: repo.dir, base: repo.base, head: repo.head, expected: [{ id: 'L1', path: 'billing/fees.py' }] });
  const origLoadAsync = evals.loadCasesAsync;
  const gitMod = require('../src/lib/git');
  const origGit = gitMod.git;
  let asyncLoads = 0;
  let syncGits = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  evals.loadCasesAsync = async (...args) => {
    asyncLoads += 1;
    if (asyncLoads === 1) await gate;
    return origLoadAsync(...args);
  };
  gitMod.git = (...args) => {
    syncGits += 1;
    return origGit(...args);
  };
  try {
    const order = [];
    const firstReq = call('GET', '/api/evals').then((r) => { order.push('evals'); return r; });
    await new Promise((r) => setTimeout(r, 80));
    const cfg = await call('GET', '/api/config');
    order.push('config');
    assert.equal(cfg.status, 200);
    release();
    const first = await firstReq;
    assert.deepEqual(order, ['config', 'evals'], 'the server answered /api/config while /api/evals was still loading');
    assert.deepEqual(first.json.cases.map((c) => [c.id, c.errors]), [['c1', []]]);
    assert.equal(syncGits, 0, 'no synchronous git process blocked the server');
    assert.equal(asyncLoads, 1);
    assert.deepEqual((await call('GET', '/api/evals')).json, first.json);
    assert.equal(asyncLoads, 1, 'the second read was served from cache');

    // a new scorecard: runs change, cases are not checked again
    writeJson(path.join(process.env.ARW_EVAL_DIR, 'runs', 'r1', 'scorecard.json'), { id: 'r1', started_at: '2026-11-01T00:00:00Z', totals: {}, cases: [{ id: 'c1' }] });
    const withRun = await call('GET', '/api/evals');
    assert.deepEqual(withRun.json.runs.map((r) => r.id), ['r1']);
    assert.equal(asyncLoads, 1, 'a new run does not re-validate the cases');

    // an edited case is validated again
    writeJson(caseFile, { id: 'c1', repo: repo.dir, base: repo.base, head: repo.head, expected: [{ id: 'L1', path: 'billing/fees.py' }, { id: 'L2', path: 'billing/fees.py' }] });
    touch(caseFile);
    const edited = await call('GET', '/api/evals');
    assert.equal(edited.json.cases[0].expected, 2);
    assert.equal(asyncLoads, 2);

    // a repository that moves (a commit) is checked again
    write(repo.dir, 'billing/new.py', 'x = 1\n');
    sh(repo.dir, ['add', '-A']);
    sh(repo.dir, ['commit', '-q', '-m', 'move']);
    await call('GET', '/api/evals');
    assert.equal(asyncLoads, 3, 'HEAD moved: the case is validated again');

    // a case whose repository is gone shows its error at once
    writeJson(caseFile, { id: 'c1', repo: path.join(repo.dir, 'gone'), base: 'a', head: 'b', expected: [{ id: 'L1', path: 'x' }] });
    touch(caseFile);
    assert.match((await call('GET', '/api/evals')).json.cases[0].errors.join(' '), /not a git repository/);
  } finally {
    evals.loadCasesAsync = origLoadAsync;
    gitMod.git = origGit;
  }
});

test('/api/github/prs and /api/setup run asynchronously without blocking the event loop', async (t) => {
  cache._clear();
  const setup = require('../src/lib/setup');
  const origExecFile = cp.execFile;
  const origExecFileSync = cp.execFileSync;
  const origCheckAsync = setup.checkEnvironmentAsync;
  let syncGh = 0;
  let ghCalls = 0;
  let setupCalls = 0;
  cp.execFile = (file, args, opts, cb) => {
    if (typeof opts === 'function') [opts, cb] = [{}, opts];
    if (String(file) !== 'gh') return origExecFile.call(cp, file, args, opts, cb);
    ghCalls += 1;
    setTimeout(() => cb(null, JSON.stringify([{ number: 7, title: 'async pr' }]), ''), 200);
    return { kill() {} };
  };
  cp.execFileSync = (file, ...rest) => {
    if (String(file) === 'gh') syncGh += 1;
    return origExecFileSync.call(cp, file, ...rest);
  };
  setup.checkEnvironmentAsync = async () => {
    setupCalls += 1;
    await new Promise((r) => setTimeout(r, 200));
    return { items: [], ready: true };
  };
  try {
    fs.writeFileSync(process.env.ARW_REPOS_FILE, JSON.stringify({ repos: { 'acme/gh': { checkout: tmpDir('arw-perf-gh-') } } }));
    const { call } = await serve(t);
    const order = [];
    const prsReq = call('GET', '/api/github/prs?repo=acme/gh').then((r) => { order.push('prs'); return r; });
    const setupReq = call('GET', '/api/setup').then((r) => { order.push('setup'); return r; });
    await new Promise((r) => setTimeout(r, 60));
    const cfg = await call('GET', '/api/config');
    order.push('config');
    assert.equal(cfg.status, 200);
    const [prs, sup] = await Promise.all([prsReq, setupReq]);
    assert.equal(order[0], 'config', 'config answered while gh and setup were running');
    assert.equal(syncGh, 0, 'no synchronous gh call');
    assert.equal(prs.status, 200);
    assert.equal(prs.json[0].number, 7);
    assert.equal(sup.status, 200);
    assert.equal(sup.json.environment.ready, true);
    // cached for subsequent calls
    await call('GET', '/api/github/prs?repo=acme/gh');
    await call('GET', '/api/setup');
    assert.equal(ghCalls, 1);
    assert.equal(setupCalls, 1);
  } finally {
    cp.execFile = origExecFile;
    cp.execFileSync = origExecFileSync;
    setup.checkEnvironmentAsync = origCheckAsync;
  }
});

// ---------- disk ----------
test('/api/disk scans once for concurrent requests, keeps the answer for a while, and refreshes on request or after a cleanup', async (t) => {
  cache._clear();
  const cleanup = require('../src/lib/cleanup');
  const origAsync = cleanup.diskUsageAsync;
  let scans = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  cleanup.diskUsageAsync = async () => {
    scans += 1;
    if (scans === 1) await gate;
    return [{ kind: 'pr', id: 'acme__x__1', dir: '/x', size: 10, last: '2026-01-01T00:00:00.000Z', worktrees: [{ path: '/w', size: 4, source: null }], attempts: 2 }];
  };
  let jobs = [];
  const queue = { ...fakeQueue, list: () => jobs };
  try {
    const { call } = await serve(t, { queue });
    const order = [];
    const a = call('GET', '/api/disk').then((r) => { order.push('disk'); return r; });
    const b = call('GET', '/api/disk');
    await new Promise((r) => setTimeout(r, 100));
    const config = await call('GET', '/api/config');
    order.push('config');
    assert.equal(config.status, 200);
    release();
    const [ra, rb] = await Promise.all([a, b]);
    assert.deepEqual(order, ['config', 'disk'], 'the page was answered while the disk was scanned');
    assert.equal(scans, 1, 'two requests, one scan');
    assert.deepEqual(ra.json, rb.json);
    assert.deepEqual(ra.json[0], { kind: 'pr', id: 'acme__x__1', dir: '/x', size: 10, last: '2026-01-01T00:00:00.000Z', worktrees: 1, worktree_bytes: 4, attempts: 2 });

    await call('GET', '/api/disk');
    assert.equal(scans, 1, 'served from the cache');
    await call('GET', '/api/disk?refresh=1');
    assert.equal(scans, 2, 'refresh scans again');
    await call('POST', '/api/clean', { olderThan: 14 });
    await call('GET', '/api/disk');
    assert.equal(scans, 3, 'a cleanup request drops the answer');
    // the cleanup job finishing is a change too
    jobs = [{ id: 'j1', kind: 'clean', status: 'succeeded', finished_at: '2026-11-05T00:00:00Z' }];
    await call('GET', '/api/disk');
    assert.equal(scans, 4, 'a finished clean job drops the answer');
    await call('GET', '/api/disk');
    assert.equal(scans, 4);
  } finally {
    cleanup.diskUsageAsync = origAsync;
  }
});

test('standard PR Cost combines both stages without counting cache or repair twice', () => {
  const pr = mkPr('perf/cost', 91);
  const rev = path.dirname(pr.validation);
  const v = JSON.parse(fs.readFileSync(pr.validation, 'utf8'));
  const usage = {input_tokens:40, cached_input_tokens:25, output_tokens:5};
  const stage = {calls:1, repair_calls:0, ...usage};
  v.usage = {...stage, repair_calls:1, plan:stage};
  v.complete = false;
  writeJson(pr.validation, v);
  const file = path.join(rev, 'receipts.json');
  writeJson(file, {job:[{mode:'repair', usage}]});
  writeJson(path.join(pr.dir, 'plan-work/receipts.json'), {plan:[{mode:'full', usage}]});
  const read = () => data.prDetail('perf__cost__91','cost').costSnapshot;
  assert.equal(data.prDetail('perf__cost__91','summary').costSnapshot, undefined);
  const result = read();
  assert.equal(result.totalTokens, 90);
  assert.match(result.prKey, /^[a-f0-9]{64}$/);
  assert.equal(result.inputs, null);
  assert.equal(result.receipts, null);
  assert.equal(result.cachedInput, 50);
  assert.equal(result.repairTokens, 45);
  assert.equal(result.reviewComplete, false);
  assert.equal(result.calls, 2);
  for (const change of [{turns:0}, {missing_usage:['output_tokens']},
    {usage_events:{started:2,completed:1,reported:1}}]) {
    writeJson(file, {job:[{mode:'repair', usage, ...change}]});
    assert.equal(read().totalTokens, null);
    assert.equal(read().reportedTokens, 90);
    assert.equal(read().missingCalls, 1);
  }
  for (const invalid of [{job:[]},{job:[null]}, {job:[{usage:{...usage,input_tokens:39}}]}]) {
    writeJson(file, invalid);
    assert.equal(read().totalTokens, null);
  }
  fs.writeFileSync(file, '{');
  assert.equal(read().totalTokens, null);
  fs.unlinkSync(file);
  assert.equal(read().totalTokens, null);
  const zero = {calls:0, repair_calls:0, input_tokens:0, output_tokens:0, cached_input_tokens:0};
  v.usage = {...zero, plan:zero};
  writeJson(pr.validation, v);
  writeJson(path.join(pr.dir, 'plan-work/receipts.json'), {});
  assert.equal(read().totalTokens, 0);
  const n = 10000;
  v.usage = {...zero, plan:zero, calls:n, input_tokens:n};
  writeJson(pr.validation, v);
  writeJson(file, {job:Array(n).fill({usage:{input_tokens:1,output_tokens:0}})});
  assert.equal(read().totalTokens, n);
  assert.equal(read().cachedInput, null);
  assert.ok(JSON.stringify(read()).length < 1024);
});

test('the brief reuses the accepted packet, synthesis and items of this request', t => {
  const pr = mkPr('perf/brief', 90);
  const dir = path.dirname(pr.validation);
  const validation = JSON.parse(fs.readFileSync(pr.validation, 'utf8'));
  validation.jobs = [{ unit_id:'T1', role:'technical', status:'EXECUTED_PASS' }];
  validation.synthesis = { valid:true };
  writeJson(pr.validation,validation);
  const inputs = ['packets/technical/T1.json','synthesis.json','inputs/review-items.txt'].map(f=>path.join(dir,f));
  writeJson(inputs[0],{ findings:[] });
  writeJson(inputs[1],{ aliases:[], overview:[], unverified:[] });
  writeJson(inputs[2],[]);
  const original = fs.readFileSync;
  const reads = t.mock.method(fs,'readFileSync',function(...args){return original.apply(this,args);});
  const detail = data.prDetail('perf__brief__90','summary');
  reads.mock.restore();
  assert.deepEqual(detail.brief,require('../src/lib/brief').loadBrief(pr.dir,validation,detail.identity));
  for (const input of inputs) assert.equal(reads.mock.calls.filter(c=>c.arguments[0]===input).length,1,input);
});

// Seen on apache/camel#31818: the detail page shipped 8 MB even for the brief.
test('PR tabs exclude raw evidence and graph indexes while retaining coverage and drill-downs', async (t) => {
  const dir = prDir('perf/heavy', 88);
  const blob = 'x'.repeat(1024 * 1024);
  writeJson(path.join(dir, 'run.json'), { identity: { repo: 'perf/heavy', pr: 88 },
    review: { units: [{ id: 'U', kind: 'file', desc: 'review', java_review: blob }] } });
  writeJson(path.join(dir, 'static.json'), { head: 'abc', java_evidence: blob, touched_flow_files: ['A.java'] });
  writeJson(path.join(dir, 'flow-graph.json'), { flows: [{ id: 'F' }], graph_v4: { nodes: [], edges: [blob] },
    coverage: { status: 'PARTIAL', gaps: [{ reason: 'LIMIT', detail: blob }] } });
  const { call } = await serve(t);
  const url = '/api/prs/perf__heavy__88';
  const { json: d, status } = await call('GET', url + '?view=summary');
  assert.equal(status, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(d)) < 10000);
  assert.equal(d.flow_graph.flow_count, 1);
  assert.deepEqual(d.flow_graph.coverage.gaps, [{ reason: 'LIMIT' }]);
  assert.deepEqual(d.touched_flow_files, ['A.java']);
  const flows = (await call('GET', url + '?view=flows')).json;
  assert.equal(flows.flow_graph.flows[0].id, 'F');
  assert.equal(flows.flow_graph.graph_v4, true);
  assert.equal((await call('GET', url + '?view=overview')).json.static.head, 'abc');
  assert.equal((await call('GET', url + '?view=cost')).json.units[0].desc, 'review');
  assert.equal((await call('GET', url)).json.static.java_evidence.length, blob.length);
  assert.equal((await call('GET', '/api/prs/perf__missing__88?view=summary')).status, 404);
  assert.equal((await call('GET', url + '?view=unknown')).status, 400);

  const pr = mkPr('perf/validated', 89);
  const validation = JSON.parse(fs.readFileSync(pr.validation, 'utf8'));
  validation.checks = [{ unit_id: 'U', viewpoint: 'CK-AA-1', verdict: 'pass' }];
  writeJson(pr.validation, validation);
  writeJson(path.join(path.dirname(pr.validation), 'behavior.json'), { digest: 'invalid' });
  const base = '/api/prs/perf__validated__89?view=';
  const [summary, matrix] = await Promise.all(['summary', 'viewpoints'].map(v => call('GET', base + v)));
  assert.equal(summary.json.validation.status, 'EXECUTED_PASS');
  assert.equal(summary.json.viewpoints, undefined);
  assert.equal(summary.json.behavior, undefined);
  assert.equal((await call('GET', base + 'behavior')).json.behavior.gaps[0].reason, 'INVALID_BEHAVIOR_SNAPSHOT');
  assert.equal(matrix.json.viewpoints.cells[0].viewpoint, 'CK-AA-1');
});

test('manual PR size check reads just the selected revision metadata and respects configured thresholds', async t => {
  fs.writeFileSync(process.env.ARW_REPOS_FILE, JSON.stringify({repos:{'acme/gh':{checkout:tmpDir('arw-size-')}}}));
  const {call} = await serve(t);
  const original = cp.execFile, limit = process.env.ARW_LARGE_PR_LINES;
  process.env.ARW_LARGE_PR_LINES = '500';
  const row = {number:75, headRefOid:'a'.repeat(40), state:'OPEN', changedFiles:1, additions:300, deletions:200};
  let response = row, calls = 0;
  cp.execFile = (file,args,opts,cb) => {
    if (file !== 'gh') return original(file,args,opts,cb);
    calls++;
    assert.deepEqual(args.slice(0,6), ['pr','view','75','--repo','acme/gh','--json']);
    assert.deepEqual(args[6].split(',').sort(), Object.keys(row).sort());
    assert(opts.timeout > 0);
    setImmediate(() => cb(response instanceof Error ? response : null, JSON.stringify(response)));
  };
  try {
    const check = () => call('GET','/api/github/pr-size?repo=acme/gh&pr=75');
    for (const query of ['repo=unknown/x&pr=75','repo=acme/gh&pr=-1','repo=acme/gh&pr=9007199254740992']) {
      assert.equal((await call('GET','/api/github/pr-size?'+query)).status,400);
    }
    assert.equal(calls,0);
    const first = await check();
    assert.equal(first.status,200);
    assert.deepEqual(first.json,{...row,repo:'acme/gh',limits:{files:first.json.limits.files,lines:500},large:false});
    response = {...row,changedFiles:first.json.limits.files+1};
    assert.equal((await check()).json.large,true);
    response = {...row,additions:301};
    assert.equal((await check()).json.large,true);
    response = {...row,changedFiles:0,additions:0,deletions:0};
    assert.equal((await check()).json.changedFiles,0);
    for (const bad of [{number:76},{headRefOid:''},{additions:null},{deletions:-2},{changedFiles:1.5},
      {additions:Number.MAX_SAFE_INTEGER},{state:'unknown'}]) {
      response = {...row,...bad};
      assert.equal((await check()).status,502);
    }
    response = Error('private detail');
    const failure = await check();
    assert.equal(failure.status,502);
    assert(!JSON.stringify(failure.json).includes('private detail'));
  } finally {
    cp.execFile = original;
    if (limit == null) delete process.env.ARW_LARGE_PR_LINES;
    else process.env.ARW_LARGE_PR_LINES = limit;
  }
});

// A local diff also lives under runs/prs. Summing the sidebar, or every
// revision in the retrospective, gives the wrong cost per completed PR.
function costExample(n, { local = false, at = new Date().toISOString(), project = 'sample/meter', restricted = false } = {}) {
  const {sha256Value} = require('../src/lib/util');
  const repo = 'sample/meter', dir = prDir(repo, n);
  const body = {
    project,
    execution: {model:'review-model', judge_model:'judge-model', ...(restricted && {payment_data:'restricted'})},
    source: {base_sha:'a'.repeat(40), head_sha:n.toString(16).padStart(40, '0')},
    inputs: [{id:'intent', kind:'ticket', sha256:'1'.repeat(64)}],
  };
  const digest = sha256Value(body), context = digest.slice(0,16);
  const revision = path.join(dir, 'review', 'revisions', context);
  const handle = {context_id:context, context_digest:digest};
  const plan = {input_tokens:18, output_tokens:2, cached_input_tokens:6};
  const review = {input_tokens:70, output_tokens:10, cached_input_tokens:60};
  const validation = {
    ...handle, complete:true, status:'EXECUTED_PASS', gaps:[], drift:[],
    usage:{...review, calls:1, repair_calls:1, plan:{...plan,calls:1,repair_calls:0}},
  };
  const run = {kind:'pr-review',created_at:at,identity:{...body.source,repo,pr:n,local:local?{mode:'branch'}:null}};
  const receipts = {job:[{mode:'repair', model:'review-model', usage:review}]};
  const save = () => {
    writeJson(path.join(dir,'run.json'), run);
    writeJson(path.join(dir,'review','context.json'), handle);
    writeJson(path.join(revision,'context.json'), {...handle,...body});
    writeJson(path.join(revision,'validation.json'), validation);
    writeJson(path.join(revision,'receipts.json'), receipts);
    writeJson(path.join(dir,'plan-work','receipts.json'), {plan:[{mode:'full',usage:plan}]});
    touch(path.join(dir,'run.json'));
  };
  save();
  return {dir, revision, context, handle, run, validation, receipts, save};
}

test('size check includes only recorded input for this standard PR and keeps GitHub size if history breaks', async t => {
  fs.writeFileSync(process.env.ARW_REPOS_FILE, JSON.stringify({repos:{'sample/meter':{checkout:tmpDir('arw-size-')}}}));
  const {call} = await serve(t);
  const a = costExample(231);
  a.run.validation_sha256 = require('../src/lib/artifacts').validationDigest(a.validation);
  a.save();
  const gh = {number:231, state:'OPEN', headRefOid:'a'.repeat(40), changedFiles:2001, additions:200000, deletions:1};
  const original = cp.execFile;
  cp.execFile = (file,args,opts,cb) => {
    if (file !== 'gh') return original(file,args,opts,cb);
    setImmediate(() => cb(null,JSON.stringify(gh)));
  };
  t.after(() => { cp.execFile = original; });
  async function previous() {
    const r = await call('GET','/api/github/pr-size?repo=sample/meter&pr=231');
    assert.equal(r.status,200);
    assert.equal(r.json.changedFiles,2001);
    return r.json.previous;
  }
  const expected = {id:'sample__meter__231', head:a.run.identity.head_sha, complete:true,
    calls:2, input:88, cached:66, unattributed:1};
  assert.deepEqual(await previous(), expected);
  a.receipts.job[0].missing_usage = ['cached_input_tokens'];
  a.validation.gaps = [{id:'pending'}];
  a.run.validation_sha256 = require('../src/lib/artifacts').validationDigest(a.validation);
  a.save();
  assert.deepEqual(await previous(), {...expected, cached:null, complete:false});
  // A legacy run may carry the restriction only in the frozen execution manifest.
  // The first version of this preview exposed 88 input and 66 cached tokens here.
  const legacy = costExample(231,{restricted:true});
  legacy.run.validation_sha256 = require('../src/lib/artifacts').validationDigest(legacy.validation);
  legacy.save();
  assert.equal(await previous(), undefined);
  a.receipts.job[0].missing_usage = ['input_tokens'];
  a.save();
  assert.equal(await previous(), undefined);
  fs.writeFileSync(path.join(a.revision,'validation.json'), '{');
  assert.equal(await previous(), undefined);
});

test('PR size history fails closed on identity, mode, context, validation or accounting mismatch', () => {
  const a = costExample(232);
  const read = () => data.savedPrCost('sample/meter',232);
  const stamp = require('../src/lib/artifacts').validationDigest;
  a.run.validation_sha256 = stamp(a.validation);
  a.save();
  assert.ok(read());
  for (const patch of [{local:{mode:'branch'}},{reviewer:true},{repo:'Sample/meter'},{pr:233}]) {
    const saved = a.run.identity;
    a.run.identity = {...saved,...patch};
    a.save();
    assert.equal(read(), undefined);
    a.run.identity = saved;
  }
  a.run.payment_data = 'restricted';
  a.save();
  assert.equal(read(), undefined);
  delete a.run.payment_data;
  a.validation.complete = false;
  a.save();
  assert.equal(read(), undefined);
  a.run.validation_sha256 = stamp(a.validation);
  a.save();
  assert.equal(read().complete,false);
  a.receipts.job[0].usage.input_tokens++;
  a.save();
  assert.equal(read(), undefined);
  const other = costExample(233,{project:'other/meter'});
  other.run.validation_sha256 = stamp(other.validation);
  other.save();
  assert.equal(data.savedPrCost('sample/meter',233),undefined);
});

test('review costs count one current plan and review, keep local diffs separate and flag incomplete usage', async t => {
  const {call} = await serve(t);
  const a = costExample(201), b = costExample(202,{local:true});
  const c = costExample(203,{at:'2000-01-01T00:00:00.000Z'});
  const read = async query => {
    const r = await call('GET','/api/review-costs'+query);
    assert.equal(r.status,200);
    return r.json.filter(x=>x.id.startsWith('sample__meter__20'));
  };
  writeJson(path.join(a.dir,'review/revisions/obsolete/receipts.json'),a.receipts);
  writeJson(path.join(b.dir,'reviewer/current.json'),{id:'f'.repeat(32)});
  const result = await read('?since=7');
  assert.deepEqual(result.map(r=>r.id).sort(),['sample__meter__201','sample__meter__202']);
  const row = result.find(r=>r.kind==='pr');
  assert.deepEqual(row,{id:'sample__meter__201',kind:'pr',context:a.context,complete:true,
    tokens:100,calls:2,missing:0,unattributed:1});
  assert.equal(result.find(r=>r.kind==='local').context,b.context);
  assert.equal((await read('')).length,3);
  c.run.phases = {batch:{at:new Date().toISOString()}};
  c.receipts.job[0].usage.output_tokens = 0;
  c.validation.usage.output_tokens = 0;
  c.receipts.job[0].missing_usage = ['output_tokens'];
  c.validation.status = 'EXECUTED_FAIL';
  c.save();
  const changed = (await read('?since=7')).find(r=>r.context===c.context);
  assert.deepEqual([changed.complete,changed.tokens,changed.missing],[false,90,1]);
  c.receipts.job[0].model = 'judge-model';
  c.receipts.job[0].missing_usage = [];
  c.receipts.job[0].turns = 0;
  c.validation.status = 'EXECUTED_PASS';
  c.validation.gaps = [{id:'T1'}];
  c.save();
  const gap = (await read('')).find(r=>r.context===c.context);
  assert.deepEqual([gap.complete,gap.missing],[false,1]);
});

test('costs explain unbound rows and keep the other reviews readable', async t => {
  const {call} = await serve(t);
  const bad = costExample(211), valid = costExample(212);
  async function issue(pattern) {
    const r = await call('GET','/api/review-costs');
    assert.equal(r.status,200);
    const row = r.json.find(x=>x.id==='sample__meter__211');
    assert.match(row.reason,pattern);
    assert.equal(row.tokens,undefined);
    assert.equal(r.json.find(x=>x.context===valid.context).tokens,100);
  }
  bad.receipts.job[0].model = 'other';
  bad.save();
  await issue(/model/i);
  bad.receipts.job[0].model = 'review-model';
  bad.validation.usage.plan.input_tokens++;
  bad.save();
  await issue(/receipts/i);
  bad.validation.usage.plan.input_tokens--;
  bad.validation.drift = ['changed'];
  bad.save();
  await issue(/drift/i);
  bad.validation.drift = [];
  const head = bad.run.identity.head_sha;
  bad.run.identity.head_sha = 'b'.repeat(40);
  bad.save();
  await issue(/revision/i);
  bad.run.identity.head_sha = head;
  bad.save();
  const ctx = path.join(bad.revision,'context.json');
  writeJson(ctx,{...JSON.parse(fs.readFileSync(ctx)),other:true});
  await issue(/context/i);
  bad.save();
  fs.writeFileSync(path.join(bad.revision,'receipts.json'),'{');
  await issue(/receipts/i);
  bad.save();
  fs.writeFileSync(path.join(bad.revision,'validation.json'),'{');
  await issue(/unreadable/i);
  bad.save();
  writeJson(path.join(bad.dir,'review/context.json'),{context_id:'other'});
  await issue(/context/i);
  bad.save();
});

test('costs refresh the affected snapshot and set aside a review changed while it was being read', async () => {
  const a = costExample(221);
  const file = path.join(a.revision,'receipts.json');
  const read = async () => (await data.reviewCosts()).find(r => r.id === 'sample__meter__221');
  const original = fs.readFileSync;
  let reads = 0;
  try {
    fs.readFileSync = function (name,...rest) {
      const value = original.call(this,name,...rest);
      if (name === file && ++reads === 1) touch(file);
      return value;
    };
    assert.match((await read()).reason,/Changed while reading/);
    assert.equal((await read()).tokens,100);
    assert.equal((await read()).tokens,100);
    assert.equal(reads,2);
    a.receipts.job[0].usage.input_tokens++;
    a.validation.usage.input_tokens++;
    a.save();
    touch(file);
    assert.equal((await read()).tokens,101);
    assert.equal(reads,3);
  } finally {
    fs.readFileSync = original;
  }
});

test('a cost snapshot with malformed scope or offsetting invalid counts cannot enter the denominator', async () => {
  const a = costExample(222);
  const read = async () => (await data.reviewCosts()).find(r => r.id === 'sample__meter__222');
  a.run.identity.local = 'false';
  a.save();
  assert.match((await read()).reason,/identity/i);
  a.run.identity.local = null;
  a.receipts.job.push({mode:'full',model:'review-model',usage:{input_tokens:-1,output_tokens:2,cached_input_tokens:0}});
  a.validation.usage.calls++;
  a.validation.usage.input_tokens--;
  a.validation.usage.output_tokens += 2;
  a.save();
  assert.match((await read()).reason,/receipts/i);
});

function jobCostExample(n, bound = true) {
  const source = costExample(n);
  const {run, validation, receipts, handle, revision, save} = source;
  const {sha256} = require('../src/lib/util');
  const {validationDigest} = require('../src/lib/artifacts');
  const name = 'packets/technical/U1.json', other = 'packets/business/U1.json';
  const packet = {unit_id:'U1', role:'technical', context_digest:handle.context_digest, findings:[]};
  const file = path.join(revision,name);
  writeJson(file,packet);
  const digest = sha256(fs.readFileSync(file));
  const charge = (label, input, rest={}) => ({label, model:'review-model', ...rest,
    usage:{input_tokens:input, output_tokens:2, cached_input_tokens:2}});
  delete receipts.job;
  receipts[name] = [
    charge('U1-technical',8,{attempt:1,at:'2026-10-01T10:00:00Z'}),
    charge('U1-technical',20,{mode:'repair',attempt:2,at:'2026-10-01T10:00:01Z',output_sha256:digest}),
  ];
  receipts[other] = [charge('U1-business',30,{attempt:1,at:'2026-10-01T10:00:00Z'})];
  receipts['synthesis.json'] = [charge('U1-business',5)];
  Object.assign(validation, {status:'EXECUTED_FAIL', complete:false, gaps:['missing'], items:[], findings:[],
    jobs:[
      {unit_id:'U1',role:'technical',status:'EXECUTED_PASS'},
      {unit_id:'U1',role:'business',status:'INCONCLUSIVE'},
      {unit_id:'U2',role:'technical',status:'NOT_RUN'},
    ]});
  if (bound) {
    validation.artifacts={packets:[{unit_id:'U1',role:'technical',path:name,sha256:digest}]};
    run.validation_sha256=validationDigest(validation);
  }
  const read = (view='cost') => {
    Object.assign(validation.usage, require('../src/lib/driver').sumUsage(receipts));
    save();
    return data.prDetail('sample__meter__'+n,view);
  };
  return {...source, read, name, other, packet, file, digest};
}

test('job costs join the saved job and unique final output without copying receipt details', () => {
  const {read,receipts,name} = jobCostExample(301);
  assert.equal(read('summary').jobCosts, undefined);
  const {costSnapshot, jobCosts} = read();
  assert.equal(costSnapshot.totalTokens,91);
  assert.equal(costSnapshot.jobCosts,undefined);
  assert.deepEqual(jobCosts, {planning:20, other:7, rows:[
    {calls:2,tokens:32,prior:10,followup:22,input:28,cached:4},
    {calls:1,tokens:32,prior:null,followup:0,input:30,cached:2},
    {calls:0,tokens:0,prior:null,followup:0},
  ]});
  const rows = receipts[name];
  rows[1].salvage_outcome = {output_sha256:rows[1].output_sha256};
  delete rows[1].output_sha256;
  assert.equal(read().jobCosts.rows[0].prior,10);
  delete receipts[name];
  assert.deepEqual(read().jobCosts.rows[0],{calls:0,tokens:0,prior:null,followup:0});
});

test('job input uses all attempts and never substitutes zero for absent cache', () => {
  const {read,receipts,name}=jobCostExample(391);
  const [first,last]=receipts[name];
  last.attempt=1;
  last.usage.cached_input_tokens=20;
  const row=()=>read().jobCosts.rows[0];
  assert.deepEqual(row(),{calls:2,tokens:32,prior:null,followup:null,input:28,cached:22});
  first.missing_usage=['cached_input_tokens'];
  assert.equal(row().cached,null);
  delete first.missing_usage;
  first.usage.cached_input_tokens=9;
  assert.equal(row().cached,null);
  delete first.usage.cached_input_tokens;
  assert.equal(row().cached,null);
  first.usage.cached_input_tokens=0;
  assert.equal(row().cached,20);
});

test('job costs keep ambiguous attempts unknown even when totals and labels match', () => {
  const {read,receipts,name,digest} = jobCostExample(302,false);
  const r = receipts[name];
  assert.equal(read().jobCosts.rows[0].prior,10);
  r[0].output_sha256=digest;
  assert.equal(read().jobCosts.rows[0].prior,null);
  delete r[1].output_sha256;
  assert.equal(read().jobCosts.rows[0].prior,null);
  delete r[0].output_sha256;
  assert.equal(read().jobCosts.rows[0].prior,null);
  r[1].candidate_sha256=digest;
  assert.equal(read().jobCosts.rows[0].prior,null);
});

test('job costs are unavailable for changed evidence, missing usage and ambiguous assignments', () => {
  const {read,validation,receipts,other,file,packet,run} = jobCostExample(303);
  const unavailable = () => assert.equal(read().jobCosts,null);
  writeJson(file,{...packet,changed:true});
  unavailable();
  writeJson(file,packet);
  receipts[other][0].missing_usage=['input_tokens'];
  unavailable();
  delete receipts[other][0].missing_usage;
  validation.jobs[0].status='NOT_RUN';
  unavailable();
  delete run.validation_sha256;
  unavailable();
  delete validation.artifacts;
  validation.jobs[0].status='EXECUTED_PASS';
  assert.equal(read().jobCosts.rows[0].prior,10);
  receipts[other][0].label='U2-business';
  unavailable();
  receipts[other][0].label='U1-business';
  receipts['packets/business/not-in-plan.json']=receipts[other];
  unavailable();
  delete receipts['packets/business/not-in-plan.json'];
  validation.jobs.push(validation.jobs[1]);
  unavailable();
  validation.jobs.pop();
  validation.drift=['source'];
  unavailable();
  validation.drift=[];
  run.identity.head_sha='f'.repeat(40);
  unavailable();
});

test('follow-up costs start after the first call, even when the matching result is last', () => {
  const {read,receipts,name,other} = jobCostExample(304);
  const chain=receipts[name];
  chain.splice(1,0,{...chain[0],mode:'repair',usage:{input_tokens:5,output_tokens:1,cached_input_tokens:4}});
  receipts[other].push({...receipts[other][0],mode:'fresh'});
  for (const group of [chain,receipts[other]]) group.forEach((r,i)=>{
    r.attempt=i+1;
    r.at='2026-10-01T10:00:0'+i+'Z';
  });
  const charges=()=>read().jobCosts.rows;
  assert.deepEqual(charges()[0],{calls:3,tokens:38,prior:16,followup:28,input:33,cached:8});
  assert.deepEqual(charges()[1],{calls:2,tokens:64,prior:null,followup:32,input:60,cached:4});
  for (const change of [{at:chain[0].at},{at:'unknown'},{attempt:3},{execution_generation:'next'}]) {
    const saved=chain[1];
    chain[1]={...saved,...change};
    assert.deepEqual(charges()[0],{calls:3,tokens:38,prior:null,followup:null,input:33,cached:8});
    chain[1]=saved;
  }
  chain[0].output_sha256=chain[2].output_sha256;
  assert.deepEqual(charges()[0],{calls:3,tokens:38,prior:null,followup:28,input:33,cached:8});
});

test('a lone retained receipt from a later attempt has no first-call baseline', () => {
  const {read,receipts,name} = jobCostExample(305);
  receipts[name].shift();
  const row = () => read().jobCosts.rows[0];
  assert.deepEqual(row(),{calls:1,tokens:22,prior:null,followup:null,input:20,cached:2});
  receipts[name][0].attempt=1;
  receipts[name][0].at=null;
  assert.deepEqual(row(),{calls:1,tokens:22,prior:null,followup:null,input:20,cached:2});
});

test('Cost keeps the review cache and repair amount when the planning file is missing or stale', () => {
  const pr = mkPr('perf/stages', 149);
  const file = path.join(pr.dir, 'plan-work/receipts.json');
  const packets = path.join(path.dirname(pr.validation), 'receipts.json');
  const v = JSON.parse(fs.readFileSync(pr.validation, 'utf8'));
  const plan = {input_tokens:20,cached_input_tokens:0,output_tokens:3};
  const usage = {input_tokens:80,cached_input_tokens:60,output_tokens:7};
  v.usage = {...usage,calls:1,repair_calls:1,plan:{...plan,calls:1,repair_calls:0}};
  writeJson(pr.validation, v);
  const read = () => data.prDetail('perf__stages__149', 'cost');
  const matched = {missingCalls:0,cachedInput:60,repairTokens:87};
  writeJson(packets, {job:[{mode:'repair',usage}]});
  const partial = read();
  assert.equal(partial.costSnapshot.cachedInput,null);
  assert.equal(partial.costSnapshot.totalTokens,null);
  assert.equal(partial.costSnapshot.repairTokens,null);
  assert.deepEqual(partial.costStages,{planning:null,review:matched});
  assert.equal(partial.jobCosts,null);
  assert.equal(data.prDetail('perf__stages__149','summary').costStages,undefined);
  writeJson(file,{plan:[{usage:{...plan,cached_input_tokens:1}}]});
  assert.deepEqual(read().costStages,partial.costStages);
  writeJson(file,{plan:[{usage:plan}]});
  const full = read();
  assert.deepEqual(full.costStages,{planning:{missingCalls:0,cachedInput:0,repairTokens:0},review:matched});
  assert.equal(full.costSnapshot.totalTokens,110);
  assert.equal(full.costSnapshot.cachedInput,60);
  assert.equal(full.costSnapshot.repairTokens,87);
  assert.equal(full.costSnapshot.costStages,undefined);
  assert.equal(full.costSnapshot.snapshotVersion,1);
  for (const bad of [{turns:0},{missingInput:true},{missing_usage:['output_tokens']},
    {usage_events:{started:2,completed:1,reported:1}}]) {
    writeJson(packets,{job:[{mode:'repair',usage,...bad}]});
    assert.deepEqual(read().costStages,{planning:full.costStages.planning,
      review:{missingCalls:1,cachedInput:null,repairTokens:null}});
  }
  writeJson(packets,{job:[{mode:'repair',usage,missing_usage:['cached_input_tokens']}]});
  assert.deepEqual(read().costStages.review,{missingCalls:0,cachedInput:null,repairTokens:87});
  fs.writeFileSync(packets,'{');
  assert.deepEqual(read().costStages,{planning:full.costStages.planning,review:null});
  writeJson(file,{plan:[{usage:{input_tokens:20,output_tokens:3}}]});
  assert.equal(read().costStages.planning.cachedInput,null);
  v.usage.cached_input_tokens=81;
  writeJson(pr.validation,v);
  writeJson(packets,{job:[{mode:'repair',usage:{...usage,cached_input_tokens:81}}]});
  assert.equal(read().costStages.review.cachedInput,null);
});

test('session Cost can show checked packet stages without creating a second session total', () => {
  const {costDetail}=require('../src/web/pr-cost');
  const pr=mkPr('perf/session',149);
  const rev=path.dirname(pr.validation);
  const usage={input_tokens:12,cached_input_tokens:4,output_tokens:1};
  const v={usage:{calls:1,repair_calls:0,...usage}};
  writeJson(path.join(rev,'receipts.json'),{review:[{usage}]});
  const detail=costDetail(pr.dir,rev,v,null,null,null,{stagesOnly:true});
  assert.deepEqual(detail,{costStages:{planning:null,review:{missingCalls:0,cachedInput:4,repairTokens:0}}});
});
