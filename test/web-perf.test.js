'use strict';
// The dashboard on large runs/ and wt/ directories: read models are cached by
// cheap file signatures (no big JSON read, no git process), a slow docker or a
// slow disk scan never blocks the event loop, and a change shows at once.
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
process.env.ARW_SANDBOX_HOME = tmpDir('arw-perf-sandbox-');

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

// ---------- sandbox ----------
test('/api/sandbox asks docker without blocking the event loop, and remembers the answer', async (t) => {
  cache._clear();
  const sandbox = require('../src/lib/sandbox');
  sandbox._resetDaemon();
  const origFile = cp.execFile;
  const origSync = cp.execFileSync;
  let asked = 0;
  let syncDocker = 0;
  // a docker that answers after 700 ms (a real one can take 30 s when its daemon hangs)
  cp.execFile = (file, args, opts, cb) => {
    if (typeof opts === 'function') [opts, cb] = [{}, opts];
    if (!/docker/.test(String(file))) return origFile.call(cp, file, args, opts, cb);
    asked += 1;
    setTimeout(() => cb(null, '27.0.1', ''), 700);
    return { kill() {} };
  };
  cp.execFileSync = (file, ...rest) => {
    if (/docker/.test(String(file))) syncDocker += 1;
    return origSync.call(cp, file, ...rest);
  };
  try {
    const { call } = await serve(t);
    const order = [];
    const sandboxReq = call('GET', '/api/sandbox').then((r) => { order.push('sandbox'); return r; });
    await new Promise((r) => setTimeout(r, 100));
    const config = await call('GET', '/api/config');
    order.push('config');
    assert.equal(config.status, 200);
    const res = await sandboxReq;
    assert.deepEqual(order, ['config', 'sandbox'], 'the dashboard answered while docker was still being asked');
    assert.equal(res.json.docker, null);
    assert.equal(syncDocker, 0, 'no synchronous docker call');
    assert.equal(asked, 1);
    await call('GET', '/api/sandbox');
    assert.equal(asked, 1, 'a working daemon is remembered');

    // an unavailable one is remembered too, with the reason
    sandbox._resetDaemon();
    cp.execFile = (file, args, opts, cb) => {
      if (typeof opts === 'function') [opts, cb] = [{}, opts];
      asked += 1;
      setImmediate(() => cb(Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }), '', ''));
      return { kill() {} };
    };
    const down = await call('GET', '/api/sandbox');
    assert.match(down.json.docker, /docker is not available: .*not found/);
    const askedWhenDown = asked;
    await call('GET', '/api/sandbox');
    assert.equal(asked, askedWhenDown, 'a failure is remembered for a minute');
  } finally {
    cp.execFile = origFile;
    cp.execFileSync = origSync;
    sandbox._resetDaemon();
  }
});

test('daemonErrorAsync gives up after its timeout and shares one probe between callers', async () => {
  const sandbox = require('../src/lib/sandbox');
  sandbox._resetDaemon();
  const origFile = cp.execFile;
  let probes = 0;
  cp.execFile = (file, args, opts, cb) => {
    if (typeof opts === 'function') [opts, cb] = [{}, opts];
    probes += 1;
    // a hung docker: it never answers; the timeout option kills it
    const timer = setTimeout(() => cb(Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' }), '', ''), opts.timeout);
    return { kill() { clearTimeout(timer); } };
  };
  try {
    const started = Date.now();
    const [a, b] = await Promise.all([sandbox.daemonErrorAsync({ timeoutMs: 80 }), sandbox.daemonErrorAsync({ timeoutMs: 80 })]);
    assert.match(a, /docker is not available: .*timed out/);
    assert.equal(a, b);
    assert.equal(probes, 1, 'one probe for two callers');
    assert.ok(Date.now() - started < 2000);
    assert.equal(sandbox.daemonError(), a, 'the synchronous form shares the remembered failure');
  } finally {
    cp.execFile = origFile;
    sandbox._resetDaemon();
  }
});

test('/api/sandbox records and discovery are cached by the files and the HEAD they come from', async (t) => {
  cache._clear();
  const sandbox = require('../src/lib/sandbox');
  sandbox._resetDaemon();
  const origFile = cp.execFile;
  cp.execFile = (file, args, opts, cb) => {
    if (typeof opts === 'function') [opts, cb] = [{}, opts];
    if (!/docker/.test(String(file))) return origFile.call(cp, file, args, opts, cb);
    setImmediate(() => cb(null, '27.0.1', ''));
    return { kill() {} };
  };
  const bootstrap = require('../src/lib/bootstrap');
  const discovery = require('../src/lib/discovery');
  const origRecords = bootstrap.listRecords;
  const origDiscover = discovery.discoverRepo;
  let recordReads = 0;
  let discoveries = 0;
  bootstrap.listRecords = (...a) => {
    recordReads += 1;
    return origRecords(...a);
  };
  discovery.discoverRepo = (...a) => {
    discoveries += 1;
    return origDiscover(...a);
  };
  try {
    const { call } = await serve(t);
    const dir = path.join(tmpDir('arw-perf-lib-'), 'lib');
    sh(path.dirname(dir), ['init', '-q', '-b', 'main', 'lib']);
    write(dir, 'pom.xml', '<project>\n  <groupId>com.company</groupId>\n  <artifactId>lib</artifactId>\n  <version>1.0</version>\n</project>\n');
    sh(dir, ['add', '-A']);
    sh(dir, ['commit', '-q', '-m', 'init']);
    fs.writeFileSync(process.env.ARW_REPOS_FILE, JSON.stringify({ repos: { 'acme/lib': { checkout: dir } } }));
    const recDir = path.join(process.env.ARW_SANDBOX_HOME, 'records');
    writeJson(path.join(recDir, 'aaaaaaaaaaaaaaaaaaaaaaaa.json'), { fingerprint: 'a'.repeat(24), repo: 'acme/lib', revision: 'r1', status: 'TESTS_PASSED', at: '2026-11-01T00:00:00Z' });

    await call('GET', '/api/sandbox');
    await call('GET', '/api/sandbox/records');
    assert.equal(recordReads, 1, 'two endpoints, the records read once');
    await call('GET', '/api/sandbox');
    assert.equal(recordReads, 1);
    writeJson(path.join(recDir, 'bbbbbbbbbbbbbbbbbbbbbbbb.json'), { fingerprint: 'b'.repeat(24), repo: 'acme/lib', revision: 'r2', status: 'TESTS_FAILED', at: '2026-11-02T00:00:00Z' });
    assert.equal((await call('GET', '/api/sandbox/records')).json.length, 2, 'a new record shows at once');
    assert.equal(recordReads, 2);

    const g1 = await call('GET', '/api/sandbox/graph');
    assert.equal(g1.status, 200);
    assert.equal(discoveries, 1);
    await call('GET', '/api/sandbox/graph');
    await call('POST', '/api/sandbox/detect', { dir });
    assert.equal(discoveries, 1, 'graph and detect share the discovery while HEAD has not moved');

    write(dir, 'src/A.java', 'class A {}\n');
    sh(dir, ['add', '-A']);
    sh(dir, ['commit', '-q', '-m', 'move']);
    await call('GET', '/api/sandbox/graph');
    assert.equal(discoveries, 2, 'HEAD moved: discovered again');
  } finally {
    cp.execFile = origFile;
    bootstrap.listRecords = origRecords;
    discovery.discoverRepo = origDiscover;
    sandbox._resetDaemon();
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
