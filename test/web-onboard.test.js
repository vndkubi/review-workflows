'use strict';
// The onboarding wizard's backend: a session wraps one onboardProject run and
// turns its questions (io.ask / io.confirm) into state a page can poll and
// answer. No model call and no host command: scripted executors and a mock
// runner stand in; the engine's own tests are in test/onboard.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, sh, write, makeRepo, scriptedExecutor } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-wob-runs-');
const CFG = tmpDir('arw-wob-cfg-');
process.env.ARW_REPOS_FILE = path.join(CFG, 'repos.json');
process.env.ARW_PROJECTS_DIR = path.join(CFG, 'projects');
process.env.ARW_ENV_FILE = path.join(CFG, '.env');
process.env.ARW_EVAL_DIR = tmpDir('arw-wob-evals-');

const { createServer } = require('../src/web/server');
const { onboardProject } = require('../src/lib/onboard');

const TOKEN = 'o'.repeat(48);
const fakeQueue = { list: () => [], get: () => null, readLog: () => ({ text: '', next: 0 }), cancel: () => null, enqueue: (j) => ({ id: 'job1', ...j }) };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function serve(t, options = {}) {
  const probe = createServer({ port: 0, token: TOKEN, queue: fakeQueue });
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address();
  probe.close();
  const server = createServer({ port, token: TOKEN, queue: fakeQueue, ...options });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const call = async (method, url, body, { token = TOKEN } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { 'x-arw-token': token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  const until = async (id, test2, what = 'a state') => {
    for (let i = 0; i < 200; i += 1) {
      const s = (await call('GET', `/api/onboard/${id}`)).json;
      if (test2(s)) return s;
      await wait(25);
    }
    throw new Error(`session ${id} never reached ${what}: ${JSON.stringify((await call('GET', `/api/onboard/${id}`)).json).slice(0, 600)}`);
  };
  return { port, call, until };
}

function gitDir(name = 'proj') {
  const dir = path.join(tmpDir('arw-wob-repo-'), name);
  sh(path.dirname(dir), ['init', '-q', '-b', 'main', name]);
  write(dir, 'README.md', '# tiny\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

// ---------- validation ----------
test('start validates its input and needs the page token', async (t) => {
  const { call, port } = await serve(t, { onboardFn: async () => ({ status: 'DRY_RUN' }) });
  const dir = gitDir();
  const bad = async (body, re) => {
    const res = await call('POST', '/api/onboard/start', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.json.error, re);
  };
  await bad({}, /target/);
  await bad({ target: '   ' }, /target/);
  await bad({ target: `${dir}\nx` }, /target/);
  await bad({ target: 'relative/path' }, /absolute path|configured repository/);
  await bad({ target: path.join(dir, 'missing') }, /does not exist|not a git repository/);
  await bad({ target: os_tmp() }, /not a git repository/);
  await bad({ target: dir, name: 'not-a-name' }, /owner\/name/);
  await bad({ target: dir, dryRun: 'yes' }, /dryRun must be true or false/);
  await bad({ target: dir, force: 1 }, /force must be true or false/);
  const noToken = await call('POST', '/api/onboard/start', { target: dir }, { token: '' });
  assert.equal(noToken.status, 403);
  const wrongOrigin = await fetch(`http://127.0.0.1:${port}/api/onboard/start`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-arw-token': TOKEN, Origin: 'http://evil.example' }, body: JSON.stringify({ target: dir }) });
  assert.equal(wrongOrigin.status, 403);
  assert.equal((await call('GET', '/api/onboard/nope')).status, 404);
  assert.equal((await call('POST', '/api/onboard/nope/answer', { value: 'x' })).status, 404);
  assert.equal((await call('POST', '/api/onboard/nope/cancel', {})).status, 404);
});

function os_tmp() {
  return require('node:os').tmpdir();
}

test('a configured repository name is accepted as the target', async (t) => {
  const dir = gitDir('configured');
  fs.writeFileSync(process.env.ARW_REPOS_FILE, JSON.stringify({ repos: { 'acme/configured': { checkout: dir } } }));
  let seen = null;
  const { call, until } = await serve(t, { onboardFn: async (opts) => { seen = opts; return { status: 'DRY_RUN', name: 'acme/configured', checkout: dir }; } });
  const res = await call('POST', '/api/onboard/start', { target: 'acme/configured', dryRun: true });
  assert.equal(res.status, 200);
  await until(res.json.id, (s) => s.status === 'done');
  assert.equal(seen.target, 'acme/configured');
  assert.equal(seen.dryRun, true);
  assert.equal(seen.yesRun, false);
  assert.equal(seen.skipVerify, false);
});

// ---------- the question / answer cycle ----------
test('questions become pending state, answers resolve them, a blank answer is an answer', async (t) => {
  const dir = gitDir();
  const answers = [];
  const onboardFn = async ({ io, log }) => {
    io.print('Recon of x\n  build systems: none');
    log('start verify-1 attempt=1 mode=full');
    answers.push(await io.ask('Local path of the downstream repository?', 'D:/default', { id: 'downstream-path' }));
    answers.push(await io.confirm('Must acme/common be built first?', true, { id: 'upstream-build:a:b' }));
    answers.push(await io.ask('Name?', 'dflt', { id: 'upstream-name:a:b' }));
    return { status: 'WRITTEN', name: 'acme/proj', checkout: dir, runDir: tmpDir('arw-wob-run-'), verification: { status: 'SKIPPED' }, upstream: [], patch: { checkout: dir } };
  };
  const { call, until } = await serve(t, { onboardFn });
  const started = await call('POST', '/api/onboard/start', { target: dir, name: 'acme/proj' });
  assert.equal(started.status, 200);
  const id = started.json.id;
  assert.match(id, /^[0-9a-f]{16,}$/);

  let s = await until(id, (x) => x.status === 'waiting_input', 'the first question');
  assert.deepEqual({ ...s.pending }, { seq: 1, kind: 'ask', id: 'downstream-path', text: 'Local path of the downstream repository?', default_value: 'D:/default' });
  assert.equal(s.stage, 'verify', 'a verify log line moved the stage');
  assert.ok(s.logs.some((l) => l.text === 'Recon of x') && s.logs.some((l) => l.text === '  build systems: none'), 'print was split into lines');
  assert.ok(s.logs.every((l) => typeof l.at === 'string'));

  // a stale or wrong seq is refused, nothing is consumed
  assert.equal((await call('POST', `/api/onboard/${id}/answer`, { seq: 7, value: 'x' })).status, 409);
  assert.equal((await call('GET', `/api/onboard/${id}`)).json.pending.seq, 1);
  // a blank answer is passed as blank, not replaced by the default
  const next = await call('POST', `/api/onboard/${id}/answer`, { seq: 1, value: '' });
  assert.equal(next.status, 200);
  s = await until(id, (x) => x.pending && x.pending.seq === 2, 'the second question');
  assert.deepEqual(s.pending, { seq: 2, kind: 'confirm', id: 'upstream-build:a:b', text: 'Must acme/common be built first?', default_value: true });
  // a second submit of the same answer is a race: refused
  assert.equal((await call('POST', `/api/onboard/${id}/answer`, { seq: 1, value: '' })).status, 409);
  await call('POST', `/api/onboard/${id}/answer`, { seq: 2, value: false });
  s = await until(id, (x) => x.pending && x.pending.seq === 3, 'the third question');
  assert.equal(s.pending.default_value, 'dflt');
  await call('POST', `/api/onboard/${id}/answer`, { value: '', useDefault: true });
  s = await until(id, (x) => x.status === 'done', 'done');
  assert.deepEqual(answers, ['', false, 'dflt']);
  assert.equal(s.pending, null);
  assert.equal(s.stage, 'done');
  assert.equal(s.result.status, 'WRITTEN');
  assert.equal(s.result.name, 'acme/proj');
  assert.equal(s.result.verification.status, 'SKIPPED');
  // answering a finished session
  assert.equal((await call('POST', `/api/onboard/${id}/answer`, { value: 'x' })).status, 409);
});

test('the stage follows the questions and the log of the engine', async (t) => {
  const dir = gitDir();
  const go = {};
  const onboardFn = async ({ io, log }) => {
    await io.ask('q', '', { id: 'upstream-path:a:b' });
    await io.ask('run it?', 'y', { id: 'run-confirm' });
    log('start synthesis attempt=1 mode=full');
    await io.confirm('go on', true, { id: 'tmp' });
    io.print('=== Onboarding preview: acme/proj ===\n\nconfig/repos.json entry for acme/proj:\n{}\n\n--- profile.md (3 lines, 20 bytes) ---\n# acme/proj\n\n--- checklist.md ---\n# Project checklist: acme/proj');
    go.approved = await io.confirm('Approve & write? [y/N]', false, { id: 'approve-write' });
    return { status: go.approved ? 'WRITTEN' : 'DECLINED', name: 'acme/proj', checkout: dir, runDir: tmpDir('arw-wob-run-') };
  };
  const { call, until } = await serve(t, { onboardFn });
  const id = (await call('POST', '/api/onboard/start', { target: dir })).json.id;
  const stages = [];
  const step = async (pendingId, value) => {
    const s = await until(id, (x) => x.pending && x.pending.id === pendingId, pendingId);
    stages.push(s.stage);
    await call('POST', `/api/onboard/${id}/answer`, { value });
    return s;
  };
  await step('upstream-path:a:b', '');
  await step('run-confirm', 'y');
  await step('tmp', true);
  const gate = await until(id, (x) => x.pending && x.pending.id === 'approve-write', 'the gate');
  stages.push(gate.stage);
  assert.deepEqual(stages, ['questions', 'verify', 'synthesis', 'gate']);
  assert.match(gate.preview, /^=== Onboarding preview: acme\/proj ===/);
  assert.match(gate.preview, /--- profile\.md/);
  await call('POST', `/api/onboard/${id}/answer`, { value: false });
  const done = await until(id, (x) => x.status === 'declined', 'declined');
  assert.equal(go.approved, false);
  assert.equal(done.result.status, 'DECLINED');
  assert.equal(done.stage, 'done');
});

// ---------- one session per target, cancel, errors, limits ----------
test('one active onboarding per target: a second start is a 409 until the first ends', async (t) => {
  const dir = gitDir();
  const other = gitDir('other');
  let release;
  const hold = new Promise((r) => { release = r; });
  const { call, until } = await serve(t, { onboardFn: async () => { await hold; return { status: 'DRY_RUN' }; } });
  const first = await call('POST', '/api/onboard/start', { target: dir });
  assert.equal(first.status, 200);
  const again = await call('POST', '/api/onboard/start', { target: dir });
  assert.equal(again.status, 409);
  assert.match(again.json.error, /already running/);
  assert.equal((await call('POST', '/api/onboard/start', { target: other })).status, 200, 'another repository may be onboarded at the same time');
  release();
  await until(first.json.id, (s) => s.status === 'done');
  assert.equal((await call('POST', '/api/onboard/start', { target: dir })).status, 200, 'finished: allowed again');
});

test('cancel rejects the pending question with ONBOARD_ABORTED and marks the session aborted', async (t) => {
  const dir = gitDir();
  let caught = null;
  const onboardFn = async ({ io }) => {
    try {
      await io.ask('q', '', { id: 'downstream-path' });
    } catch (err) {
      caught = err;
      throw err;
    }
    return { status: 'WRITTEN' };
  };
  const { call, until } = await serve(t, { onboardFn });
  const id = (await call('POST', '/api/onboard/start', { target: dir })).json.id;
  await until(id, (s) => s.status === 'waiting_input');
  const res = await call('POST', `/api/onboard/${id}/cancel`, {});
  assert.equal(res.status, 200);
  const s = await until(id, (x) => x.status === 'aborted');
  assert.equal(caught.code, 'ONBOARD_ABORTED');
  assert.match(caught.message, /cancelled from dashboard/);
  assert.equal(s.pending, null);
  assert.equal((await call('POST', `/api/onboard/${id}/answer`, { value: 'x' })).status, 409);
  assert.equal((await call('POST', `/api/onboard/${id}/cancel`, {})).status, 200, 'cancelling a finished session is harmless');
});

test('a person quitting inside the engine is aborted, a crash is an error, and neither can crash the server', async (t) => {
  const dir = gitDir();
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  let mode = 'quit';
  const onboardFn = async () => {
    if (mode === 'quit') throw Object.assign(new Error('stopped by the user'), { code: 'ONBOARD_ABORTED' });
    throw new Error('the synthesis was not accepted: boom');
  };
  const { call, until } = await serve(t, { onboardFn });
  const a = (await call('POST', '/api/onboard/start', { target: dir })).json.id;
  const sa = await until(a, (s) => s.status === 'aborted');
  assert.match(sa.error || '', /stopped by the user/);
  mode = 'crash';
  const b = (await call('POST', '/api/onboard/start', { target: dir })).json.id;
  const sb = await until(b, (s) => s.status === 'error');
  assert.match(sb.error, /the synthesis was not accepted: boom/);
  assert.equal(sb.stage, 'done');
  await wait(50);
  assert.deepEqual(unhandled, []);
  assert.equal((await call('GET', '/api/config')).status, 200, 'the server is still up');
});

test('logs are bounded, finished sessions are kept up to a limit, and the list shows summaries only', async (t) => {
  const dir = gitDir();
  const onboardFn = async ({ io, name }) => {
    for (let i = 0; i < 40; i += 1) io.print(Array.from({ length: 20 }, (_, j) => `line ${i}.${j}`).join('\n'));
    return { status: 'DRY_RUN', name };
  };
  const { call, until } = await serve(t, { onboardFn });
  const ids = [];
  for (let i = 0; i < 24; i += 1) {
    const res = await call('POST', '/api/onboard/start', { target: dir, name: `acme/p${i}` });
    assert.equal(res.status, 200);
    ids.push(res.json.id);
    await until(res.json.id, (s) => s.status === 'done');
  }
  const one = (await call('GET', `/api/onboard/${ids[23]}`)).json;
  assert.equal(one.logs.length, 500, '800 printed lines, the last 500 kept');
  assert.equal(one.logs[499].text, 'line 39.19');
  const list = (await call('GET', '/api/onboard/sessions')).json;
  assert.equal(list.length, 20, 'only the last 20 finished sessions are kept');
  assert.equal(list[0].id, ids[23], 'newest first');
  assert.deepEqual(Object.keys(list[0]).sort(), ['created_at', 'id', 'name', 'options', 'stage', 'status', 'target', 'updated_at']);
  assert.equal((await call('GET', `/api/onboard/${ids[0]}`)).status, 404, 'the oldest was dropped');
});

// ---------- the real engine, offline ----------
const SYNTHESIS = { profile: { summary: 'A tiny repository.', modules: [], flows: [], invariants: [], hot_spots: [] }, viewpoints: [] };
const stepJson = (o) => JSON.stringify({ diagnosis: '', scope_note: '', ...o });

test('end to end with the real engine: questions, host command confirmation, gate, written files', async (t) => {
  fs.rmSync(process.env.ARW_REPOS_FILE, { force: true });
  fs.rmSync(process.env.ARW_PROJECTS_DIR, { recursive: true, force: true });
  const dir = gitDir('tiny');
  const executor = scriptedExecutor((prompt) => (/ONBOARD JOB: synthesis/.test(prompt) ? JSON.stringify(SYNTHESIS) : stepJson({ status: 'run', command: 'echo build-ok' })));
  const ran = [];
  const runner = async ({ command, logFile }) => {
    ran.push(command);
    fs.writeFileSync(logFile, `$ ${command}\nok\n`);
    return { exit_code: 0, elapsed_ms: 1 };
  };
  const onboardFn = (opts) => onboardProject({ ...opts, runner });
  const { call, until } = await serve(t, { executor, onboardFn });
  const id = (await call('POST', '/api/onboard/start', { target: dir, name: 'acme/tiny' })).json.id;

  let s = await until(id, (x) => x.pending, 'the downstream question');
  assert.equal(s.pending.id, 'downstream-path');
  assert.equal(s.stage, 'questions');
  assert.ok(s.logs.some((l) => /^Recon of acme\/tiny/.test(l.text)), 'the recon summary is in the log');
  await call('POST', `/api/onboard/${id}/answer`, { seq: s.pending.seq, value: '' });

  s = await until(id, (x) => x.pending && x.pending.id === 'run-confirm', 'the host command question');
  assert.equal(s.stage, 'verify');
  assert.match(s.pending.text, /echo build-ok/);
  assert.match(s.pending.text, /\[Y\] run \/ \[e\] edit \/ \[s\] skip \/ \[q\] quit/);
  assert.deepEqual(ran, [], 'nothing ran before the person agreed');
  await call('POST', `/api/onboard/${id}/answer`, { seq: s.pending.seq, value: 'y' });

  s = await until(id, (x) => x.pending && x.pending.id === 'approve-write', 'the gate');
  assert.equal(s.stage, 'gate');
  assert.deepEqual(ran, ['echo build-ok']);
  assert.match(s.preview, /Verification: VERIFIED \(echo build-ok\)/);
  assert.match(s.preview, /--- profile\.md/);
  assert.equal(fs.existsSync(process.env.ARW_PROJECTS_DIR), false, 'nothing is written before the approval');
  await call('POST', `/api/onboard/${id}/answer`, { seq: s.pending.seq, value: true });

  s = await until(id, (x) => x.status === 'done', 'done');
  assert.equal(s.result.status, 'WRITTEN');
  assert.equal(s.result.verification.status, 'VERIFIED');
  assert.match(s.result.profile_md, /^# acme\/tiny/);
  assert.match(s.result.checklist_md, /^# Project checklist: acme\/tiny/);
  assert.ok(fs.existsSync(path.join(process.env.ARW_PROJECTS_DIR, 'acme', 'tiny', 'profile.md')));
  assert.equal(JSON.parse(fs.readFileSync(process.env.ARW_REPOS_FILE, 'utf8')).repos['acme/tiny'].onboard.verification, 'VERIFIED');
});

test('declining the gate and a dry run write nothing; quitting at the host command aborts', async (t) => {
  fs.rmSync(process.env.ARW_REPOS_FILE, { force: true });
  fs.rmSync(process.env.ARW_PROJECTS_DIR, { recursive: true, force: true });
  const executor = scriptedExecutor((prompt) => (/ONBOARD JOB: synthesis/.test(prompt) ? JSON.stringify(SYNTHESIS) : stepJson({ status: 'run', command: 'echo hi' })));
  const runner = async ({ logFile }) => {
    fs.writeFileSync(logFile, 'ok\n');
    return { exit_code: 0 };
  };
  const { call, until } = await serve(t, { executor, onboardFn: (opts) => onboardProject({ ...opts, runner }) });
  const dir = gitDir('tiny2');

  const declined = (await call('POST', '/api/onboard/start', { target: dir, name: 'acme/tiny2', skipVerify: true })).json.id;
  let s = await until(declined, (x) => x.pending && x.pending.id === 'downstream-path');
  await call('POST', `/api/onboard/${declined}/answer`, { value: '' });
  s = await until(declined, (x) => x.pending && x.pending.id === 'approve-write');
  await call('POST', `/api/onboard/${declined}/answer`, { value: false });
  s = await until(declined, (x) => x.status === 'declined');
  assert.equal(s.result.status, 'DECLINED');
  assert.equal(fs.existsSync(process.env.ARW_REPOS_FILE), false);
  assert.ok(s.result.profile_md, 'the draft stays readable after a decline');

  const dry = (await call('POST', '/api/onboard/start', { target: dir, name: 'acme/tiny2', skipVerify: true, dryRun: true })).json.id;
  s = await until(dry, (x) => x.pending && x.pending.id === 'downstream-path');
  await call('POST', `/api/onboard/${dry}/answer`, { value: '' });
  s = await until(dry, (x) => x.status === 'done');
  assert.equal(s.result.status, 'DRY_RUN');
  assert.equal(fs.existsSync(process.env.ARW_PROJECTS_DIR), false);

  const quit = (await call('POST', '/api/onboard/start', { target: dir, name: 'acme/tiny2' })).json.id;
  s = await until(quit, (x) => x.pending && x.pending.id === 'downstream-path');
  await call('POST', `/api/onboard/${quit}/answer`, { value: '' });
  s = await until(quit, (x) => x.pending && x.pending.id === 'run-confirm');
  await call('POST', `/api/onboard/${quit}/answer`, { value: 'q' });
  s = await until(quit, (x) => x.status === 'aborted');
  assert.equal(fs.existsSync(process.env.ARW_REPOS_FILE), false);
});
