'use strict';
// Parent process owns the lease, deadline and final receipt. The child can
// only produce evidence under its own attempt. It cannot promote a result.
const path = require('node:path');
const fs = require('node:fs');
const { fork, execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { readJson, readJsonIfExists, writeJsonAtomic, sha256Value, ensureDir, nowIso } = require('./util');
const { prDir, worktreeRoot } = require('./runs');
const { acquire, rootOf } = require('./review-owner');

const idPattern = /^[a-f0-9]{32}$/;
function positive(v, max, label) {
  if (!/^\d+$/.test(String(v)) || !Number.isSafeInteger(Number(v)) || v < 1 || v > max) throw Error('Invalid ' + label);
  return Number(v);
}

function request(opts) {
  if (!/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(opts.repo) || !idPattern.test(opts.requestId)) throw Error('Invalid reviewer request');
  if (opts.ticket && !/^[A-Z][A-Z0-9]+-\d+$/.test(opts.ticket)) throw Error('Invalid SPEC key');
  if (opts.maxTokens != null) throw Error('Hard token limits are not supported by this executor');
  return { id: opts.requestId, repo: opts.repo, pr: positive(opts.pr, Number.MAX_SAFE_INTEGER, 'PR'),
    ...(opts.inputBudget != null ? {inputBudget: positive(opts.inputBudget, 100000000, 'input budget')} : {}),
    ticket: opts.ticket || null, workers: positive(opts.workers ?? 2, 8, 'workers'),
    maxCalls: positive(opts.maxCalls ?? 32, 10000, 'call limit'), minutes: positive(opts.minutes ?? 30, 1440, 'deadline') };
}

function attemptDir(root, id) {
  if (!idPattern.test(id)) throw Error('Invalid reviewer attempt');
  return path.join(root, 'reviewer', 'attempts', id);
}

function inputFloor(calls) {
  const first = calls.filter(c => c.firstPass && c.usage?.input_tokens > 0);
  return first.length ? Math.ceil(first.reduce((n,c) => n + c.usage.input_tokens, 0) / first.length) : 0;
}

function reservation(row, floor) {
  return Math.max(row.estimate ?? 0, row.firstPass ? floor : 0, row.sampledInput ?? 0);
}

function limits(session, dir, now = Date.now) {
  const ledger = { calls: [], stop: null };
  const save = () => {
    try { writeJsonAtomic(path.join(dir, 'ledger.json'), ledger, {retryRename:true}); }
    catch (err) {
      ledger.stop = 'LEDGER_WRITE_FAILED';
      err.ledgerWriteFailed = true;
      throw err;
    }
  };
  // Leave time for validation and writing a partial report before the
  // supervisor's hard cutoff. Short test sessions retain the same cutoff.
  const dispatchUntil = session.workUntil - (session.minutes >= 3 ? 45000 : 0);
  const end = performance.now() + dispatchUntil - now();
  const readers = new Map();
  function refresh(row) {
    const read = readers.get(row);
    if (!read) return false;
    let value;
    try { value = read(); } catch { return false; }
    if (!Number.isSafeInteger(value) || value <= (row.sampledInput || 0)) return false;
    row.sampledInput = value;
    row.sampledAt = nowIso();
    return true;
  }
  // A per-job limit is never a global stop. Count attempts in the same
  // event loop as dispatch, including transport retries, plan and preflight.
  function check(label, estimate = 0) {
    if (ledger.stop) return ledger.stop; // persist the first stop only
    if (now() >= dispatchUntil || performance.now() >= end) ledger.stop = 'DEADLINE';
    if (ledger.calls.length >= session.maxCalls) ledger.stop ||= 'BUDGET_EXHAUSTED';
    if (session.inputBudget) {
      // Fresh review jobs can span many tool calls. Use the observed mean
      // of completed first passes as a floor for open and new first passes.
      const floor = inputFloor(ledger.calls);
      if (firstPass(label)) estimate = Math.max(floor, estimate);
      let spent = 0;
      for (const row of ledger.calls) {
        if (row.status === 'reserved') refresh(row);
        const n = row.status === 'reserved' ? reservation(row, floor) :
          row.missingInput ? null : row.usage?.input_tokens;
        if (!Number.isSafeInteger(n) || n < 0) ledger.stop ||= 'USAGE_UNKNOWN';
        else spent += n;
      }
      if (spent + estimate > session.inputBudget || spent >= session.inputBudget) ledger.stop ||= 'INPUT_BUDGET';
    }
    if (ledger.stop) { save(); return ledger.stop; }
    if (ledger.calls.filter(c => c.label === label).length >= 2) {
      ledger.exhausted ||= [];
      if (!ledger.exhausted.includes(label)) { ledger.exhausted.push(label); save(); }
      return 'NO_PROGRESS';
    }
    return null;
  }
  function firstPass(label) {
    return /-(technical|business)$/.test(label) && !ledger.calls.some(c => c.label === label);
  }
  function reserve(label, options) {
    const estimate = options.inputEstimate ?? Math.ceil((options.prompt || '').length / 3);
    const reason = check(label, estimate);
    if (reason) throw Object.assign(Error(reason), {reviewAdmissionStop:reason});
    const owner = readJson(path.join(rootOf(dir), 'owner.lock'));
    if (owner.nonce !== session.nonce || fs.existsSync(path.join(dir, 'cancel'))) throw Error('Attempt fenced');
    const row = { label, at: nowIso(), model: options.model, estimate, firstPass:firstPass(label), usage: null, status: 'reserved' };
    ledger.calls.push(row);
    try { save(); } catch (err) { ledger.calls.pop(); throw err; }
    return row;
  }
  async function invoke(label, call, options) {
    const row = reserve(label, options);
    let poll;
    const watchInput = read => {
      if (row.status !== 'reserved' || readers.has(row) || typeof read !== 'function') return;
      readers.set(row,read);
      poll = setInterval(() => {
        if (!refresh(row) || ledger.stop === 'LEDGER_WRITE_FAILED') return;
        try { save(); } catch { /* save has stopped dispatch; do not throw on a timer */ }
      },10000);
      poll.unref();
    };
    try {
      const res = await call({ ...options,
        ...(session.inputBudget && !options.resumeThreadId ? {watchInput} : {}),
        timeoutMs: Math.max(1, Math.min(dispatchUntil - now(), end - performance.now(), options.timeoutMs || 1800000)) });
      row.status = res.ok ? 'returned' : res.error_class || 'failed';
      row.usage = res.usage || null;
      if (res.turns === 0 || res.missing_usage?.includes('input_tokens')) row.missingInput = true;
      if (res.missing_usage?.length) row.missing_usage = res.missing_usage;
      return res;
    } finally {
      if (poll) clearInterval(poll);
      if (!row.usage || row.missingInput) refresh(row);
      readers.delete(row);
      if (row.status === 'reserved') row.status = 'failed';
      row.finished = nowIso();
      save();
    }
  }
  function wrap(call) {
    const execute = opts => {
      const label = opts.reviewLabel || path.basename(opts.attemptDir).replace(/-\d+(?:-g\d+)?(?:-r\d+)?(?:-c\d+)?$/, '');
      return invoke(label, call, opts);
    };
    execute.reviewAdmission = check;
    execute.reviewInputBudget = session.inputBudget;
    return execute;
  }
  return { ledger, invoke, check, wrap };
}

async function worker(dir, models) {
  const session = readJson(path.join(dir, 'session.json'));
  const { repo, pr, id, workers } = session;
  const { git, setDeadline } = require('./git');
  setDeadline(session.workUntil);
  const github = require('./github');
  const snap = require('./reviewer-snapshot');
  const { reviewPr } = require('./pr-review');
  const { backend } = require('./executor');
  const engine = backend();
  const custom = process.env.ARW_EXECUTOR_MODULE ? require(path.resolve(process.env.ARW_EXECUTOR_MODULE)) : null;
  const executor = custom || (opts => engine.run({ ...opts, effort: opts.effort || engine.executorConfig().effort }));
  const budget = limits(session, dir);
  const tickets = snap.authority(session);
  const info = github.reviewerPrView(repo, pr, 60000);
  const { checkout } = github.sourceCheckoutFor(repo);
  const common = git(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  const lock = path.join(require('./runs').RUNS, '.review-clones', sha256Value(fs.realpathSync(common)));
  const wt = require('./review-owner').withOwner(lock, 'checkout', () =>
    github.preparePrWorktree({ repo, pr, info, worktree: path.join(worktreeRoot(), 'r-' + id), attempt: id }));
  const files = snap.manifest(wt.checkout, wt.base, wt.head);
  const snapshot = { remote: wt.remote, base: wt.base, files, scope: tickets.scope, checked_at: nowIso() };
  writeJsonAtomic(path.join(dir, 'snapshot.json'), snapshot);
  if (!files.length) return { status: 'no_changes', reason: 'NO_CHANGES' };
  if (files.every(f => f.unsupported)) return { status: 'partial', reason: 'No supported paths. See snapshot.json' };
  const res = await reviewPr({
    session: { dir, id, snapshot, tickets: tickets.tickets }, repo, pr, ticket: session.ticket,
    prepared: { ...wt, info }, prIntent: false, refresh: true, workers, models,
    executor: budget.wrap(executor), log: msg => console.log(msg),
    preflight: custom ? undefined : () => budget.invoke('preflight', engine.preflight, {
      cwd: require('./util').ROOT, attemptDir: path.join(dir, 'preflight'), model: engine.executorConfig().model }),
  });
  if (!res.validation) throw Error('No validated result');
  return { status: 'validated' };
}

function stopTree(pid) {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
    else process.kill(-pid, 'SIGKILL');
    return true;
  } catch { return false; }
}

function supervise(session, dir, models) {
  return new Promise(resolve => {
    const child = fork(__filename, [dir], { stdio: ['ignore','inherit','inherit','ipc'], windowsHide: true,
      detached: process.platform !== 'win32' });
    const cancel = path.join(dir, 'cancel');
    let message, killed, settled = false;
    const started = performance.now();
    const remaining = session.workUntil - Date.now();
    function stop(reason) {
      if (settled || killed) return;
      killed = reason;
      if (!stopTree(child.pid)) return finish({ status: 'interrupted', reason: 'CHILD_UNCONFIRMED', quarantine: true });
      setTimeout(() => finish({ status: 'interrupted', reason: 'CHILD_UNCONFIRMED', quarantine: true }), 5000).unref();
    }
    const abort = () => stop('USER_CANCELLED');
    process.on('SIGTERM', abort);
    process.on('SIGINT', abort);
    const timer = setInterval(() => {
      if (fs.existsSync(cancel)) abort();
      else if (Date.now() >= session.workUntil || performance.now() - started >= remaining) stop('DEADLINE');
    }, 150);
    function finish(value) {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      process.off('SIGTERM', abort);
      process.off('SIGINT', abort);
      if (value.quarantine) { if (child.connected) child.disconnect(); child.unref(); }
      resolve(value);
    }
    child.once('error', () => finish({ status: 'interrupted', reason: 'WORKER_ERROR', quarantine: true }));
    child.once('message', result => { message = result; });
    child.once('exit', code => {
      if (killed) return finish({ status: killed === 'USER_CANCELLED' ? 'cancelled' : 'failed', reason: killed });
      if (code !== 0 || !message) return finish({ status: 'interrupted', reason: 'WORKER_LOST', quarantine: true });
      finish(message);
    });
    child.send(models);
  });
}

async function start(opts, models, launch = supervise) {
  const spec = request(opts);
  const root = prDir(spec.repo, spec.pr);
  const lease = acquire(root, 'reviewer');
  let quarantine = false;
  try {
    const proof = require('./reviewer-proof');
    const dir = attemptDir(root, spec.id);
    const file = path.join(dir, 'session.json');
    const previous = readJsonIfExists(file);
    if (previous) {
      if (previous.payload !== sha256Value(spec)) throw Error('Reviewer request ID already used with different input');
      return { dir, ...proof.view(dir), replayed: true };
    }
    ensureDir(path.dirname(dir));
    fs.mkdirSync(dir);
    const deadline = Date.now() + spec.minutes * 60000;
    const session = { version: 1, ...spec, payload: sha256Value(spec), started: nowIso(), deadline, workUntil: deadline - 30000, nonce: lease.owner.nonce };
    writeJsonAtomic(file, session);
    writeJsonAtomic(path.join(dir, 'ledger.json'), { calls: [], stop: null });
    writeJsonAtomic(path.join(dir, 'run.json'), { kind: 'pr-review', created_at: session.started, phases: {},
      identity: { repo: spec.repo, pr: spec.pr, reviewer: spec.id, title: 'Reviewer session', ticket: spec.ticket } });
    writeJsonAtomic(proof.currentFile(dir), { id: spec.id, session: sha256Value(session) });
    console.log('Reviewer session: ' + dir);
    quarantine = true;
    const outcome = await launch(session, dir, models);
    quarantine = Boolean(outcome.quarantine);
    lease.check();
    if (fs.existsSync(path.join(dir, 'cancel')) && !quarantine) return { dir, ...proof.seal(dir, session, 'cancelled', 'USER_CANCELLED') };
    if (Date.now() >= deadline) return { dir, ...proof.seal(dir, session, 'failed', 'DEADLINE') };
    return { dir, ...proof.seal(dir, session, outcome.status, outcome.reason) };
  } finally { if (!quarantine) lease.release(); }
}

if (require.main === module && process.send) {
  process.once('message', async models => {
    const dir = process.argv[2];
    let result;
    try { result = await worker(dir, models); }
    catch (err) {
      console.error(err.message);
      const stop = readJsonIfExists(path.join(dir, 'ledger.json'))?.stop;
      const admitted = fs.existsSync(path.join(dir, 'snapshot.json'));
      const reason = err.ledgerWriteFailed ? 'LEDGER_WRITE_FAILED' :
        err.code && ['EPERM','EBUSY','EACCES','ENOSPC','EIO'].includes(err.code) ? 'REVIEW_IO_FAILED' :
        stop || (err.message === 'NO_PROGRESS' ? 'NO_PROGRESS' : !admitted ? 'INPUT_BLOCKED'
        : /no reviewable files/.test(err.message) ? 'INSUFFICIENT_CONTEXT'
        : /preflight/.test(err.message) ? 'PROVIDER_UNAVAILABLE' : 'REVIEW_FAILED');
      result = { status: !admitted ? 'blocked' : ['INSUFFICIENT_CONTEXT','BUDGET_EXHAUSTED','INPUT_BUDGET','USAGE_UNKNOWN','DEADLINE'].includes(reason) ? 'partial' : 'failed', reason };
    }
    process.send(result, () => process.disconnect());
  });
}

module.exports = { request, start, limits, inputFloor, reservation, attemptDir, idPattern, newId: () => randomUUID().replaceAll('-', '') };
