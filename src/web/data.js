'use strict';
// Read models for the dashboard: everything comes from run directories on
// disk, so the UI shows exactly what the CLI produced.
const fs = require('node:fs');
const path = require('node:path');
const { readJsonIfExists, sha256, sha256Value } = require('../lib/util');
const { RUNS, ticketDir, prDir, gateState, GATES } = require('../lib/runs');
const { revisionDir } = require('../lib/freeze');
const { packetRel } = require('../lib/driver');
const { reviewItemsEntry, specAnswers } = require('../lib/spec-evidence');
const { trustTierOf } = require('../lib/outcome');
const { loadRefactor } = require('../lib/refactor');
const { loadAdvice } = require('../lib/solution-advisor');
const git = require('../lib/git');
const memory = require('../lib/memory');
const { isAsked } = require('../lib/impact-checks');
const { TEST } = require('../lib/viewpoint-checks');
const cache = require('./cache');

const PR_ID = /^[A-Za-z0-9._-]+__[A-Za-z0-9._-]+__\d+$/;
const TICKET_KEY = /^[A-Z][A-Z0-9]+-\d+$/;

function prDirFromId(id) {
  const [base, attempt, extra] = id.split('~');
  if (!PR_ID.test(base) || extra !== undefined || attempt !== undefined && !/^[a-f0-9]{32}$/.test(attempt)) throw httpError(400, 'bad run id');
  const last = base.lastIndexOf('__');
  const repo = base.slice(0, last).replace('__', '/');
  const pr = Number(base.slice(last + 2));
  const root = prDir(repo, pr);
  return { dir: attempt ? require('../lib/reviewer-session').attemptDir(root, attempt) : root, repo, pr, attempt };
}

function ticketDirFromKey(key) {
  if (!TICKET_KEY.test(key)) throw httpError(400, 'bad ticket key');
  return ticketDir(key);
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function currentValidation(dir) {
  const pointer = readJsonIfExists(path.join(dir, 'review', 'context.json'));
  if (!pointer) return null;
  return readJsonIfExists(path.join(revisionDir(dir, pointer.context_id), 'validation.json'));
}

// Execution and verification are different questions (D3): a run can execute
// every required unit and still leave unverified work. Keep the three counts
// separate so the home table and the review header cannot show a green pass
// while any of them is non-zero.
function verificationCounts(validation, synthesis) {
  if (!validation) return { unverified: 0, cannot_determine: 0, gaps: 0 };
  return {
    unverified: synthesis && Array.isArray(synthesis.unverified) ? synthesis.unverified.length : 0,
    cannot_determine: (validation.items || []).filter((item) => item.result === 'cannot_determine').length,
    gaps: (validation.gaps || []).length,
  };
}

function countBySeverity(findings, aliased = new Set()) {
  const out = { P1: 0, P2: 0, P3: 0, P4: 0, withdrawn: 0 };
  for (const f of findings || []) {
    if (f.state === 'withdrawn') out.withdrawn += 1;
    else if (f.rebuttal_calibration) out.needs_verification = (out.needs_verification || 0) + 1;
    else if (f.review_visible || (!aliased.has(f.id) && f.canonical !== false)) out[f.severity] += 1;
  }
  return out;
}

// One ticket's row for the sidebar (null when it has no run.json).
function ticketSummary(tdir, key) {
  const run = readJsonIfExists(path.join(tdir, key, 'run.json'));
  if (!run) return null;
  const stages = run.stages || {};
  const spec = readJsonIfExists(path.join(tdir, key, 'spec.json'));
  const state = ticketState(path.join(tdir, key), stages, spec);
  return {
    key,
    state,
    items: spec ? spec.review_items.length : state === 'LIGHTWEIGHT_READY' ? stages.spec.items : 0,
    clean: spec ? spec.clean : null,
    updated_at: latest(Object.values(stages).map((s) => s.at)) || run.created_at,
  };
}

// Only separate the exact suffix written by local-review for two immutable
// revisions. Keep the original title for search, exports and named refs.
function rangeSummary(identity) {
  const {local, title, head_sha:head, base_sha:base, base_ref:ref} = identity || {};
  const sha = s => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
  if (local?.mode !== 'range' || !sha(head) || !sha(base) || ref !== base ||
      local.base !== base || typeof title !== 'string') return {};
  const suffix = ' (' + head.slice(0,12) + ' vs ' + base + ')';
  if (!title.endsWith(suffix)) return {};
  const subject = title.slice(0,-suffix.length);
  return subject.trim() ? {range:{subject,head:head.slice(0,12),base:base.slice(0,12)}} : {};
}

// One PR's row for the sidebar (null when it has no run.json or identity).
function prSummary(pdir, id, dir = path.join(pdir, id)) {
  const run = readJsonIfExists(path.join(dir, 'run.json'));
  if (!run || !run.identity) return null;
  const receipt = id.includes('~') ? require('../lib/reviewer-proof').view(dir) : null;
  const v = receipt && !receipt.digest ? null : currentValidation(dir);
  const synthesis = v && readJsonIfExists(path.join(revisionDir(dir,v.context_id),'synthesis.json'));
  const verification = verificationCounts(v, synthesis);
  const aliases = v?.synthesis?.valid ? synthesis?.aliases || [] : [];
  return {
    id,
    repo: run.identity.repo,
    pr: run.identity.pr,
    title: run.identity.title,
    ...(!receipt && rangeSummary(run.identity)),
    ticket: run.identity.ticket || null,
    status: receipt ? (receipt.status === 'completed' ? 'EXECUTED_PASS' : receipt.status.toUpperCase()) : v ? v.status : (run.phases && run.phases.batch && run.phases.batch.status) || 'NOT_RUN',
    validated: Boolean(v),
    recommendation: v ? v.recommendation : null,
    complete: v ? v.complete : null,
    counts: v ? countBySeverity(v.findings, new Set(aliases.map(a => a.id))) : null,
    unverified: verification.unverified,
    cannot_determine: verification.cannot_determine,
    gaps: verification.gaps,
    // A limitation belongs to a finding, not an unreviewed coverage item.
    evidence_limitations: v?.evidence_gaps?.length || 0,
    usage: receipt ? require('./reviewer-metrics').reviewerMetrics(dir, receipt.status === 'unconfirmed') :
      v && v.usage ? { calls: v.usage.calls + ((v.usage.plan && v.usage.plan.calls) || 0), tokens_in: v.usage.input_tokens + ((v.usage.plan && v.usage.plan.input_tokens) || 0), tokens_out: v.usage.output_tokens + ((v.usage.plan && v.usage.plan.output_tokens) || 0), elapsed_ms: v.usage.elapsed_ms } : null,
    updated_at: receipt?.at || latest(Object.values(run.phases || {}).map((p) => p.at)) || run.created_at,
  };
}

// The context a run's review/context.json points at: a few bytes, read again
// only when the pointer file changes.
const pointerMemo = new Map();
function contextIdOf(dir) {
  const file = path.join(dir, 'review', 'context.json');
  const stat = cache.statKey(file);
  if (stat === '-') return null;
  const memo = pointerMemo.get(file);
  if (memo && memo.stat === stat) return memo.id;
  const pointer = readJsonIfExists(file);
  const id = (pointer && pointer.context_id) || null;
  pointerMemo.set(file, { stat, id });
  return id;
}

// The sidebar lists every run on every refresh. A run's row is kept while
// the files it is made of keep their modification times (the run, the context
// pointer, the validation and the synthesis it points at; for a ticket the
// run, the spec, the extracted requirements and the gate), so only a
// changed run is read again.
function listRuns() {
  const tickets = [];
  const prs = [];
  const tdir = path.join(RUNS, 'tickets');
  if (fs.existsSync(tdir)) {
    for (const key of fs.readdirSync(tdir).filter((k) => TICKET_KEY.test(k))) {
      const dir = path.join(tdir, key);
      const row = cache.cached(`runs:ticket:${dir}`, () => cache.filesSig([
        path.join(dir, 'run.json'), path.join(dir, 'spec.json'), path.join(dir, 'gates', 'SPEC.json'),
        path.join(dir, 'requirements.json'), path.join(dir, 'spec-lightweight.md'),
      ]), () => ticketSummary(tdir, key));
      if (row) tickets.push(row);
    }
  }
  const pdir = path.join(RUNS, 'prs');
  if (fs.existsSync(pdir)) {
    for (const id of fs.readdirSync(pdir).filter((n) => PR_ID.test(n))) {
      const dir = path.join(pdir, id);
      const signature = () => {
        const ctx = contextIdOf(dir);
        const rev = ctx ? revisionDir(dir, ctx) : null;
        return cache.filesSig([path.join(dir, 'run.json'), path.join(dir, 'review', 'context.json'), rev && path.join(rev, 'validation.json'), rev && path.join(rev, 'synthesis.json')]);
      };
      const row = cache.cached(`runs:pr:${dir}`, signature, () => prSummary(pdir, id));
      if (row) prs.push(row);
      const current = path.join(dir, 'reviewer', 'current.json');
      if (fs.existsSync(current)) {
        try {
          const attempt = readJsonIfExists(current).id;
          const latestId = id + '~' + attempt;
          const summary = prSummary(pdir, latestId, prDirFromId(latestId).dir);
          if (summary) prs.push({ ...summary, reviewer: true, title: 'Reviewer · ' + summary.title });
        } catch {
          prs.push({ id, title: 'Reviewer session unreadable', status: 'INTERRUPTED', validated: false, complete: false });
        }
      }
    }
  }
  const byDate = (a, b) => String(b.updated_at).localeCompare(String(a.updated_at));
  return { tickets: tickets.sort(byDate), prs: prs.sort(byDate) };
}

// Read one current validation per ordinary review, on demand. A context
// can change while this request is in flight. Never combine generations.
function savedCost(dir, id, since, target = null) {
  const files = [path.join(dir,'run.json'),path.join(dir,'review','context.json')];
  const initial = cache.filesSig(files);
  const run = readJsonIfExists(files[0]);
  if (!run) return null;
  const at = latest(Object.values(run.phases || {}).map(p => p?.at)) || run.created_at;
  if (since && (!at || !Number.isFinite(Date.parse(at)))) return {id,reason:'Review date unavailable'};
  if (since && at < since) return null;
  const identity = run.identity;
  if (target && (run.kind !== 'pr-review' || run.payment_data === 'restricted' ||
      identity?.repo !== target.repo || identity.pr !== target.pr || identity.local != null || identity.reviewer))
    return null;
  if (typeof identity?.repo !== 'string' || !identity.repo.includes('/') || !Number.isSafeInteger(identity.pr) ||
      (identity.local != null && typeof identity.local.mode !== 'string') ||
      identity.repo.replace('/', '__') + '__' + identity.pr !== id)
    return {id,reason:'Review identity unavailable'};
  const pointer = readJsonIfExists(files[1]);
  const context = pointer?.context_id;
  if (typeof context !== 'string' || !/^[a-f0-9]{16}$/.test(context)) return {id,reason:'No current context'};
  const revision = revisionDir(dir,context);
  const inputs = ['context.json','validation.json','receipts.json'].map(name => path.join(revision,name));
  inputs.push(path.join(dir,'plan-work','receipts.json'));
  const signature = cache.filesSig(inputs);
  const read = () => {
    const frozen = readJsonIfExists(inputs[0]);
    if (frozen?.context_id !== context || frozen.context_digest !== pointer.context_digest ||
        frozen.context_digest?.slice(0,16) !== context) return {reason:'Context no longer matches'};
    // Older restricted runs marked the frozen execution manifest only.
    if (target && frozen.execution?.payment_data === 'restricted') return null;
    const validation = readJsonIfExists(inputs[1]);
    if (target && (frozen.project !== target.repo || !validation ||
        require('../lib/artifacts').validationDigest(validation) !== run.validation_sha256)) return null;
    return require('./pr-cost').reviewCostRow(dir, revision, validation, frozen, identity, { preview: !!target });
  };
  // A manual size check reads one PR afresh. Keep its extra fields out of Insights.
  const row = target ? read() : cache.cached('review-cost:'+dir, () => initial+'|'+context+'|'+signature, read);
  if (initial !== cache.filesSig(files) || signature !== cache.filesSig(inputs))
    return {id,reason:'Changed while reading. Refresh to try again.'};
  return {id,...row};
}

// Cost history is optional. A damaged or private review must not break GitHub size checks.
function savedPrCost(repo, pr) {
  try {
    if (require('../lib/payment-data').restricted() || !Number.isSafeInteger(pr) || pr < 1 ||
        !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repo)) return;
    const dir = prDir(repo, pr), id = path.basename(dir);
    if (prDirFromId(id).repo !== repo || !fs.lstatSync(dir).isDirectory()) return;
    const row = savedCost(dir, id, null, {repo, pr});
    if (row?.head) return row;
  } catch { /* unavailable */ }
}

async function reviewCosts(sinceDays) {
  const base = path.join(RUNS,'prs');
  if (!fs.existsSync(base)) return [];
  const since = sinceDays ? new Date(Date.now()-sinceDays*86400000).toISOString() : null;
  const rows = [];
  for (const entry of await fs.promises.readdir(base,{withFileTypes:true})) {
    const id = entry.name;
    if (!entry.isDirectory() || !PR_ID.test(id)) continue;
    await new Promise(resolve => setImmediate(resolve));
    try {
      const row = savedCost(path.join(base,id),id,since);
      if (row) rows.push(row);
    } catch {
      rows.push({id,reason:'Unreadable review'});
    }
  }
  return rows;
}

function latest(dates) {
  return dates.filter(Boolean).sort().pop() || null;
}

// A single damaged extraction must not prevent listing unrelated reviews.
// Keep formal SPEC decisions independent of the latest extraction.
function savedRequirements(dir) {
  let req;
  try {
    req = readJsonIfExists(path.join(dir, 'requirements.json'));
  } catch {
    return null;
  }
  if (!Array.isArray(req?.items) || (req.ticket && req.ticket !== path.basename(dir))) return null;
  return req.items.every(i => typeof i?.then === 'string' && i.then.trim()) ? req : null;
}

function ticketState(dir, stages, spec, requirements) {
  if (stages.ready) return 'READY';
  const failed = Object.entries(stages).find(([, s]) => /FAIL|BLOCKED/.test(s.status));
  if (failed) return `${failed[0]}: ${failed[1].status}`;
  if (stages.spec && stages.spec.status === 'EXECUTED_PASS' && !stages.analysis) {
    // A PR review stops at the approved spec (no analysis): approved, not waiting.
    const g = safeGate(dir, 'SPEC');
    return g && g.decision === 'approved' && g.valid ? 'SPEC_APPROVED' : 'AWAIT_GATE_SPEC';
  }
  // The lightweight pipeline finishes without a formal SPEC or an approval.
  // Count the saved criteria only when the completed stages still agree.
  const stage = stages.spec;
  if (!spec && stage?.status === 'SKIPPED' && stage.mode === 'lightweight') {
    const req = requirements === undefined ? savedRequirements(dir) : requirements;
    if (stage.items > 0 && req?.items.length === stage.items && stages.requirements?.status === 'EXECUTED_PASS' &&
        stages.requirements.items === stage.items && fs.existsSync(path.join(dir, 'spec-lightweight.md'))) return 'LIGHTWEIGHT_READY';
    return 'REQUIREMENTS_UNAVAILABLE';
  }
  return 'IN_PROGRESS';
}

function safeGate(dir, gate) {
  try {
    return gateState(dir, gate);
  } catch {
    return null;
  }
}

// The spec a PR review is graded by: its ticket's, or the intent derived from
// the PR when it has no ticket (pr-intent.js). Which ticket, where it stands,
// its gate and spec numbers, or why deriving it failed.
function prIntent(identity) {
  const named = identity.ticket && identity.ticket_source !== 'pr' && fs.existsSync(path.join(ticketDir(identity.ticket), 'run.json')) ? identity.ticket : null;
  const key = identity.ticket_source === 'pr' ? identity.ticket : named || identity.intent_ticket || identity.ticket;
  if (!key && !identity.intent_error) return null;
  const source = identity.ticket_source === 'pr' || (!named && key && key === identity.intent_ticket) ? 'pr' : 'ticket';
  const out = { key: key || null, source, state: null, gate: null, stats: null, questions: 0, error: identity.intent_error || null };
  const dir = key ? ticketDir(key) : null;
  const run = dir ? readJsonIfExists(path.join(dir, 'run.json')) : null;
  if (!run) return out;
  const spec = readJsonIfExists(path.join(dir, 'spec.json'));
  const g = safeGate(dir, 'SPEC');
  return { ...out, state: ticketState(dir, run.stages || {}, spec), gate: g ? { decision: g.decision, valid: g.valid } : null, stats: spec ? spec.stats : null, questions: spec ? spec.questions.length : 0 };
}

function ticketDetail(key) {
  const dir = ticketDirFromKey(key);
  const run = readJsonIfExists(path.join(dir, 'run.json'));
  if (!run) throw httpError(404, 'no such ticket run');
  const gates = {};
  for (const g of Object.keys(GATES).filter((n) => GATES[n].kind === 'ticket')) {
    try {
      const s = gateState(dir, g);
      gates[g] = { for_pr: s.record?.for_pr, decision: s.decision, valid: s.valid, by: s.record && s.record.by, at: s.record && s.record.at, note: s.record && s.record.note };
    } catch (err) {
      gates[g] = { decision: 'UNAVAILABLE', valid: false, error: err.message };
    }
  }
  const evidence = fs.existsSync(path.join(dir, 'ticket-evidence.md')) ? fs.readFileSync(path.join(dir, 'ticket-evidence.md'), 'utf8') : null;
  const handoff = fs.existsSync(path.join(dir, 'handoff.md')) ? fs.readFileSync(path.join(dir, 'handoff.md'), 'utf8') : null;
  // Parse and fingerprint the same read, even if a rebuild replaces the file.
  const specFile = path.join(dir, 'spec.json');
  const bytes = fs.existsSync(specFile) ? fs.readFileSync(specFile) : null;
  const requirements = savedRequirements(dir);
  return {
    key,
    state: ticketState(dir, run.stages || {}, bytes, requirements),
    stages: run.stages || {},
    gates,
    evidence,
    handoff,
    requirements,
    requirements_version: requirements ? sha256Value(requirements) : null,
    spec: bytes ? JSON.parse(bytes.toString('utf8')) : null,
    spec_version: bytes ? sha256(bytes) : null,
    analysis: readJsonIfExists(path.join(dir, 'analysis.json')),
    usage: sumReceipts(readJsonIfExists(path.join(dir, 'work', 'receipts.json'), {})),
  };
}

function sumReceipts(receipts) {
  const u = { calls: 0, repair_calls: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, elapsed_ms: 0 };
  for (const list of Object.values(receipts)) {
    for (const r of list) {
      u.calls += 1;
      if (r.mode === 'repair') u.repair_calls += 1;
      u.elapsed_ms += r.elapsed_ms || 0;
      for (const k of ['input_tokens', 'cached_input_tokens', 'output_tokens']) u[k] += (r.usage && r.usage[k]) || 0;
    }
  }
  return u;
}

// The tail of a run's driver log: what happened, also for runs started from
// a terminal (no dashboard job log).
const DRIVER_LOG_TAIL = 200 * 1024;
function prDriverLog(id) {
  const { dir } = prDirFromId(id);
  const file = path.join(dir, 'review', 'driver.log');
  if (!fs.existsSync(file)) return { text: '', truncated: false };
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - DRIVER_LOG_TAIL);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    // Start at a whole line.
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    return { text, truncated: start > 0 };
  } finally {
    fs.closeSync(fd);
  }
}

// The viewpoint matrix for the dashboard: rows in checklist order with
// their text, columns in unit order, and each cell's evidence from the
// packet that answered it. null for a run from before the matrix.
function viewpointView(checks, packets, checklistText) {
  if (!checks || !checks.length) return null;
  const text = new Map();
  for (const m of String(checklistText || '').matchAll(/^\s*-\s*((?:CK|PRJ)-[A-Z]+-[0-9]+):\s*(.*)$/gm)) if (!text.has(m[1])) text.set(m[1], m[2].trim());
  const order = [...text.keys()];
  const ids = [...new Set(checks.map((c) => c.viewpoint))].sort((a, b) => (order.indexOf(a) + 1 || 1e9) - (order.indexOf(b) + 1 || 1e9) || a.localeCompare(b));
  const tally = {};
  for (const c of checks) tally[c.verdict] = (tally[c.verdict] || 0) + 1;
  const cells = checks.map((c) => {
    const p = packets.find((x) => x.unit_id === c.unit_id && x.role === c.role);
    const answer = p && (p.packet.viewpoint_verdicts || []).find((v) => v.viewpoint === c.viewpoint);
    return { ...c, evidence: answer ? answer.evidence : [] };
  });
  return { viewpoints: ids.map((id) => ({ id, text: text.get(id) || '' })), units: [...new Set(checks.map((c) => c.unit_id))], tally, cells };
}

// Display only recorded observations. A failed attempt can select files
// without producing a graph, and source-index hits are independent of javac.
function sourceAnalysis(data) {
  const metrics = data?.graph_metrics;
  const j = data?.capabilities?.javac_ast;
  if (!metrics && !j) return null;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  const hits = metrics?.brain_cache_hits, misses = metrics?.brain_cache_misses;
  const index = typeof metrics?.brain_backend === 'string' && metrics.brain_backend.trim() &&
    count(hits) && count(misses) && count(hits + misses) && hits + misses > 0 ? { hits, misses } : null;
  const prepMs = count(metrics?.pre_freeze_ms) ? metrics.pre_freeze_ms : null;
  const impact = data.impact;
  const agrees = (observed, expected) => observed === undefined || observed === expected;
  const consistent = j && agrees(impact?.javac_total, j.total) &&
    [impact, metrics].every(record => agrees(record?.javac_scoped_files, j.selected) &&
      agrees(record?.javac_scope_mode, j.effective));
  let java = null;
  if (consistent && j.status === 'DISABLED' && j.effective === 'none' && j.selected === 0) {
    if (j.reason === 'CONFIG_OFF') java = { status: 'DISABLED' };
    if (j.reason === 'NOT_APPLICABLE' && j.total === 0) java = { status: 'NOT_APPLICABLE' };
  } else if (consistent && count(j.selected) && count(j.total) && j.total > 0 && j.selected <= j.total) {
    const { status, selected, total } = j;
    if (status === 'UNAVAILABLE' && j.effective === 'none' && selected === 0) {
      const last = Array.isArray(j.attempts) && j.attempts.at(-1)?.selected;
      java = { status, selected, total, attempted: count(last) && last <= total ? last : null, cached: null };
    } else if (selected > 0 && !impact?.ast_error && !impact?.error &&
      ((j.effective === 'all' && selected === total && ['PARTIAL', 'AVAILABLE'].includes(status)) ||
       (j.effective === 'scoped' && status === 'PARTIAL'))) {
      const cached = impact?.javac_cached;
      java = { status, selected, total, attempted: null,
        cached: typeof cached === 'boolean' && agrees(metrics?.javac_cached, cached) ? cached : null };
    }
  }
  return { java, index, prepMs };
}

// Keep the saved index breakdown separate from caller checks and related repos.
function indexOmissions(impact) {
  const index = impact.index;
  const s = index?.skipped;
  if (!s || !s.count || ![index.total, index.indexed, s.count, s.cap, s.too_large, s.unreadable]
    .every(n => Number.isSafeInteger(n) && n >= 0) ||
    index.indexed !== impact.scanned || index.total !== index.indexed + s.count ||
    s.count !== s.cap + s.too_large + s.unreadable || !Array.isArray(s.by_dir) ||
    impact.coverage?.gaps?.some(g => g.reason === 'INDEX_SCOPE_LIMIT' && g.skipped !== s.count)) return null;
  const seen = new Set();
  let sum = 0;
  for (const row of s.by_dir) {
    if (typeof row?.dir !== 'string' || !row.dir.trim() || row.dir.length > 4096 || seen.has(row.dir) ||
      !Number.isSafeInteger(row.n) || row.n < 1) return null;
    seen.add(row.dir);
    sum += row.n;
  }
  if (sum !== s.count) return null;
  return { total: index.total, count: s.count, cap: s.cap, too_large: s.too_large,
    unreadable: s.unreadable, groups: s.by_dir.slice(0, 5).map(({dir, n}) => ({dir, n})),
    more: Math.max(0, seen.size - 5) };
}

// The impact view: each changed declaration with its direct call sites, the
// caller checks the reviewers answered (with evidence), and the deeper
// levels that show how far a change reaches. Name-only and other-repository
// edges are listed too, unasked.
function impactView(impact, cells, packets) {
  if (!impact) return null;
  const base = { coverage: impact.coverage, engine: impact.engine || 'structural', scanned: impact.scanned || 0, truncated: Boolean(impact.truncated), related: impact.related || [], ast_error: impact.ast_error || null, ast_notes: impact.ast_notes || [] };
  if (impact.error) return { ...base, error: impact.error, declarations: [], deeper: [], tally: {} };
  const omissions = indexOmissions(impact);
  if (omissions) base.omissions = omissions;
  const { max_edges: limit, dropped_edges: dropped, dropped_resolved: resolved } = impact;
  if (base.truncated && [limit, dropped, resolved].every(Number.isSafeInteger) &&
      limit > 0 && dropped > 0 && resolved >= 0 && resolved <= dropped &&
      !impact.coverage?.gaps?.some(g => g.reason === 'EDGE_LIMIT' && g.dropped !== dropped))
    base.edgeLimit = { limit, dropped, resolved };
  const tally = {};
  for (const c of cells || []) tally[c.verdict] = (tally[c.verdict] || 0) + 1;
  // The same caller can be assigned to several units. Keep each answer
  // bound to its own packet, even when the verdicts disagree.
  const answerKey = (p, id) => JSON.stringify([p.unit_id, p.role, id]);
  const evidence = new Map();
  for (const p of packets) for (const v of p.packet.impact_verdicts || [])
    evidence.set(answerKey(p, v.caller), v.evidence || []);
  const siteKey = e => JSON.stringify([e.repo, e.from.path, e.from.line, e.from.symbol,
    e.to.path, e.to.symbol, e.to.start, e.confidence]);
  const edges = impact.edges || [];
  const declarations = (impact.changed || []).map((d) => ({
    ...d,
    callers: edges.filter((e) => e.level === 1 && e.to.path === d.path && e.to.symbol === d.symbol &&
      (e.to.start == null || e.to.start === (d.start ?? d.lines?.[0]))).map((e) => ({ ...e, check: null })),
  }));
  const sites = new Map();
  for (const d of declarations) for (const e of d.callers) {
    const key = siteKey(e);
    sites.set(key, sites.has(key) ? null : e);
  }
  // The large reviewer can retain direct sites outside graph traversal.
  // Never assign a verdict by order when graph and retained records collide.
  const extras = impact.extra_callers;
  const retained = new Set();
  if (Array.isArray(extras) && extras.length && extras.every(e =>
    e?.level === 1 && e.from?.path && Number.isSafeInteger(e.from.line) && e.from.line > 0 &&
    e.to?.path && e.to.symbol && isAsked(e))) {
    base.retainedCount = extras.length;
    base.retainedChecks = [];
    for (const e of extras) {
      const key = siteKey(e);
      sites.set(key, sites.has(key) ? null : e);
      retained.add(e);
    }
  }
  const unlinkedChecks = [];
  for (const c of cells || []) {
    const check = { ...c, evidence: evidence.get(answerKey(c, c.caller)) || [] };
    const edge = sites.get(siteKey(c));
    if (!edge) unlinkedChecks.push(check);
    else if (retained.has(edge)) base.retainedChecks.push(check);
    else if (!edge.check) edge.check = check;
    else (edge.additionalChecks ??= []).push(check);
  }
  return { ...base, checked: Array.isArray(cells), tally, unlinkedChecks, declarations: declarations.map((d) => ({ ...d, test: TEST.test(d.path), callers: d.callers.map((e) => ({ ...e, asked: isAsked(e) })) })), deeper: edges.filter((e) => e.level > 1) };
}

// While a review runs: the findings of packets already accepted for the
// current context. Each passed the packet validator; none is clustered or
// red-teamed yet, so they are shown apart from the verdict.
const SEV_RANK = { P1: 1, P2: 2, P3: 3, P4: 4 };
function preliminaryFindings(dir, bound = false) {
  const pointer = readJsonIfExists(path.join(dir, 'review', 'context.json'));
  if (!pointer) return null;
  const rev = revisionDir(dir, pointer.context_id);
  const receipts = bound ? readJsonIfExists(path.join(rev,'receipts.json'),{}) : null;
  const root = path.join(rev, 'packets');
  if (!fs.existsSync(root)) return null;
  const findings = [];
  let packets = 0;
  for (const role of fs.readdirSync(root)) {
    const rdir = path.join(root, role);
    if (!fs.statSync(rdir).isDirectory()) continue;
    for (const file of fs.readdirSync(rdir).filter((f) => f.endsWith('.json'))) {
      const full = path.join(rdir,file);
      if (bound) {
        const history = receipts['packets/' + role + '/' + file];
        if (!Array.isArray(history) || !history.some(r => r.output_sha256 === require('../lib/util').sha256File(full))) continue;
      }
      const packet = readJsonIfExists(full);
      if (bound && (!pointer.context_digest || packet?.context_digest !== pointer.context_digest ||
          packet.role !== role || packet.unit_id + '.json' !== file)) continue;
      if (!packet || !Array.isArray(packet.findings)) continue;
      packets += 1;
      const unit = file.replace(/\.json$/, '');
      for (const f of packet.findings) findings.push({ id: f.id, severity: f.severity, title: f.title, unit_id: unit, role, state: 'preliminary', votes: 1, canonical: true, detail: f });
    }
  }
  findings.sort((a, b) => (SEV_RANK[a.severity] || 9) - (SEV_RANK[b.severity] || 9) || a.id.localeCompare(b.id));
  return { packets, findings };
}

// Compact live provisional findings feed while a review is still running
// (or before validation). Always marked provisional so UI keeps them distinct
// from clustered and red-teamed findings.
function prLiveFindings(id) {
  const { dir } = prDirFromId(id);
  const pre = preliminaryFindings(dir, id.includes('~'));
  if (!pre) return { provisional: true, packets: 0, findings: [] };
  return {
    provisional: true,
    packets: pre.packets,
    findings: pre.findings.map((x) => {
      const f = x.detail || {};
      const code = (f.evidence || []).find((e) => e.kind === 'code');
      return {
        id: x.id,
        severity: x.severity,
        category: f.category || 'defect',
        title: x.title,
        unit_id: x.unit_id,
        role: x.role,
        path: code ? code.path : null,
        start_line: code ? code.start_line : null,
        end_line: code ? (code.end_line || code.start_line) : null,
        quote: code && code.quote ? String(code.quote).split('\n')[0].trim().slice(0, 140) : null,
      };
    }),
  };
}

function computePublishSummary(dir, validation, findings, run) {
  const maxPreRaw = Number(process.env.ARW_PREEXISTING_MAX ?? 3);
  const maxPre = Number.isFinite(maxPreRaw) && maxPreRaw >= 0 ? Math.trunc(maxPreRaw) : 3;
  try {
    const rev = require('../lib/publish').dashboardPreview(dir, validation, run);
    const shownPre = (rev.preExisting || []).filter((m) => ['P1', 'P2'].includes(m.severity)).slice(0, maxPre).length;
    return {
      inline: rev.comments.length,
      summary_only: rev.summaryOnly.length,
      needs_verification: rev.needsVerification.length,
      omitted: rev.omitted.length,
      advisory_preexisting: shownPre,
      recommendation: validation.recommendation,
      complete: Boolean(validation.complete),
    };
  } catch {
    const open = (findings || []).filter((f) => f.state !== 'withdrawn' && (f.review_visible || (!f.duplicate_of && f.canonical !== false)));
    const omitted = open.filter((f) => f.publish_action === 'omit').length;
    const blocking = open.filter((f) => f.ui_bucket === 'blocking' && ['P1', 'P2', 'P3'].includes(f.severity) && f.publish_action !== 'omit').length;
    const advPre = open.filter((f) => (f.ui_bucket === 'advisory_preexisting' || f.ui_bucket === 'preexisting') && ['P1', 'P2'].includes(f.severity)).length;
    return {
      inline: blocking,
      summary_only: 0,
      needs_verification: 0,
      omitted,
      advisory_preexisting: Math.min(advPre, maxPre),
      recommendation: validation.recommendation,
      complete: Boolean(validation.complete),
    };
  }
}

function detailFlow(dir, view) {
  if (view && !['summary', 'flows', 'impact', 'workspace'].includes(view)) return undefined;
  try {
    const fg = require('../lib/graph/explorer').readFlow(dir, true);
    if (!fg || !view) return fg;
    if (view === 'workspace') return { graph_v4: fg.graph_v4 && { nodes: fg.graph_v4.nodes } };
    const graph_v4 = Boolean(fg.graph_v4);
    if (view === 'impact') return { graph_v4 };
    const coverage = fg.coverage && {
      status: fg.coverage.status, paths: fg.coverage.paths,
      gaps: [...new Set((fg.coverage.gaps || []).map(g => g.reason))].map(reason => ({ reason })),
    };
    if (view === 'flows') return { ...fg, graph_v4, coverage };
    return { flow_count: (fg.flows?.length || 0) + (fg.witness_flows?.length || 0),
      entrypoints: fg.entrypoints, fanout_mode: fg.fanout_mode, coverage };
  } catch {
    return { flows: [], coverage: { status: 'PARTIAL', gaps: [{ reason: 'INVALID_SNAPSHOT' }] } };
  }
}

// Only the inputs of this validation can explain a review. The ticket may
// have been rebuilt and can reuse the same IDs for different behaviors.
function reviewSpec(dir, validation, bytes, items) {
  const missing = { kind: null, requirements: [], unavailable: 'items' };
  let context;
  try { context = require('../lib/freeze').loadContext(dir); } catch { return missing; }
  const entry = reviewItemsEntry(context, validation, bytes, items);
  if (!entry) return missing;
  const basis = { kind: entry.kind, requirements: [] };
  const source = context.inputs.find(i => i?.id === 'requirements' && i.snapshot === 'inputs/requirements.txt');
  if (!source) return basis;
  try {
    const data = fs.readFileSync(path.join(revisionDir(dir, context.context_id), 'inputs', 'requirements.txt'));
    if (source.kind === entry.kind && sha256(data) === source.sha256) {
      const rows = JSON.parse(data.toString('utf8')).items;
      if (Array.isArray(rows) && rows.every(r => r?.id) && new Set(rows.map(r => r.id)).size === rows.length) {
        // A confirmed rule may refer to an inferred example and vice versa.
        basis.requirements = rows.map(({ id, given, when, then, evidence, kind }) => ({
          id, given, when, then, evidence, ...(kind === 'inferred' ? { kind } : {}),
        }));
        return basis;
      }
    }
  } catch { /* Keep the independently recorded outcomes and notes. */ }
  return { ...basis, unavailable: 'requirements' };
}

// Evidence lives in the accepted packets, not in the shorter validation
// notes. Reuse the exact bytes checked against this validation and run.
function verifiedPacketBytes(dir, validation, run) {
  if (!run.validation_sha256) return null;
  const bytes = new Map();
  try {
    require('../lib/artifacts').verifyArtifacts(dir, validation, run, bytes);
    return bytes;
  } catch {
    return null;
  }
}

// Only a verified packet can connect a recorded answer to its own findings.
// IDs and titles can recur in other contexts, roles or units.
function attachItemFindings(validation, packets, items) {
  if (validation.complete !== true || validation.status !== 'EXECUTED_PASS' || validation.drift?.length || validation.gaps?.length) return;
  const index = new Map();
  for (const { unit_id, role, packet } of packets) {
    if (packet.unit_id !== unit_id || packet.role !== role || packet.context_digest !== validation.context_digest) return;
    for (const finding of packet.findings || []) {
      index.set(finding.id, index.has(finding.id) ? null : { finding, unit_id, role });
    }
  }
  const byId = new Map(items.map(item => [item.id, item]));
  const seen = new Set();
  for (const meta of validation.findings) {
    if (seen.has(meta.id)) return;
    seen.add(meta.id);
  }
  for (const meta of validation.findings) {
    const source = index.get(meta.id);
    if (!source || source.unit_id !== meta.unit_id || source.role !== meta.role) continue;
    const f = source.finding;
    if (f.title !== meta.title || f.severity !== meta.severity || !Array.isArray(f.items)) continue;
    const ids = new Set(f.items);
    if (f.authority?.kind === 'requirement') ids.add(f.authority.id);
    for (const id of ids) {
      const item = byId.get(id);
      if (!item?.verdicts?.some(n => n.unit_id === meta.unit_id && n.role === meta.role && Array.isArray(n.evidence))) continue;
      (item.findingIds ??= []).push(meta.id);
    }
  }
}

// A pair uses saved revisions only. Never trust a branch name or inbox cache as a pin.
function patchLengths(dir,ctx) {
  try {
    const file = path.join(revisionDir(dir,ctx.context_id),'review.patch');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 4*1024*1024) return [];
    const bytes = fs.readFileSync(file);
    if (sha256(bytes) !== ctx.source.patch_sha256) return [];
    return require('./contract-lengths').extractLengths(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  } catch { return []; }
}

// Read only the frozen criteria, never the current ticket or arbitrary input paths.
function pairBasis(dir, ctx, v) {
  const unknown = {state:'Unknown',criteria:[]};
  try {
    const ids = ['requirements','review-items','spec'];
    const inputs = ctx.inputs.filter(e => ids.includes(e.id));
    if (!inputs.length) return v.items?.length ? unknown : {state:'No SPEC inputs',criteria:[]};
    if (new Set(inputs.map(e=>e.id)).size !== inputs.length ||
        inputs.some(e=>e.kind !== inputs[0].kind || e.snapshot !== 'inputs/'+e.id+'.txt')) return unknown;
    const rev = revisionDir(dir,ctx.context_id);
    const bytes = new Map();
    for (const entry of inputs) {
      const file = path.join(rev,entry.snapshot);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 4*1024*1024) return unknown;
      const data = fs.readFileSync(file);
      if (sha256(data) !== entry.sha256) return unknown;
      bytes.set(entry.id,data);
    }
    const raw = bytes.get('review-items');
    const items = JSON.parse(raw.toString('utf8'));
    if (!reviewItemsEntry(ctx,v,raw,items)) return unknown;
    const rows = JSON.parse(bytes.get('requirements').toString('utf8')).items;
    if (!Array.isArray(rows) || !rows.length || rows.length > 1000 ||
        rows.some(r => typeof r?.id !== 'string' || !r.id.trim() ||
          ![r.given,r.when,r.then].every(t=>typeof t === 'string' && t.trim()))) return unknown;
    const byId = new Map(rows.map(r=>[r.id,{id:r.id,given:r.given,when:r.when,then:r.then,
      ...(r.kind === 'inferred' ? {kind:'inferred'} : {}),checks:[]}]));
    if (byId.size !== rows.length) return unknown;
    const lookup = new Map(items.map(i=>[i.id,i]));
    const seen = new Set();
    for (const row of v.items) {
      const item = lookup.get(row.id), acs = item.acs ?? [];
      if (seen.has(row.id) || typeof row.id !== 'string' || typeof row.result !== 'string' ||
          !Array.isArray(acs) || new Set(acs).size !== acs.length ||
          (row.kind === 'ac' && (acs.length !== 1 || byId.get(acs[0])?.then !== item.expected))) return unknown;
      seen.add(row.id);
      for (const ac of acs) {
        if (!byId.has(ac)) return unknown;
        byId.get(ac).checks.push({id:row.id,result:row.result});
      }
    }
    const kind = inputs[0].kind;
    if (!['requirement','requirement-unapproved'].includes(kind)) return unknown;
    return {state:kind === 'requirement' ? 'Approved at review time' : 'Unapproved at review time',
      criteria:[...byId.values()]};
  } catch { return unknown; }
}


// Hold on to the exact packet bytes verified with the pair. One item may
// serve multiple criteria, but its answers must never cross units or roles.
function pairAnswers(v,basis,bytes) {
  const ids = new Set(basis.criteria.flatMap(ac=>ac.checks.map(c=>c.id)));
  if (!ids.size) return [];
  const packets = v.jobs.filter(j=>j.status === 'EXECUTED_PASS').map(({unit_id,role})=>{
    const raw = bytes.get(packetRel(unit_id,role));
    if (!raw) throw Error('Missing verified packet');
    return {unit_id,role,packet:JSON.parse(raw.toString('utf8'))};
  });
  const answer = specAnswers(v,packets);
  return v.items.filter(r=>ids.has(r.id)).map(r=>({
    id:r.id,notes:(r.verdicts || []).map(note=>answer(r.id,note)),
  }));
}

function pairPin(id, view) {
  const { dir, repo, pr, attempt } = prDirFromId(id);
  const unavailable = () => httpError(409, 'Review unavailable. Choose a completed, verified PR or committed range and reload.');
  if (attempt || require('../lib/payment-data').restricted()) throw unavailable();
  try {
    const run = readJsonIfExists(path.join(dir, 'run.json'));
    const identity = run.identity;
    if (run.kind !== 'pr-review' || !/^[a-z0-9_.][a-z0-9_.-]*\/[a-z0-9_.-]+$/i.test(repo) || run.payment_data === 'restricted' || identity.reviewer ||
        identity.repo !== repo || identity.pr !== pr || (identity.local && !['branch','range'].includes(identity.local.mode)) ||
        run.phases?.batch?.status !== 'EXECUTED_PASS') throw unavailable();
    const ctx = require('../lib/freeze').loadContext(dir);
    const v = currentValidation(dir);
    const { base_sha:base, head_sha:head } = ctx.source;
    if (![base, head].every(x => typeof x === 'string' && /^[a-f0-9]{40}$/.test(x)) || base === head ||
        base !== identity.base_sha || head !== identity.head_sha || ctx.context_id !== ctx.context_digest.slice(0,16) ||
        v.context_id !== ctx.context_id || v.context_digest !== ctx.context_digest ||
        v.status !== 'EXECUTED_PASS' || v.complete !== true || v.drift.length || v.gaps.length) throw unavailable();
    // Cross-report joins need an explicit project and a standard execution.
    // Some older runs recorded the restriction only in the frozen manifest.
    if (view === 'flow-lines' && (ctx.project !== repo || ctx.execution?.payment_data !== 'auto' ||
        run.reviewer || (run.payment_data != null && run.payment_data !== 'auto'))) throw unavailable();
    const bytes = view === 'pair-evidence' ? new Map() : undefined;
    require('../lib/artifacts').verifyArtifacts(dir, v, run, bytes);
    const pin = { id, repo, base, head, context:ctx.context_digest, validation:run.validation_sha256 };
    if (view === 'flow-lines') {
      const plan = require('./file-plan').filePlan(ctx,run,v);
      const patch = path.join(revisionDir(dir,ctx.context_id),'review.patch');
      if (!plan?.bound || !fs.lstatSync(patch).isFile() ||
          !plan.files.every(file=>typeof file === 'string' && file) ||
          v.artifacts.packets.some(packet=>!packet.sha256)) throw unavailable();
      return {pin,dir,plan,patch,hash:ctx.source.patch_sha256};
    }
    pin.lengths = patchLengths(dir,ctx);
    if (view === 'pair-writes' || view === 'pair-api') {
      pin.routes = require('./route-inventory').inventory(ctx.source,view === 'pair-writes');
      return pin;
    }
    if (view !== 'pair-pin') pin.basis = pairBasis(dir,ctx,v);
    if (bytes) pin.answers = pairAnswers(v,pin.basis,bytes);
    return pin;
  } catch { throw unavailable(); }
}

async function flowLines(id) {
  try {
    const {pin,dir,plan,patch,hash} = pairPin(id,'flow-lines');
    const rows = await require('./repeated-edits').readEdits(dir,plan.context);
    // The patch reader yields on large diffs. Recheck the binding and the
    // patch itself before returning coordinates from the original plan.
    const current = pairPin(id,'flow-lines').pin;
    if (current.context !== pin.context || current.validation !== pin.validation ||
        require('../lib/util').sha256File(patch) !== hash) throw Error();
    const files = plan.files.map((path,i)=>({
      path, added:rows[i] ? rows[i].blocks.filter(b=>b.added).map(b=>b.added) : null
    }));
    return {...pin,files};
  } catch {
    throw httpError(409,'Cannot verify this diff. Choose a completed standard review and reload.');
  }
}

async function flowExcerpt(id,query) {
  try {
    const {pin,plan,patch,hash} = pairPin(id,'flow-lines');
    const {file,start,end} = query;
    if (Object.keys(pin).some(k=>k!=='id' && pin[k]!==query[k]) || !plan.files.includes(file)) throw Error();
    const raw = await fs.promises.readFile(patch);
    if (sha256(raw)!==hash) throw Error();
    const lines = require('./flow-excerpt').addedLines(raw,file,start,end);
    const current = pairPin(id,'flow-lines');
    if (Object.keys(pin).some(k=>pin[k]!==current.pin[k]) || current.patch!==patch ||
        current.hash!==hash || require('../lib/util').sha256File(patch)!==hash) throw Error();
    return {...pin,file,start,end,lines};
  } catch {
    throw httpError(409,'Cannot verify these added lines. Reload the review and compare again.');
  }
}

function prDetail(id, view = null) {
  if (view?.kind==='flow-excerpt') return flowExcerpt(id,view);
  if (view === 'flow-lines') return flowLines(id);
  if (['pair-pin','pair-spec','pair-evidence','pair-writes','pair-api'].includes(view)) return pairPin(id,view);
  const { dir: versionDir } = prDirFromId(id);
  const { reviewVersion } = require('../lib/runs');
  const strict = id.includes('~');
  let receipt = strict ? require('../lib/reviewer-proof').view(versionDir, true) : null;
  if (receipt?.status === 'interrupted' && receipt.reason.startsWith('Snapshot changed: tool source')) {
    // A runtime upgrade leaves historical artifacts readable, never writable.
    // Re-check the receipt and artifact hashes, without granting a version.
    const historical = require('../lib/reviewer-proof').view(versionDir);
    if (historical.digest) receipt = {...historical, writable:false, historical:true,
      reason:'Historical report. Runtime changed since review. ' + historical.reason};
  }
  const dir = versionDir;
  const run = readJsonIfExists(path.join(dir, 'run.json'));
  // Unbound history is read-only. Rehashing its evidence cannot grant a gate.
  const version = (strict ? receipt.writable : run?.validation_sha256) ? reviewVersion(dir) : null;
  if (!run) throw httpError(404, 'no such PR run');
  const validation = receipt && !receipt.digest ? null : currentValidation(dir);
  const needsImpact = !view || view === 'impact';
  const units = run.review?.units || [];
  // Validated findings use touched files for their bucket even outside Flows.
  // Preliminary polling has no such join and can skip both large snapshots.
  let staticData;
  if (validation || needsImpact || ['summary', 'flows', 'overview'].includes(view)) {
    try { staticData = require('../lib/freeze').staticEvidence(dir); }
    catch { staticData = { impact: { error: 'Invalid static evidence snapshot' } }; }
  }
  const touchedFlowFiles = (staticData && Array.isArray(staticData.touched_flow_files)) ? staticData.touched_flow_files : [];
  const out = {
    id,
    identity: run.identity,
    ...(!receipt && rangeSummary(run.identity)),
    reviewer: receipt,
    ...(receipt?.continuedFrom ? {priorUsage:require('./reviewer-metrics').priorUsage(dir,receipt)} : {}),
    reviewUsage: strict ? require('./reviewer-metrics').reviewerMetrics(dir, receipt.status === 'unconfirmed') : null,
    legacyUnbound: !strict && !!validation && !run.validation_sha256,
    phases: run.phases || {},
    intent: run.identity ? prIntent(run.identity) : null,
    units: !view ? units : view === 'cost' ? units.map(({ id, kind, desc }) => ({ id, kind, desc })) : undefined,
    ...(view === 'plan' ? {filePlan:require('./file-plan').readFilePlan(dir,run,validation)} : {}),
    plan: (!view || view === 'plan') && fs.existsSync(path.join(dir, 'pr-review-plan.md')) ? fs.readFileSync(path.join(dir, 'pr-review-plan.md'), 'utf8') : null,
    published: readJsonIfExists(path.join(dir, 'published.json')),
    static: !view ? staticData : view === 'overview' && staticData ? {
      head: staticData.head, ci: staticData.ci, linters: staticData.linters || [],
      tests: staticData.tests || { sources: [] }, skb: staticData.skb, error: staticData.impact?.error,
    } : undefined,
    flow_graph: detailFlow(dir, view),
    ...(['flows', 'impact'].includes(view) ? { screenPaths: require('./screen-paths').readScreenPaths(dir, staticData) } : {}),
    touched_flow_files: touchedFlowFiles,
    advisor: null,
    validation: null,
    publish_summary: null,
    verification: { unverified: 0, cannot_determine: 0, gaps: 0 },
    findings: [],
    overview: null,
    gate: null,
  };
  if (needsImpact) out.sourceAnalysis = sourceAnalysis(staticData);
  // The impact index exists from planning on; caller verdicts join it once validated.
  out.preliminary = null;
  if (!validation) {
    if (needsImpact) out.impact = impactView(staticData?.impact, null, []);
    if (!strict || (['failed','partial'].includes(receipt.status) && receipt.id === run.identity?.reviewer)) {
      out.preliminary = preliminaryFindings(dir, strict);
    }
    if (receipt?.at && out.phases.batch?.status === 'RUNNING') {
      out.phases.batch = {...out.phases.batch, status:receipt.status.toUpperCase(), at:receipt.at};
    }
    return out;
  }
  const rdir = revisionDir(dir, validation.context_id);
  const rawSynthesis = readJsonIfExists(path.join(rdir, 'synthesis.json'));
  out.verification = verificationCounts(validation, rawSynthesis);
  // Coverage can also be the landing page while waiting for intent.
  const showSpec = validation.items?.length && (!view || view === 'spec' || out.phases.ticket?.status === 'AWAITING_INTENT');
  const showAnswers = showSpec && validation.items.some(item => item.verdicts?.length);
  const showCost = view === 'cost' && !strict;
  // The decision panel follows the reviewer across tabs. Reuse the same
  // verified bytes as Coverage and Cost instead of reopening model output.
  const showNotes = view !== 'workspace' && validation.jobs.some(j => j.status === 'EXECUTED_PASS');
  const proof = showAnswers || showCost || showNotes ? verifiedPacketBytes(dir, validation, run) : null;
  // Older history has no binding. Match its original bytes to receipts for
  // accounting only. A broken binding must never fall back to this path.
  const costHashes = showCost && (proof || (!run.validation_sha256 && !validation.artifacts))
    ? new Map() : null;
  const full = new Map();
  const packets = [];
  for (const job of validation.jobs) {
    if (job.status !== 'EXECUTED_PASS') continue;
    const rel = packetRel(job.unit_id, job.role);
    let packet;
    try {
      if (proof || costHashes) {
        const file = path.join(rdir, rel);
        const bytes = proof ? proof.get(rel) : fs.existsSync(file) && fs.readFileSync(file);
        proof?.delete(rel);
        if (bytes) {
          packet = JSON.parse(bytes.toString('utf8'));
          if (costHashes && packet?.unit_id === job.unit_id && packet.role === job.role &&
              packet.context_digest === validation.context_digest) costHashes.set(rel, sha256(bytes));
        }
      } else packet = readJsonIfExists(path.join(rdir, rel));
    } catch (err) {
      // A damaged packet cannot supply citations. Keep the recorded notes
      // visible in Coverage, with the verification warning below.
      if ((!showAnswers && !showNotes) || proof) throw err;
    }
    if (packet) packets.push({ unit_id: job.unit_id, role: job.role, packet });
    if (packet) for (const f of packet.findings || []) full.set(f.id, f);
  }
  if (showNotes) {
    const accepted = validation.jobs.filter(j => j.status === 'EXECUTED_PASS');
    const bound = proof && validation.context_digest && packets.length === accepted.length &&
      packets.every(({ unit_id, role, packet }) => packet.unit_id === unit_id &&
        packet.role === role && packet.context_digest === validation.context_digest);
    out.investigations = bound ? packets
      .filter(({ packet }) => packet.recommendation === 'needs_investigation')
      .map(({ unit_id, role, packet }) => ({ unit_id, role,
        summary: typeof packet.summary === 'string' && packet.summary.trim() ? packet.summary : 'Summary unavailable.' }))
      : null;
  }
  if (!view || view === 'viewpoints') {
    // The shared checklist, then the repository's own PRJ viewpoints.
    const checklistText = ['policy-policies-checklist', 'policy-project-checklist']
      .map((id) => path.join(rdir, 'inputs', `${id}.txt`))
      .filter((file) => fs.existsSync(file))
      .map((file) => fs.readFileSync(file, 'utf8'))
      .join('\n');
    out.viewpoints = viewpointView(validation.checks, packets, checklistText);
  }
  if (needsImpact) out.impact = impactView(staticData?.impact, validation.impacts, packets);
  out.judgements = require('../lib/judgements').view(dir,validation.context_id,full);
  out.hypotheses = validation.hypotheses || [];
  try{
    const needsBehavior = !view || ['behavior', 'flows', 'impact', 'workspace'].includes(view);
    const snapshot = needsBehavior && require('../lib/behavior/view').dashboardSnapshot(dir, validation);
    if(snapshot){
      const { b, view } = snapshot;
      const changes=new Map(b.changes.map(c=>[c.id,c]));
      const assessments=view?.assessments.map(a=>{
        const c=changes.get(a.change_id);
        return {id:a.id,change_id:a.change_id,status:a.status,scope:a.scope,reason:a.reason,observations:a.observations,
          field:c?.field,base:c?.base,head:c?.head,method:c?.method};
      });
      out.behavior={diagnostics:require('../lib/behavior/diagnostics').select(b.diagnostics),assessments,coverage:view?.coverage,imports:view?.imports,mode:b.config.mode,readers:(b.readers||[]).slice(0,100),reader_count:b.readers?.length||0,elapsed_ms:b.elapsed_ms,changes:b.changes.slice(0,100),impacts:b.impacts.slice(0,100),
        services:(b.boundary?.links||[]).slice(0,100),gaps:b.gaps.slice(0,100),totals:[b.changes.length,b.impacts.length,b.boundary?.links?.length||0,b.gaps.length]};
    }
  }catch{out.behavior={gaps:[{reason:'INVALID_BEHAVIOR_SNAPSHOT'}]};}
  const synthesis = validation.synthesis?.valid ? rawSynthesis : null;
  const aliases = validation.rebuttal_calibration?.mode === 'on'
    ? require('../lib/outcome').effectiveAliases(synthesis,validation.findings) : synthesis?.aliases || [];
  const aliasOf = new Map(aliases.map((a) => [a.id, a.duplicate_of]));
  const aliasReasonOf = new Map(aliases.map((a) => [a.id, a.reason || '']));
  const scope = memory.memoryScope(run.identity);
  const frozen = readJsonIfExists(path.join(rdir, 'context.json'));
  if (view === 'cost') Object.assign(out,
    require('./pr-cost').costDetail(dir, rdir, validation, frozen, run.identity, costHashes, {stagesOnly:strict}));
  const ctxSource = frozen?.source || null;
  const entries = memory.loadMemory().entries;
  const touchedSet = new Set(touchedFlowFiles);
  out.findings = validation.findings.map((meta) => {
    const rebuttalId = meta.rebuttal_from || meta.id;
    const rebuttal = readJsonIfExists(path.join(rdir, 'rebuttals', `${rebuttalId}.json`));
    const detail = full.get(meta.id) || null;
    const rejected = detail ? memory.matchRejected(detail, { scope, run: id, source: ctxSource }, entries) : null;
    const trust_tier = meta.trust_tier || trustTierOf(meta);
    const in_touched_flow = Boolean(detail && (detail.evidence || []).some((ev) => ev && ev.kind === 'code' && touchedSet.has(ev.path)));
    const { parseRebuttalGates } = require('../lib/validate');
    const parsedGates = meta.rebuttal_gates || (rebuttal && rebuttal.defense_attempted ? parseRebuttalGates(rebuttal.defense_attempted) : null);
    const rebuttal_gates = parsedGates && !parsedGates.incomplete ? parsedGates : null;
    let ui_bucket = 'blocking';
    if (meta.bucket === 'pre_existing' || meta.pre_existing) ui_bucket = in_touched_flow ? 'advisory_preexisting' : 'preexisting';
    else if (meta.bucket === 'needs_verification') ui_bucket = 'needs_verification';
    else if (meta.bucket === 'question' || (detail && detail.category === 'question')) ui_bucket = 'question';
    else if (meta.bucket === 'suggestion' || (detail && detail.category === 'suggestion')) ui_bucket = 'suggestion';
    return {
      ...meta,
      file_voters: meta.file_voters || meta.votes || 1,
      ...(rebuttal_gates ? { rebuttal_gates } : {}),
      trust_tier,
      in_touched_flow,
      ui_bucket,
      duplicate_of: aliasOf.get(meta.id) || null,
      alias_reason: aliasReasonOf.get(meta.id) || null,
      detail,
      rebuttal,
      rejected,
      publish_action: detail ? memory.publishAction(detail, rejected) : null,
    };
  });
  out.publish_summary = computePublishSummary(dir, validation, out.findings, run);
  out.feedback = readJsonIfExists(path.join(dir, 'feedback.json'));
  // Refactor suggestions (ARW_REFACTOR) & Solution advisor (ARW_SOLUTION_ADVISOR):
  // validated and triaged again on read; null when not run for this context.
  if (!view || view === 'findings') {
    out.refactor = frozen ? loadRefactor(dir, frozen) : null;
    out.advisor = frozen ? loadAdvice(dir, frozen) : null;
  }
  const { findings, clusters, checks, impacts, ...rest } = validation;
  if(strict) out.unresolvedChecks=(checks||[]).filter(c=>c.verdict==='cannot_determine')
    .map(({unit_id,viewpoint,note})=>({unit_id,viewpoint,note}));
  out.evidenceRepair = require('../lib/evidence-integrity').summary(validation.evidence_integrity);
  out.validation = { ...rest, counts: countBySeverity(validation.findings, new Set(aliasOf.keys())) };
  out.overview = synthesis ? { flows: synthesis.overview, unverified: synthesis.unverified } : null;
  const itemFile = path.join(rdir, 'inputs', 'review-items.txt');
  let bytes, frozenItems = [];
  try {
    if (fs.existsSync(itemFile)) {
      bytes = fs.readFileSync(itemFile);
      const parsed = JSON.parse(bytes.toString('utf8'));
      if (Array.isArray(parsed) && parsed.every(i => i?.id)) frozenItems = parsed;
    }
  } catch { /* Missing text does not erase the recorded verdicts. */ }
  let answer;
  if (showSpec) {
    out.reviewSpec = reviewSpec(dir, validation, bytes, frozenItems);
    if (proof && out.reviewSpec.unavailable !== 'items') answer = specAnswers(validation, packets);
    else if (showAnswers) out.reviewSpec.citationsUnavailable = true;
  }
  const itemText = new Map(frozenItems.map(i => [i.id, i]));
  out.items = (validation.items || []).map(r => {
    const item = out.reviewSpec?.unavailable === 'items' ? null : itemText.get(r.id);
    const { findingIds: ignored, ...recorded } = r; // Links are derived only from verified packets.
    return { ...recorded, text: item?.text || '', expected: item?.expected || '', label: item?.label || '',
      ...(out.reviewSpec ? { acs: item?.acs || [] } : {}),
      ...(answer && r.verdicts?.length ? { verdicts: r.verdicts.map(n => answer(r.id, n)) } : {}) };
  });
  if (answer && !out.reviewSpec.unavailable) attachItemFindings(validation, packets, out.items);
  // The brief the report opens with, as data for the Brief tab.
  try {
    out.brief = require('../lib/brief').loadBrief(dir, validation, run.identity,
      { items: frozenItems, itemBytes: bytes, findings: full, synthesis });
  } catch (err) {
    out.brief = { error: err.message };
  }
  const g = gateState(dir, 'REVIEW');
  if (version && version !== reviewVersion(dir)) throw httpError(409, 'Review changed while loading. Reload the report.');
  if (strict) {
    out.publish_summary = null;
    if (receipt.status !== 'completed') {
      out.validation.complete = false;
      out.validation.status = 'EXECUTED_FAIL';
    }
  }
  out.gate ={ version, decision: g.decision, valid: g.valid && (!strict || !!version), by: g.record && g.record.by, at: g.record && g.record.at, note: g.record && g.record.note };
  return out;
}

// Read-only recovery for a finding whose checkout disappeared before archive.
// A diff is partial. Never join hunks or use the other side to fill gaps.
function findingDiff(dir, contextId, file, revision, start, end) {
  if (!contextId || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start ||
      !['base', 'reviewed'].includes(revision)) return;
  const ctx = require('../lib/freeze').loadContext(dir);
  const rev = revisionDir(dir, contextId);
  const run = readJsonIfExists(path.join(dir, 'run.json'));
  if (ctx.context_id !== contextId || contextId !== ctx.context_digest.slice(0, 16) ||
      run.kind !== 'pr-review' || run.identity.local || run.identity.reviewer || run.payment_data === 'restricted' ||
      run.identity.head_sha !== ctx.source.head_sha || run.identity.base_sha !== ctx.source.base_sha ||
      run.phases?.batch?.status !== 'EXECUTED_PASS' || fs.existsSync(path.join(dir, 'reviewer')) ||
      fs.existsSync(path.join(rev, 'finding-source.json.gz'))) return;
  const validation = readJsonIfExists(path.join(rev, 'validation.json'));
  if (validation?.context_digest !== ctx.context_digest || validation.context_id !== contextId ||
      validation.status !== 'EXECUTED_PASS' || !validation.complete || validation.gaps.length || validation.drift.length) return;
  const patch = path.join(rev, 'review.patch');
  const stat = fs.lstatSync(patch);
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return;
  const packets = new Map();
  require('../lib/artifacts').verifyArtifacts(dir, validation, run, packets);
  const cited = [...packets.values()].some(bytes => JSON.parse(bytes).findings?.some(f =>
    f.evidence?.some(e => e.kind === 'code' && !e.repo && !e.source_ref_id && e.path === file &&
      (e.revision || 'reviewed') === revision && e.start_line === start && e.end_line === end)));
  if (!cited) return;
  const bytes = fs.readFileSync(patch);
  if (sha256(bytes) !== ctx.source.patch_sha256) return;
  const base = revision === 'base';
  const key = base ? 'old_line' : 'new_line';
  const files = require('../lib/patch').parsePatch(bytes.toString('utf8'))
    .filter(f => f[base ? 'old_path' : 'path'] === file);
  if (files.length !== 1 || files[0].binary) return;
  const ranges = files[0].hunks.map(h => h.lines.filter(l => l[key] >= start && l[key] <= end)).filter(r => r.length);
  if (ranges.length !== 1 || ranges[0].length !== end - start + 1 || ranges[0].some((l, i) => l[key] !== start + i)) return;
  return { diff: true, from: start, to: end, lines: ranges[0].map(l => l.text) };
}

// Source lines around a citation, read from the frozen commit (not the
// working tree), so what the UI shows is what was reviewed.
function sourceSnippet(id, file, { repo, sourceRefId, contextId, allowDiff = false, revision = 'reviewed', start = 1, end = start, context = 8 } = {}) {
  const { dir } = prDirFromId(id);
  const pointer = readJsonIfExists(path.join(dir, 'review', 'context.json'));
  if (!pointer) throw httpError(404, 'no frozen context');
  const ctx = readJsonIfExists(path.join(revisionDir(dir, pointer.context_id), 'context.json'));
  if (!ctx) throw httpError(404, 'no frozen context');
  if (path.isAbsolute(file) || file.split('/').includes('..')) throw httpError(400, 'bad path');
  if(contextId&&contextId!==pointer.context_id)throw httpError(409,'Stale source context');
  const related=repo&&ctx.source.related?.find(r=>r.name===repo);
  const pinned = require('../lib/related').evidenceSha(related, sourceRefId);
  if(repo&&(!pinned||revision==='base'))throw httpError(400,'Invalid related source');
  if(repo)require('../lib/freeze').loadContext(dir);
  const rev = pinned||(revision === 'base' ? ctx.source.base_sha : ctx.source.head_sha);
  // A prior live read can still be in git.showFile's in-process cache.
  // Never present that as a fresh checkout after the worktree is retired.
  if (!repo && !fs.existsSync(ctx.source.checkout)) {
    try {
      const saved = require('../lib/finding-archive').archivedSource(dir, rev, file, Number(start), Number(end), context);
      if (saved) return { path: file, revision, sha: rev, highlight: [Number(start), Number(end)], ...saved };
    } catch { /* missing, stale or unreadable snapshot */ }
    if (allowDiff && !sourceRefId && contextId === ctx.context_id && pointer.context_digest === ctx.context_digest) {
      try {
        const excerpt = findingDiff(dir, contextId, file, revision, start, end);
        if (excerpt) return { path: file, revision, sha: rev, highlight: [start, end], ...excerpt };
      } catch { /* unreadable or unverified diff */ }
    }
    throw httpError(404, 'Pinned source unavailable. Only saved citation ranges can be opened after archive.');
  }
  const text = git.showFile(related?.dir||ctx.source.checkout, rev, file);
  if (text == null) throw httpError(404, `${file} does not exist at ${rev.slice(0, 12)}`);
  const lines = text.split('\n');
  const from = Math.max(1, Number(start) - context);
  const to = Math.min(lines.length, Number(end) + context);
  return { path: file, revision, sha: rev, from, to, highlight: [Number(start), Number(end)], lines: lines.slice(from - 1, to) };
}

module.exports = { listRuns, reviewCosts, savedPrCost, ticketDetail, prDetail, prLiveFindings, viewpointView, impactView, sourceAnalysis, prDriverLog, sourceSnippet, prDirFromId, ticketDirFromKey, httpError, PR_ID, TICKET_KEY };
