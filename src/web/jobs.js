'use strict';
// Sequential job queue: each job runs a fixed ARW entry point as a child process with
// output to a log file, so the dashboard never does model work itself and
// every job is reproducible from the command line it shows.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ROOT, writeJsonAtomic, readJsonIfExists, ensureDir, nowIso } = require('../lib/util');
const { RUNS } = require('../lib/runs');

const DIR = path.join(RUNS, '.jobs');
const STATE = path.join(DIR, 'queue.json');
const CLI = path.join(ROOT, 'src', 'cli', 'arw.js');
const DISCOVERY = path.join(ROOT, 'src', 'web', 'discovery.js');
const KEEP_FINISHED = 50;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

class JobQueue {
  constructor() {
    ensureDir(DIR);
    const saved = readJsonIfExists(STATE, { jobs: [] });
    this.jobs = saved.jobs;
    // A restart loses the child handle: adopt jobs whose process still runs,
    // mark the others interrupted rather than pretending they finished.
    for (const job of this.jobs) {
      if (job.status === 'running') {
        if (job.pid && alive(job.pid)) this.watchAdopted(job);
        else Object.assign(job, { status: 'interrupted', finished_at: nowIso() });
      }
    }
    this.save();
    this.pump();
  }

  save() {
    const finished = this.jobs.filter((j) => !['queued', 'running'].includes(j.status));
    const keep = new Set(finished.slice(-KEEP_FINISHED).map((j) => j.id));
    this.jobs = this.jobs.filter((j) => ['queued', 'running'].includes(j.status) || keep.has(j.id));
    writeJsonAtomic(STATE, { jobs: this.jobs });
  }

  list() {
    return [...this.jobs].reverse();
  }

  get(id) {
    return this.jobs.find((j) => j.id === id) || null;
  }

  // kind: short label; args: CLI arguments after `arw`; target: run link.
  enqueue({ kind, args, target, title }) {
    const dup = this.jobs.find((j) => (j.kind === 'discovery') === (kind === 'discovery') && ['queued', 'running'].includes(j.status) && JSON.stringify(j.args) === JSON.stringify(args));
    if (dup) return dup;
    const job = {
      id: `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      kind,
      title,
      args,
      target,
      command: `node ${kind === 'discovery' ? 'src/web/discovery.js' : 'src/cli/arw.js'} ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`,
      status: 'queued',
      queued_at: nowIso(),
    };
    job.log = path.join(DIR, `${job.id}.log`);
    this.jobs.push(job);
    this.save();
    this.pump();
    return job;
  }

  cancel(id) {
    const job = this.get(id);
    if (!job) return null;
    if (job.status === 'queued') {
      Object.assign(job, { status: 'cancelled', finished_at: nowIso() });
      this.save();
    } else if (job.status === 'running' && job.pid) {
      job.cancel_requested = true;
      this.save();
      if (job.args?.includes('--reviewer')) {
        const { dir } = require('./data').prDirFromId(job.target.id);
        if (fs.existsSync(dir)) fs.writeFileSync(path.join(dir, 'cancel'), nowIso());
        else killTree(job.pid);
      } else killTree(job.pid);
    }
    return job;
  }

  pump() {
    if (this.jobs.some((j) => j.status === 'running')) return;
    const next = this.jobs.find((j) => j.status === 'queued');
    if (!next) return;
    const out = fs.openSync(next.log, 'a');
    fs.writeSync(out, `$ ${next.command}\n`);
    // ARW_DEBUG: an error leaves its stack trace in the job log, for debugging.
    const env = { ...process.env, ARW_DEBUG: process.env.ARW_DEBUG || '1' };
    const discovery = next.kind === 'discovery';
    if (discovery) env.ARW_DISCOVERY_JOB = next.id;
    const child = spawn(process.execPath, [discovery ? DISCOVERY : CLI, ...next.args], { cwd: ROOT, stdio: ['ignore', out, out], windowsHide: true, env, detached: process.platform !== 'win32' });
    fs.closeSync(out);
    Object.assign(next, { status: 'running', pid: child.pid, started_at: nowIso() });
    this.save();
    child.on('exit', (code) => this.finish(next, code));
    child.on('error', (err) => {
      fs.appendFileSync(next.log, `\nspawn error: ${err.message}\n`);
      this.finish(next, null);
    });
  }

  finish(job, code, { lostTracking = false } = {}) {
    if (job.status !== 'running') return;
    // Exit 3: the review stopped at AWAITING_INTENT; a person confirms the
    // intent at its SPEC gate. That is a wait, not a failure.
    let partial = false;
    if (job.kind === 'discovery' && code === 0 && !job.cancel_requested && !lostTracking) {
      try { job.flowDigest = require('./discovery').readReport(job,true).digest; }
      catch { code = 1; }
    }
    if (job.kind === 'repository' && code === 1) {
      try {
        const report = require('../lib/repository-store').readReport(job.target.id);
        job.hasReport = true;
        partial = ['INCONCLUSIVE','BUDGET_EXCEEDED','ENVIRONMENT_BLOCKED'].includes(report.status);
      } catch { /* No valid report to open. */ }
    }
    if(job.kind==='benchmark' && code===1 && job.target?.benchmark) {
      try { partial=require('../lib/reviewer-benchmark').progress(job.target.benchmark).status==='incomplete'; }
      catch { /* retain failed status for missing or invalid data */ }
    }
    if (job.args?.includes('--reviewer') && (code === 0 || code === 1)) {
      try {
        const { dir } = require('./data').prDirFromId(job.target.id);
        const {result} = require('../lib/reviewer-proof').inspect(dir);
        partial = result.status === 'partial' && !!result.digest;
        if (result.status !== 'completed') code = 1;
      } catch { code = 1; }
    }
    const status = lostTracking ? 'interrupted' : job.cancel_requested ? 'cancelled' : partial ? 'partial' : code === 0 ? 'succeeded' : code === 3 && !job.args?.includes('--reviewer') ? 'awaiting' : 'failed';
    Object.assign(job, { status, exit_code: code, finished_at: nowIso() });
    this.save();
    this.pump();
  }

  watchAdopted(job) {
    const timer = setInterval(() => {
      if (!alive(job.pid)) {
        clearInterval(timer);
        // The restarted dashboard cannot observe this child's exit code.
        this.finish(job, null, { lostTracking: true });
      }
    }, 3000);
    timer.unref();
  }

  readLog(id, from = 0) {
    const job = this.get(id);
    if (!job || !fs.existsSync(job.log)) return { text: '', next: from };
    const size = fs.statSync(job.log).size;
    const start = Math.max(0, Math.min(Number(from) || 0, size));
    const len = Math.min(size - start, 256 * 1024);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(job.log, 'r');
    fs.readSync(fd, buf, 0, len, start);
    fs.closeSync(fd);
    return { text: buf.toString('utf8'), next: start + len, size };
  }
}

function killTree(pid) {
  try {
    if (process.platform === 'win32') require('node:child_process').execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid, 'SIGTERM'); // the job's process group: arw and the codex calls it started
  } catch {
    /* already gone */
  }
}

module.exports = { JobQueue };
