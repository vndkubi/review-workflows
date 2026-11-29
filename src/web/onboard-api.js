'use strict';
// Dashboard endpoints for `arw project onboard`: a session wraps one run of
// the onboarding engine (src/lib/onboard.js) and turns its questions
// (io.ask / io.confirm) into state a page polls and answers. No onboarding
// logic lives here: the engine decides what is asked, run and written; this
// file only parks each question until a person answers it.
//
// Unlike the other long actions (jobs: the CLI in a child process) this runs
// in the server process, because a job has no channel for questions. It does
// not block the event loop: model calls and host commands are child
// processes, and every await is a question or one of them. What it may do is
// the engine's own: host commands run only after a person answers the
// "run it?" question (unless the request said yesRun), and nothing is written
// before the person answers the approval question. A cancelled session can
// never be approved: its next question is refused.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const data = require('./data');
const { samePath, nowIso } = require('../lib/util');

const MAX_LOG_LINES = 500;
const MAX_FINISHED = 20;
const MAX_TEXT = 64 * 1024; // a draft or a preview
const MAX_ANSWER = 4000;
const NAME_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const FLAGS = ['dryRun', 'yesRun', 'skipVerify', 'force'];
const STAGES = ['recon', 'questions', 'verify', 'synthesis', 'gate', 'done'];

const abortError = (message) => Object.assign(new Error(message), { code: 'ONBOARD_ABORTED' });

function defaultExecutor() {
  if (process.env.ARW_EXECUTOR_MODULE) return require(path.resolve(process.env.ARW_EXECUTOR_MODULE));
  const backend = require('../lib/executor').backend();
  return (opts) => backend.run({ ...opts, effort: opts.effort || backend.executorConfig().effort });
}

function defaultModels() {
  const cfg = require('../lib/executor').backend().executorConfig();
  return { plan: process.env.CODEX_PLAN_MODEL || cfg.model, analysis: cfg.model, effort: cfg.effort };
}

function truncated(text) {
  const s = String(text);
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}\n... (cut: ${s.length - MAX_TEXT} more characters in the run folder)` : s;
}

function readDraft(runDir, name) {
  try {
    if (!runDir || !path.isAbsolute(String(runDir))) return null;
    const file = path.join(runDir, name);
    return fs.statSync(file).isFile() ? truncated(fs.readFileSync(file, 'utf8')) : null;
  } catch {
    return null;
  }
}

// A request body -> what onboardProject is given, or a 400.
function validateStart(body) {
  const raw = body.target;
  if (typeof raw !== 'string' || !raw.trim()) throw data.httpError(400, 'target is required: a configured repository (owner/name) or the absolute path of a git repository');
  if (/[\r\n\0]/.test(raw) || raw.length > 1000) throw data.httpError(400, 'target must be one line of text');
  const target = raw.trim();
  const repos = require('../lib/settings').readRepos();
  let checkout;
  if (Object.prototype.hasOwnProperty.call(repos, target) && repos[target] && repos[target].checkout) {
    checkout = repos[target].checkout;
    if (!fs.existsSync(checkout)) throw data.httpError(400, `the checkout of ${target} does not exist: ${checkout}`);
  } else if (path.isAbsolute(target)) {
    if (!fs.existsSync(target)) throw data.httpError(400, `${target} does not exist`);
    if (!require('../lib/git').git(target, ['rev-parse', '--git-dir'], { allowFail: true })) throw data.httpError(400, `${target} is not a git repository`);
    checkout = target;
  } else {
    throw data.httpError(400, 'target must be a configured repository name or the absolute path of a git repository');
  }
  let name = null;
  if (body.name !== undefined && body.name !== null && body.name !== '') {
    if (typeof body.name !== 'string' || !NAME_RE.test(body.name.trim())) throw data.httpError(400, 'name must be owner/name (letters, digits, . _ -)');
    name = body.name.trim();
  }
  const options = {};
  for (const flag of FLAGS) {
    if (body[flag] !== undefined && typeof body[flag] !== 'boolean') throw data.httpError(400, `${flag} must be true or false`);
    options[flag] = body[flag] === true;
  }
  return { target, checkout: path.resolve(checkout), name, options };
}

function routes({ executor = null, onboardFn = null } = {}) {
  const sessions = new Map(); // id -> session, in creation order
  const live = (s) => ['running', 'waiting_input'].includes(s.status);

  const summary = (s) => ({ id: s.id, target: s.target, name: s.name, options: s.options, status: s.status, stage: s.stage, created_at: s.created_at, updated_at: s.updated_at });
  const snapshot = (s) => ({ ...summary(s), logs: s.logs, pending: s.pending, preview: s.preview, result: s.result, error: s.error });

  const touch = (s) => {
    s.updated_at = nowIso();
  };
  const advance = (s, stage) => {
    if (STAGES.indexOf(stage) > STAGES.indexOf(s.stage)) s.stage = stage;
  };
  const logLine = (s, text) => {
    s.logs.push({ at: nowIso(), text: String(text) });
    if (s.logs.length > MAX_LOG_LINES) s.logs.splice(0, s.logs.length - MAX_LOG_LINES);
    touch(s);
  };

  // The stage is read off what the engine asks and says; the engine itself
  // does not know about stages.
  const stageOfQuestion = (id) => {
    const key = String(id || '');
    if (/^(upstream-|downstream-|build-flags$|env-names$)/.test(key)) return 'questions';
    if (key === 'run-confirm' || key === 'edit-command' || key.startsWith('verify-q:')) return 'verify';
    if (key === 'approve-write') return 'gate';
    return null;
  };
  const stageOfLog = (text) => {
    if (/^start verify-/.test(text)) return 'verify';
    if (/^start synthesis\b/.test(text)) return 'synthesis';
    return null;
  };

  const webIo = (s) => {
    const park = (kind, text, def, meta) => new Promise((resolve, reject) => {
      if (s.cancelled) return reject(abortError('cancelled from dashboard'));
      s.pending = { seq: (s.seq += 1), kind, id: (meta && meta.id) || null, text: String(text), default_value: def };
      s.waiter = { resolve, reject };
      s.status = 'waiting_input';
      const stage = stageOfQuestion(s.pending.id);
      if (stage) advance(s, stage);
      touch(s);
      return undefined;
    });
    return {
      print(text) {
        const whole = String(text);
        if (whole.startsWith('=== Onboarding preview:')) {
          s.preview = truncated(whole);
          advance(s, 'gate');
          logLine(s, 'The draft is ready: it is shown for your approval.');
          return;
        }
        for (const line of whole.split(/\r?\n/)) logLine(s, line);
        if (/^(Building upstream|running:)/.test(whole)) advance(s, 'verify');
      },
      ask: (text, def = '', meta = {}) => park('ask', text, String(def == null ? '' : def), meta),
      confirm: (text, def = false, meta = {}) => park('confirm', text, Boolean(def), meta),
    };
  };

  const finishedCount = () => [...sessions.values()].filter((s) => !live(s)).length;
  function prune() {
    for (const [id, s] of sessions) {
      if (finishedCount() <= MAX_FINISHED) break;
      if (!live(s)) sessions.delete(id);
    }
  }

  function finish(s, result) {
    s.pending = null;
    s.waiter = null;
    advance(s, 'done');
    if (s.cancelled) {
      s.status = 'aborted';
    } else {
      const r = result || {};
      s.status = r.status === 'DECLINED' ? 'declined' : 'done';
      s.result = {
        status: r.status || null,
        name: r.name || null,
        checkout: r.checkout || null,
        runDir: r.runDir || null,
        verification: r.verification || null,
        upstream: r.upstream || [],
        patch: r.patch || null,
        profile_md: readDraft(r.runDir, 'profile.md'),
        checklist_md: readDraft(r.runDir, 'checklist.md'),
      };
    }
    touch(s);
    prune();
  }

  function fail(s, err) {
    s.pending = null;
    s.waiter = null;
    advance(s, 'done');
    const message = String((err && err.message) || err).slice(0, 2000);
    s.status = s.cancelled || (err && err.code === 'ONBOARD_ABORTED') ? 'aborted' : 'error';
    s.error = message;
    logLine(s, `${s.status === 'aborted' ? 'stopped' : 'error'}: ${message}`);
    prune();
  }

  // Runs in the background; nothing it throws can reach the server.
  function run(s) {
    Promise.resolve()
      .then(() => (onboardFn || require('../lib/onboard').onboardProject)({
        target: s.target,
        name: s.name,
        ...s.options,
        io: webIo(s),
        executor: executor || defaultExecutor(),
        models: defaultModels(),
        log: (message) => {
          logLine(s, message);
          const stage = stageOfLog(String(message));
          if (stage) advance(s, stage);
        },
      }))
      .then((result) => finish(s, result), (err) => fail(s, err))
      .catch((err) => process.stderr.write(`onboard session ${s.id}: ${err && err.message}\n`));
  }

  const find = (id) => {
    const s = sessions.get(id);
    if (!s) throw data.httpError(404, 'no such onboarding session');
    return s;
  };

  return [
    ['GET', /^\/api\/onboard\/sessions$/, () => [...sessions.values()].reverse().map(summary)],
    ['POST', /^\/api\/onboard\/start$/, (m, q, body) => {
      const input = validateStart(body || {});
      const running = [...sessions.values()].find((x) => live(x) && samePath(x.checkout, input.checkout));
      if (running) throw data.httpError(409, `onboarding of ${input.target} is already running (session ${running.id})`);
      const now = nowIso();
      const s = { id: crypto.randomBytes(8).toString('hex'), target: input.target, name: input.name, options: input.options, checkout: input.checkout, created_at: now, updated_at: now, status: 'running', stage: 'recon', logs: [], pending: null, preview: null, result: null, error: null, seq: 0, waiter: null, cancelled: false };
      sessions.set(s.id, s);
      run(s);
      return snapshot(s);
    }],
    ['GET', /^\/api\/onboard\/([A-Za-z0-9_-]+)$/, (m) => snapshot(find(m[1]))],
    ['POST', /^\/api\/onboard\/([A-Za-z0-9_-]+)\/answer$/, (m, q, body) => {
      const s = find(m[1]);
      if (s.status !== 'waiting_input' || !s.pending || !s.waiter) throw data.httpError(409, 'no question is waiting for an answer');
      if (body.seq !== undefined && Number(body.seq) !== s.pending.seq) throw data.httpError(409, `that question was already answered (now question ${s.pending.seq})`);
      let value;
      if (s.pending.kind === 'confirm') value = body.value === true || /^(true|y|yes|1)$/i.test(String(body.value));
      else {
        const text = body.value === undefined || body.value === null ? '' : String(body.value);
        if (text.length > MAX_ANSWER || /\0/.test(text)) throw data.httpError(400, 'the answer is too long or has a NUL character');
        // A blank answer is an answer ("no downstream repository"); the default is used only when asked for.
        value = body.useDefault === true && text === '' ? s.pending.default_value : text;
      }
      const waiter = s.waiter;
      s.waiter = null;
      s.pending = null;
      s.status = 'running';
      touch(s);
      waiter.resolve(value);
      return snapshot(s);
    }],
    ['POST', /^\/api\/onboard\/([A-Za-z0-9_-]+)\/cancel$/, (m) => {
      const s = find(m[1]);
      if (live(s)) {
        s.cancelled = true;
        const waiter = s.waiter;
        s.waiter = null;
        s.pending = null;
        s.status = 'aborted';
        logLine(s, 'cancelled from the dashboard');
        if (waiter) waiter.reject(abortError('cancelled from dashboard'));
      }
      return snapshot(s);
    }],
  ];
}

module.exports = { routes };
