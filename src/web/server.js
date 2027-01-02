'use strict';
// Personal dashboard. Loopback only; every request must carry the expected
// Host (DNS-rebinding guard) and every write a per-start token that only the
// served page knows. Model work is delegated to the `arw` CLI via JobQueue.
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const { execFileSync } = cp;
const { ROOT, writeFileAtomic, ensureDir } = require('../lib/util');
const { recordGate } = require('../lib/runs');
const { buildReview } = require('../lib/publish');
const { executorConfig } = require('../lib/codex');
const github = require('../lib/github');
const { reposConfig } = github;
const feedback = require('../lib/feedback');
const memory = require('../lib/memory');
const data = require('./data');
const cache = require('./cache');
const insights = require('./insights');
const { atlassianConfig, checkMcp } = require('../lib/ticket-mcp');
const settings = require('../lib/settings');
const { RUNS } = require('../lib/runs');

// A decision may wait for GitHub and hash a large report. Keep the
// loopback HTTP thread responsive, including cancellation of other jobs.
const { Worker, workerData, parentPort } = require('node:worker_threads');
if (workerData?.reviewDecision) {
  const { dir, decision, options } = workerData.reviewDecision;
  try { parentPort.postMessage({ record: recordGate(dir, 'REVIEW', decision, options) }); }
  catch (err) { parentPort.postMessage({ error: err.message, code: err.code }); }
}

function reviewerDecision(dir, decision, options) {
  return new Promise((resolve, reject) => {
    const child = new Worker(__filename, { workerData: { reviewDecision: { dir, decision, options } } });
    child.once('message', msg => {
      if (msg.error) reject(Object.assign(Error(msg.error), { code: msg.code }));
      else resolve(msg.record);
    });
    child.once('error', reject);
    child.once('exit', () => reject(Error('Decision not confirmed. Reload the review.')));
  });
}

// Non-secret configuration, for the System page.
function systemInfo() {
  const cfg = executorConfig();
  const mcp = atlassianConfig();
  const flag = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]);
  return {
    executor: {
      model: cfg.model,
      judge_model: cfg.judgeModel,
      effort: cfg.effort || 'default',
      output_schema: require('../lib/output-policy').nativeAllowed(cfg.model),
      user_config: !require('../lib/payment-data').restricted() && flag('CODEX_USE_USER_CONFIG', '0') === '1',
      windows_sandbox: process.platform === 'win32' ? flag('CODEX_WINDOWS_SANDBOX', 'unelevated') : 'n/a',
      timeout_ms: Number(flag('CODEX_TIMEOUT_MS', 1800000)),
    },
    review: {
      workers: Number(flag('ARW_WORKERS', 4)),
      repair_attempts: Number(flag('ARW_REPAIR_ATTEMPTS', 2)),
      language: flag('ARW_OUTPUT_LANGUAGE', 'English'),
      auto_approve_spec: flag('ARW_AUTO_APPROVE_SPEC', '0') === '1',
    },
    ticket_source: mcp ? { kind: 'mcp', transport: mcp.server.url ? 'http' : 'stdio', target: mcp.server.url || mcp.server.command, tools: Object.fromEntries(Object.entries(mcp.tools).map(([k, v]) => [k, v ? v.name : null])) } : process.env.JIRA_URL ? { kind: 'rest', url: process.env.JIRA_URL, confluence: process.env.CONFLUENCE_URL || null } : { kind: 'file' },
    repos: reposConfig().repos,
    runs_dir: RUNS,
    node: process.version,
    platform: process.platform,
  };
}
const { JobQueue } = require('./jobs');
const repository = require('./repository-api');

const PUBLIC = path.join(__dirname, 'public');
const MAX_BODY = 1024 * 1024;
const STATIC = {
  '/app.js': 'application/javascript', '/flow-view.js': 'application/javascript',
  '/compare.js': 'application/javascript', '/analysis.js': 'application/javascript',
  '/finding-reader.js': 'application/javascript', '/review-notes.js': 'application/javascript',
  '/theme.js': 'application/javascript', '/style.css': 'text/css',
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

// An error's HTTP status: only a real 4xx/5xx set by httpError. A child
// process error carries its exit code in `status` (1), which writeHead
// rejects by throwing and taking the server down.
function httpStatusOf(err) {
  const s = err && err.status;
  return Number.isInteger(s) && s >= 400 && s <= 599 ? s : 500;
}

const detailBytes = Symbol('encoded PR detail');
function send(res, status, body, type = 'application/json; charset=utf-8') {
  const payload = body?.[detailBytes] ?? (type.startsWith('application/json') ? JSON.stringify(body) : body);
  res.writeHead(status, { 'Content-Type': type, ...SECURITY_HEADERS });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(data.httpError(413, 'body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(data.httpError(400, 'body is not JSON'));
      }
    });
    req.on('error', reject);
  });
}

// Eval helpers throw plain errors for bad ids or labels: those are 400s.
function evalCall(fn) {
  try {
    return fn();
  } catch (err) {
    throw data.httpError(/^no eval run|^bad eval run/.test(err.message) ? 404 : 400, err.message);
  }
}

function knownRepo(repo) {
  if (!Object.prototype.hasOwnProperty.call(reposConfig().repos, repo)) throw data.httpError(400, `${repo} is not in config/repos.json`);
  return repo;
}

function prNumber(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw data.httpError(400, 'bad PR number');
  return n;
}

function checkKey(key) {
  if (!data.TICKET_KEY.test(key)) throw data.httpError(400, 'ticket key must look like ABC-123');
  return key;
}

const pastedSpec = require('../lib/pasted-spec');
function checkSpecText(text) {
  if (typeof text !== 'string' || !text.trim() || text.includes('\0') || Buffer.from(text).toString() !== text)
    throw data.httpError(400, 'Paste non-empty SPEC text or Markdown');
  return text;
}

// The queue job for reviewing one PR with the options of a request body.
function reviewJob(repo, pr, body, drafts) {
  const args = ['review', '--repo', repo, '--pr', String(pr)];
  if (body.reviewer) {
    const session = require('../lib/reviewer-session');
    let spec;
    try {
      if (Object.keys(body).some(k => !['repo','pr','reviewer','requestId','ticket','workers','maxCalls','minutes','inputBudget','continueFrom','study','unbounded'].includes(k)) ||
          (body.study!=null && !require('../lib/reviewer-study').usesRecords(body.study)))
        throw Error('Unsupported reviewer option');
      spec = session.request({ ...body, repo, pr, requestId: body.requestId || session.newId() });
    } catch (e) { throw data.httpError(400, e.message); }
    args.push('--reviewer', '--request-id', spec.id, '--workers', String(spec.workers));
    if (spec.study) args.push('--study',spec.study);
    if (spec.unbounded) args.push('--unbounded');
    else args.push('--max-calls', String(spec.maxCalls), '--minutes', String(spec.minutes));
    if (spec.continueFrom) args.push('--continue-from', spec.continueFrom);
    if (spec.inputBudget) args.push('--input-budget', String(spec.inputBudget));
    if (spec.ticket) args.push('--ticket', spec.ticket);
    return { kind: 'review', title: repo + '#' + pr + ' · Reviewer', args, target: { type: 'pr', id: repo.replace('/', '__') + '__' + pr + '~' + spec.id } };
  }
  if (body.codeOnly !== undefined && (typeof body.codeOnly !== 'boolean' || (body.codeOnly && body.ticket)))
    throw data.httpError(400, 'Choose either Code only or a ticket');
  if (body.specText !== undefined) {
    if (body.ticket || body.codeOnly || body.freeReview) throw data.httpError(400, 'Use Deep Audit with pasted SPEC only');
    const text = checkSpecText(body.specText);
    const key = pastedSpec.reference(repo, pr, text);
    drafts.set(key, text);
    args.push('--pasted-spec', key);
  }
  if (body.codeOnly) args.push('--code-only');
  if (body.ticket) args.push('--ticket', checkKey(body.ticket));
  if (body.workers) args.push('--workers', String(Math.max(1, Math.min(8, Number(body.workers) || 4))));
  for (const flag of ['singleRole', 'freeReview', 'skipSeams', 'skipRebuttals', 'skipSynthesis', 'refresh']) {
    if (body[flag]) args.push(`--${flag.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
  }
  return { kind: 'review', title: `${repo}#${pr}` + (body.specText ? ' · Pasted SPEC' : body.codeOnly ? ' · Code only' : body.ticket ? ' · ' + body.ticket : body.specByPr ? ' · Auto SPEC' : ''), args, target: { type: 'pr', id: `${repo.replace('/', '__')}__${pr}` } };
}

// What the Insights numbers are made of, as a signature of stat calls only:
// each run's files that retro, acceptance and checklist mining read, the
// rejected-findings memory and the shared checklist.
function insightsSignature() {
  const base = path.join(RUNS, 'prs');
  const parts = [];
  let ids = [];
  try {
    ids = fs.readdirSync(base).sort();
  } catch {
    /* no runs yet */
  }
  for (const id of ids) {
    const dir = path.join(base, id);
    const revBase = path.join(dir, 'review', 'revisions');
    let revisions = [];
    try {
      revisions = fs.readdirSync(revBase).sort();
    } catch {
      /* not reviewed */
    }
    const files = [path.join(dir, 'run.json'), path.join(dir, 'review', 'context.json'), path.join(dir, 'feedback.json'), path.join(dir, 'plan-work', 'receipts.json')];
    for (const r of revisions) files.push(path.join(revBase, r, 'validation.json'), path.join(revBase, r, 'receipts.json'));
    parts.push(`${id}:${cache.filesSig(files)}:${revisions.join(',')}`);
  }
  parts.push(cache.statKey(path.join(RUNS, 'memory', 'rejected.json')));
  parts.push(cache.statKey(process.env.ARW_CHECKLIST_FILE ? path.resolve(process.env.ARW_CHECKLIST_FILE) : path.join(ROOT, 'config', 'policies', 'checklist.md')));
  return cache.digest(parts.join('\n'));
}

function insightDays(q) {
  const days = Number(q.get('since'));
  return Number.isFinite(days) && days > 0 ? Math.min(days, 3650) : undefined;
}

const insightsCached = (key, compute, opts) => cache.cached(`insights:${key}`, insightsSignature, compute, opts);

// The repository a case file names, read again only when the file changes.
const caseRepoMemo = new Map();
function caseRepo(file) {
  const stat = cache.statKey(file);
  const memo = caseRepoMemo.get(file);
  if (memo && memo.stat === stat) return memo.repo;
  let repo = null;
  try {
    repo = JSON.parse(fs.readFileSync(file, 'utf8')).repo || null;
  } catch {
    /* an unreadable case is reported by loadCases */
  }
  caseRepoMemo.set(file, { stat, repo });
  return repo;
}

// The eval cases are checked with three git processes each: they are checked
// again only when a case file changes or one of their repositories moves.
function evalCasesSignature(dir) {
  const casesDir = path.join(dir, 'cases');
  const repos = new Set();
  try {
    for (const n of fs.readdirSync(casesDir).filter((f) => f.endsWith('.json'))) {
      const repo = caseRepo(path.join(casesDir, n));
      if (repo && path.isAbsolute(repo)) repos.add(repo);
    }
  } catch {
    /* no cases yet */
  }
  return `${cache.dirFilesSig(casesDir, (n) => n.endsWith('.json'))}|${[...repos].sort().map((r) => `${r}=${cache.gitHeadSig(r)}`).join('|')}`;
}

function evalRunsSignature(dir) {
  const runs = path.join(dir, 'runs');
  try {
    return fs.readdirSync(runs).sort().map((id) => `${id}=${cache.statKey(path.join(runs, id, 'scorecard.json'))}`).join(',');
  } catch {
    return '-';
  }
}

function createServer({ port, token = crypto.randomBytes(24).toString('hex'), queue = new JobQueue(), githubApi = github.apiGet, executor = null, onboardFn = null, demoMode = false } = {}) {
  const details = require('./detail-reader').detailReader();
  const sidebar = require('./detail-reader').detailReader();
  const allowedHosts = new Set(port ? [`127.0.0.1:${port}`, `localhost:${port}`] : []);
  const who = `${os.userInfo().username} (dashboard)`;
  // Never clear a lease here. The CLI still acquires it atomically at execution.
  function checkReviewOwner(job) {
    const active = queue.list().find(j => ['running', 'queued'].includes(j.status) &&
      JSON.stringify(j.args) === JSON.stringify(job.args));
    if (active) return active;
    const { dir } = data.prDirFromId(job.target.id.split('~')[0]);
    if (fs.existsSync(path.join(dir, 'owner.lock'))) {
      throw data.httpError(409, job.title + ' has an owner.lock. Check Jobs and the review log. ' +
        'If tracking was interrupted, verify the entire process tree has stopped before recovering the lock.');
    }
    return null;
  }
  const demoSafeRoutes = demoMode ? new Map([
    ['/api/config', () => ({
      demo_mode: true,
      repos: ['demo/billing-service'],
      checkouts: [],
      model: 'demo-synthetic',
      judge_model: 'demo-synthetic',
      effort: 'demo',
      language: 'English',
      jira: false,
      workers: 1,
      review_mode: 'multi-agent',
      preset: null,
    })],
    ['/api/system', () => ({
      demo_mode: true,
      executor: { model: 'demo-synthetic', judge_model: 'demo-synthetic', effort: 'demo', output_schema: false, user_config: false, windows_sandbox: 'demo', timeout_ms: 0 },
      review: { workers: 1, repair_attempts: 0, language: 'English', auto_approve_spec: false },
      ticket_source: { kind: 'demo' },
      repos: {},
      runs_dir: 'isolated-demo',
      node: process.version,
      platform: process.platform,
    })],
    ['/api/setup', () => ({
      demo_mode: true,
      environment: { items: [], ready: false, offline_ready: true },
      state: { env: false, repos: 0, preset: null },
      presets: [],
      essentials: [],
    })],
    ['/api/settings', () => ({
      demo_mode: true,
      env: [],
      models: ['demo-synthetic'],
      repos: {},
      mcp: null,
      files: { env: 'isolated-demo/.env', repos: 'isolated-demo/repos.json', mcp: 'isolated-demo/mcp.json' },
    })],
    ['/api/jobs', () => []],
    ['/api/evals', () => ({ demo_mode: true, cases: [], runs: [], dir: 'isolated-demo/evals' })],
    ['/api/review-comparisons', () => ({attempts:[],unavailable:0})],
    ['/api/memory', () => []],
    ['/api/watch', () => ({ enabled: false, demo_mode: true, interval_s: 300, repos: [], state: { prs: {}, polls: [] } })],
    ['/api/acceptance', () => ({ total: { kept: 0, edited: 0, dropped: 0, rate: null }, runs: [], groups: {} })],
    ['/api/retro', () => ({
      demo_mode: true,
      totals: { runs: 0, calls: 0, repairs: 0, input_tokens: 0, findings: 0, withdrawn: 0 },
      suggestions: [],
      kinds: {},
      patterns: [],
      producers: {},
    })],
    ['/api/checklist/proposals', () => ({ demo_mode: true, proposals: [], decided: 0 })],
  ]) : null;
  const demoReadAllowlist = [
    /^\/api\/runs$/,
    /^\/api\/prs\/([^/]+)$/,
    /^\/api\/prs\/([^/]+)\/(?:progress|live-findings|log|calls|file|source|evidence|behavior|publish-preview|judgements)$/,
    /^\/api\/prs\/([^/]+)\/findings\/([^/]+)\/(?:evidence|trace)$/,
  ];
  // A PR the watcher found becomes an ordinary review job.
  const watchEnqueue = (j) => queue.enqueue({ kind: 'review', title: `${j.repo}#${j.pr} (watch)`, args: ['review', '--repo', j.repo, '--pr', String(j.pr)], target: { type: 'pr', id: `${j.repo.replace('/', '__')}__${j.pr}` } });

  const routes = [
    ['POST', /^\/api\/explore\/index$/, (m,q,body) => {
      const repo=knownRepo(String(body.repo||'')),sha=String(body.sha||'');
      if(!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw data.httpError(400,'Full commit SHA required');
      return queue.enqueue({kind:'explore',title:repo+' @ '+sha.slice(0,10),args:['explore','index','--repo',repo,'--sha',sha,'--json']});
    }],
    ['GET', /^\/api\/explore\/(symbol|flow|impact|source|path|diff|gaps|effects|tests|data)$/, (m,q) => {
      const args=Object.fromEntries(q);
      if(args.pr) {
        const run=data.prDirFromId(args.pr);
        args.repo=run.repo;
        args.pr=run.pr;
      } else knownRepo(args.repo);
      try { return require('../lib/graph/explorer').execute(m[1],args); }
      catch(e) { throw data.httpError(400,e.message); }
    }],
    ['GET', /^\/api\/config$/, () => {
      const cfg = executorConfig();
      // Mirror envInt for unset values. Never send invalid raw settings to the page.
      const limit = key => {
        const value = Number(process.env[key] || 0);
        return Number.isSafeInteger(value) && value >= 0 ? value : null;
      };
      return {
        review_limits: { calls: limit('ARW_MAX_CALLS'), input: limit('ARW_MAX_INPUT_TOKENS') },
        repos: Object.keys(reposConfig().repos),
        checkouts: Object.values(reposConfig().repos).map((r) => r && r.checkout).filter(Boolean),
        model: cfg.model,
        repository_model: process.env.CODEX_REVIEW_MODEL || cfg.model,
        repository_executor: process.env.ARW_EXECUTOR_MODULE ? 'Custom executor' : process.env.ARW_EXECUTOR || 'codex',
        judge_model: cfg.judgeModel,
        effort: cfg.effort,
        language: process.env.ARW_OUTPUT_LANGUAGE || 'English',
        jira: Boolean(process.env.JIRA_URL),
        workers: Number(process.env.ARW_WORKERS) || 4,
        // Review defaults from Settings (a preset); flags add to them.
        review_mode: process.env.ARW_REVIEW_MODE || 'multi-agent',
        preset: process.env.ARW_PRESET || null,
      };
    }],
    ['GET', /^\/api\/runs$/, async () => ({ [detailBytes]: await sidebar.list() })],
    ['GET', /^\/api\/system$/, () => systemInfo()],
    ['GET', /^\/api\/settings$/, () => settings.readAll()],
    // Walking runs/ and wt/ takes seconds to minutes when they are large: it never
    // blocks the server (asynchronous reads), two requests share one scan, and the
    // answer is kept for 30 s, or until a cleanup finishes (?refresh=1 scans again).
    ['GET', /^\/api\/disk$/, (m, q) => {
      if (q.get('refresh')) cache.invalidate('disk');
      const lastClean = () => {
        const done = queue.list().filter((j) => j.kind === 'clean' && j.finished_at).sort((a, b) => String(a.finished_at).localeCompare(String(b.finished_at))).pop();
        return done ? `${done.id}:${done.finished_at}:${done.status}` : 'none';
      };
      return cache.cachedAsync('disk', lastClean, async () => (await require('../lib/cleanup').diskUsageAsync()).map(({ worktrees, ...r }) => ({ ...r, worktrees: worktrees.length, worktree_bytes: worktrees.reduce((n, w) => n + w.size, 0) })), { maxAgeMs: 30000 });
    }],
    ['POST', /^\/api\/clean$/, (m, q, body) => {
      cache.invalidate('disk');
      const days = Number.isInteger(Number(body.olderThan)) && Number(body.olderThan) >= 0 ? Number(body.olderThan) : 14;
      const args = ['clean', '--older-than', String(days)];
      if (body.runs) args.push('--runs');
      if (body.apply) args.push('--apply');
      return queue.enqueue({ kind: 'clean', title: body.apply ? 'disk cleanup' : 'cleanup preview', args, target: { type: 'system' } });
    }],
    ['PUT', /^\/api\/settings\/env$/, (m, q, body) => settings.writeEnvSettings(body.changes)],
    ['PUT', /^\/api\/settings\/repos$/, (m, q, body) => settings.writeRepos(body.repos)],
    ['PUT', /^\/api\/settings\/mcp$/, (m, q, body) => settings.writeMcp(body.server === undefined ? null : body.server)],
    // Test a configuration before (or after) saving it.
    ['POST', /^\/api\/settings\/mcp\/test$/, (m, q, body) => {
      if (!body.server) return checkMcp();
      const { DEFAULT_TOOLS } = require('../lib/ticket-mcp');
      const tools = { ...DEFAULT_TOOLS };
      for (const [k, v] of Object.entries(body.server.tools || {})) tools[k] = v === null ? null : { ...DEFAULT_TOOLS[k], ...v };
      return checkMcp({ server: { name: 'atlassian', ...body.server }, tools });
    }],
    ['POST', /^\/api\/doctor$/, () => queue.enqueue({ kind: 'doctor', title: 'system check', args: ['doctor'], target: { type: 'system' } })],
    ['GET', /^\/api\/prs\/([^/]+)\/progress$/, (m) => {
      // The run's latest job: still active, or how it ended.
      return insights.prProgress(m[1], insights.reviewActivity(queue.list(), m[1]));
    }],
    ['GET', /^\/api\/prs\/([^/]+)\/live-findings$/, (m) => data.prLiveFindings(m[1])],
    ['GET', /^\/api\/prs\/([^/]+)\/log$/, (m) => data.prDriverLog(m[1])],
    ['GET', /^\/api\/prs\/([^/]+)\/calls$/, (m, q) => insights.prCalls(m[1], q.get('breakdown') === '1' ? queue.list() : null)],
    ['GET', /^\/api\/prs\/([^/]+)\/file$/, (m, q) => insights.prFile(m[1], q.get('path'))],
    ['GET', /^\/api\/tickets\/([^/]+)\/calls$/, (m) => insights.ticketCalls(m[1])],
    ['GET', /^\/api\/tickets\/([^/]+)\/intake$/, (m) => insights.ticketIntake(m[1])],
    ['GET', /^\/api\/tickets\/([^/]+)\/file$/, (m, q) => insights.ticketFile(m[1], q.get('path'))],
    ['POST', /^\/api\/discovery$/, (m,q,body) => {
      let job;
      try { job = require('./discovery').job(body,body?.mode==='client-search'?queue.get(body.from):undefined); }
      catch { throw data.httpError(400,body?.mode === 'dto-fields' ?
        'Choose a configured repository, two different local commits and a source folder. Unavailable in restricted mode.' :
        body?.mode === 'request-fields' ?
        'Choose a configured repository, two different local commits and a JSON path. Unavailable in restricted mode.' :
        body?.mode === 'client-search' ?
        'Check the saved job, client, operation and Git folder. Unavailable in restricted mode.' :
        body?.mode === 'client-operations' ?
        'Check local repositories, revisions, paths and module names. Discovery is unavailable in restricted mode.' :
        body?.mode === 'java-scope' ?
        'Choose a configured server with a local revision. Source inspection is unavailable in restricted mode.' :
        'Choose two distinct configured repositories with available local refs. Discovery is unavailable in restricted mode.'); }
      return queue.enqueue(job);
    }],
    ['GET', /^\/api\/jobs\/([\w-]+)\/flows$/, m => {
      try { return require('./discovery').readReport(queue.get(m[1])).report; }
      catch { throw data.httpError(409,'Flow report missing, changed or unavailable. Run discovery again.'); }
    }],
    ['GET', /^\/api\/jobs$/, () => queue.list()],
    ['GET', /^\/api\/jobs\/([\w-]+)\/log$/, (m, q) => queue.readLog(m[1], q.get('from'))],
    ['POST', /^\/api\/jobs\/([\w-]+)\/cancel$/, (m) => queue.cancel(m[1]) || Promise.reject(data.httpError(404, 'no such job'))],

    ['GET', /^\/api\/github\/pr-size$/, (m, q) => {
      const repo = knownRepo(q.get('repo') || '');
      const pr = prNumber(q.get('pr'));
      if (!Number.isSafeInteger(pr)) throw data.httpError(400, 'bad PR number');
      const fields = 'number,state,headRefOid,changedFiles,additions,deletions';
      return new Promise((resolve, reject) => {
        cp.execFile('gh', ['pr', 'view', String(pr), '--repo', repo, '--json', fields],
          { encoding: 'utf8', timeout: 15000, windowsHide: true }, (err, stdout) => {
            if (err) return reject(data.httpError(502, 'Could not check PR size. Check the PR number and GitHub access.'));
            let row;
            try { row = JSON.parse(stdout); } catch { /* handled as incomplete below */ }
            const { number, state, headRefOid, changedFiles, additions, deletions } = row || {};
            if (number !== pr || !['OPEN', 'CLOSED', 'MERGED'].includes(state) ||
                typeof headRefOid !== 'string' || !/^[a-f0-9]{40}$/.test(headRefOid) ||
                ![changedFiles, additions, deletions].every(n => Number.isSafeInteger(n) && n >= 0) ||
                !Number.isSafeInteger(additions + deletions)) {
              return reject(data.httpError(502, 'GitHub returned incomplete or mismatched PR size data.'));
            }
            // Gross GitHub counts can include paths excluded from the eventual review.
            const { limits } = require('../lib/pr-size').prSize([], []);
            resolve({ repo, number, state, headRefOid, changedFiles, additions, deletions, limits,
              previous: data.savedPrCost(repo, pr),
              large: changedFiles > limits.files || additions + deletions > limits.lines });
          });
      });
    }],
    ['GET', /^\/api\/github\/prs$/, async (m, q) => {
      const repo = knownRepo(q.get('repo') || '');
      if (q.get('refresh')) cache.invalidate(`github:prs:${repo}`);
      return cache.cachedAsync(`github:prs:${repo}`, () => 'ok', () => new Promise((resolve, reject) => {
        cp.execFile('gh', ['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '40', '--json', 'number,title,author,headRefName,updatedAt,isDraft'], { encoding: 'utf8', timeout: 15000, windowsHide: true }, (err, stdout, stderr) => {
          if (err) {
            const why = String(stderr || err.message).trim().split(/\r?\n/)[0];
            return reject(data.httpError(502, `GitHub could not list the pull requests of ${repo} (${why}). For a repository that is not on GitHub, review local changes instead.`));
          }
          try {
            resolve(JSON.parse(stdout));
          } catch (parseErr) {
            reject(data.httpError(502, `GitHub returned invalid JSON for ${repo}: ${parseErr.message}`));
          }
        });
      }), { maxAgeMs: 30000 });
    }],

    // First-run setup: the same core as `arw setup` and the setup scripts.
    ['GET', /^\/api\/setup$/, async (m, q) => {
      const setup = require('../lib/setup');
      if (q.get('refresh')) cache.invalidate('setup:env');
      const environment = await cache.cachedAsync('setup:env', () => 'ok', () => setup.checkEnvironmentAsync(), { maxAgeMs: 30000 });
      return { environment, state: setup.projectState(), presets: setup.PRESETS, essentials: require('../lib/settings').ESSENTIAL_KEYS };
    }],
    ['POST', /^\/api\/setup\/init$/, () => {
      cache.invalidate('setup:env');
      return require('../lib/setup').init();
    }],
    ['POST', /^\/api\/setup\/preset$/, (m, q, body) => {
      cache.invalidate('setup:env');
      return require('../lib/setup').applyPreset(String(body.id || ''), { force: Boolean(body.force) });
    }],
    ['GET', /^\/api\/review-comparisons$/, (m,q) => require('./reviewer-comparisons').comparisons(RUNS,q)],
    ['GET', /^\/api\/review-analysis\/([a-f0-9]{32})$/, m => {
      const row=require('./reviewer-comparisons').attempt(RUNS,m[1]);
      const assessments=require('./reviewer-assessments').read(RUNS,row);
      return {row,...require('./reviewer-gaps').attention(row),assessments,
        quality:require('./reviewer-analysis').quality(row,assessments)};
    }],
    ['POST', /^\/api\/review-analysis\/([a-f0-9]{32})\/assessments$/, (m,q,body) => {
      const row=require('./reviewer-comparisons').attempt(RUNS,m[1]);
      return require('./reviewer-assessments').save(RUNS,row,body);
    }],
    ['GET', /^\/api\/task-benchmarks$/, (m,q) => {
      const repo=knownRepo(q.get('repo')),pr=prNumber(q.get('pr'));
      try {return require('../lib/reviewer-benchmark').catalog(repo,pr);}
      catch {throw data.httpError(400,'Choose a sealed B7.1 task review or a B7.4, B7.5 or B7.5.1 review with independent technical packets.');}
    }],
    ['GET', /^\/api\/task-benchmarks\/([a-f0-9]{32})$/, m=>require('../lib/reviewer-benchmark').progress(m[1])],
    ['POST', /^\/api\/task-benchmarks$/, (m,q,body) => {
      const bench=require('../lib/reviewer-benchmark');
      let spec;
      try {
        if(Object.keys(body).some(k=>!['repo','pr','requestId','source','tasks','workers','unbounded','study'].includes(k)))
          throw Error('Unexpected benchmark argument');
        spec=bench.request({...body,repo:knownRepo(body.repo),pr:prNumber(body.pr)});
        bench.selection(spec,bench.catalog(spec.repo,spec.pr));
      } catch(e) {throw data.httpError(400,e.code?'No saved benchmark source':e.message);}
      const {id,repo,pr,source,tasks,workers}=spec;
      const args=['benchmark-tasks','--repo',repo,'--pr',String(pr),'--source',source,'--request-id',id,
        '--workers',String(workers),'--tasks',tasks.join(','),'--unbounded'];
      if(spec.study!=='B7.1') args.push('--study',spec.study);
      const previous=queue.list().find(j=>j.target?.benchmark===id);
      if(previous) {
        if(JSON.stringify(previous.args)!==JSON.stringify(args)) throw data.httpError(409,'Benchmark request changed');
        return previous;
      }
      if(queue.list().some(j=>j.kind==='benchmark'&&['running','queued'].includes(j.status)&&j.args.includes(source)))
        throw data.httpError(409,'A benchmark of this snapshot is already active');
      return queue.enqueue({kind:'benchmark',args,title:repo+'#'+pr+' · '+tasks.join(', '),target:{type:'system',benchmark:id}});
    }],
    ['GET', /^\/api\/repository-reviews$/, () => repository.history()],
    ['GET', /^\/api\/repository-reviews\/preview\/([0-9a-f]{32})$/, m => repository.getResult(m[1],true)],
    ['GET', /^\/api\/repository-reviews\/([0-9a-f]{32})\/usage$/, (m,q) => repository.usageBreakdown(m[1],q.get('digest'))],
    ['GET', /^\/api\/repository-reviews\/([0-9a-f]{32})$/, m => repository.getResult(m[1])],
    ['POST', /^\/api\/repository-reviews\/preview$/, (m,q,body) => queue.enqueue(repository.previewJob(body,knownRepo))],
    ['POST', /^\/api\/repository-reviews$/, (m,q,body) => repository.enqueueReview(body,knownRepo,queue)],
    ['POST', /^\/api\/reviews$/, async (m, q, body) => {
      const repo = knownRepo(String(body.repo || ''));
      if (body.reviewer && !/^[1-9]\d*$/.test(String(body.pr))) throw data.httpError(400, 'Choose exactly one PR');
      if (body.specByPr !== undefined) throw data.httpError(400, 'Use per-PR selections on the batch endpoint');
      const drafts = new Map();
      const job = reviewJob(repo, prNumber(body.pr), body, drafts);
      if (body.reviewer) {
        const prior = queue.list().find(j => j.target?.id === job.target.id);
        if (prior && JSON.stringify(prior.args) !== JSON.stringify(job.args)) throw data.httpError(409, 'Reviewer request changed');
        if (prior) return prior;
        if (queue.list().some(j => ['queued','running'].includes(j.status) && j.target?.id?.split('~')[0] === job.target.id.split('~')[0]))
          throw data.httpError(409, 'A review of this PR is already queued or running');
      }
      const active = checkReviewOwner(job);
      if (active) return active;
      for (const [key, text] of drafts) pastedSpec.save(key, text);
      return queue.enqueue(job);
    }],
    // Several PRs of one repository with the same options: one job each,
    // run one after another by the queue.
    ['POST', /^\/api\/reviews\/batch$/, async (m, q, body) => {
      const repo = knownRepo(String(body.repo || ''));
      if (body.reviewer) throw data.httpError(400, 'Select one PR for reviewer mode');
      let prs;
      try {
        prs = github.parsePrList(body.prs);
      } catch (err) {
        throw data.httpError(400, err.message);
      }
      const choices = body.specByPr;
      const drafts = new Map();
      if (body.specText !== undefined || body.ticket || body.codeOnly || (choices !== undefined && (!choices || typeof choices !== 'object' ||
          Array.isArray(choices) || Object.keys(choices).length !== prs.length)))
        throw data.httpError(400, 'Select a SPEC mode for each PR');
      // Validate the whole selection before enqueueing anything. Never merge row options into the job.
      const jobs = prs.map(pr => {
        if (choices === undefined) return reviewJob(repo, pr, body);
        const row = choices[pr];
        const named = row?.mode === 'ticket';
        if (row?.mode === 'paste') {
          if (Object.keys(row).length !== 2 || !Object.hasOwn(row, 'text')) throw data.httpError(400, 'Invalid pasted SPEC for PR #' + pr);
          return reviewJob(repo, pr, { ...body, specText: row.text }, drafts);
        }
        if (!['auto', 'code', 'ticket'].includes(row?.mode) || Object.keys(row).length !== (named ? 2 : 1) ||
            (named && (typeof row.ticket !== 'string' || !data.TICKET_KEY.test(row.ticket))))
          throw data.httpError(400, 'Invalid SPEC selection for PR #' + pr);
        return reviewJob(repo, pr, { ...body, codeOnly: row.mode === 'code', ticket: named ? row.ticket : undefined });
      });
      const existing = jobs.map(checkReviewOwner);
      for (const [key, text] of drafts) pastedSpec.save(key, text);
      return { jobs: jobs.map((job, i) => existing[i] || queue.enqueue(job)) };
    }],
    ['POST', /^\/api\/reviews\/local\/scope$/, async (m,q,body) => {
      const dir = String(body.dir || '').trim(), base = String(body.base || 'main').trim();
      if (body.mode!=='branch' || !path.isAbsolute(dir) || !/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(base))
        throw data.httpError(400,'Choose a local repository and a base branch.');
      try { return await require('./branch-scope').branchScope(dir,base,null,
        body.maven===true,body.references===true,body.java===true,body.mixedJava===true); }
      catch { throw data.httpError(409,'Cannot verify this comparison. Check the repository, branch and base, then retry.'); }
    }],
    ['POST', /^\/api\/reviews\/local$/, async (m, q, body) => {
      const { localRunId, MODES } = require('../lib/local-review');
      const dir = String(body.dir || '').trim();
      const base = String(body.base || 'main').trim();
      const mode = String(body.mode || 'branch');
      if (!dir || !path.isAbsolute(dir)) throw data.httpError(400, 'dir must be an absolute path to a git repository');
      if (!/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(base)) throw data.httpError(400, 'base must be a branch name');
      if (!MODES.includes(mode)) throw data.httpError(400, `mode must be one of ${MODES.join(', ')}`);
      let id;
      try {
        id = localRunId({ dir, mode });
      } catch {
        throw data.httpError(400, `${dir} is not a git repository`);
      }
      const args = ['review', '--local', dir, '--base', base, '--mode', mode];
      if (body.workers) args.push('--workers', String(Math.max(1, Math.min(8, Number(body.workers) || 4))));
      for (const flag of ['singleRole', 'freeReview', 'skipSeams', 'skipRebuttals', 'skipSynthesis']) {
        if (body[flag]) args.push(`--${flag.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
      }
      const job = { kind: 'review', title: `local ${path.basename(dir)} (${mode})`, args, target: { type: 'pr', id } };
      return checkReviewOwner(job) || queue.enqueue(job);
    }],
    ['GET', /^\/api\/prs\/([^/]+)(?:\/(flow-excerpt))?$/, async (m, q, body, res) => {
      let view = q.get('view');
      if (m[2]) {
        const fields = ['repo','base','head','context','validation','file','start','end'];
        if (q.size!==fields.length || !fields.every(k=>q.get(k)) ||
            !['start','end'].every(k=>/^[1-9]\d*$/.test(q.get(k)))) {
          throw data.httpError(409,'Invalid excerpt request. Compare again.');
        }
        // A distinct worker request per range prevents coalescing adjacent reads.
        view = {kind:'flow-excerpt',...Object.fromEntries(q),start:Number(q.get('start')),end:Number(q.get('end'))};
      } else {
        if (!view && !m[1].includes('~')) return data.prDetail(m[1]);
        if (view && !['summary', 'findings', 'common', 'spec', 'flows', 'impact', 'overview', 'plan', 'cost', 'workspace', 'viewpoints', 'behavior', 'pair-pin', 'pair-spec', 'pair-evidence', 'pair-writes', 'pair-api', 'flow-lines'].includes(view)) {
          throw data.httpError(400, 'Unknown PR detail view');
        }
      }
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once('close', cancel);
      try { return { [detailBytes]: await details.read(m[1], view, controller.signal) }; }
      finally { res.off('close', cancel); }
    }],
    ['GET', /^\/api\/prs\/([^/]+)\/(?:evidence|findings\/([^/]+)\/(evidence|trace))$/, (m,q) => {
      const {dir}=data.prDirFromId(m[1]);
      try{
        const result=require('../lib/evidence-graph').inspect(dir,m[3],m[2],q.get('context'));
        const offset=Math.max(0,Math.floor(Number(q.get('offset'))||0));
        for(const key of ['findings','paths','nodes','edges'])if(Array.isArray(result[key])){
          result[key+'_total']=result[key].length;
          result[key]=result[key].slice(offset,offset+100);
        }
        return result;
      }catch{throw data.httpError(409,'Evidence unavailable for this context. Refresh the review.');}
    }],
    ['GET', /^\/api\/prs\/([^/]+)\/behavior$/, (m,q) => {
      const {dir}=data.prDirFromId(m[1]),context=q.get('context'),change=q.get('change');
      if(!context||!change)throw Error('Expected context and change');
      const r=require('../lib/behavior/view').inspect(dir,'trace',{context,change});
      const offset=Math.max(0,Math.floor(Number(q.get('offset'))||0));
      for(const k of ['paths','readers','gaps','counter_evidence'])if(r[k]){
        r[k+'_total']=r[k].length;
        r[k]=r[k].slice(offset,offset+50);
      }
      if(r.diagnostics)r.diagnostics=require('../lib/behavior/diagnostics').select(r.diagnostics,change);
      delete r.imports;
      return r;
    }],
    ['GET', /^\/api\/prs\/([^/]+)\/edits$/, async (m, q) => {
      const {dir} = data.prDirFromId(m[1]);
      try { return await require('./repeated-edits').readEdits(dir,q.get('context')); }
      catch { throw data.httpError(409,'Cannot verify the frozen patch for this plan. Reload the review.'); }
    }],
    ['GET', /^\/api\/prs\/([^/]+)\/source$/, (m, q) =>
      data.sourceSnippet(m[1], q.get('path') || '', { allowDiff:q.get('finding_diff') === '1',repo:q.get('repo'),sourceRefId:q.get('source_ref_id'),contextId:q.get('context'),revision: q.get('revision') === 'base' ? 'base' : 'reviewed', start: Number(q.get('start')) || 1, end: Number(q.get('end')) || Number(q.get('start')) || 1 })],
    ['POST', /^\/api\/prs\/([^/]+)\/gate$/, async (m, q, body) => {
      const { dir } = data.prDirFromId(m[1]);
      const decision = decisionOf(body);
      try {
        const options = { by: who, note: String(body.note || ''), expected: body.expected, requestId: body.request_id };
        return await reviewerDecision(dir, decision, options);
      } catch (err) {
        throw data.httpError(err.code === 'REMOTE_UNKNOWN' ? 503 : err.message.startsWith('Review version required') ? 428 : 409, err.message);
      }
    }],
    ['POST', /^\/api\/prs\/([^/]+)\/validate$/, (m) => {
      if (m[1].includes('~')) throw data.httpError(409, 'Reviewer sessions are local only. Start a new review to change the input.');
      const { repo, pr } = data.prDirFromId(m[1]);
      return queue.enqueue({ kind: 'validate', title: `${repo}#${pr}`, args: ['validate', '--repo', repo, '--pr', String(pr)], target: { type: 'pr', id: m[1] } });
    }],
    ['GET', /^\/api\/prs\/([^/]+)\/publish-preview$/, (m, q) => {
      if (m[1].includes('~')) throw data.httpError(409, 'Reviewer sessions are local only. Start a new review to change the input.');
      const { dir } = data.prDirFromId(m[1]);
      const review = buildReview(dir, { minSeverity: severity(q.get('min')) });
      return { body: review.body, comments: review.comments, summary_only: review.summaryOnly, needs_verification: review.needsVerification || [], omitted: review.omitted, refactor_comments: review.refactorComments };
    }],
    ['POST', /^\/api\/prs\/([^/]+)\/findings\/([A-Za-z0-9._-]+)\/reject$/, (m, q, body) => {
      if (m[1].includes('~')) throw data.httpError(409, 'Reviewer sessions are local only. Start a new review to change the input.');
      const { dir } = data.prDirFromId(m[1]);
      const reason = String(body.reason || '').trim();
      if (!reason) throw data.httpError(400, 'a reason is needed: it is shown when a similar finding comes back');
      let kind;
      if (body.kind !== undefined && body.kind !== '') {
        kind = String(body.kind).trim();
        if (!memory.REJECTION_KINDS.includes(kind)) {
          throw data.httpError(400, `rejection kind must be one of ${memory.REJECTION_KINDS.join(', ')}`);
        }
      }
      try {
        const rejected = feedback.rejectFinding(dir, m[2], { reason: reason.slice(0, 500), ...(kind ? { kind } : {}), source: who });
        cache.invalidate('insights:');
        return rejected;
      } catch (err) {
        throw data.httpError(400, err.message);
      }
    }],
    ['GET', /^\/api\/prs\/([^/]+)\/judgements$/, m => {
      const {dir}=data.prDirFromId(m[1]);
      return require('../lib/judgements').list(dir);
    }],
    ['POST', /^\/api\/prs\/([^/]+)\/judgements$/, (m,q,body) => {
      const {dir}=data.prDirFromId(m[1]);
      try { return require('../lib/judgements').record(dir,body,'dashboard'); }
      catch (err) { throw data.httpError(err.code==='EEXIST'||/^Stale/.test(err.message)?409:400,err.message); }
    }],
    ['POST', /^\/api\/prs\/([^/]+)\/feedback$/, (m) => {
      if (m[1].includes('~')) throw data.httpError(409, 'Reviewer sessions are local only. Start a new review to change the input.');
      const { dir } = data.prDirFromId(m[1]);
      try {
        const back = feedback.readBack(dir, { api: githubApi, graphql: githubApi === github.apiGet ? github.graphql : null });
        cache.invalidate('insights:');
        return back;
      } catch (err) {
        throw data.httpError(400, err.message);
      }
    }],
    ['GET', /^\/api\/acceptance$/, () => insightsCached('acceptance', () => feedback.acceptanceStats())],
    ['GET', /^\/api\/watch$/, () => {
      const w = require('../lib/watch');
      return { enabled: process.env.ARW_WATCH === 'on', interval_s: Number(process.env.ARW_WATCH_INTERVAL) || 300, repos: w.watchedRepos(), state: w.loadState() };
    }],
    ['POST', /^\/api\/watch\/poll$/, () => require('../lib/watch').pollOnceAsync({ enqueue: watchEnqueue })],
    ['GET', /^\/api\/checklist\/proposals$/, () => insightsCached('proposals', () => require('../lib/checklist-mining').mineChecklist())],
    ['POST', /^\/api\/checklist\/accept$/, (m, q, body) => {
      try {
        const accepted = require('../lib/checklist-mining').acceptProposal(String(body.id || ''), { text: body.text ? String(body.text) : undefined, category: body.category ? String(body.category) : undefined });
        cache.invalidate('insights:');
        return accepted;
      } catch (err) {
        throw data.httpError(400, err.message);
      }
    }],
    ['GET', /^\/api\/review-costs$/, (m, q) => data.reviewCosts(insightDays(q))],
    ['GET', /^\/api\/retro$/, (m, q) => {
      const sinceDays = insightDays(q);
      // A "last N days" window moves with the clock, not only with the files.
      return insightsCached(`retro:${sinceDays || 'all'}`, () => require('../lib/retro').retrospective({ sinceDays }), { maxAgeMs: 10 * 60 * 1000 });
    }],
    ['GET', /^\/api\/evals$/, async () => {
      const evals = require('../lib/eval');
      const dir = evals.evalDir();
      const cases = await cache.cachedAsync(`evals:cases:${dir}`, () => evalCasesSignature(dir), async () => (await evals.loadCasesAsync()).map((c) => ({ id: c.id, repo: c.repo, expected: (c.expected || []).length, not_expected: (c.not_expected || []).length, errors: c.errors })));
      const runs = cache.cached(`evals:runs:${dir}`, () => evalRunsSignature(dir), () => evals.listRuns());
      return { dir, cases, runs };
    }],
    ['GET', /^\/api\/evals\/compare$/, (m, q) => evalCall(() => require('../lib/eval').compare(String(q.get('a') || ''), String(q.get('b') || '')))],
    ['GET', /^\/api\/evals\/([A-Za-z0-9._-]+)\/audit$/, (m) => evalCall(() => require('../lib/eval').auditEvalRun(m[1]))],
    ['GET', /^\/api\/evals\/([A-Za-z0-9._-]+)$/, (m) => evalCall(() => require('../lib/eval').loadRun(m[1]))],
    ['POST', /^\/api\/evals\/run$/, (m, q, body) => {
      const args = ['eval', 'run'];
      const ids = Array.isArray(body.cases) ? body.cases.map(String).filter((c) => /^[A-Za-z0-9._-]+$/.test(c)) : [];
      if (ids.length) args.push('--case', ids.join(','));
      if (body.label && /^[A-Za-z0-9._-]{1,40}$/.test(String(body.label))) args.push('--label', String(body.label));
      if (body.config && Object.keys(require('../lib/eval').CONFIGS).includes(String(body.config))) args.push('--config', String(body.config));
      return queue.enqueue({ kind: 'eval', title: `eval${body.label ? ` ${body.label}` : ''}`, args, target: { type: 'eval' } });
    }],
    ['POST', /^\/api\/evals\/([A-Za-z0-9._-]+)\/rescore$/, (m) => evalCall(() => {
      const card = require('../lib/eval').rescore(m[1]);
      cache.invalidate('evals:');
      return card;
    })],
    ['POST', /^\/api\/evals\/([A-Za-z0-9._-]+)\/label$/, (m, q, body) => evalCall(() => {
      const labelled = require('../lib/eval').labelFinding({
        runId: m[1],
        caseId: String(body.case || ''),
        findingId: String(body.finding || ''),
        as: String(body.as || ''),
        linkTo: body.to ? String(body.to) : undefined,
        repeat: body.repeat != null && body.repeat !== '' ? Number(body.repeat) : null,
      });
      cache.invalidate('evals:');
      return labelled;
    })],
    ['GET', /^\/api\/memory$/, () => memory.loadMemory().entries.slice().reverse()],
    ['POST', /^\/api\/memory\/(RJ-[0-9a-f]+)\/forget$/, (m) => {
      if (!memory.forget(m[1])) throw data.httpError(404, 'no such memory entry');
      cache.invalidate('insights:');
      return { forgotten: m[1] };
    }],
    ['POST', /^\/api\/prs\/([^/]+)\/publish$/, (m, q, body) => {
      if (m[1].includes('~')) throw data.httpError(409, 'Reviewer sessions are local only. Start a new review to change the input.');
      const { repo, pr } = data.prDirFromId(m[1]);
      return queue.enqueue({ kind: 'publish', title: `${repo}#${pr}`, args: ['publish', '--repo', repo, '--pr', String(pr), '--min-severity', severity(body.minSeverity)], target: { type: 'pr', id: m[1] } });
    }],

    ['GET', /^\/api\/tickets\/([^/]+)$/, (m) => data.ticketDetail(m[1])],
    ['POST', /^\/api\/tickets$/, (m, q, body) => {
      if (body.key === undefined || body.key === '') {
        const text = checkSpecText(body.text);
        const repo = body.repo ? knownRepo(String(body.repo)) : '';
        const key = pastedSpec.reference(repo, 0, text);
        const args = ['ticket', key, '--from-file', pastedSpec.save(key, text)];
        if (repo) args.push('--repo', repo);
        return queue.enqueue({ kind: 'ticket', title: key, args, target: { type: 'ticket', key } });
      }
      const key = checkKey(String(body.key));
      const args = ['ticket', key];
      if (body.text && String(body.text).trim()) {
        const file = path.join(ensureDir(data.ticketDirFromKey(key)), 'input-ticket.md');
        writeFileAtomic(file, String(body.text));
        args.push('--from-file', file);
      }
      if (body.repo) args.push('--repo', knownRepo(String(body.repo)));
      return queue.enqueue({ kind: 'ticket', title: key, args, target: { type: 'ticket', key } });
    }],
    ['POST', /^\/api\/tickets\/([^/]+)\/advance$/, (m, q, body) => {
      const key = checkKey(m[1]);
      const args = ['ticket', key];
      if (body.repo) args.push('--repo', knownRepo(String(body.repo)));
      if (body.redo) args.push('--redo', ['intake', 'requirements', 'spec', 'analysis'].includes(body.redo) ? body.redo : 'spec');
      return queue.enqueue({ kind: 'ticket', title: key, args, target: { type: 'ticket', key } });
    }],
    ['POST', /^\/api\/tickets\/([^/]+)\/gate$/, (m, q, body) => {
      const dir = data.ticketDirFromKey(m[1]);
      if (String(body.gate || 'SPEC') !== 'SPEC') throw data.httpError(400, 'the ticket gate is SPEC');
      const decision = decisionOf(body);
      // A rejection note is the feedback the next spec attempt is built from.
      if (decision === 'rejected' && !String(body.note || '').trim()) throw data.httpError(400, 'say what is wrong: the note is fed back to the next spec attempt');
      const forPr = decision === 'approved' ? String(body.for_pr || '').trim() : '';
      if (forPr && !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+#[1-9]\d*$/.test(forPr)) throw data.httpError(400, 'Expected owner/repo#number');
      if (typeof body.expected !== 'string' || !/^[0-9a-f]{64}$/.test(body.expected))
        throw data.httpError(400, 'SPEC version required. Reload before deciding.');
      const file = path.join(dir, 'spec.json');
      if (!fs.existsSync(file)) throw data.httpError(409, 'This SPEC is no longer available.');
      try {
        return require('../lib/review-owner').withOwner(dir, 'spec-gate', () =>
          recordGate(dir, 'SPEC', decision, { by: who, note: String(body.note || ''), forPr, expected: body.expected }));
      } catch (err) {
        if (err.code === 'SPEC_CHANGED') throw data.httpError(409, err.message);
        if (!fs.existsSync(file)) throw data.httpError(409, 'This SPEC is no longer available.');
        if (fs.existsSync(path.join(dir, 'owner.lock'))) throw data.httpError(409, 'This ticket is busy. Check Jobs before trying again.');
        throw err;
      }
    }],
    // Onboarding sessions: the engine's questions answered from the page.
    ...require('./onboard-api').routes({ executor, onboardFn }),
  ];

  function decisionOf(body) {
    if (body.decision === 'approved' || body.decision === 'rejected') return body.decision;
    throw data.httpError(400, 'decision must be approved or rejected');
  }

  function severity(v) {
    return ['P1', 'P2', 'P3', 'P4'].includes(v) ? v : 'P3';
  }

  // Server-Sent Events: the job's log as it is written, its status changes,
  // and an "end" event once it finished and the whole log was sent.
  function streamJob(req, res, id, from) {
    if (!queue.get(id)) return send(res, 404, { error: 'no such job' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Connection: 'keep-alive' });
    let offset = from;
    let lastStatus = null;
    let closed = false;
    const emit = (event, payload) => res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    const stop = () => {
      closed = true;
      clearInterval(timer);
      clearInterval(heartbeat);
    };
    const tick = () => {
      if (closed) return;
      const job = queue.get(id);
      const chunk = queue.readLog(id, offset);
      if (chunk.text) emit('log', { text: chunk.text, offset: chunk.next });
      offset = chunk.next;
      if (job.status !== lastStatus) {
        lastStatus = job.status;
        emit('status', job);
      }
      if (!['queued', 'running'].includes(job.status) && (!chunk.size || offset >= chunk.size)) {
        emit('end', { status: job.status, exit_code: job.exit_code });
        stop();
        res.end();
      }
    };
    const timer = setInterval(tick, 400);
    const heartbeat = setInterval(() => !closed && res.write(': ping\n\n'), 15000);
    req.on('close', stop);
    tick();
    return undefined;
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHosts.has(req.headers.host || '')) return send(res, 421, { error: 'unexpected Host header' });
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8').replace('__ARW_TOKEN__', token);
        return send(res, 200, html, 'text/html; charset=utf-8');
      }
      if (req.method === 'GET' && STATIC[url.pathname]) {
        return send(res, 200, fs.readFileSync(path.join(PUBLIC, url.pathname.slice(1)), 'utf8'), `${STATIC[url.pathname]}; charset=utf-8`);
      }
      if (req.method !== 'GET') {
        if (demoMode) return send(res, 403, { error: 'demo mode is read-only: publishing, gates, and model runs are disabled' });
        const origin = req.headers.origin;
        if (origin && !allowedHosts.has(origin.replace(/^https?:\/\//, ''))) return send(res, 403, { error: 'cross-origin write rejected' });
        const given = String(req.headers['x-arw-token'] || '');
        if (given.length !== token.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token))) return send(res, 403, { error: 'missing or wrong token' });
      }
      if (demoMode && req.method === 'GET' && url.pathname.startsWith('/api/')) {
        if (demoSafeRoutes.has(url.pathname)) {
          return send(res, 200, demoSafeRoutes.get(url.pathname)());
        }
        if (!demoReadAllowlist.some((re) => re.test(url.pathname))) {
          return send(res, 403, { error: 'endpoint disabled in demo mode' });
        }
      }
      const stream = req.method === 'GET' && url.pathname.match(/^\/api\/jobs\/([\w-]+)\/stream$/);
      if (stream) return streamJob(req, res, stream[1], Number(url.searchParams.get('from')) || 0);
      for (const [method, re, handler] of routes) {
        const m = url.pathname.match(re);
        if (!m || method !== req.method) continue;
        const body = method === 'GET' ? {} : await readBody(req);
        const result = await handler(m, url.searchParams, body, res);
        if (method !== 'GET') sidebar.invalidate();
        return send(res, 200, result);
      }
      return send(res, 404, { error: 'not found' });
    } catch (err) {
      if (res.destroyed) return;
      const status = httpStatusOf(err);
      return send(res, status, { error: status === 500 ? `internal error: ${err.message}` : err.message });
    }
  });
  // Keep idle connections open longer than a client keeps them for reuse:
  // with Node's 5 s default, a socket the browser (or fetch) reuses can be
  // closed by the server at the same moment ("fetch failed", seen in CI on
  // Windows / Node 20). close() still drops idle connections.
  server.once('listening', () => {
    const addr = server.address();
    if (addr && typeof addr === 'object' && addr.port) {
      allowedHosts.add(`127.0.0.1:${addr.port}`);
      allowedHosts.add(`localhost:${addr.port}`);
    }
  });
  server.once('close', details.close);
  server.once('close', sidebar.close);
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.queue = queue;
  server.watchEnqueue = watchEnqueue;
  return server;
}

function startDashboard({ port = 8787, open = true, demoMode = false } = {}) {
  const server = createServer({ port, demoMode });
  // Watcher: checked every minute so Settings changes apply without a
  // restart; polls only when ARW_WATCH=on and the interval has passed.
  // Never run the watcher in demo mode.
  let lastPoll = 0;
  if (!demoMode) {
    const watchTimer = setInterval(() => {
      if (process.env.ARW_WATCH !== 'on') return;
      const every = Math.max(60, Number(process.env.ARW_WATCH_INTERVAL) || 300) * 1000;
      if (Date.now() - lastPoll < every) return;
      lastPoll = Date.now();
      require('../lib/watch').pollOnceAsync({ enqueue: server.watchEnqueue, log: (m) => process.stderr.write(`${m}\n`) }).catch((err) => {
        process.stderr.write(`watch: ${err.message}\n`);
      });
    }, 60000);
    watchTimer.unref();
  }
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const boundPort = server.address().port;
      const url = `http://127.0.0.1:${boundPort}/`;
      process.stderr.write(`${demoMode ? 'demo dashboard (read-only)' : 'dashboard'}: ${url} (loopback only; Ctrl+C to stop)\n`);
      if (open) {
        try {
          if (process.platform === 'win32') execFileSync('cmd', ['/c', 'start', '', url], { stdio: 'ignore' });
          else if (process.platform === 'darwin') execFileSync('open', [url], { stdio: 'ignore' });
          else execFileSync('xdg-open', [url], { stdio: 'ignore' });
        } catch {
          /* no browser available; the URL is printed */
        }
      }
      resolve(server);
    });
  });
}

module.exports = { createServer, startDashboard, httpStatusOf, ROOT };
