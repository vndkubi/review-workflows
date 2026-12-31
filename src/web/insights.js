'use strict';
// Detail read models for the dashboard: live progress, model calls,
// intake details, and safe reads of run files. All from disk.
const fs = require('node:fs');
const path = require('node:path');
const { readJsonIfExists } = require('../lib/util');
const { revisionDir } = require('../lib/freeze');
const { prDirFromId, ticketDirFromKey, httpError } = require('./data');

const { missingInput } = require('../lib/context-budget');

const MAX_FILE = 512 * 1024;

// Read a text file that must live inside `base`; never follows "..".
function safeRead(base, rel) {
  if (!rel || typeof rel !== 'string') throw httpError(400, 'path required');
  const abs = path.resolve(base, rel);
  if (abs !== path.resolve(base) && !abs.startsWith(path.resolve(base) + path.sep)) throw httpError(400, 'path outside the run');
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw httpError(404, `${rel} not found`);
  const size = fs.statSync(abs).size;
  const fd = fs.openSync(abs, 'r');
  const buf = Buffer.alloc(Math.min(size, MAX_FILE));
  fs.readSync(fd, buf, 0, buf.length, 0);
  fs.closeSync(fd);
  return { path: rel, size, truncated: size > MAX_FILE, text: buf.toString('utf8') };
}

function currentRevision(dir) {
  const pointer = readJsonIfExists(path.join(dir, 'review', 'context.json'));
  return pointer ? { id: pointer.context_id, dir: revisionDir(dir, pointer.context_id) } : null;
}

function prFile(id, rel) {
  return safeRead(prDirFromId(id).dir, rel);
}

function ticketFile(key, rel) {
  return safeRead(ticketDirFromKey(key), rel);
}

// driver.log lines: "<iso> pid=<n> <message>"
function parseDriverLog(text) {
  const jobs = new Map();
  const waves = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(/^(\S+) pid=\d+ (.*)$/);
    if (!m) continue;
    const [, at, msg] = m;
    let x;
    if ((x = msg.match(/^start (\S+) attempt=(\d+) mode=(\w+)/))) jobs.set(x[1], { label: x[1], state: 'running', attempt: Number(x[2]), mode: x[3], at });
    else if ((x = msg.match(/^accepted (\S+)/))) jobs.set(x[1], { ...(jobs.get(x[1]) || { label: x[1] }), state: 'accepted', at });
    else if ((x = msg.match(/^rejected (\S+): (.*)$/))) jobs.set(x[1], { ...(jobs.get(x[1]) || { label: x[1] }), state: 'rejected', error: x[2], at });
    else if ((x = msg.match(/^(process failure|blocked|invalid JSON|stopped) (\S+?)(?::(?:\s+|$)|\s+|$)(.*)$/))) {
      const [, reason, label, detail] = x;
      jobs.set(label, { ...(jobs.get(label) || { label }), state: 'failed', error: detail || reason, at });
    }
    else if ((x = msg.match(/^(W\d) (.*)$/))) waves.push({ wave: x[1], text: x[2], at });
    else if (/^batch (start|done)\b/.test(msg)) {
      const done = msg.startsWith('batch done');
      waves.push({ wave: done ? 'done' : 'start', text: msg, at });
      // A rejected attempt can be repaired only until this batch closes.
      // A start without a recorded outcome does not prove failure.
      if (done) for (const j of jobs.values()) {
        if (j.state === 'rejected') j.state = 'failed';
        else if (j.state === 'running') j.state = 'unfinished';
      }
    }
  }
  return { jobs: [...jobs.values()], waves };
}

// The review pipeline as steps, each pending | running | done | failed |
// skipped | waiting | warn, with a short detail. Read from run.json phases and
// the driver log of the latest batch (the log keeps older batches too).
// active: a job for this run is queued or running; jobStatus: how the last
// job ended (a failed job marks the step it was in as failed).
const STEPS = [
  ['prepare', 'Prepare'], ['intent', 'Ticket / intent'], ['plan', 'Plan'], ['freeze', 'Freeze'],
  ['W1', 'W1 first pass'], ['W2', 'W2 seams'], ['W3', 'W3 red team'], ['W4', 'W4 synthesis'],
  ['validate', 'Validate'], ['report', 'Report'],
];
const PASS = /PASS|READY/;
const FAIL = /FAIL|BLOCK|INVALID/;

function reviewSteps({ run, driverLog = '', active = false, jobStatus = null, hasReport = false }) {
  const phases = (run && run.phases) || {};
  const text = String(driverLog);
  const lastBatch = text.lastIndexOf(' batch start ');
  const segment = lastBatch < 0 ? '' : text.slice(text.lastIndexOf('\n', lastBatch) + 1);
  const { jobs, waves } = parseDriverLog(segment);
  if (!active && ['failed','interrupted','cancelled'].includes(jobStatus)) {
    for (const j of jobs) if (['running','rejected'].includes(j.state) && j.label !== 'synthesis') j.state = 'failed';
  }
  const wave = (w) => waves.find((x) => x.wave === w && !x.text.startsWith('stream queued'));
  const batchDone = waves.some((x) => x.wave === 'done');
  const out = new Map(STEPS.map(([id, label]) => [id, { id, label, state: 'pending', detail: '' }]));
  const set = (id, st, detail = '') => Object.assign(out.get(id), { state: st, detail });
  const fromPhase = (id, p, detail = '') => {
    if (!p) return;
    if (PASS.test(p.status)) set(id, 'done', detail);
    else if (/PARTIAL|INCONCLUSIVE|BUDGET_EXCEEDED/.test(p.status)) set(id, 'warn', detail || p.status);
    else if (FAIL.test(p.status)) set(id, 'failed', detail || p.status);
    else if (p.status === 'SKIPPED') set(id, 'skipped', detail || p.reason || '');
    else set(id, 'running', detail);
  };

  fromPhase('prepare', phases.prepare);
  const t = phases.ticket;
  if (t) {
    if (t.status === 'RUNNING') set('intent', 'running', t.step || '');
    else if (t.status === 'AWAITING_INTENT') set('intent', 'waiting', `${t.ticket}: confirm the intent at its SPEC gate`);
    else if (t.status === 'SKIPPED') set('intent', 'skipped', t.intent_error || 'no ticket');
    else {
      const how = t.intent === 'unconfirmed' ? 'not confirmed' : t.intent === 'confirmed' || t.spec_approved ? 'approved spec' : 'unapproved';
      set('intent', t.intent === 'unconfirmed' ? 'warn' : 'done', [t.ticket, how, t.items != null ? `${t.items} items` : null].filter(Boolean).join(' · '));
    }
  }
  fromPhase('plan', phases.plan, phases.plan && phases.plan.units ? `${phases.plan.units} units` : '');
  fromPhase('freeze', phases.freeze, phases.freeze && phases.freeze.context_id ? `context ${String(phases.freeze.context_id).slice(0, 8)}` : '');

  // Waves: a wave is done once the next one (or the end of the batch) shows.
  const unitJobs = jobs.filter((j) => !/^(rebuttal-|synthesis|refactor$)/.test(j.label));
  const counts = (list) => {
    const n = (s) => list.filter((j) => j.state === s).length;
    return [n('accepted') && `${n('accepted')} accepted`, n('running') && `${n('running')} running`, n('rejected') && `${n('rejected')} being repaired`, n('failed') && `${n('failed')} failed`, n('unfinished') && `${n('unfinished')} unfinished`].filter(Boolean).join(' · ');
  };
  const order = ['W1', 'W2', 'W3'];
  order.forEach((w, i) => {
    const seen = wave(w);
    const later = order.slice(i + 1).some((x) => wave(x)) || batchDone || jobs.some((j) => j.label === 'synthesis');
    if (!seen) {
      if (batchDone || (w !== 'W1' && later)) set(w, 'skipped', w === 'W3' ? 'no blocking finding to challenge' : '');
      return;
    }
    const empty = /^0 /.test(seen.text);
    const drafts = w === 'W1' ? unitJobs.filter(j => j.label.endsWith('-plain')) : [];
    const packets = w === 'W1' ? unitJobs.filter(j => !j.label.endsWith('-plain')) :
      w === 'W3' ? jobs.filter(j => j.label.startsWith('rebuttal-')) : [];
    const detail = [seen.text, drafts.length && 'Draft: ' + counts(drafts),
      packets.length && (drafts.length ? 'Packets: ' : '') + counts(packets)].filter(Boolean).join(' · ');
    // The log groups units together. Do not attribute a later seam failure to W1.
    const isolated = w === 'W3' || (w === 'W1' && !waves.some(x => x.wave === 'W2' && !/^0 (?:seam job|seam, 0 flow)/.test(x.text)));
    const warning = batchDone && isolated && [...drafts, ...packets].some(j => ['failed','unfinished'].includes(j.state));
    set(w, !later ? 'running' : empty ? 'skipped' : warning ? 'warn' : 'done', detail);
  });
  const synth = jobs.find((j) => j.label === 'synthesis');
  if (synth) set('W4', synth.state === 'accepted' ? 'done' : synth.state === 'running' ? 'running' : 'failed', synth.error || '');
  else if (batchDone) set('W4', 'skipped');

  if (phases.batch && phases.batch.status !== 'RUNNING') fromPhase('validate', phases.batch, phases.batch.status);
  else if (batchDone) set('validate', 'running');
  if (hasReport) set('report', 'done');

  const steps = [...out.values()];
  // The refactor lane is opt-in (ARW_REFACTOR): its step shows only for a run
  // that has it. A simplifier that failed is a warning; the review stands.
  if (phases.refactor) {
    const r = phases.refactor;
    const done = PASS.test(r.status);
    const detail = done ? `${r.unverified || 0} unverified · ${r.broken || 0} broken · ${r.dropped || 0} dropped` : r.status === 'SKIPPED' ? r.reason || '' : `no valid suggestions: ${r.reason || r.status}`;
    steps.splice(steps.findIndex((s) => s.id === 'report'), 0, { id: 'refactor', label: 'Refactor', state: done ? 'done' : r.status === 'SKIPPED' ? 'skipped' : 'warn', detail });
  }
  // A job that ended without finishing: the step it was in failed.
  if (!active && ['failed', 'cancelled', 'interrupted'].includes(jobStatus)) {
    const current = steps.find(s => s.state === 'running') ||
      (phases.batch?.status === 'RUNNING' && !hasReport && !batchDone && !synth && !waves.some(w => /^W/.test(w.wave)) && out.get('W1'));
    if (current) {
      current.state = 'failed';
      current.detail = jobStatus === 'cancelled' ? 'Review cancelled by user' :
        jobStatus === 'interrupted' ? 'Worker interrupted' : 'Review failed';
    }
  }
  return steps;
}

function reviewActivity(jobs, id) {
  const mine = jobs.filter(j => j.kind === 'review' && j.target?.type === 'pr' && j.target.id === id);
  const latest = mine.sort((a,b) => String(b.queued_at).localeCompare(String(a.queued_at)))[0];
  return { active: mine.some(j => ['queued','running'].includes(j.status)), jobStatus: latest?.status, finishedAt: latest?.finished_at };
}

function prProgress(id, { active = false, jobStatus = null, finishedAt } = {}) {
  const { dir } = prDirFromId(id);
  const run = readJsonIfExists(path.join(dir, 'run.json'), {});
  const rev = currentRevision(dir);
  const out = {
    phases: run.phases || {},
    context_id: rev ? rev.id : null,
    units: [],
    waves: [],
    calls: 0,
    tokens_in: 0,
    tokens_out: 0,
    done_units: 0,
    total_units: 0,
    elapsed_ms: 0,
    avg_unit_ms: null,
    eta_ms: null,
  };
  const logFile = path.join(dir, 'review', 'driver.log');
  const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  const parsed = logText ? parseDriverLog(logText) : { jobs: [], waves: [] };
  // A later CLI review can have started after the last dashboard job.
  const batchStart = [...parsed.waves].reverse().find(w => w.wave === 'start');
  const newerPhase = Object.values(run.phases || {}).some(p => p?.status === 'RUNNING' && Date.parse(p.at) > Date.parse(finishedAt));
  if (newerPhase || Date.parse(batchStart?.at) > Date.parse(finishedAt)) jobStatus = null;
  if (!active && ['cancelled','interrupted','failed'].includes(jobStatus)) {
    for (const j of parsed.jobs) if (['running','rejected'].includes(j.state)) j.state = 'failed';
  }
  out.waves = parsed.waves.slice(-12);
  out.steps = reviewSteps({ run, driverLog: logText, active, jobStatus, hasReport: Boolean(rev && fs.existsSync(path.join(rev.dir, 'report.md'))) });
  const live = new Map(parsed.jobs.map((j) => [j.label, j]));
  const state = rev ? readJsonIfExists(path.join(rev.dir, 'jobs.json'), {}) : {};
  for (const unit of (run.review && run.review.units) || []) {
    for (const role of unit.roles) {
      const label = `${unit.id}-${role}`;
      const st = state[`${unit.id}/${role}`];
      const l = live.get(label);
      const stored = st?.errors?.[0];
      const detailed = l?.error === 'invalid JSON' && st?.status === 'EXECUTED_FAIL' &&
        Date.parse(st.at) >= Date.parse(l.at) && typeof stored === 'string' && stored.includes('invalid JSON');
      const error = detailed ? stored : l?.error || stored || null;
      out.units.push({ unit: unit.id, kind: unit.kind, role, status: st ? st.status : 'NOT_RUN', live: l ? l.state : null, attempt: l ? l.attempt : null, mode: l ? l.mode : null, error });
    }
  }
  out.other = parsed.jobs.filter((j) => /^(rebuttal-|synthesis)/.test(j.label));
  const unitElapsed = [];
  let cachedInput = 0;
  // Standard PRs report revision receipts only. Reviewer sessions use their own ledger.
  const standard = !id.includes('~');
  if (standard) Object.assign(out, { missing_usage: 0, missing_input: 0, missing_output: 0 });
  if (rev) {
    const receipts = readJsonIfExists(path.join(rev.dir, 'receipts.json'), {});
    for (const [output, list] of Object.entries(receipts)) {
      for (const r of list) {
        out.calls += 1;
        if (standard) {
          const inputMissing = r.missingInput || missingInput(r);
          // Use the Calls view's validity rules. A partial sum cannot give a cache rate.
          if (cachedInput !== null) {
            const cached = withCacheCount(r).usage.cached_input_tokens;
            cachedInput = cached === null ? null : cachedInput + cached;
          }
          const output = r.usage?.output_tokens;
          const outputMissing = !Number.isSafeInteger(output) || output < 0 ||
            r.missing_usage?.includes('output_tokens') ||
            (r.turns !== undefined && (!Number.isSafeInteger(r.turns) || r.turns < 1));
          if (inputMissing || outputMissing) out.missing_usage++;
          if (inputMissing) out.missing_input++;
          else out.tokens_in += r.usage.input_tokens;
          if (outputMissing) out.missing_output++;
          else out.tokens_out += output;
        } else {
          out.tokens_in += r.usage?.input_tokens || 0;
          out.tokens_out += r.usage?.output_tokens || 0;
        }
        if (/^packets\//.test(output) && typeof r.elapsed_ms === 'number' && r.elapsed_ms > 0) {
          unitElapsed.push(r.elapsed_ms);
        }
      }
    }
  }
  if (standard) {
    if (!Number.isSafeInteger(out.tokens_in)) out.tokens_in = null;
    if (!Number.isSafeInteger(out.tokens_out)) out.tokens_out = null;
    out.cached_input = out.calls && out.tokens_in !== null ? cachedInput : null;
  }
  out.total_units = out.units.length;
  out.done_units = out.units.filter((u) => u.status === 'EXECUTED_PASS' || u.live === 'accepted').length;
  const startWave = [...parsed.waves].reverse().find((w) => w.wave === 'start');
  const lastWave = parsed.waves[parsed.waves.length - 1];
  const lastJob = parsed.jobs[parsed.jobs.length - 1];
  const startIso = (startWave && startWave.at) || (run.phases && run.phases.batch && run.phases.batch.at) || (run.phases && run.phases.prepare && run.phases.prepare.at) || null;
  const endIso = active ? null : ((lastWave && lastWave.at) || (lastJob && lastJob.at) || null);
  if (startIso) {
    const t0 = Date.parse(startIso);
    const t1 = endIso ? Date.parse(endIso) : Date.now();
    if (Number.isFinite(t0) && Number.isFinite(t1) && t1 >= t0) out.elapsed_ms = t1 - t0;
  }
  if (unitElapsed.length) {
    out.avg_unit_ms = Math.round(unitElapsed.reduce((a, b) => a + b, 0) / unitElapsed.length);
    const workersMatch = startWave && /workers=(\d+)/.exec(startWave.text || '');
    const workers = Math.max(1, Number((workersMatch && workersMatch[1]) || process.env.ARW_WORKERS || 4));
    const remaining = Math.max(0, out.total_units - out.done_units);
    const stopped = !active && ['failed','cancelled','interrupted'].includes(jobStatus);
    if (!stopped && lastWave?.wave !== 'done') {
      out.eta_ms = remaining > 0 ? Math.round((remaining * out.avg_unit_ms) / workers) : 0;
    }
  }
  if (id.includes('~')) {
    Object.assign(out, require('./reviewer-metrics').reviewerMetrics(dir, active, finishedAt));
    if(rev && require('../lib/reviewer-study').usesRecords(out.study)) {
      try {
        const draft=require('../lib/reviewer-continuation').progress(dir);
        if(draft?.tasks) {
          const units=run.review.units.filter(u=>u.chunks&&!u.vote&&!u.hunt);
          out.recordWork={saved:draft.saved,total:draft.tasks,files:draft.assigned,
            callers:units.reduce((n,u)=>n+(u.impacts?.length||0),0),
            checks:units.reduce((n,u)=>n+(u.checks?.length||0),0),counts:draft.counts};
        }
      } catch {out.recordWorkUnavailable=true;}
    }
  }
  return out;
}

// Some executors initialize counters before receiving usage. Keep the
// receipt, but do not turn an unreported cache count into a measured zero.
function withCacheCount(r) {
  const cached = r.usage?.cached_input_tokens;
  if (!r.missingInput && !missingInput(r) && !r.missing_usage?.includes('cached_input_tokens') &&
      Number.isSafeInteger(cached) && cached >= 0 && cached <= r.usage.input_tokens) return r;
  return { ...r, usage:{ ...r.usage, cached_input_tokens:null } };
}

function callRow(r, prefix) {
  const {output} = r;
  return {
    output,
    label: r.label || output,
    attempt: r.attempt,
    mode: r.mode,
    ...(r.context_budget?.version === 1 ? {context_budget:Object.fromEntries(
      ['window_tokens','effective_limit','estimated_input_tokens','peak_context_tokens','max_turn_input','context_samples','recovery_attempt','semantic_tokens']
        .map(k=>[k,Number.isSafeInteger(r.context_budget[k]) ? r.context_budget[k] : null])
        .concat([['decision',String(r.context_budget.decision).slice(0,24)]]))} : {}),
    model: r.model,
    elapsed_ms: r.elapsed_ms,
    tokens_in: (r.usage && r.usage.input_tokens) || 0,
    tokens_cached: r.usage.cached_input_tokens,
    tokens_out: (r.usage && r.usage.output_tokens) || 0,
    turns: r.turns,
    commands: r.commands,
    mcp_calls: Number.isSafeInteger(r.mcp_calls) && r.mcp_calls >= 0 ? r.mcp_calls : null,
    error_class: r.error_class || null,
    error_message: r.error_message || null,
    validation_errors: r.validation_errors == null ? null : r.validation_errors,
    dir: r.attempt_dir ? prefix+r.attempt_dir : null,
    at: r.at,
  };
}

function attachFiles(dir, rows, shared) {
  rows.forEach((row,i)=>{
    if (shared.has(i)) {
      row.ambiguous = true;
      row.files = [];
    } else row.files = row.dir ? filesIn(dir, row.dir) : [];
  });
}

function filesIn(base, relDir) {
  const abs = path.join(base, relDir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs).filter((n) => fs.statSync(path.join(abs, n)).isFile()).map((n) => `${relDir}/${n}`);
}

// Every model call of a PR run (planning + review), with its attempt files.
function contextEvents(dir) {
  const file=path.join(dir,'context-events.jsonl');
  if (!fs.existsSync(file)) return [];
  const fd=fs.openSync(file,'r');
  try {
    const size=fs.fstatSync(fd).size;
    const buf=Buffer.alloc(Math.min(size,32768));
    const n=fs.readSync(fd,buf,0,buf.length,size-buf.length);
    return buf.toString('utf8',0,n).split('\n').flatMap(line=>{
      try {
        const r=JSON.parse(line);
        if (r.version!==1 || !['SPLIT_REQUIRED','OVERSIZED','COMPACT_REQUIRED','UNKNOWN','WARN'].includes(r.decision)) return [];
        return [{label:String(r.label).slice(0,100),decision:r.decision,blocked:r.blocked===true,
          estimate:Number(r.estimated_input_tokens)||0,limit:Number(r.effective_limit)||null}];
      } catch { return []; } // partial first or last record
    }).slice(-10);
  } finally { fs.closeSync(fd); }
}

function readForecast(dir) {
  const file=path.join(dir,'context-forecast.json');
  try {
    if(fs.statSync(file).size>4096) return null;
    const {version,status,minimum_packet_calls,estimated_input}=readJsonIfExists(file,null);
    if(version===1 && ['LOWER_BOUND','UNKNOWN','BUDGET_AT_RISK'].includes(status) &&
        [minimum_packet_calls,estimated_input].every(n=>Number.isSafeInteger(n)&&n>=0))
      return {status,minimum_packet_calls,estimated_input};
  } catch { /* unavailable or partial observation */ }
  return null;
}

// A repair's own errors describe its result. Show the preceding receipt's
// recorded categories only, never its untrusted diagnostic text.
function recordedErrors(r) {
  const errors = Array.isArray(r.errors) ? r.errors : [];
  if (r.validation_errors > errors.length) return 'Incomplete list';
  if (!errors.length) return r.repair_reason === 'syntax' ? 'JSON syntax' : 'Unknown error';
  const kinds = new Set(errors.map(error => {
    if (typeof error !== 'string') return 'Other errors';
    if (/^\$\.findings\[\d+\]\.evidence_links:/.test(error)) return 'Evidence links';
    if (/^\$[\w.\[\]]+: quote not found at lines/.test(error)) return 'Quote mismatch';
    if (/not one JSON object|invalid JSON/.test(error)) return 'JSON syntax';
    if (/missing required field|unknown field|expected (array|string|object)|allowed shape/.test(error)) return 'Schema';
    if (/coverage/.test(error)) return 'Coverage';
    return 'Other errors';
  }));
  return kinds.size > 1 ? 'Mixed errors' : [...kinds][0];
}

function annotateRepairs({ rows, shared }, calls) {
  const chains = new Map();
  rows.forEach((r, i) => {
    const key = JSON.stringify([r.planning, r.output]);
    if (!chains.has(key)) chains.set(key, []);
    chains.get(key).push(i);
  });
  for (const indices of chains.values()) {
    const seen = new Set(), repeated = new Set();
    for (const i of indices) {
      const n = rows[i].attempt;
      if (seen.has(n)) repeated.add(n);
      seen.add(n);
    }
    indices.forEach((i, pos) => {
      const r = rows[i];
      if (r.mode !== 'repair' || r.transport_retry) return;
      const j = indices[pos - 1], prev = rows[j];
      const paired = prev && r.label && prev.label === r.label &&
        prev.execution_generation === r.execution_generation && Number.isSafeInteger(r.attempt) && r.attempt > 1 &&
        prev.attempt === r.attempt - 1 && !repeated.has(prev.attempt) && !repeated.has(r.attempt) &&
        !shared.has(i) && !shared.has(j) && calls[j].attempt !== 'Transport' &&
        Date.parse(prev.at) < Date.parse(r.at);
      calls[i].repair_after = paired ? recordedErrors(prev) : 'Unpaired';
    });
    // Use a receipt position for this response only. Labels can span several outputs.
    const first = indices[0];
    if (indices.length >= 3 && rows[first].output && rows[first].mode === 'full' &&
        rows[first].attempt === 1 && indices.slice(1).every(i =>
          calls[i].repair_after && calls[i].repair_after !== 'Unpaired')) {
      for (const i of indices) calls[i].repair_chain = first + 1;
    }
  }
}

// Group by assigned files, never by what we guess the model read. Keep the
// folder lists once per unit, even when a job needed several attempts.
function annotateFolders(dir, rev, rows, stats) {
  const { loadContext, planDigest } = require('../lib/freeze');
  let context, plan;
  try {
    context = loadContext(dir);
    plan = readJsonIfExists(path.join(rev.dir, 'units.json'));
    if (context.context_id !== rev.id || planDigest(plan) !== context.plan_sha256) return;
  } catch { return; } // Older or incomplete snapshots still have usable receipts.
  if (!Array.isArray(context.source?.reviewable)) return;
  const files = new Set(context.source.reviewable);
  const byId = new Map();
  for (const unit of plan.units) {
    if (typeof unit.id === 'string') byId.set(unit.id, byId.has(unit.id) ? null : unit);
  }
  const assignments = [], packets = new Map();
  for (const unit of byId.values()) {
    if (!unit || unit.chunks || !Array.isArray(unit.roles) || !Array.isArray(unit.covers)) continue;
    const paths = unit.covers.filter(s => typeof s === 'string' && s.startsWith('file:')).map(s => s.slice(5));
    if (!paths.length || paths.some(f => !files.has(f) || !f || f.split('/').some(s => !s || s === '.' || s === '..'))) continue;
    const folders = [...new Set(paths.map(f => path.posix.dirname(f)))];
    for (const role of unit.roles) {
      const output = `packets/${role}/${unit.id}.json`;
      packets.set(output, { label: unit.id + '-' + role, folders });
    }
  }
  const indices = new Map();
  rows.forEach((r, i) => {
    const match = packets.get(r.output);
    if (r.planning || !match || match.label !== r.label) return;
    if (!indices.has(match.folders)) indices.set(match.folders, assignments.push(match.folders) - 1);
    stats.calls[i].assignment = indices.get(match.folders);
  });
  if (assignments.length) stats.assignmentFolders = assignments;
}

function prCalls(id, jobs = null) {
  const { dir } = prDirFromId(id);
  const rev = currentRevision(dir);
  const usage = require('../lib/token-attribution');
  const snapshot = usage.reviewAttempts(dir, rev?.dir);
  snapshot.rows = snapshot.rows.map(withCacheCount);
  const rows = snapshot.rows.map(r=>callRow(r, r.planning ? 'plan-work/' : `review/revisions/${rev.id}/`));
  attachFiles(dir, rows, snapshot.shared);
  if (jobs) {
    const stats = usage.attribution(dir, rev?.dir, snapshot);
    annotateRepairs(snapshot, stats.calls);
    const job = jobs.filter(j => j.kind === 'review' && j.target?.id === id)
      .sort((a,b) => String(b.queued_at).localeCompare(String(a.queued_at)))[0];
    const wall = Date.parse(job?.finished_at) - Date.parse(job?.started_at);
    if (rev) {
      annotateFolders(dir, rev, snapshot.rows, stats);
      stats.forecast=readForecast(rev.dir);
      const summary=path.join(rev.dir,'context-summary.json');
      if (fs.existsSync(summary) && fs.statSync(summary).size<=128*1024) {
        const data=readJsonIfExists(summary,null);
        if (data?.version===1 && data.context_id===rev.id && Array.isArray(data.roots))
          stats.context_roots=data.roots;
      }
    }
    stats.context_events = [...contextEvents(path.join(dir,'plan-work')),...(rev ? contextEvents(rev.dir) : [])];
    stats.wall_ms = wall >= 0 ? wall : null;
    return { rows, stats };
  }
  return rows;
}

function ticketCalls(key) {
  const dir = ticketDirFromKey(key);
  const {receiptAttempts,sharedAttempts} = require('../lib/token-attribution');
  const rows = receiptAttempts(path.join(dir,'work')).map(r=>callRow(withCacheCount(r),'work/'));
  for (const r of rows) {
    if (r.attempt != null && (!r.dir || !fs.existsSync(path.join(dir, r.dir)))) r.dir = `work/attempts/${r.output}-${r.attempt}`;
  }
  attachFiles(dir, rows, sharedAttempts(rows.map(r=>r.dir)));
  return rows.sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

function ticketIntake(key) {
  const dir = ticketDirFromKey(key);
  const run = readJsonIfExists(path.join(dir, 'run.json'), {});
  const intake = (run.stages && run.stages.intake) || {};
  const evidence = ['ticket-evidence.md', ...filesIn(dir, 'evidence')].filter((f) => fs.existsSync(path.join(dir, f)));
  const history = filesIn(dir, 'history');
  const docs = ['requirements.md', 'spec.md', 'analysis.md'].filter((f) => fs.existsSync(path.join(dir, f)));
  return { source: intake.source || null, confluence_pages: intake.confluence_pages || [], extras: intake.extras || [], evidence, spec_history: history, docs };
}

module.exports = { readForecast, contextEvents, reviewActivity, safeRead, prFile, ticketFile, prProgress, prCalls, ticketCalls, ticketIntake, parseDriverLog, reviewSteps };
