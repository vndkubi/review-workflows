'use strict';
const contextBudget = require('./context-budget');
const splitter = require('./context-split');
const coverage = require('./coverage-ledger');
// Trusted review runtime: wave scheduler, repair loop, receipts, validation.
// Waves: W1 first-pass packets (parallel) -> W2 seam packets (after their
// dependencies) -> W3 blind red-team rebuttals, one per duplicate cluster ->
// W4 synthesis. Every subprocess is bracketed by a context verification; a
// drift aborts the batch without adopting anything.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sha256, sha256Value, writeJsonAtomic, readJson, readJsonIfExists, parseModelJson, envInt, nowIso, runPool, ensureDir } = require('./util');
const { evidenceFile, loadContext, verifyContext, revisionDir, reviewDir, readInput } = require('./freeze');
const { makeSources, canonicalizeCandidate, canonicalizeSynthesis, salvageCandidate, salvagePacket, validatePacket, validateRebuttal, validateSynthesis, validatePlain } = require('./validate');
const { findingClusters, SEVERITY_RANK } = require('./cluster');
const { computeOutcome, changedLinesByPath, isPreExisting, isTestOnlyFinding, testPathNonBlocking, bucketOf, staticCorroborates, BLOCKING, SUGGESTION } = require('./outcome');
const { effortFor } = require('./effort');
const prompts = require('./prompts');
const { outputSchema, stripNulls, validateAgainst } = require('./schema');
const { validationDigest } = require('./artifacts');
const { ProviderBreaker } = require('./provider-breaker');
const { cleanupSession } = require('./codex');
const { selectImplicitSpecForFinding } = require('./implicit-spec');

const TIMEOUT_RESUME_PROMPT =
  'Continue exactly where you left off using the files and evidence you already read. Finish any remaining required check quickly and reply now with ONLY the final valid JSON object matching the schema.';
const SILENT_RESUME_PROMPT =
  'Your previous turn finished without a final message. Using what you already read, reply now with ONLY the final valid JSON object matching the schema.';

function jitteredBackoff(baseMs, retryIndex) {
  const exp = baseMs * Math.pow(2, Math.min(retryIndex, 4));
  const jitter = 0.75 + Math.random() * 0.5;
  return Math.max(1, Math.round(exp * jitter));
}

const outputPolicy = require('./output-policy');
const completion = require('./packet-completion');
const evidenceFormat = require('./evidence-format');

const STATUS = {
  INCONCLUSIVE: 'INCONCLUSIVE',
  NOT_RUN: 'NOT_RUN',
  PASS: 'EXECUTED_PASS',
  FAIL: 'EXECUTED_FAIL',
  BLOCKED: 'ENVIRONMENT_BLOCKED',
  BUDGET: 'BUDGET_EXCEEDED',
  SKIPPED: 'SKIPPED',
};

class ContextDrift extends Error {}

function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// Removes a lock judged stale from its content `seen`, unless it has changed
// since: another driver may have reclaimed it and now hold a live one.
// Deleting by path after a check would remove that live lock, so reclaimers
// serialize on a second exclusive file and re-read under it. A reclaimer
// that dies inside these few lines leaves driver.lock.reclaim behind; that
// needs a manual delete (the error says so).
function reclaimStale(lock, seen) {
  const guard = `${lock}.reclaim`;
  let fd;
  try {
    fd = fs.openSync(guard, 'wx');
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
  try {
    if (readOrNull(lock) !== seen) return false;
    fs.unlinkSync(lock);
    return true;
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(guard);
  }
}

// One driver per run. The lock file is created exclusively ('wx'), so two
// processes starting together cannot both pass a check and then write. A
// lock left by a process that is gone is reclaimed (once), only if it is
// still the lock that was judged stale (reclaimStale).
function acquireLock(runDir) {
  return acquireLockFile(path.join(ensureDir(reviewDir(runDir)), 'driver.lock'), 'driver');
}

// The same, for any lock file.
function acquireLockFile(lock, what = 'process') {
  const token = crypto.randomBytes(8).toString('hex');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: nowIso(), token }));
      fs.closeSync(fd);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const seen = readOrNull(lock);
      let held = {};
      try {
        held = JSON.parse(seen) || {};
      } catch {
        /* being written */
      }
      if (held.pid === process.pid) throw new Error(`this process already holds ${lock}`);
      let alive = false;
      if (!Number.isInteger(held.pid)) {
        // Being written right now by its creator, unless it has been like that for a while.
        let age = Infinity;
        try {
          age = Date.now() - fs.statSync(lock).mtimeMs;
        } catch {
          /* gone already */
        }
        alive = age < 60000;
      } else {
        try {
          process.kill(held.pid, 0);
          alive = true;
        } catch (e) {
          alive = e.code === 'EPERM'; // exists, owned by someone else
        }
      }
      if (alive || attempt === 1) throw new Error(`another ${what} (pid ${held.pid}) holds ${lock}`);
      // Stale: its process is gone. A null `seen` means the lock vanished: just retry.
      if (seen !== null && !reclaimStale(lock, seen)) throw new Error(`another ${what} is taking over ${lock} (if none is running, delete ${lock}.reclaim)`);
    }
  }
  // Release only our own lock, recognised by its token.
  return () => {
    try {
      if (JSON.parse(readOrNull(lock) || '{}').token === token) fs.unlinkSync(lock);
    } catch {
      /* already removed */
    }
  };
}

function makeLogger(runDir) {
  const file = path.join(ensureDir(reviewDir(runDir)), 'driver.log');
  return (msg) => {
    const line = `${nowIso()} pid=${process.pid} ${msg}`;
    fs.appendFileSync(file, `${line}\n`);
    process.stderr.write(`${line.slice(11, 19)} ${msg}\n`);
  };
}

function packetRel(unitId, role) {
  return `packets/${role}/${unitId}.json`;
}

function rehuntUnitFor(unit) {
  const files = (unit.covers || []).filter((c) => c.startsWith('file:'));
  return {
    id: `${unit.id}_rehunt`,
    kind: 'viewpoint',
    hunt: true,
    evidence_contract: unit.evidence_contract,
    rehunt: true,
    desc: `Focused second-pass hotspot mask-and-rehunt on ${unit.id} with prior findings masked out.`,
    covers: [`viewpoint:${unit.id}_rehunt`, ...files],
    depends_on: [],
    required: false,
    roles: ['technical'],
    checks: [],
    impacts: [],
    leads: [],
  };
}

function voteUnitFor(unit) {
  const files = (unit.covers || []).filter((c) => c.startsWith('file:'));
  return {
    id: `${unit.id}_vote`,
    kind: 'viewpoint',
    hunt: true,
    evidence_contract: unit.evidence_contract,
    vote: true,
    vote_of: unit.id,
    desc: `Independent shuffled-order second-pass vote on hotspot unit ${unit.id}.`,
    covers: [`viewpoint:${unit.id}_vote`, ...files],
    depends_on: [],
    required: false,
    roles: ['technical'],
    checks: [],
    impacts: [],
    leads: [],
  };
}

function jobsFor(review) {
  const jobs = [];
  for (const unit of review.units) for (const role of unit.roles) jobs.push({ unit, role, required: unit.required });
  return jobs;
}

// Hunt packets cover viewpoints only. Keep the leading viewpoints in risk
// order, but let one required file review start before the whole budget can
// be consumed by hunts. No change to the set of jobs or the obligations.
function reviewerOrder(jobs, workers) {
  const slot = Math.max(1,workers-1);
  const index = jobs.findIndex(({unit,required}) => required && !unit.hunt &&
    (unit.covers || []).some(c=>c.startsWith('file:')));
  if (index <= slot || !jobs.slice(0,slot+1).every(j=>j.unit.hunt)) return jobs;
  const ordered = [...jobs];
  ordered.splice(slot,0,ordered.splice(index,1)[0]);
  return ordered;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Dynamic worker pool bounded to at most `width` concurrent jobs. A worker may
// call `enqueue(task, { front })` to schedule follow-up work while idle slots
// exist (used for streaming W1 || W3).
async function runDynamicPool(initialItems, width, fn, balance = false) {
  const queue = [...initialItems];
  const maxWorkers = Math.max(1, width || 1);
  const lane = task => task.kind!=='w1' ? null : task.unit.chunks ? 'files' : task.unit.hunt ? 'hunt' : null;
  const running = {files:0,hunt:0};
  function take() {
    if (balance && maxWorkers>1) {
      const want = running.hunt<=running.files ? 'hunt' : 'files';
      const i = queue.findIndex(task=>lane(task)===want);
      if (i>=0) return queue.splice(i,1)[0];
    }
    return queue.shift();
  }
  let active = 0;
  let firstErr = null;
  return new Promise((resolve, reject) => {
    const pump = () => {
      if (firstErr && active === 0) return reject(firstErr);
      while (!firstErr && active < maxWorkers && queue.length > 0) {
        const item = take();
        const group = balance && lane(item);
        if (group) running[group]++;
        active += 1;
        Promise.resolve()
          .then(() => fn(item, enqueue))
          .catch((err) => {
            if (!firstErr) firstErr = err;
          })
          .finally(() => {
            if (group) running[group]--;
            active -= 1;
            pump();
          });
      }
      if (active === 0 && (firstErr || queue.length === 0)) {
        if (firstErr) reject(firstErr);
        else resolve();
      }
    };
    const enqueue = (item, { front = false } = {}) => {
      if (firstErr) return;
      if (front) queue.unshift(item);
      else queue.push(item);
      pump();
    };
    pump();
  });
}

// Identity fields the runtime already knows. Overwriting them is not trust in
// the model; it removes busywork (copying 64-hex strings) that models garble.
function fillKnown(known) {
  return (candidate) => {
    const changes = [];
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return changes;
    for (const [key, value] of Object.entries(known)) {
      if (JSON.stringify(candidate[key]) !== JSON.stringify(value)) changes.push(`$.${key}: filled by runtime`);
      candidate[key] = value;
    }
    return changes;
  };
}

// One ceiling per run for planning and review calls together
// (ARW_MAX_CALLS, ARW_MAX_INPUT_TOKENS; 0 = no limit). A job that would start
// beyond it stops as BUDGET_EXCEEDED, which leaves the review incomplete.
//
// Admission is a reservation: calls already started but not yet receipted
// (env.inflight) count, and the slot is taken synchronously before the
// executor is awaited, so parallel workers cannot all pass the same check.
// Input tokens are reserved from a conservative estimate of the prompt and
// replaced by the real count when the receipt is written.
function budgetExceeded(env, estimate = 0) {
  const maxCalls = envInt('ARW_MAX_CALLS', 0);
  const maxInput = envInt('ARW_MAX_INPUT_TOKENS', 0);
  if (!maxCalls && !maxInput) return null;
  const planning = readJsonIfExists(path.join(env.runDir, 'plan-work', 'receipts.json'), {});
  if (maxInput && [planning,env.receipts].some(group=>Object.values(group).some(rows=>
      rows.some(r=>!Number.isSafeInteger(r.usage?.input_tokens) || r.usage.input_tokens<0))))
    return 'budget exceeded: cannot account for missing input token usage';
  const plan = sumUsage(planning);
  const run = sumUsage(env.receipts);
  const calls = plan.calls + run.calls + (env.inflight || 0);
  const input = plan.input_tokens + run.input_tokens + (env.inflightTokens || 0);
  if (maxCalls && calls >= maxCalls) return `budget exceeded: ${calls} model calls (limit ${maxCalls})`;
  if (maxInput && input + estimate > maxInput) return `budget exceeded: ${input} input tokens${estimate ? ` + ~${estimate} for this call` : ''} (limit ${maxInput})`;
  return null;
}

function reserve(env, estimate) {
  env.inflight = (env.inflight || 0) + 1;
  env.inflightTokens = (env.inflightTokens || 0) + estimate;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    env.inflight -= 1;
    env.inflightTokens -= estimate;
  };
}

// Shared by scheduler preview and execution.
// One model job with the repair loop: full -> repair x N -> one fresh full.
// Inside an attempt, timeout/stall/network/silent-turn failures resume the
// existing Codex thread (when ARW_SESSION_RESUME !== 'off') instead of
// restarting cold and re-billing the entire prompt.
function renderRequest(env,spec,{useSchema=true,repair=null,followup='',recoveries=0,preview=false}={}) {
  const {context,log}=env;
  const config=context.execution?.context_budget || contextBudget.settings();
  const executorName = String(process.env.ARW_EXECUTOR || 'codex').trim().toLowerCase();
  const nativeSchema = Boolean(useSchema && spec.outputSchema && outputPolicy.nativeAllowed(spec.model, executorName));
  const targeted = Boolean(spec.packetRole && executorName === 'codex' && !nativeSchema && outputPolicy.completionMode() === 'targeted');
  const target = targeted ? repair?.target : null;
  if (!preview && target?.evidence) for (const e of target.evidence) {
    log('[EVIDENCE_REPAIR] '+spec.label+' finding='+e.finding_id+' errors='+e.errors.join(',')+' candidates='+e.candidates.length);
  }
  const packetSchema = targeted ? completion.template(spec.unit,spec.packetRole) : null;
  let numbered=null, withheldDiff=false;
  if(context.execution?.numbered_patch && targeted && !target && !env.reviewer && spec.packetRole==='technical'){
    const file=path.join(revisionDir(env.runDir,context.context_id),'review.patch');
    if(fs.existsSync(file)){
      const transport=require('./numbered-patch');
      numbered=transport.prepare(fs.readFileSync(file,'utf8'),spec.unit,context.source.reviewable,
        undefined,context.execution.numbered_patch==='context'?env.sources:null,
        {code:(file,rev)=>env.sources?.code?.(file,rev),onWithheld:()=>{withheldDiff=true;}});
      if(numbered)transport.allow(packetSchema);
    }
  }
  const callerChecks=require('./reviewer-semantics').assignment(env,spec);
  const noteRefs=require('./reviewer-study').enabled(env.study,'B7.5') && callerChecks.length>0 && targeted && !target && !repair && !spec.unit?.chunks;
  if(noteRefs) packetSchema.$defs.packet.properties.checked_notes={type:'string',pattern:'^[a-f0-9]{64}$'};
  const excerpts=targeted && !target && env.reviewer && spec.packetRole==='technical' && spec.unit.chunks &&
    require('./reviewer-study').enabled(spec.unit.study,'B3') ?
    require('./reviewer-refs').prepare(env.runDir,context,spec.unit) : null;
  if(excerpts) require('./reviewer-refs').allow(packetSchema);
  const strategy = {
    schema_mode: !spec.outputSchema ? 'none' : nativeSchema ? 'native' : 'inline',
    completion_mode: target ? 'targeted' : targeted ? 'draft' : 'legacy',
    ...(!target && repair?.previous && repair.previous.length > 60000 ? { repair_previous_truncated: true } : {}),
    ...(target?.evidence ? {evidence_repair: {
      findings_before: target.packet.findings.length,
      targets: target.evidence.map(e=>({id:e.finding_id, errors:e.errors, candidates:e.candidates.length, ...(e.zero_candidate ? {zero_candidate:true} : {})})),
    }} : {}),
    ...(target?.scoped ? {scoped_repair: { kind: target.scoped.kind, paths: target.paths,
      ...(target.scoped.kind==='citation_selection'?{expanded_anchors:target.scoped.anchors}:{}) }} : {}),
  };
  const coverageOnly = target?.missing.length ? target.missing : null;
  const index = context.execution?.evidence_refs === 'index';
  const compact = env.reviewer || context.execution?.context_compaction === 'compact';
  const graphFormat = targeted && (index || compact) && spec.unit.evidence_contract?.mode !== 'off' &&
    spec.unit.evidence_contract?.refs?.length > 0;
  const repairFormat = targeted && compact && Boolean(target);
  const format = graphFormat ? {index,compact} : null;
  // The output template must remain the final block, including on repairs.
  const warning = withheldDiff ? '[REDACTED:payment] Numbered patch unavailable. Record a coverage gap for missing evidence.\n' : '';
  const basePrompt = ['obligation_rows','caller_range','confirmed_sources','citation_selection','missing_leads'].includes(target?.scoped?.kind)
    ? prompts.obligationRepair(env.runDir,context,spec.unit,target)
    : warning + outputPolicy.promptScope.run({ native: nativeSchema, compactRebuttal:spec.compactRebuttal, packetSchema, excerpts, numbered, patch: Boolean(target), coverageOnly, evidenceFormat:format }, () =>
    spec.buildPrompt(target ? null : repair, { inlineSchema: !nativeSchema })) +
    (target ? '\n'+completion.instructions(target) : '') + (followup ? '\n'+followup : '');
  let callPrompt = basePrompt;
  let repairMeta = null;
  if (graphFormat || repairFormat) {
    const closure = repairFormat ? completion.repairContext(target, {
      unit: spec.unit,
      sources: env.sources,
      anchors: typeof env.sources?.anchors === 'function' ? env.sources.anchors() : undefined,
    }) : null;
    const prepared = evidenceFormat.prepare(basePrompt, target, spec.unit, {
      index: Boolean(format?.index),
      compact,
      ...(env.reviewer ? { clarity: '2a0' } : {}),
      ...(format?.graph ? { graph: format.graph } : {}),
      ...(closure ? { closure } : {}),
    });
    strategy.evidence_format = prepared.stats;
    callPrompt = prepared.prompt;
    if (repairFormat) {
      repairMeta = {
        isolated: Boolean(prepared.stats.isolated_repair),
        kind: closure?.kind || (target.evidence ? 'evidence' : target.missing?.length ? 'coverage' : target.scoped?.kind || 'other'),
        fallback: prepared.stats.isolated_repair ? null : (prepared.stats.fallback || 'insufficient_context'),
        full_bytes: Buffer.byteLength(basePrompt, 'utf8'),
        rendered_bytes: Buffer.byteLength(callPrompt, 'utf8'),
      };
    }
  } else if (target) {
    repairMeta = {
      isolated: false,
      kind: target.evidence ? 'evidence' : target.missing?.length ? 'coverage' : target.scoped?.kind || 'other',
      fallback: 'compact_off',
      full_bytes: Buffer.byteLength(basePrompt, 'utf8'),
      rendered_bytes: Buffer.byteLength(basePrompt, 'utf8'),
    };
  }
  const requestOptions={config,model:spec.model, schema:nativeSchema && spec.outputSchema, images:spec.images,
    hybrid:!!env.mcpServer && context.inputs?.some(i=>i.id==='semantic-facts')};
  if(env.reviewer && require('./reviewer-study').enabled(env.study,'B7.5') && env.mcpServer && !target && spec.unit)
    callPrompt+='\n'+require('./reviewer-repair').searchHints(spec.unit);
  if(callerChecks.length && !target) callPrompt+='\nBefore submitting callers use arw_check_caller_notes({rows:[{caller,verdict,note}]}) once for the assigned group (max 128 rows per call). Correct generic explanations using the actual source. This does not submit or prove coverage. If unavailable, still submit the complete review.';
  if(noteRefs) callPrompt+='\nIf the last check returns checked_notes, copy its full digest to the top-level checked_notes field and use note:"@checked" on each corresponding impact_verdicts row with unchanged caller and verdict. Keep all evidence. Otherwise write full notes and omit checked_notes.';
  const original=callPrompt;
  const recovery=require('./context-recovery');
  let prepared=recovery.prepare(original,spec.unit,requestOptions,recoveries>0);
  if (prepared) {
    const before=contextBudget.measure(original,requestOptions);
    if (!preview && before.blocked) contextBudget.event(revisionDir(env.runDir,context.context_id),spec.label,{...before,decision:'COMPACT_REQUIRED'},log);
    callPrompt=prepared.prompt;
  }
  return {callerChecks,noteRefs,excerpts,numbered,nativeSchema,targeted,target,strategy,format,repairMeta,requestOptions,original,recovery,prepared,callPrompt};
}

async function runModelJob(env, spec) {
  return require('./payment-data').withPaymentJob(spec.unit?.evidence_contract?.refs,
    () => runScopedModelJob(env, spec), spec.dependencies);
}

async function runScopedModelJob(env, spec) {
  const { runDir, context, executor, log, receipts, flushReceipts } = env;
  const verify = env.verify || verifyContext;
  const breaker = env.breaker || new ProviderBreaker();
  const dir = revisionDir(runDir, context.context_id);
  const repairs = envInt('ARW_REPAIR_ATTEMPTS', 2);
  const max429 = envInt('ARW_MAX_429_RETRIES', 3);
  const backoffBase = envInt('ARW_429_BACKOFF_MS', 60000);
  const sessionResumeOn = process.env.ARW_SESSION_RESUME !== 'off';
  const maxResumes = envInt('ARW_MAX_RESUME_ATTEMPTS', 2);
  const maxNetRetries = envInt('ARW_MAX_NETWORK_RETRIES', 3);
  const netBackoffBase = envInt('ARW_NETWORK_BACKOFF_MS', 5000);
  const liveProgress = process.env.ARW_LIVE_PROGRESS !== 'off';
  const onProgress = liveProgress
    ? (ev) => {
        if (!ev) return;
        if (ev.kind === 'command') log(`progress ${spec.label} cmd #${ev.count}: ${String(ev.command || '').slice(0, 100)}`);
        else if (ev.kind === 'turn') log(`progress ${spec.label} turn #${ev.turns}${ev.usage && ev.usage.input_tokens ? ` (${ev.usage.input_tokens} in)` : ''}`);
      }
    : null;
  // spec.initialRepair: the job starts as a repair of a previous output.
  const modes = [spec.initialRepair ? 'repair' : 'full', ...Array(repairs).fill('repair'), 'fresh'];
  let repair = spec.initialRepair || null;
  let useSchema = true; // switched off after a degenerate structured response
  let lastErrors = [];
  const usedThreads = new Set();
  let followup = '';
  let placeholderAttempt = -1;
  const profile = JSON.stringify([spec.model, spec.effort, 'inline']);
  const stopped = env.placeholderStops || (env.placeholderStops = new Map());
  let protectedIds = [];
  let bestDraft = null;
  let retainedRows = null;
  let protectedDraft = null;
  let firstProtectedFindings = null;
  let previousFindings;
  const config=context.execution?.context_budget || contextBudget.settings();
  let recoveries=0;
  const rejectedPrompts=new Set();
  // Keep transport retries and provider failures out of the comparison.
  // Only a repeated rejected answer under the same binding and complete
  // diagnostics can skip the remaining repairs for this one job.
  const failedAnswers=new Map();
  function checkProgress(receipt, phase, answer, errors, target) {
    if (!context.execution?.numbered_patch || !spec.packetRole || env.reviewer ||
        receipt.logical_mode==='fresh') return;
    const fingerprint=sha256Value([phase,target?.hash||null,answer,errors]);
    const kind=target?.scoped?.kind;
    const key=kind==='citation_selection'?'select':kind==='confirmed_sources'?'confirm':null;
    const declined=phase==='patch' && key && answer?.base_hash===target.hash &&
      Object.keys(answer).length===2 && Array.isArray(answer[key]) && answer[key].length===0;
    if (!failedAnswers.has(fingerprint) && !declined) {
      failedAnswers.set(fingerprint,receipt.attempt);
      return;
    }
    const next=receipt.attempt;
    let skipped=0;
    while (modes[next+skipped]==='repair') skipped++;
    receipt.no_progress={first_attempt:failedAnswers.get(fingerprint)??next,fingerprint,skipped,
      reason:declined?'declined':'repeated_'+phase};
    if (skipped) modes.splice(next,skipped);
    // The normal protected-draft guard still runs before any fresh call.
    followup='An earlier answer repeated the same validation failure. Recheck the assigned sources independently and verify all required fields and JSON delimiters before replying.';
    log('no progress '+spec.label+': '+receipt.no_progress.reason+', skipped '+skipped+' repair(s)');
  }
  const b74=env.reviewer && require('./reviewer-study').enabled(env.study,'B7.4');
  const recoveryMode=require('./reviewer-study').options(env.reviewer && env.study,context.execution).json_recovery;
  const idPrefix = spec.packetRole && spec.unit?.id ? `${spec.unit.id}-${spec.packetRole}-F` : null;
  const retention=idPrefix && context.execution?.numbered_patch && !env.reviewer
    ? require('./draft-retention').create(idPrefix) : null;
  const isProtectedTarget = (t) => Boolean(t && (t.evidence || t.scoped || t.missing?.length));
  // A self-contained endpoint repair never needs the truncated draft in
  // the prompt. The complete original is still hashed and validated.
  const fitsRepair=(t,size)=>t && (!t.paths.length || size<=60000 || t.scoped?.notes || ['caller_range','confirmed_sources','citation_selection'].includes(t.scoped?.kind) ||
    ((require('./reviewer-study').enabled(env.study,'B7.5') ||
      (context.execution?.numbered_patch && context.execution.context_compaction==='compact')) &&
      t.evidence && completion.repairContext(t,{unit:spec.unit,sources:env.sources})?.complete) ||
    (t.scoped?.callers?.length && t.scoped.callers.every(c=>c.endpoint) && !t.scoped.evidencePreserve.length));
  const isIdentifiableFinding = (f) => Boolean(
    f && typeof f === 'object' &&
    ((typeof f.title === 'string' && f.title.trim().length > 0) ||
      (Array.isArray(f.evidence) && f.evidence.some((e) => e && typeof e.path === 'string' && e.path.trim().length > 0))),
  );
  const findingIdsOf = (pkt, { requireIdentifiable = false } = {}) => {
    if (!idPrefix || !Array.isArray(pkt?.findings)) return [];
    const seen = new Set();
    const out = [];
    for (const f of pkt.findings) {
      const id = f?.id;
      if (typeof id === 'string' && id.startsWith(idPrefix) && /^[1-9][0-9]*$/.test(id.slice(idPrefix.length)) &&
          (!requireIdentifiable || isIdentifiableFinding(f)) && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  };
  const repairFromDraft = (draft, extraError = null) => {
    if (!draft) return null;
    const prev = JSON.stringify(draft.packet, null, 1);
    const errs = extraError ? [...extraError, ...draft.errors].slice(0, 40) : draft.errors.slice(0, 40);
    const next = { errors: errs, previous: prev };
    if (draft.target) {
      if (extraError) draft.target.rejected = extraError;
      next.target = draft.target;
    }
    return next;
  };
  const tryProtectedSalvage = () => {
    if (!bestDraft || bestDraft.malformed || !spec.packetRole) return null;
    const clone = structuredClone(bestDraft.packet);
    const sChanges = [];
    const s1 = salvageCandidate(clone);
    if (s1.length) sChanges.push(...s1);
    let errs = spec.validate(clone);
    if (errs.length && spec.salvage) {
      const s2 = spec.salvage(clone);
      if (s2.length) {
        sChanges.push(...s2);
        errs = spec.validate(clone);
      }
    }
    if (!sChanges.length || errs.length) return null;
    const ids = findingIdsOf(clone);
    if (!protectedIds.every((id) => ids.includes(id))) return null;
    return { value: clone, changes: sChanges };
  };
  // The probe gets private metadata. It measures the same validation as
  // a real attempt without exposing a draft or repairs to the next call.
  function checkCandidate(candidate, raw, {targeted, target, reviewerDraft, numbered}, metadata = {}) {
    // Values the runtime already knows (refs, hashes) are filled, not copied:
    // models reliably garble 64-hex strings.
    const changes = spec.fill ? spec.fill(candidate) : [];
    if (targeted) {
      if(numbered){
        const flows=spec.unit?.obligations?.length?require('./hypotheses').assigned(spec.unit,spec.packetRole):[];
        const exact=require('./numbered-patch').expand(numbered,candidate,env.sources,flows);
        changes.push(...exact);
        metadata.selected_patch_ranges=exact.filter(s=>s.includes(': selected ')).length;
        metadata.repeated_citations=exact.filter(s=>s.includes(': repeated ')).length;
      }
      if (!numbered && !target && spec.unit?.obligations?.length)
        changes.push(...require('./consequences').expand(candidate,require('./hypotheses').assigned(spec.unit,spec.packetRole),env.sources));
      changes.push(...completion.fillDraft(candidate,spec.unit,spec.packetRole,reviewerDraft,raw));
      metadata.filled_fields = changes.map(s => s.split(':')[0]);
    }
    const malformed = targeted && validateAgainst('review', candidate, 'packet').length > 0;
    if (!malformed) {
      if (spec.canonicalize) changes.push(...spec.canonicalize(candidate));
      changes.push(...canonicalizeCandidate(candidate, env.sources, spec.unit || null, { preserveEvidence: Boolean(target?.scoped), allowedPaths: target?.scoped ? target.paths : null }));
    }
    if (env.reviewer && spec.packetRole && !malformed && !target?.evidence && !target?.scoped) {
      changes.push(...evidenceFormat.normalizeReviewerLinks(candidate, spec.unit));
    }
    let errors = malformed ? completion.diagnostics(candidate, spec.unit, spec.packetRole, env.sources) : spec.validate(candidate);
    if(!env.reviewer && targeted && !target && !malformed && errors.length &&
        numbered && spec.packetRole==='technical'){
      const restored=require('./reviewer-repair').restoreViewpointPaths(candidate,errors,env.sources);
      if(restored&&!spec.validate(restored.packet).length){
        candidate=restored.packet;
        metadata.restored_viewpoint_paths=restored.origins;
        changes.push('repeated viewpoint directories: '+JSON.stringify(restored.origins));
        errors=[];
      }
    }
    if (reviewerDraft && spec.packetRole === 'technical' && !malformed && errors.length) {
      if(env.study==='B7.5.1' && !target) {
        const fixed=require('./reviewer-repair').restoreViewpointPath(candidate,errors,env.sources);
        if(fixed && !spec.validate(fixed.packet).length) {
          candidate=fixed.packet;
          metadata.reviewer_viewpoint_path=fixed.origin;
          changes.push('repeated viewpoint directory: '+JSON.stringify(fixed.origin));
          errors=[];
        }
      }
      const restored = evidenceFormat.restoreVerificationPath(candidate,errors,env.sources);
      if (restored && !spec.validate(restored.packet).length) {
        candidate = restored.packet;
        metadata.reviewer_verification_path = restored.origin;
        errors = [];
        changes.push('repeated verification directory: '+JSON.stringify(restored.origin));
      }
    }
    if (env.reviewer && targeted && !malformed && errors.length && !target) {
      const closing = evidenceFormat.extendClosingQuote(candidate,errors,env.sources);
      if (closing && !spec.validate(closing.packet).length) {
        candidate = closing.packet;
        metadata.reviewer_closing_quote = closing.origin;
        errors = [];
        changes.push('existing trigger suffix: '+JSON.stringify(closing.origin));
      }
    }
    if (env.reviewer && targeted && !malformed && errors.length && !target) {
      const restored = completion.repairReviewerDispatch(candidate, errors, context, spec, env.sources);
      if (restored && !spec.validate(restored.packet).length) {
        candidate = restored.packet;
        metadata.reviewer_evidence_reuse = {origins:restored.origins,aliases:restored.aliases};
        errors = [];
        changes.push('existing caller quotes: '+JSON.stringify(restored.origins),
          'unique frozen program aliases: '+JSON.stringify(restored.aliases));
      }
    }
    return {candidate, changes, malformed, errors};
  }

  const acceptPacket = (value, { receipt = null, targetRef = null, salvagedFrom = null } = {}) => {
    const unresolved=retention?.check(value.findings,receipt||salvagedFrom?.receipt);
    if(unresolved?.length){
      flushReceipts();
      return {status:STATUS.INCONCLUSIVE,errors:unresolved};
    }
    const out = path.join(dir, spec.outRel);
    writeJsonAtomic(out, value);
    const outSha = sha256(fs.readFileSync(out));
    let ci = null;
    let ei = null;
    if (firstProtectedFindings && spec.packetRole && Array.isArray(value?.findings)) {
      ci = completion.claimIntegrity(firstProtectedFindings, value.findings, { idPrefix });
      if (ci.warnings.length && salvagedFrom) {
        log('[CLAIM_INTEGRITY] ' + spec.label + ' scope=accepted_output warnings=' + ci.warnings.join(','));
      }
    }
    const baseFindings = targetRef?.evidence ? targetRef.packet.findings : (salvagedFrom ? bestDraft?.packet?.findings : previousFindings);
    if (baseFindings && spec.packetRole) {
      ei = completion.integrity(baseFindings, value.findings, spec.unit);
      for (const row of ei) if (row.warning) {
        const codes = Array.isArray(row.diagnostics) ? row.diagnostics.map((d) => d.code).join(',') : row.warning;
        log('[EVIDENCE_INTEGRITY] ' + row.id + ' ' + codes + ' candidates=' + (row.candidates ?? 'unknown'));
      }
    }
    if (receipt) {
      if (ei) receipt.evidence_integrity = ei;
      receipt.output_sha256 = outSha;
      flushReceipts();
      log(`accepted ${spec.label}`);
    } else if (salvagedFrom) {
      const list = receipts[spec.outRel] || [];
      const sourceRec = salvagedFrom.receipt
        || list.filter((r) => r.attempt === salvagedFrom.attempt && r.output_bytes != null && !r.error_class).at(-1)
        || list.filter((r) => r.attempt === salvagedFrom.attempt).at(-1);
      if (sourceRec) {
        sourceRec.salvage_outcome = {
          salvaged_from_attempt: salvagedFrom.attempt,
          draft_hash: salvagedFrom.draftHash,
          output_sha256: outSha,
          changes: salvagedFrom.changes.slice(0, 40),
          ...(ci ? { claim_integrity: { ...ci, scope: 'accepted_output' } } : {}),
          ...(ei ? { evidence_integrity: ei } : {}),
        };
        flushReceipts();
      }
      log(`accepted ${spec.label} (salvaged protected draft from attempt ${salvagedFrom.attempt})`);
    }
    return { status: STATUS.PASS, value };
  };

  // A packet with explicit abstentions may enter normal rebuttal and
  // synthesis. It cannot discharge those obligations or complete a review.
  function retainPartial(reason) {
    if (!retainedRows) return null;
    const {plan,receipt,hash,attempt,target}=retainedRows;
    const drift=verify(runDir,context);
    if(drift.length) throw new ContextDrift('before row recovery: '+drift.join('; '));
    if(sha256Value(plan.partial)!==hash || spec.validate(plan.partial).length) return null;
    completion.scopeDelta(target,plan.partial);
    receipt.row_stop=reason;
    return acceptPacket(plan.partial,{targetRef:target,salvagedFrom:{
      receipt,attempt,draftHash:sha256(JSON.stringify(target.packet)),
      changes:plan.pending.map(r=>'Unresolved '+r.id)
    }});
  }

  const attemptsRoot = ensureDir(path.join(dir, 'attempts'));
  const safeLabel = spec.label.replace(/[^A-Za-z0-9_-]/g, '_');
  const existingReceipts = Array.isArray(receipts[spec.outRel]) ? receipts[spec.outRel] : [];
  const executionGeneration = existingReceipts.length
    ? existingReceipts.reduce((max, r) => Math.max(max, Number.isInteger(r?.execution_generation) ? r.execution_generation : 1), 0) + 1
    : 1;
  const allocateAttemptDir = (attemptNum, subCallNum) => {
    const genSuffix = executionGeneration > 1 ? `-g${executionGeneration}` : '';
    const retrySuffix = subCallNum > 1 ? `-r${subCallNum - 1}` : '';
    const baseName = `${safeLabel}-${attemptNum}${genSuffix}${retrySuffix}`;
    for (let collision = 0; ; collision += 1) {
      const name = collision === 0 ? baseName : `${baseName}-c${collision}`;
      const full = path.join(attemptsRoot, name);
      try {
        fs.mkdirSync(full);
        return full;
      } catch (err) {
        if (err && err.code === 'EEXIST') continue;
        throw err;
      }
    }
  };
  const makeReceiptId = (attemptDirPath) => {
    const seq = (receipts[spec.outRel]?.length || 0) + 1;
    return `${path.basename(attemptDirPath)}#${seq}`;
  };

  try {
    for (let attempt = 0; attempt < modes.length; attempt += 1) {
      // Compute effective logical mode BEFORE checking the protected-draft guard
      // so a repair attempt with a missing repair object cannot silently fall into fresh.
      let mode = modes[attempt] === 'repair' && !repair ? 'fresh' : modes[attempt];
      // Once a protected draft (with findings, evidence repair, scoped patch,
      // or coverage repair) exists, a fresh full rewrite could discard valid
      // claims or burn tokens fruitlessly. Try mechanical salvage on a clone of
      // the clean bestDraft first; otherwise stop honestly as INCONCLUSIVE.
      const hasProtectedDraft = Boolean(
        protectedIds.length > 0 ||
        (bestDraft && isProtectedTarget(bestDraft.target)) ||
        (protectedDraft && isProtectedTarget(protectedDraft.target)),
      );
      // The last ordinary repair can expose a new, isolated question for
      // the first time. Reuse the existing final slot only for that exact
      // protected draft. Never reopen a declined, repeated or failed patch.
      const latest=bestDraft || protectedDraft;
      const kind=repair?.target?.scoped?.kind;
      const replaceFresh=mode==='fresh' && retention && repairs>0 && attempt===repairs+1 &&
        attempt===modes.length-1 && hasProtectedDraft && latest?.attempt===attempt &&
        latest.target?.hash && latest.target.hash===repair?.target?.hash && !repair.target.rejected &&
        !receipts[spec.outRel]?.at(-1)?.no_progress &&
        ['obligation_rows','citation_selection','confirmed_sources','missing_leads','caller_range'].includes(kind);
      if(replaceFresh)mode='repair';
      if (mode === 'fresh' && (repair?.target?.evidence || repair?.target?.scoped || (repair?.target?.missing.length && repair.target.rejected) || hasProtectedDraft)) {
        const partial=retainPartial('repair_limit');
        if(partial) return partial;
        if (attempt >= 1 && bestDraft && !bestDraft.malformed && hasProtectedDraft) {
          const salvaged = tryProtectedSalvage();
          if (salvaged) {
            return acceptPacket(salvaged.value, {
              salvagedFrom: {
                attempt: bestDraft.attempt,
                draftHash: bestDraft.draftHash,
                receipt: bestDraft.sourceReceipt || null,
                changes: salvaged.changes,
              },
            });
          }
        }
        log(`stopped ${spec.label}: protected draft prevents fresh full rewrite`);
        return { status: STATUS.INCONCLUSIVE, errors: lastErrors };
      }
      if (mode !== 'repair') repair = null;
      const reminder=retention && !repair?.target ? retention.prompt() : '';
      const request=renderRequest(env,spec,{useSchema,repair,followup:[followup,reminder].filter(Boolean).join('\n'),recoveries});
      const {nativeSchema,targeted,target,strategy,format,repairMeta,requestOptions,original,recovery}=request;
      if(replaceFresh){
        if(target!==repair.target) return {status:STATUS.INCONCLUSIVE,errors:lastErrors};
        strategy.replaced_fresh=kind;
      }
      let {prepared,callPrompt}=request;
      const baseSemanticTokens=prepared==null && spec.unit?.java_review?.semantic
        ? recovery.measureSemantic(callPrompt,spec.unit,requestOptions) : null;
      let callMode = mode;
      let transportMode = 'initial';
      let activeThreadId = null;
      let resumeCount = 0;
      let netRetries = 0;
      let rateRetries = 0;
      let subCall = 0;
      let res;
      let attemptDir = null;
      let noteBinding;
      const noteSegments=[];
      let candidateSha = null;
      let release = () => {};

      for (;;) {
        subCall += 1;
        candidateSha = null;
        const slot = await breaker.waitForSlot({ label: spec.label, log, sleep });
        if (!slot.ok) {
          log(`blocked ${spec.label}: ${slot.reason}`);
          return { status: STATUS.BLOCKED, errors: [slot.reason] };
        }
        if (targeted && stopped.get(profile)?.size >= 2) {
          const detail = 'repeated ungrounded placeholders in two jobs on this model and effort';
          log('blocked '+spec.label+': '+detail);
          return {status:STATUS.INCONCLUSIVE, errors:[detail]};
        }
        if (target && callMode === 'resume') callPrompt = 'Continue the targeted completion. Return ONLY the requested repair object for the allowed fields and coverage IDs.';
        if (callMode === 'resume' && (repairMeta || mode === 'repair')) {
          const sent = Buffer.byteLength(callPrompt, 'utf8');
          strategy.repair_context = {
            mode: 'resume',
            kind: repairMeta?.kind || (target?.evidence ? 'evidence' : target?.missing?.length ? 'coverage' : target?.scoped?.kind || 'repair'),
            fallback: null,
            full_bytes: repairMeta?.full_bytes ?? sent,
            rendered_bytes: sent,
            sent_bytes: sent,
          };
        } else if (repairMeta) {
          strategy.repair_context = {
            mode: repairMeta.isolated ? 'isolated' : 'full_fallback',
            kind: repairMeta.kind,
            fallback: repairMeta.fallback,
            full_bytes: repairMeta.full_bytes,
            rendered_bytes: repairMeta.rendered_bytes,
            sent_bytes: Buffer.byteLength(callPrompt, 'utf8'),
          };
        }
        const info = contextBudget.measure(callPrompt, {...requestOptions,recovery:recoveries,resume:callMode==='resume'});
        if (callMode!=='resume' && spec.unit?.java_review?.semantic) {
          info.delivery=prepared?.delivery || 'inline';
          info.semantic_tokens=prepared ? prepared.semantic_tokens : baseSemanticTokens;
          info.original_tokens=prepared?.original_tokens ?? info.estimated_input_tokens;
        }
        if (info.effective_limit!=null && info.estimated_input_tokens>info.effective_limit*.8 &&
            !info.blocked && mode==='full' && env.canSplit?.(spec.unit)) {
          contextBudget.event(dir,spec.label,{...info,decision:'SPLIT_REQUIRED'},log);
          return {status:STATUS.INCONCLUSIVE,context_overflow:true,errors:['context split target exceeded']};
        }
        strategy.context_budget = info;
        contextBudget.event(dir,spec.label,info,log);
        if (rejectedPrompts.size && rejectedPrompts.has(sha256(callPrompt)))
          return {status:STATUS.INCONCLUSIVE,context_overflow:true,errors:['context_overflow: repeated rejected payload']};
        if (info.blocked) return {status:STATUS.INCONCLUSIVE,context_overflow:true,errors:['context_overflow: estimated input '+info.estimated_input_tokens+' exceeds '+info.effective_limit]};
        const estimate = Math.ceil(callPrompt.length / 3); // tokens, on the high side
        // Every call, rate-limit/network/resume retries included, takes a budget slot first.
        const recordProgress=spec.recordStore?.progress();
        const rejectedKeys=spec.recordStore?.rejectedKeys?.();
        const reviewTransport=env.study==='B7.5.1' && subCall>1 ? transportMode : undefined;
        const localStop = executor.reviewAdmission?.(spec.label, estimate, recordProgress, rejectedKeys,reviewTransport);
        if (localStop) {
          log(`stopped ${spec.label}: ${localStop}`);
          const partial=localStop==='NO_PROGRESS' && retainPartial(localStop);
          if(partial) return partial;
          return { status: localStop === 'NO_PROGRESS' ? STATUS.INCONCLUSIVE : STATUS.BUDGET,
            errors: [localStop, ...lastErrors.slice(0, 4)] };
        }
        const over = budgetExceeded(env, estimate);
        if (over) {
          log(`stopped ${spec.label}: ${over}`);
          return { status: STATUS.BUDGET, errors: [over] };
        }
        release = reserve(env, estimate);
        const before = verify(runDir, context);
        if (before.length) {
          release();
          throw new ContextDrift(`before ${spec.label}: ${before.join('; ')}`);
        }
        try {
          attemptDir = allocateAttemptDir(attempt + 1, subCall);
        } catch (err) {
          release();
          throw err;
        }
        const resumeId = callMode === 'resume' ? activeThreadId : null;
        log(`start ${spec.label} attempt=${attempt + 1} mode=${callMode}${resumeId ? ` thread=${resumeId.slice(0, 12)}` : ''}`);
        try {
          let server=env.mcpServer;
          if(request.callerChecks.length && !target) {
            const [script,base]=server.args;
            const file=path.join(attemptDir,'caller-manifest.json');
            noteBinding=request.noteRefs ? sha256Value([context.context_digest,spec.label,attemptDir]) : null;
            writeJsonAtomic(file,{...readJson(base),reviewer_callers:request.callerChecks,
              ...(noteBinding?{note_binding:noteBinding}:{})});
            server={...server,args:[script,file]};
          }
          res = await contextBudget.execute(executor,{
            ...(executor.reviewAdmission ? { reviewLabel: spec.label, inputEstimate: estimate } : {}),
            ...(reviewTransport ? {reviewTransport} : {}),
            prompt: callPrompt,
            cwd: context.source.checkout,
            attemptDir,
            model: spec.model,
            effort: spec.effort,
            sandbox: 'read-only',
            outputSchema: nativeSchema ? spec.outputSchema : undefined,
            images: spec.images,
            ...(server ? { mcpServer: server } : {}),
            ...(resumeId ? { resumeThreadId: resumeId } : {}),
            ...(onProgress ? { onProgress } : {}),
            ...(spec.recordStore ? {
              recordProgress,rejectedKeys,
              readScope:spec.recordStore.owner.keys.filter(k=>k.startsWith('file:')).map(k=>k.slice(5)),
              onCheckpoint(data) {
                if (!Array.isArray(data?.records)) return;
                try {
                  const batch=spec.recordStore.submit(data.records);
                  log(spec.label+' accepted '+batch.accepted+', rejected '+batch.errors.length);
                } catch(err) { log('Record rejected for '+spec.label+': '+err.message); }
              }
            } : {}),
            ...(env.reviewer && spec.unit?.chunks && spec.packetRole==='technical' ? {
              ...(env.checkpointServer ? {mcpServer:env.checkpointServer} : {}),
              readScope:spec.unit.chunks.flatMap(g=>g.paths),
              onCheckpoint(data) {
                try {
                  require('./reviewer-checkpoints').save(env.runDir,context.context_digest,spec.unit,env.sources,data);
                  log('Verified checkpoint '+data.chunk);
                } catch(err) { log('Checkpoint rejected for '+spec.label+': '+err.message); }
              }
            } : {}),
          });
        } catch (err) {
          release();
          // Worker counters and the clock can move during source verification.
          // A reservation denied immediately before dispatch is still local.
          if (executor.reviewAdmission && err.reviewAdmissionStop) {
            log(`stopped ${spec.label} before dispatch: ${err.reviewAdmissionStop}`);
            const partial=err.reviewAdmissionStop==='NO_PROGRESS' && retainPartial(err.reviewAdmissionStop);
            if(partial) return partial;
            return {status:err.reviewAdmissionStop === 'NO_PROGRESS' ? STATUS.INCONCLUSIVE : STATUS.BUDGET,
              errors:[err.reviewAdmissionStop,...lastErrors.slice(0,4)]};
          }
          throw err;
        }
        if (config.context_telemetry==='observe') Object.assign(info,require('./context-experiments').telemetry(res));
        if (res && res.thread_id) {
          activeThreadId = res.thread_id;
          usedThreads.add(res.thread_id);
        }
        if (res.error_class === 'degenerate') {
          useSchema = false;
          log(`${spec.label}: degenerate structured output; retrying without --output-schema`);
        }
        const after = verify(runDir, context);
        if (after.length) {
          release();
          writeJsonAtomic(path.join(dir, 'invalidated.json'), { at: nowIso(), job: spec.label, errors: after });
          throw new ContextDrift(`after ${spec.label}: ${after.join('; ')}`);
        }
        if (request.noteRefs) {
          if (!resumeId || resumeId!==res.thread_id || resumeId!==noteSegments.at(-1)?.thread)
            noteSegments.length=0;
          noteSegments.push({dir:attemptDir,binding:noteBinding,thread:res.thread_id});
        }
        if (res.output != null) {
          const rawOutput = typeof res.output === 'string' ? res.output : String(res.output);
          candidateSha = sha256(rawOutput);
          try {
            fs.writeFileSync(path.join(attemptDir, 'raw-candidate.txt'), rawOutput, { flag: 'wx' });
          } catch (err) {
            release();
            throw err;
          }
        }
        if (['network', 'stall', 'rate_limit'].includes(res.error_class)) breaker.recordFailure(res.error_class);
        else if (res.ok && res.output != null) breaker.recordSuccess();
        else breaker.recordFailure(null);

        const recordRetryReceipt = (retryMode, waitMs = null, retryTransport = null) => {
          (receipts[spec.outRel] = receipts[spec.outRel] || []).push({
            receipt_id: makeReceiptId(attemptDir),
            execution_generation: executionGeneration,
            label: spec.label,
            attempt: attempt + 1,
            mode: retryMode,
            logical_mode: mode,
            transport_mode: retryTransport || transportMode,
            transport_retry: subCall > 1,
            prompt_bytes: res.prompt_bytes,
            ...(request.callerChecks.length && !target ?
              {caller_precheck:require('./reviewer-repair').precheck(attemptDir)} : {}),
            output_bytes: res.output == null ? null : Buffer.byteLength(typeof res.output === 'string' ? res.output : String(res.output)),
            candidate_sha256: candidateSha,
            ...strategy,
            model: res.model,
            exit_code: res.exit_code,
            elapsed_ms: res.elapsed_ms,
            ...(waitMs != null ? { wait_ms: waitMs } : {}),
            usage: res.usage,
            ...(res.usage_events ? {usage_events:res.usage_events} : {}),
            turns: res.turns,
            missing_usage: res.missing_usage,
            commands: res.commands,
            mcp_calls: res.mcp_calls || 0,
            ...(res.thread_id ? { thread_id: res.thread_id } : {}),
            error_class: res.error_class,
            error_message: res.error_message,
            attempt_dir: path.relative(dir, attemptDir).split(path.sep).join('/'),
            at: nowIso(),
          });
          flushReceipts();
          release();
        };

        if (res.error_class==='context_overflow' && config.context_guard==='enforce' &&
            recoveries<config.context_max_recovery) {
          const current=prepared?.prompt || original;
          rejectedPrompts.add(sha256(current));
          const smaller=recovery.candidates(original,spec.unit,requestOptions).slice(1).find(candidate=>
            contextBudget.measure(candidate.prompt,requestOptions).estimated_input_tokens <
            contextBudget.measure(current,requestOptions).estimated_input_tokens);
          if (smaller) {
            recordRetryReceipt('context_overflow', null, 'context_recovery');
            recoveries++;
            prepared={...smaller,original_tokens:contextBudget.measure(original,requestOptions).estimated_input_tokens};
            activeThreadId=null;
            callPrompt=smaller.prompt;
            callMode='fresh';
            transportMode='context_recovery';
            continue;
          }
        }
        if (res.error_class === 'rate_limit' && rateRetries < max429) {
          const wait = backoffBase * (rateRetries + 1);
          rateRetries += 1;
          recordRetryReceipt('rate_limited', wait, 'rate_limited');
          log(`rate limited on ${spec.label}; sleeping ${wait} ms`);
          await sleep(wait);
          if (sessionResumeOn && activeThreadId && resumeCount < maxResumes) {
            resumeCount += 1;
            callMode = 'resume';
            transportMode = 'resume';
            callPrompt = TIMEOUT_RESUME_PROMPT;
          } else {
            transportMode = 'rate_limited';
          }
          continue;
        }

        const isSilentTurn = !res.error_class && res.exit_code === 0 && res.output == null && Boolean(activeThreadId);
        const isTimeoutOrStall = ['timeout', 'stall'].includes(res.error_class) && Boolean(activeThreadId);
        const isNetwork = res.error_class === 'network';

        if (sessionResumeOn && (isSilentTurn || isTimeoutOrStall || (isNetwork && activeThreadId)) && resumeCount < maxResumes) {
          const wait = isNetwork || res.error_class === 'stall' ? jitteredBackoff(netBackoffBase, resumeCount) : 0;
          recordRetryReceipt(callMode, wait || null, 'resume');
          resumeCount += 1;
          callMode = 'resume';
          transportMode = 'resume';
          callPrompt = isSilentTurn ? SILENT_RESUME_PROMPT : TIMEOUT_RESUME_PROMPT;
          log(`resuming ${spec.label} thread=${activeThreadId.slice(0, 12)} (${isSilentTurn ? 'silent turn' : res.error_class}, resume ${resumeCount}/${maxResumes})${wait ? ` after ${wait} ms` : ''}`);
          if (wait) await sleep(wait);
          continue;
        }

        if (isNetwork && netRetries < maxNetRetries) {
          const wait = jitteredBackoff(netBackoffBase, netRetries);
          netRetries += 1;
          recordRetryReceipt('network_retry', wait, 'network_retry');
          transportMode = 'network_retry';
          log(`network error on ${spec.label} (${res.error_message || 'transport'}); retry ${netRetries}/${maxNetRetries} after ${wait} ms`);
          await sleep(wait);
          continue;
        }

        break;
      }
      const receipt = {
        receipt_id: makeReceiptId(attemptDir),
        execution_generation: executionGeneration,
        label: spec.label,
        attempt: attempt + 1,
        mode: callMode,
        logical_mode: mode,
        transport_mode: transportMode,
        output_bytes: res.output == null ? null : Buffer.byteLength(typeof res.output === 'string' ? res.output : String(res.output)),
        candidate_sha256: candidateSha,
        transport_retry: subCall > 1,
        ...(request.callerChecks.length && !target ?
          {caller_precheck:require('./reviewer-repair').precheck(attemptDir)} : {}),
        ...strategy,
        model: res.model,
        exit_code: res.exit_code,
        elapsed_ms: res.elapsed_ms,
        prompt_bytes: res.prompt_bytes,
        usage: res.usage,
        ...(res.usage_events ? {usage_events:res.usage_events} : {}),
        turns: res.turns,
        missing_usage: res.missing_usage,
        commands: res.commands,
        mcp_calls: res.mcp_calls || 0,
        ...(res.thread_id ? { thread_id: res.thread_id } : {}),
        error_class: res.error_class,
        error_message: res.error_message,
        attempt_dir: path.relative(dir, attemptDir).split(path.sep).join('/'),
        at: nowIso(),
      };
      (receipts[spec.outRel] = receipts[spec.outRel] || []).push(receipt);
      flushReceipts();
      release(); // the receipt now counts this call; same synchronous step, no gap
      if (res.error_class === 'context_overflow') return {status:STATUS.INCONCLUSIVE,context_overflow:true,errors:['context_overflow: provider rejected input']};
      // integrity: a worker wrote to the checkout or ran a write/exec flag; a
      // retry would read what it left behind.
      if (['auth', 'billing', 'quota', 'rate_limit', 'config', 'integrity'].includes(res.error_class)) {
        log(`blocked ${spec.label}: ${res.error_class} ${res.error_message}`);
        return { status: STATUS.BLOCKED, errors: [`${res.error_class}: ${res.error_message}`] };
      }
      if (!res.ok || res.output == null) {
        lastErrors = [`process failed (${res.error_class || 'no output'}): ${res.error_message || ''}`];
        log(`process failure ${spec.label}: ${lastErrors[0]}`);
        if (isProtectedTarget(target)) target.rejected = [lastErrors[0].slice(0, 300)];
        else if (bestDraft && protectedIds.length > 0) repair = repairFromDraft(bestDraft, [lastErrors[0].slice(0, 300)]);
        else if (protectedDraft && protectedIds.length > 0) repair = repairFromDraft(protectedDraft, [lastErrors[0].slice(0, 300)]);
        else repair = null;
        continue;
      }
      let candidate, raw;
      if (mode === 'repair') receipt.repair_output_bytes = Buffer.byteLength(res.output);
      // A prose job (the plain review): kept as text, checked by its validator.
      if (spec.text) {
        candidate = { text: String(res.output).trim() };
        const errors = spec.validate(candidate);
        receipt.validation_errors = errors.length;
        if (errors.length) receipt.errors = errors.slice(0, 5);
        flushReceipts();
        if (errors.length) {
          lastErrors = errors;
          repair = { errors, previous: res.output };
          log(`rejected ${spec.label}: ${errors[0]}`);
          continue;
        }
        const out = path.join(dir, spec.outRel);
        writeJsonAtomic(out, candidate);
        receipt.output_sha256 = sha256(fs.readFileSync(out));
        flushReceipts();
        log(`accepted ${spec.label}`);
        return { status: STATUS.PASS, value: candidate };
      }
      const reviewerDraft = env.reviewer && targeted && !target && mode === 'full' ? context : null;
      const draftOptions = {targeted, target, reviewerDraft, numbered:request.numbered};
      const rowMode = reviewerDraft && request.excerpts && spec.unit.study==='B6' && !spec.unit.hunt &&
        context.inputs.some(i=>i.id==='reviewer-snapshot') &&
        !context.inputs.some(i=>['review-items','requirements','spec'].includes(i.id));
      let invalidRefs=[];
      try {
        try {
          raw = parseModelJson(res.output);
        } catch (parseError) {
          const recovery = require('./json-recovery');
          const probe=p=>{
            if(!completion.safeKeys(p))throw Error('unsafe key');
            const flows=spec.unit?.obligations?.length?require('./hypotheses').assigned(spec.unit,spec.packetRole):[];
            require('./numbered-patch').expand(request.numbered,p,env.sources,flows);
          };
          const fixed = recoveryMode !== 'off' && (recovery.recover(res.output) ||
            (request.numbered && !target && (recovery.citationOpeners(res.output,probe,true) ||
              recovery.citationCloser(res.output,probe,env.sources) ||
              recovery.findingBoundary(res.output,probe))) ||
            (b74 && recovery.rebuttal(res.output,spec.rebuttalIdentity)) ||
            // A numbered repair without a patch target is another complete
            // draft. Never apply whole-packet recovery to a scoped delta.
            (targeted && !target && (env.reviewer ? mode === 'full' : request.numbered) &&
              recovery.reviewerEvidence(res.output,{allowMiddle:Boolean(request.numbered && !env.reviewer)})));
          if (!fixed) throw parseError;
          if (b74 && spec.rebuttalIdentity) {
            const expected={...spec.rebuttalIdentity,finding_sha256:spec.rebuttalHash};
            if(Object.entries(expected).some(([k,v])=>Object.hasOwn(fixed.value,k)&&fixed.value[k]!==v))
              throw parseError;
          }
          const info = receipt.json_recovery = {mode:recoveryMode,strategy:fixed.strategy || 'trailing_closers',
            ...(fixed.inserted_chars?{inserted_chars:fixed.inserted_chars}:{}),
            ...(fixed.offset!==undefined?{offset:fixed.offset}:{}),
            ...(fixed.offsets?{offsets:fixed.offsets}:{}),
            removed_chars:fixed.removed_chars,parse_recovered:true,validation_passed:false,model_retry_avoided:false};
          if (recoveryMode === 'shadow') {
            // Never feed a shadow candidate to the real repair loop.
            try {
              if (!completion.safeKeys(fixed.value)) throw Error('unsafe key');
              if (format?.index) evidenceFormat.decode(fixed.value,spec.unit,{},target);
              const probe = target ? completion.merge(target,fixed.value,context,spec) : stripNulls(fixed.value);
              const checked = checkCandidate(probe, fixed.value, draftOptions);
              if (!checked.malformed) {
                info.validation_passed = !checked.errors.length &&
                  protectedIds.every(id=>checked.candidate.findings?.some(f=>f.id===id));
                if (target?.evidence) completion.evidenceDelta(target,checked.candidate);
                else if (target?.scoped) completion.scopeDelta(target,checked.candidate);
              }
            } catch { info.validation_passed=false; }
            throw parseError;
          }
          if (recoveryMode !== 'on' || !completion.safeKeys(fixed.value)) throw parseError;
          raw = fixed.value;
          log('[JSON_RECOVERY] '+spec.label+' removed='+info.removed_chars+' awaiting validation');
        }
        if(require('./reviewer-study').enabled(env.study,'B7.5') && spec.rebuttalIdentity && raw) {
          const expected={...spec.rebuttalIdentity,finding_sha256:spec.rebuttalHash};
          if(Object.entries(expected).some(([k,v])=>Object.hasOwn(raw,k)&&raw[k]!==v))
            throw Error('Conflicting rebuttal identity. Omit identity fields.');
        }
        if (targeted && !completion.safeKeys(raw)) throw Error('unsafe JSON property');
        if(require('./reviewer-study').enabled(env.study,'B7.5') && spec.packetRole && raw && (Object.hasOwn(raw,'checked_notes') ||
          Array.isArray(raw.impact_verdicts) && raw.impact_verdicts.some(r=>r?.note==='@checked'))) {
          try {
            if(!request.noteRefs) throw Error('Checked notes require a fresh caller check');
            receipt.notes_resolved=require('./reviewer-repair').resolveAttemptNotes(raw,request.callerChecks,noteSegments);
          } catch(err) {
            throw Object.assign(Error('Invalid checked notes: '+err.message),{code:'CALLER_NOTES'});
          }
        }
        if (format?.index) evidenceFormat.decode(raw,spec.unit,receipt.evidence_format,target);
        if(rowMode && !receipt.json_recovery) {
          const decoded=require('./reviewer-refs').decodeRows(raw,request.excerpts,env.sources);
          invalidRefs=decoded.invalid;
          receipt.excerpt_refs=decoded.count;
        } else if(request.excerpts) receipt.excerpt_refs=require('./reviewer-refs').decode(raw,request.excerpts,env.sources);
        if (target) {
          receipt.candidate_hash = target.hash;
          try {
            candidate = completion.merge(target,raw,context,spec);
          } catch (err) {
            lastErrors = ['invalid completion: '+err.message];
            receipt.errors = lastErrors;
            receipt.repair_reason = 'invalid_patch';
            checkProgress(receipt,'patch',raw,lastErrors,target);
            flushReceipts();
            log('rejected '+spec.label+': '+lastErrors[0]);
            if (isProtectedTarget(target)) target.rejected = lastErrors;
            else if (bestDraft) repair = repairFromDraft(bestDraft, lastErrors);
            else if (protectedDraft) repair = repairFromDraft(protectedDraft, lastErrors);
            else repair = {errors:repair.errors, previous:JSON.stringify(target.packet)};
            continue;
          }
        // A fully required wire contract may forbid even null fields from
        // another format. Optional native fields keep their usual conversion.
        } else candidate = spec.preserveNulls ? structuredClone(raw) : stripNulls(raw);
      } catch (err) {
        const duplicate = err.code === 'DUPLICATE_REFERENCE';
        const notes = err.code === 'CALLER_NOTES';
        lastErrors = duplicate || notes ? [err.message] : [`output is not one JSON object: ${err.message}`];
        receipt.repair_reason = duplicate ? 'evidence' : notes ? 'caller_notes' : 'syntax';
        if(retention && targeted && !target)
          retention.remember(require('./draft-retention').fragments(res.output),receipt,res.output);
        checkProgress(receipt,receipt.repair_reason,res.output,lastErrors,target);
        if (duplicate || notes) receipt.validation_errors = 1;
        receipt.errors = [lastErrors[0].slice(0, 300)];
        flushReceipts();
        if (isProtectedTarget(target)) target.rejected = receipt.errors;
        else if (bestDraft) repair = repairFromDraft(bestDraft, receipt.errors);
        else if (protectedDraft) repair = repairFromDraft(protectedDraft, receipt.errors);
        else repair = target ? { errors: repair.errors, previous: JSON.stringify(target.packet) } : { errors: lastErrors, previous: res.output };
        log(notes ? `rejected ${spec.label}: ${lastErrors[0]}` :
          duplicate ? `rejected ${spec.label}: duplicate evidence reference` : `invalid JSON ${spec.label}`);
        continue;
      }
      const checked = checkCandidate(candidate, raw, draftOptions, receipt);
      candidate = checked.candidate;
      const {changes, malformed} = checked;
      let errors = checked.errors;
      if (b74 && spec.rebuttalIdentity && errors.length===1 && errors[0].includes('does not exist at head')) {
        const recovery=require('./reviewer-repair');
        const fixed=recovery.restorePath(candidate,errors,env.sources,recovery.events(attemptDir));
        if (fixed && !spec.validate(fixed).length) {
          candidate=fixed;
          errors=[];
          changes.push('rebuttal path restored from exact lines read in this attempt');
          receipt.reviewer_path_recovered=true;
        }
      }
      const placeholder = targeted && errors.length && completion.isPlaceholder(candidate,receipt);
      if(rowMode && !receipt.json_recovery && !malformed && !placeholder && (invalidRefs.length || errors.length)) {
        const plan=require('./reviewer-rows').partition(candidate,spec.unit,env.sources,spec.validate,invalidRefs);
        if(plan) {
          const next=completion.rowTarget(candidate,plan,context,spec);
          lastErrors=next.scoped.errors;
          receipt.repair_reason='reviewer_rows';
          receipt.row_gaps=plan.pending.map(r=>r.id);
          receipt.validation_errors=lastErrors.length;
          receipt.errors=lastErrors.slice(0,5).map(e=>e.slice(0,300));
          writeJsonAtomic(path.join(attemptDir,'diagnostics.json'),lastErrors);
          writeJsonAtomic(path.join(attemptDir,'draft.json'),candidate);
          firstProtectedFindings=structuredClone(candidate.findings);
          protectedIds=findingIdsOf(candidate);
          retainedRows={plan,receipt,hash:sha256Value(plan.partial),attempt:attempt+1,target:next};
          repair={target:next,errors:lastErrors};
          flushReceipts();
          log('protected '+spec.label+': '+plan.pending.length+' unresolved rows');
          continue;
        }
      }
      // A probe with a bad reference is never eligible for ordinary adoption
      // or mechanical salvage, even when its other evidence would suffice.
      if(invalidRefs.length) {
        lastErrors=['Invalid excerpt references in an unpartitionable draft',...errors];
        receipt.repair_reason='evidence';
        receipt.errors=lastErrors.slice(0,5).map(e=>e.slice(0,300));
        flushReceipts();
        return {status:STATUS.INCONCLUSIVE,errors:lastErrors};
      }
      // After at least one standard repair turn, salvage purely mechanical
      // failures (prose in fix.tobe, or unverified coverage quotes) instead of
      // burning extra retries, while keeping attempt 0 strictly repairable.
      if (errors.length && attempt >= 1 && !malformed && !placeholder && !target && !receipt.json_recovery) {
        const isFinal = attempt === modes.length - 1;
        const onlyProseFix = errors.every((e) => /fix\.tobe: must be replacement code, not prose/.test(e));
        const onlyCoverageErrs = errors.every((e) => /^\$\.coverage\[/.test(e));
        if (isFinal || onlyProseFix) {
          const salvaged = salvageCandidate(candidate);
          if (salvaged.length) {
            changes.push(...salvaged);
            errors = spec.validate(candidate);
          }
        }
        // A wrong quote in a coverage row or a verdict carries no finding: keep
        // the packet and report the row as unverified instead of losing all of
        // its findings (the dominant failure in `arw retro`).
        if (errors.length && spec.salvage && (isFinal || onlyCoverageErrs)) {
          const kept = spec.salvage(candidate);
          if (kept.length) {
            changes.push(...kept);
            errors = spec.validate(candidate);
          }
        }
      }
      if (target?.evidence) {
        const info = receipt.evidence_repair;
        info.findings_after = candidate.findings.length;
        try {
          info.references = completion.evidenceDelta(target,candidate);
          if (!errors.length && !malformed) {
            const prior = changes.length;
            candidate = completion.retainCodeCounters(target, candidate, p => spec.validate(p), changes);
            if (changes.length > prior) info.retained_code_counters = changes.length - prior;
          }
        } catch (err) {
          errors.push('invalid completion: '+err.message);
        }
        log('[EVIDENCE_REPAIR] '+spec.label+' preserved_findings='+info.findings_after+'/'+info.findings_before+
          ' result='+(errors.length?'REJECTED':'ACCEPTED')+' references='+JSON.stringify(info.references));
      } else if (target?.scoped) {
        try {
          completion.scopeDelta(target, candidate);
          // Check the patch boundary first. Only the host may relocate prose.
          if (env.reviewer && !malformed && errors.length) {
            const normalized = evidenceFormat.normalizeReviewerLinks(candidate, spec.unit);
            if (normalized.length) {
              changes.push(...normalized);
              errors = spec.validate(candidate);
            }
          }
        } catch (err) {
          errors.push('invalid completion: ' + err.message);
        }
      }
      if (changes.length) fs.writeFileSync(path.join(attemptDir, 'canonicalized.txt'), `${changes.join('\n')}\n`);
      const ids = findingIdsOf(candidate);
      if (spec.packetRole && protectedIds.length) {
        receipt.preserved_findings = protectedIds.filter((id) => ids.includes(id)).length;
        if (receipt.preserved_findings !== protectedIds.length) errors.push('completion lost an existing finding');
      } else if (targeted) {
        receipt.preserved_findings = 0;
      }
      if (retention && targeted && !placeholder) {
        errors.push(...retention.check(candidate?.findings,receipt));
        if (errors.length && !target) retention.remember(candidate?.findings,receipt,res.output);
      }
      if (firstProtectedFindings && spec.packetRole && Array.isArray(candidate?.findings)) {
        const ci = completion.claimIntegrity(firstProtectedFindings, candidate.findings, { idPrefix });
        receipt.claim_integrity = { ...ci, scope: errors.length ? 'rejected_candidate' : 'accepted_output' };
        if (ci.warnings.length) {
          log('[CLAIM_INTEGRITY] ' + spec.label + ' scope=' + receipt.claim_integrity.scope + ' warnings=' + ci.warnings.join(','));
        }
      }
      if (targeted) {
        if (errors.length) {
          receipt.repair_reason = placeholder ? 'placeholder' : completion.reason(errors[0]);
          receipt.missing_fields = errors.filter(e=>e.includes('missing required field')).slice(0,40);
          writeJsonAtomic(path.join(attemptDir,'diagnostics.json'),errors);
          if(spec.unit?.obligations?.some(o=>o.rule==='CONSEQUENCE'))
            receipt.validation_groups=require('./consequences').diagnostics(spec.unit,errors,candidate).slice(0,80);
        }
        writeJsonAtomic(path.join(attemptDir,'draft.json'),candidate);
      }
      receipt.validation_errors = errors.length;
      if (receipt.json_recovery) receipt.json_recovery.validation_passed = !errors.length;
      if (errors.length && spec.packetRole && Array.isArray(candidate?.findings)) {
        if (previousFindings) receipt.evidence_integrity = completion.integrity(previousFindings, candidate.findings, spec.unit);
        previousFindings = candidate.findings;
      }
      if (errors.length) {
        receipt.errors = errors.slice(0, 5).map((e) => e.slice(0, 300));
        if(!placeholder) checkProgress(receipt,'validation',candidate,errors,target);
      }
      flushReceipts();
      if (errors.length) {
        lastErrors = errors;
        // A fully confirmed citation selection may leave only predeclared
        // caller mismatches. They require a separate hash and decision.
        // Any other error, including a scope or retention violation, stays
        // on the original draft. Never accept an intermediate packet.
        const isolatedCallers=!malformed&&!placeholder&&target?.scoped?.kind==='citation_selection'&&
          require('node:util').isDeepStrictEqual(errors,target.scoped.remaining)&&
          completion.target(candidate,errors,context,spec,env.sources)?.scoped?.kind==='obligation_rows';
        if ((target?.evidence || target?.scoped) && !isolatedCallers) {
          // Retry against the original protected draft, never a failed patch.
          target.rejected = receipt.errors;
          log(`rejected ${spec.label}: ${errors.length} error(s); first: ${errors[0]}`);
          continue;
        }
        if (target?.missing.length && errors.every(error => {
          const match = /^\$\.coverage\[(\d+)\]/.exec(error);
          return match && Number(match[1]) >= (target.packet.coverage?.length || 0);
        })) {
          // The proposed addition failed validation. Keep the original draft.
          target.rejected = receipt.errors;
          log(`rejected ${spec.label}: ${errors.length} error(s); first: ${errors[0]}`);
          continue;
        }
        if (placeholder) {
          if (placeholderAttempt === attempt - 1 && attempt > 0) {
            if (!stopped.has(profile)) stopped.set(profile,new Set());
            stopped.get(profile).add(spec.outRel);
            const detail = 'repeated placeholder coverage without evidence or tool activity';
            log('blocked '+spec.label+': '+detail);
            return {status:STATUS.INCONCLUSIVE, errors:[detail,...errors]};
          }
          placeholderAttempt = attempt;
        }
        // Initialize finding protection from any identifiable draft (including
        // schema-malformed drafts) so a subsequent broken JSON or empty packet
        // can never drop findings or trigger a fresh rewrite.
        const pIds = findingIdsOf(candidate, { requireIdentifiable: true });
        if (spec.packetRole && !placeholder && !protectedIds.length && pIds.length) {
          protectedIds = [...pIds];
          if (!firstProtectedFindings) {
            firstProtectedFindings = structuredClone(candidate.findings.filter((f) => pIds.includes(f?.id)));
          }
          if (!protectedDraft) {
            const pSnap = structuredClone(candidate);
            let pTarget = null;
            const pStr = JSON.stringify(pSnap, null, 1);
            if (targeted) {
              const candTarget = completion.target(pSnap, errors, context, spec, env.sources, request.numbered);
              if (fitsRepair(candTarget,pStr.length) && !(malformed && candTarget.evidence)) {
                pTarget = candTarget;
              }
            }
            protectedDraft = {
              attempt: attempt + 1,
              packet: pSnap,
              draftHash: sha256(JSON.stringify(pSnap)),
              errors: errors.slice(0, 40),
              errorCount: errors.length,
              ids: [...pIds],
              malformed,
              target: pTarget,
            };
          }
        }
        const preservesProtected = protectedIds.every((id) => ids.includes(id));
        const canPromote = Boolean(
          spec.packetRole &&
          !placeholder &&
          !malformed &&
          preservesProtected &&
          (!bestDraft || errors.length < bestDraft.errorCount),
        );
        if (canPromote) {
          const snap = structuredClone(candidate);
          let nextTarget = null;
          const prevStr = JSON.stringify(snap, null, 1);
          if (targeted) {
            const candidateTarget = completion.target(snap, errors, context, spec, env.sources, request.numbered);
            if (fitsRepair(candidateTarget,prevStr.length) && !(malformed && candidateTarget.evidence)) {
              nextTarget = candidateTarget;
            }
          }
          bestDraft = {
            attempt: attempt + 1,
            packet: snap,
            draftHash: sha256(JSON.stringify(snap)),
            sourceReceipt: receipt,
            errors: errors.slice(0, 40),
            errorCount: errors.length,
            ids,
            malformed: false,
            target: nextTarget,
          };
          // Promoting a strictly better draft expands protection to its newly
          // introduced identifiable findings and syncs the claim_integrity baseline.
          const promotedIds = findingIdsOf(snap, { requireIdentifiable: true });
          const newlyProtected = promotedIds.filter((id) => !protectedIds.includes(id));
          if (newlyProtected.length) {
            protectedIds.push(...newlyProtected);
            const newSnaps = structuredClone(snap.findings.filter((f) => newlyProtected.includes(f?.id)));
            firstProtectedFindings = firstProtectedFindings ? [...firstProtectedFindings, ...newSnaps] : newSnaps;
          }
          repair = repairFromDraft(bestDraft);
        } else if (bestDraft) {
          // Candidate was malformed, worse, or lost protected IDs; stay on bestDraft.
          repair = repairFromDraft(bestDraft, receipt.errors);
        } else if (protectedDraft && !preservesProtected) {
          // Candidate dropped a protected finding from a malformed initial draft; stay on protectedDraft.
          repair = repairFromDraft(protectedDraft, receipt.errors);
        } else {
          repair = { errors: errors.slice(0, 40), previous: JSON.stringify(candidate, null, 1) };
          if (targeted && !placeholder) {
            const next = completion.target(candidate,errors,context,spec,env.sources,request.numbered);
            if (fitsRepair(next,repair.previous.length) && !(malformed && next.evidence)) {
              repair.target = next;
              if (protectedDraft && protectedDraft.attempt === attempt + 1 && !protectedDraft.target) {
                protectedDraft.target = next;
              }
            }
          }
        }
        log(`rejected ${spec.label}: ${errors.length} error(s); first: ${errors[0]}`);
        continue;
      }
      if (spec.followup && !receipts[spec.outRel].some(r=>r.followup_requested)) {
        followup = spec.followup(candidate);
        if (followup) {
          receipt.followup_requested = true;
          flushReceipts();
          modes.splice(attempt+1, 0, 'fresh');
          log('targeted follow-up '+spec.label);
          continue;
        }
      }
      if (receipt.json_recovery) receipt.json_recovery.model_retry_avoided = attempt+1 < modes.length;
      return acceptPacket(candidate, { receipt, targetRef: target });
    }
    return { status: retention?.pending() ? STATUS.INCONCLUSIVE : STATUS.FAIL, errors: lastErrors };
  } finally {
    for (const tid of usedThreads) cleanupSession(tid);
  }
}

// Re-validate everything on disk for this context, without any model.
// Frozen grading inputs: requirement items and the review items PRs are
// graded against (from the approved spec, or one per requirement item).
function gradingInputs(runDir, context) {
  const req = readInput(runDir, context, 'requirements');
  const items = readInput(runDir, context, 'review-items');
  return { requirements: req ? JSON.parse(req) : null, items: items ? JSON.parse(items) : [] };
}

function collectState(runDir, context, review, grading) {
  const sources = makeSources(runDir, context);
  const dir = revisionDir(runDir, context.context_id);
  review=splitter.load(dir,context,review);
  const jobsState = readJsonIfExists(path.join(dir, 'jobs.json'), {});
  const packets = [];
  const jobs = [];
  const errorsByJob = {};
  const refFor = (unitId, role) => {
    const rel = packetRel(unitId, role);
    return { unit_id: unitId, role, path: rel, sha256: sha256(fs.readFileSync(path.join(dir, rel))) };
  };
  const depRefs = (unit) => unit.depends_on.flatMap((dep) => {
    const depUnit = review.units.find((u) => u.id === dep);
    return depUnit.roles.map((role) => (fs.existsSync(path.join(dir, packetRel(dep, role))) ? refFor(dep, role) : null));
  });
  const parallelFlow = parallelFlowEnabled();
  function loadJob({unit,role,required}) {
    const key = `${unit.id}/${role}`;
    const file = path.join(dir, packetRel(unit.id, role));
    let status = (jobsState[key] && jobsState[key].status) || STATUS.NOT_RUN;
    if (fs.existsSync(file)) {
      const packet = readJson(file);
      const expectFlowDeps = unit.kind === 'flow' && (!parallelFlow || (Array.isArray(packet.dependency_refs) && packet.dependency_refs.length > 0));
      const refs = (unit.kind === 'seam' || expectFlowDeps) ? depRefs(unit) : [];
      const errors = refs.includes(null) ? ['a dependency packet is missing'] : validatePacket(packet, { sources, unit, role, requirements: grading.requirements, items: grading.items, expectedDependencyRefs: refs });
      if (errors.length) {
        status = STATUS.FAIL;
        errorsByJob[key] = errors;
      } else {
        status = STATUS.PASS;
        packets.push({ unit_id: unit.id, role, packet, ref: refFor(unit.id, role) });
      }
    } else if (status === STATUS.PASS) {
      status = STATUS.NOT_RUN;
    }
    jobs.push({ unit_id: unit.id, role, required, status, errors: errorsByJob[key] || (jobsState[key] && jobsState[key].errors) || [] });
  }

  for(const job of jobsFor(review)) loadJob(job);
  if(context.execution?.quality_mode==='deep'&&context.execution.quality_stage==='full'){
    const seen=new Set();
    for(let round=0;round<2;round++){
      const {pending}=require('./quality').inspect(review.units,packets);
      for(const unit of pending) if(!seen.has(unit.id)){
        seen.add(unit.id);
        loadJob({unit,role:'technical',required:true});
      }
    }
  }

  // Load any accepted (or attempted) hotspot mask-and-rehunt packets. These
  // are non-required synthetic viewpoint jobs stored at
  // packets/technical/<unit>_rehunt.json so all artifact/report/eval consumers
  // read them via standard packetRel(unit_id, role).
  for (const unit of review.units) {
    if (!['business', 'technical', 'orphan'].includes(unit.kind)) continue;
    const rehuntUnit = rehuntUnitFor(unit);
    const role = 'technical';
    const key = `${rehuntUnit.id}/${role}`;
    const file = path.join(dir, packetRel(rehuntUnit.id, role));
    if (!fs.existsSync(file) && !jobsState[key]) continue;
    let status = (jobsState[key] && jobsState[key].status) || STATUS.NOT_RUN;
    if (fs.existsSync(file)) {
      const packet = readJson(file);
      const errors = validatePacket(packet, { sources, unit: rehuntUnit, role, requirements: grading.requirements, items: grading.items, expectedDependencyRefs: [] });
      if (errors.length) {
        status = STATUS.FAIL;
        errorsByJob[key] = errors;
      } else {
        status = STATUS.PASS;
        packets.push({ unit_id: rehuntUnit.id, role, packet, ref: refFor(rehuntUnit.id, role) });
      }
    } else if (status === STATUS.PASS) {
      status = STATUS.NOT_RUN;
    }
    jobs.push({ unit_id: rehuntUnit.id, role, required: false, status, errors: errorsByJob[key] || (jobsState[key] && jobsState[key].errors) || [] });
  }

  // Load any accepted (or attempted) shuffled hotspot vote packets
  // (packets/technical/<unit>_vote.json) so clustered findings corroborate
  // and pass hash-binding verification in artifacts.packets.
  for (const unit of review.units) {
    if (!['business', 'technical', 'orphan'].includes(unit.kind)) continue;
    const voteUnit = voteUnitFor(unit);
    const role = 'technical';
    const key = `${voteUnit.id}/${role}`;
    const file = path.join(dir, packetRel(voteUnit.id, role));
    if (!fs.existsSync(file) && !jobsState[key]) continue;
    let status = (jobsState[key] && jobsState[key].status) || STATUS.NOT_RUN;
    if (fs.existsSync(file)) {
      const packet = readJson(file);
      const errors = validatePacket(packet, { sources, unit: voteUnit, role, requirements: grading.requirements, items: grading.items, expectedDependencyRefs: [] });
      if (errors.length) {
        status = STATUS.FAIL;
        errorsByJob[key] = errors;
      } else {
        status = STATUS.PASS;
        packets.push({ unit_id: voteUnit.id, role, packet, ref: refFor(voteUnit.id, role) });
      }
    } else if (status === STATUS.PASS) {
      status = STATUS.NOT_RUN;
    }
    jobs.push({ unit_id: voteUnit.id, role, required: false, status, errors: errorsByJob[key] || (jobsState[key] && jobsState[key].errors) || [] });
  }

  const entries = packets.flatMap(({ unit_id, role, packet }) => packet.findings.map((finding) => ({ finding, voter: `${unit_id}/${role}` })));
  const clusters = findingClusters(entries);
  const findingById = new Map(entries.map((e) => [e.finding.id, e.finding]));
  const rebuttals = new Map();
  for (const [id, finding] of findingById) {
    const file = path.join(dir, 'rebuttals', `${id}.json`);
    if (!fs.existsSync(file)) continue;
    const reb = readJson(file);
    if (!validateRebuttal(reb, { sources, finding }).length) rebuttals.set(id, reb);
  }
  return { sources, packets, jobs, clusters, rebuttals, findingById };
}

function synthesisCheck(runDir, context, state, outcome) {
  const file = path.join(revisionDir(runDir, context.context_id), 'synthesis.json');
  if (!fs.existsSync(file)) return { present: false, valid: false, errors: [] };
  const errors = validateSynthesis(readJson(file), {
    qualityFindings:outcome.quality&&outcome.findings,
    sources: state.sources,
    expectedPacketRefs: state.packets.map((p) => p.ref),
    findingIds: new Set(state.findingById.keys()),
    recommendation: outcome.recommendation,
  });
  return { present: true, valid: errors.length === 0, errors };
}

function selectRebuttalContext(finding, { flowGraph, staticDoc }) {
  const codeEvs = (finding && finding.evidence ? finding.evidence : []).filter((ev) => ev && ev.kind === 'code' && !ev.repo);
  const evPaths = new Set(codeEvs.map((ev) => ev.path).filter(Boolean));
  const hay = `${finding && finding.title ? finding.title : ''} ${finding && finding.asis ? finding.asis : ''} ${codeEvs.map((e) => e.quote || '').join(' ')}`;

  const allFlows = flowGraph ? [...(flowGraph.flows || []), ...(flowGraph.witness_flows || [])] : [];
  const flowSpines = allFlows.filter((fl) => {
    const epPath = fl.entrypoint && fl.entrypoint.path;
    const ch = require('./graph/program').chains(fl).flat();
    const sk = fl.sinks || [];
    return (
      (epPath && evPaths.has(epPath)) ||
      (fl.files || []).some((p) => evPaths.has(p)) ||
      ch.some((n) => evPaths.has(n.path) || (n.symbol && hay.includes(n.symbol.split('.').pop()))) ||
      sk.some((s) => s.path && evPaths.has(s.path))
    );
  }).slice(0, 2);

  const guardSeen = new Set();
  const globalGuards = [];
  const addGuard = (g) => {
    if (!g || globalGuards.length >= 6) return;
    const k = `${g.framework}\0${g.path}\0${g.line}\0${g.route_prefix || ''}`;
    if (guardSeen.has(k)) return;
    guardSeen.add(k);
    globalGuards.push(g);
  };
  for (const fl of flowSpines) for (const g of fl.global_guards || []) addGuard(g);
  if (!globalGuards.length && flowGraph && Array.isArray(flowGraph.global_guards)) {
    const isPy = [...evPaths].some((p) => /\.py$/i.test(p));
    const isJs = [...evPaths].some((p) => /\.[jt]sx?$/i.test(p));
    for (const g of flowGraph.global_guards) {
      if (isPy && ['fastapi', 'django'].includes(g.framework)) addGuard(g);
      else if (isJs && ['express', 'nestjs'].includes(g.framework)) addGuard(g);
      else if (!isPy && !isJs && g.framework === 'spring') addGuard(g);
    }
  }

  const cards = (staticDoc && staticDoc.callees && Array.isArray(staticDoc.callees.cards)) ? staticDoc.callees.cards : [];
  const calleeCards = cards.filter((c) => {
    if (!c) return false;
    const loc = String(c.location || '');
    const symShort = String(c.symbol || '').split('.').pop();
    return [...evPaths].some((p) => loc.includes(p)) || (symShort && symShort.length >= 3 && hay.includes(symShort));
  }).slice(0, 4);

  const implicitSpecSummary = selectImplicitSpecForFinding(staticDoc && staticDoc.implicit_spec, finding, { maxChars: 1000 });
  return { flowSpines, globalGuards, calleeCards, implicitSpecSummary };
}

function smartW3Enabled() {
  return String(process.env.ARW_SMART_W3 || 'on').trim().toLowerCase() !== 'off';
}

function parallelFlowEnabled(env = process.env) {
  return String((env && env.ARW_PARALLEL_FLOW) || 'on').trim().toLowerCase() !== 'off';
}

function skipSynthesisEnabled(env = process.env) {
  return String((env && env.ARW_SKIP_SYNTHESIS) || 'on').trim().toLowerCase() === 'on';
}

async function runBatch({ runDir, executor, workers = envInt('ARW_WORKERS', 4), skipSeams = false, skipRebuttals = false, skipSynthesis = false, maxRebuttalRounds = 3, models = {} }) {
  const release = acquireLock(runDir);
  const log = makeLogger(runDir);
  try {
    const context = loadContext(runDir);
    const run = readJson(path.join(runDir, 'run.json'));
    let review = run.review;
    const grading = gradingInputs(runDir, context);
    const dir = revisionDir(runDir, context.context_id);
    const drift = verifyContext(runDir, context);
    if (drift.length) throw new ContextDrift(`context no longer holds: ${drift.join('; ')} — run the freeze phase with --refresh`);
    review=splitter.load(dir,context,review);
    coverage.check(review);
    const receiptsFile = path.join(dir, 'receipts.json');
    const receipts = readJsonIfExists(receiptsFile, {});
    const jobsFile = path.join(dir, 'jobs.json');
    const jobsState = readJsonIfExists(jobsFile, {});
    const study=run.kind==='task-benchmark' ? JSON.parse(readInput(runDir,context,'task-benchmark')).spec.study :
      run.reviewer?.study && JSON.parse(readInput(runDir,context,'reviewer-snapshot')).study;
    let mcpServer = null;
    let checkpointServer = null;
    if (String(process.env.ARW_GRAPH_MCP || 'on').trim().toLowerCase() !== 'off' && (process.env.ARW_EXECUTOR || 'codex').trim().toLowerCase() === 'codex') {
      const manifestPath = path.join(dir, 'mcp-manifest.json');
      writeJsonAtomic(manifestPath, {
        ...(require('./reviewer-study').enabled(run.reviewer?.study,'B2')?{reviewer_diffs:true}:{}),
        mcp_compaction: require('./reviewer-study').options(study,context.execution).mcp_compaction,
        ...(require('./reviewer-study').enabled(study,'B7.5')?{reviewer_study:study}:{}),
        checkout: context.source.checkout,
        head_sha: context.source.head_sha,
        base_sha: context.source.base_sha,
        ...(context.inputs.some(i=>i.id==='semantic-facts') ? {
          semantic_index:context.execution?.context_budget?.semantic_index,
          semantic_json:evidenceFile(runDir,context,'semantic-facts'),
          semantic_digest:context.inputs.find(i=>i.id==='semantic-facts').sha256
        } : {}),
        static_json: evidenceFile(runDir,context,'static'),
        evidence_graph_digest:context.inputs.find(i=>i.id==='evidence-graph')?.sha256,
        evidence_graph_json: context.inputs.some(i=>i.id==='evidence-graph')?evidenceFile(runDir,context,'evidence-graph'):null,
        flow_graph_json: evidenceFile(runDir,context,'flow-graph'),
        patch_file: path.join(dir, 'review.patch'),
        reviewable: context.source.reviewable || [],
      });
      mcpServer = { name: 'arw_graph', command: process.execPath, args: [path.join(__dirname, 'mcp-graph-server.js'), manifestPath] };
      if (run.reviewer && review.units.some(u=>u.chunks)) {
        const relay = path.join(dir,'mcp-checkpoints.json');
        writeJsonAtomic(relay,{...readJson(manifestPath),reviewer_checkpoints:true});
        checkpointServer = {...mcpServer,args:[mcpServer.args[0],relay]};
      }
    }
    const env = {
      runDir,
      context,
      executor,
      log,
      receipts,
      mcpServer,
      checkpointServer,
      reviewer: Boolean(run.reviewer),
      study,
      flushReceipts: () => writeJsonAtomic(receiptsFile, receipts, {retryRename:true}),
      sources: makeSources(runDir, context),
      breaker: new ProviderBreaker(),
    };
    const setJob = (key, result) => {
      jobsState[key] = { status: result.status, ...(result.context_overflow ? {context_overflow:true} : {}), errors: (result.errors || []).slice(0, 20), at: nowIso(),
        ...(result.assurance_reason ? {assurance_reason:result.assurance_reason} : {}) };
      writeJsonAtomic(jobsFile, jobsState, {retryRename:true});
    };
    log(`batch start context=${context.context_id} workers=${workers}`);

    if (run.kind==='task-benchmark') {
      const bench=require('./reviewer-benchmark');
      return await bench.dispatch({env,dir,review,workers,models,runDynamicPool,runModelJob,setJob,packetJob});
    }

    let state = collectState(runDir, context, review, grading);
    if (review.context_data) env.canSplit=u=>u?.context_parent && u.kind!=='seam' && u.roles.length===1 &&
      u.context_depth<context.execution.context_budget.context_split_max_depth &&
      review.units.filter(c=>c.context_parent===u.context_parent && c.kind!=='seam').length <
        context.execution.context_budget.context_split_max_children && !!splitter.divide(u,review.context_data);
    const validKeys=()=>new Set(state.packets.map(p=>p.unit_id+'/'+p.role));
    const advance=(oversized)=>{
      const next=splitter.advance(dir,context,run.review,review,jobsState,validKeys(),oversized);
      if (!next) return false;
      coverage.check(next);
      review=next;
      state=collectState(runDir,context,review,grading);
      log('Context split: '+review.context_cuts.join(', '));
      return true;
    };
    // A crash between receipt persistence and child scheduling resumes the same tree.
    while (advance()) {}
    const passed = new Set(state.jobs.filter((j) => j.status === STATUS.PASS).map((j) => `${j.unit_id}/${j.role}`));
    const staticDoc = readJsonIfExists(evidenceFile(runDir,context,'static'), {}) || {};
    const staticImpactEdges = Array.isArray(staticDoc.impact?.edges) ? staticDoc.impact.edges : [];
    function packetJob(unit, role, depRefs = [], depPaths = [], extra = {}) {
      return {
      unit,
      packetRole: role,
      dependencies: { dir, paths: depPaths },
      key: `${unit.id}/${role}`,
      label: `${unit.id}-${role}`,
      outRel: packetRel(unit.id, role),
      model: modelFor(unit, models),
      effort: effortFor(unit.vote ? 'vote' : unit.plain ? 'plain_convert' : 'packet', unit, models.effort),
      outputSchema: outputSchema('review', 'packet', require('./hypotheses').assigned(unit,role).length > 0,unit.evidence_contract?.mode),
      fill: fillKnown({ schema_version: '1.0', context_digest: context.context_digest, unit_id: unit.id, role, dependency_refs: depRefs }),
      buildPrompt: (repair, opts = {}) => prompts.packetPrompt(runDir, context, {
        unit, role, dependencyRefs: depRefs, packetPaths: depPaths, repair, ...opts, ...extra,
        sourceCallers: unit.hunt && require('./payment-data').sourceOnlyJob() ? staticImpactEdges : undefined,
      }),
      validate: (candidate) => validatePacket(candidate, { sources: env.sources, unit, role, requirements: grading.requirements, items: grading.items, expectedDependencyRefs: depRefs }),
      salvage: (candidate) => salvagePacket(candidate, env.sources),
      };
    }

    const cfg=context.execution?.context_budget;
    const estimates=new Map();
    function estimatePacket(unit,role) {
      if (unit.plain) return null; // depends on the first review's output
      const key=unit.id+'/'+role;
      if (!estimates.has(key)) {
        const paths=(unit.depends_on||[]).flatMap(id=>review.units.find(u=>u.id===id)?.roles
          .map(r=>path.join(dir,packetRel(id,r)))||[]);
        const req=require('./payment-data').withPaymentJob(unit.evidence_contract?.refs,
          () => renderRequest(env,packetJob(unit,role,[],paths),{preview:true}), { dir, paths });
        estimates.set(key,contextBudget.measure(req.callPrompt,req.requestOptions));
      }
      return estimates.get(key);
    }
    if (review.context_data && cfg.split_planner==='delivery') {
      if (advance(unit=>unit.kind!=='seam' && !unit.plain && unit.roles.some(role=>{
        const info=estimatePacket(unit,role);
        return info.effective_limit!=null && info.estimated_input_tokens>info.effective_limit*(unit.context_parent ? .8 : 1);
      }))) estimates.clear();
    }
    function reportBudget() {
      if (cfg?.budget_forecast!=='observe') return;
      const valid=validKeys();
      const jobs=jobsFor(review).filter(({unit,role})=>!valid.has(unit.id+'/'+role)).map(({unit,role,required})=>({
        required,child:!!unit.context_parent && unit.kind!=='seam',seam:unit.kind==='seam',
        estimate:estimatePacket(unit,role)?.estimated_input_tokens
      }));
      const planning=readJsonIfExists(path.join(runDir,'plan-work','receipts.json'),{});
      const result=require('./context-forecast').forecast(jobs,[...Object.values(planning),...Object.values(receipts)].flat(),
        {calls:envInt('ARW_MAX_CALLS',0),input:envInt('ARW_MAX_INPUT_TOKENS',0),repairs:envInt('ARW_REPAIR_ATTEMPTS',2)});
      writeJsonAtomic(path.join(dir,'context-forecast.json'),result);
      log('[forecast] '+result.status+' required packets='+result.minimum_packet_calls);
    }
    reportBudget();

    // Read frozen patch and static metadata once so streaming W3 and final W3
    // share the exact same pre-existing and caller-hint inputs.
    const patchText = readOrNull(path.join(dir, 'review.patch'));
    const changedMap = changedLinesByPath(patchText);
    const flowGraph = readJsonIfExists(evidenceFile(runDir,context,'flow-graph'), null);
    const staticLinters = staticDoc.linters || null;
    const sevLimit = process.env.ARW_REBUTTAL_SEVERITY === 'P2' ? 'P2' : 'P3';
    const streamW3 = !require('./quality').verifyAll(context) && !review.context_data && !skipRebuttals && process.env.ARW_STREAM_W3 !== 'off';
    const useSmartW3 = smartW3Enabled();
    const isRedundantMultiTool = (cluster, findFn) => {
      if (!useSmartW3 || !cluster || (cluster.votes || 1) < 2) return false;
      return cluster.members.some((id) => {
        const f = findFn(id);
        return f && staticCorroborates(f, staticLinters);
      });
    };
    const w3PriorityRank = (cluster, findFn) => {
      const votes = (cluster && cluster.votes) || 1;
      const toolHit = cluster.members.some((id) => {
        const f = findFn(id);
        return f && staticCorroborates(f, staticLinters);
      });
      // Challenge SINGLE_PASS (votes===1 && !toolHit) first; CORROBORATED later.
      return votes === 1 && !toolHit ? 0 : 1;
    };

    const noSpecMode = !(grading && grading.items && grading.items.length) || Boolean(run && run.identity && run.identity.intent === 'unconfirmed');
    const runSingleRebuttal = async (finding) => {
      const compactRebuttal=env.reviewer && require('./reviewer-study').enabled(study,'B7.5');
      const id = finding.id;
      const findingSha256 = sha256Value(finding);
      const fCode = (finding.evidence || []).find((ev) => ev && ev.kind === 'code');
      const callers = fCode
        ? staticImpactEdges.filter((e) => e && e.to && e.to.path === fCode.path && e.from && e.from.path !== fCode.path).slice(0, 5)
        : [];
      const { flowSpines, globalGuards, calleeCards, implicitSpecSummary } = selectRebuttalContext(finding, { flowGraph, staticDoc });
      const oracleCards = require('./oracle-cards').buildPositiveOracleCards({
        finding,
        staticData: staticDoc,
        flowData: flowGraph,
        checkout: context && context.source ? context.source.checkout : null,
      }).text;
      return runModelJob(env, {
        label: `rebuttal-${id}`,
        rebuttalHash:findingSha256,
        rebuttalIdentity:{schema_version:'1.0',context_digest:context.context_digest,finding_id:id,role:'red-team'},
        outRel: `rebuttals/${id}.json`,
        model: models.judge,
        effort: effortFor('rebuttal', null, models.effort),
        compactRebuttal,
        outputSchema: compactRebuttal ? require('./schema').rebuttalDraft(true) : outputSchema('review', 'rebuttal'),
        fill: fillKnown({ schema_version: '1.0', context_digest: context.context_digest, finding_id: id, finding_sha256: findingSha256, role: 'red-team' }),
        buildPrompt: (repair, opts = {}) => prompts.rebuttalPrompt(runDir, context, { compactRebuttal, finding, findingSha256, callers, flowSpines, globalGuards, calleeCards, implicitSpecSummary, oracleCards, noSpecMode, repair, ...opts }),
        followup: process.env.ARW_JAVA_REBUTTAL_FOLLOWUP === 'on'
          ? candidate => require('./java-business').followup(finding, candidate, review.units) : null,
        validate: (candidate) => validateRebuttal(candidate, { sources: env.sources, finding }),
      });
    };

    // W1: independent first passes; viewpoints first (they cover everything).
    // When ARW_STREAM_W3 !== 'off', newly accepted W1 findings enqueue eligible
    // blind W3 rebuttals into the same workers-bounded pool so idle workers
    // run rebuttals during slow W1 straggler tails.
    const parallelFlow = parallelFlowEnabled();
    const order = { viewpoint: 0, business: 1, technical: 1, flow: 1, orphan: 2 };
    let w1 = jobsFor(review)
      .filter(({ unit, role }) => unit.kind !== 'seam' && (parallelFlow || unit.kind !== 'flow') && !jobsState[unit.id+'/'+role]?.context_overflow && !passed.has(`${unit.id}/${role}`))
      // Riskiest first inside each kind: a budget stop leaves the least risky undone.
      .sort((a, b) => order[a.unit.kind] - order[b.unit.kind] || (b.unit.risk || 0) - (a.unit.risk || 0));
    const balance = env.reviewer && review.units.some(u=>u.chunks);
    if (balance && require('./reviewer-study').enabled(run.reviewer.study,'B6'))
      w1=require('./reviewer-study').schedule(w1);
    if (!balance && env.reviewer && executor.reviewInputBudget) w1 = reviewerOrder(w1,workers);
    if (String(process.env.ARW_HOTSPOT_VOTE || 'on').trim().toLowerCase() === 'on' && (review.mode || 'multi-agent') === 'multi-agent') {
      const boosted = review.units.find((u) => u.effort_boost === true && ['business', 'technical', 'orphan'].includes(u.kind));
      if (boosted && (boosted.covers || []).filter((c) => c.startsWith('file:')).length >= 2) {
        const voteUnit = voteUnitFor(boosted);
        const voteKey = `${voteUnit.id}/technical`;
        if (!passed.has(voteKey)) {
          w1.push({ unit: voteUnit, role: 'technical', required: false, reverseOrder: true });
          log(`W1 hotspot shuffled vote queued for ${voteUnit.id}`);
        }
      }
    }
    log(`W1 ${w1.length} job(s) (${passed.size} already valid)${streamW3 ? ' [streaming W3 enabled]' : ''}`);

    const streamedPackets = [...state.packets];
    const streamedFindingById = new Map(state.findingById);
    const queuedRebuttals = new Set(state.rebuttals.keys());
    const jobOrder = new Map(w1.map((j, idx) => [`${j.unit.id}/${j.role}`, idx]));
    const unitPendingRoles = new Map();
    for (const { unit } of w1) unitPendingRoles.set(unit.id, (unitPendingRoles.get(unit.id) || 0) + 1);
    const nonBlockingSkipReason = (f, m = null) => {
      if (!f) return null;
      if (testPathNonBlocking() && isTestOnlyFinding(f)) return 'non-blocking:test_only';
      if ((m && m.bucket === 'question') || bucketOf(f, { preExisting: Boolean(m && m.pre_existing) }) === 'question') return 'non-blocking:question';
      return null;
    };
    const isChallengeableFinding = (f) =>
      Boolean(
        f &&
        SEVERITY_RANK[f.severity] <= SEVERITY_RANK[sevLimit] &&
        !SUGGESTION.has(f.category) &&
        !isPreExisting(f, { changedMap, sources: env.sources }) &&
        !nonBlockingSkipReason(f),
      );
    const queueStreamedRebuttals = (enqueue) => {
      if (!streamW3 || !enqueue) return;
      // Wait until every role of a unit (e.g. business + technical on B*) has
      // finished before streaming that unit's findings, and sort packets in
      // canonical jobsFor() order so the business-grounded claim leads the cluster.
      const readyPackets = streamedPackets
        .filter((p) => (unitPendingRoles.get(p.unit_id) || 0) === 0)
        .sort((a, b) => (jobOrder.get(`${a.unit_id}/${a.role}`) ?? 9999) - (jobOrder.get(`${b.unit_id}/${b.role}`) ?? 9999));
      const entries = readyPackets.flatMap(({ unit_id, role, packet }) =>
        (packet.findings || []).map((finding) => ({ finding, voter: `${unit_id}/${role}` })),
      );
      if (!entries.length) return;
      const clusters = findingClusters(entries).sort(
        (a, b) => w3PriorityRank(a, (id) => streamedFindingById.get(id)) - w3PriorityRank(b, (id) => streamedFindingById.get(id)),
      );
      for (const c of clusters) {
        // One streamed rebuttal per cluster; multi-member fallback (if
        // withdrawn/unresolved) is handled by the post-W2 W3 sweep.
        if (c.members.some((id) => queuedRebuttals.has(id))) continue;
        const targetId = c.members.find((id) => isChallengeableFinding(streamedFindingById.get(id)));
        if (!targetId) {
          const skipReason = c.members.map((id) => nonBlockingSkipReason(streamedFindingById.get(id))).find(Boolean);
          if (skipReason && !c.members.every((id) => queuedRebuttals.has(id))) {
            for (const id of c.members) queuedRebuttals.add(id);
            log(`W3 skip ${c.id || c.members[0]} (${skipReason})`);
          }
          continue;
        }
        if (isRedundantMultiTool(c, (id) => streamedFindingById.get(id))) {
          for (const id of c.members) queuedRebuttals.add(id);
          log(`W3 smart-skip ${c.id || targetId} (corroborated:multi+tool)`);
          continue;
        }
        queuedRebuttals.add(targetId);
        const finding = streamedFindingById.get(targetId);
        log(`W3 stream queued rebuttal-${targetId}`);
        enqueue({ kind: 'w3', finding });
      }
    };

    const queuedAt=performance.now();
    const work=require('./reviewer-work');
    const runW1Job = async ({ unit, role, reverseOrder, group }, enqueue) => {
      executor.measure?.('queue/'+unit.id+'/'+role,performance.now()-queuedAt);
      try {
        // The plain review writes its prose first; the packet then converts it.
        if (unit.plain) {
          const plainRel = `plain/${unit.id}.json`;
          const raw = readOrNull(path.join(dir, plainRel));
          const kept = raw ? JSON.parse(raw) : null;
          if (!kept || validatePlain(kept).length) {
            const res = await runModelJob(env, {
              key: `${unit.id}/plain`,
              label: `${unit.id}-plain`,
              outRel: plainRel,
              text: true,
              model: modelFor(unit, models),
              effort: effortFor('packet', unit, models.effort),
              buildPrompt: (repair) => prompts.plainPrompt(runDir, context, unit, repair),
              validate: validatePlain,
            });
            if (res.status !== STATUS.PASS) {
              setJob(`${unit.id}/${role}`, { status: res.status, errors: ['plain review: ' + (res.errors || []).join('; ')] });
              return;
            }
          }
        }
        const spec = packetJob(unit, role, [], [], { reverseOrder: Boolean(reverseOrder) });
        let res;
        if (group) {
          const {result,records}=await work.runPart(env,dir,unit,group.final,group,spec,runModelJob);
          const drift=verifyContext(runDir,context);
          if (drift.length) throw new ContextDrift(drift.join('; '));
          const {packet,errors,missing}=require('./reviewer-assemble').assemble(unit,env.sources,records);
          if (!errors.length) errors.push(...spec.validate(packet));
          if (result.status!==STATUS.PASS) group.failed.push(group.final.id);
          if (group.failed.length) errors.push('Unfinished B7 tasks '+group.failed.join(','));
          if (missing.length) errors.push('Missing B7 records '+missing.join(','));
          if (errors.length) res={status:STATUS.INCONCLUSIVE,errors};
          else {
            writeJsonAtomic(path.join(dir,spec.outRel),packet);
            res={status:STATUS.PASS,value:packet};
          }
        } else res=await runModelJob(env, spec);
        setJob(spec.key, res);
        if (res.status === STATUS.PASS && res.value) {
          streamedPackets.push({ unit_id: unit.id, role, packet: res.value });
          for (const f of res.value.findings || []) streamedFindingById.set(f.id, f);
        }
      } finally {
        unitPendingRoles.set(unit.id, Math.max(0, (unitPendingRoles.get(unit.id) || 1) - 1));
        if ((unitPendingRoles.get(unit.id) || 0) === 0) queueStreamedRebuttals(enqueue);
      }
    };
    const runUnifiedTask = async (task, enqueue) => {
      if (task.kind === 'w3') {
        await runSingleRebuttal(task.finding);
        return;
      }
      if (task.part) {
        const {unit,part,group}=task;
        const {result}=await work.runPart(env,dir,unit,part,group,packetJob(unit,task.role),runModelJob);
        if (result.status!==STATUS.PASS) group.failed.push(part.id);
        work.settle(task,enqueue);
        return;
      }
      await runW1Job(task, enqueue);
    };
    // Seed any ready W3 rebuttals from already-accepted packets (e.g. on a
    // resumed run) so idle workers immediately run pending rebuttals alongside
    // the remaining W1 jobs instead of waiting for a W1 job to finish first.
    const initialStreamW3 = [];
    if (streamW3 && streamedPackets.length) {
      queueStreamedRebuttals((t) => initialStreamW3.push(t));
    }
    // Opt-in prefix-cache warming (ARW_CACHE_WARM=on): run one lightweight
    // non-hunt job first before fanning out the rest of W1. Off by default
    // (measured on Luna: staggering V0 added +439s wall time and lowered cache
    // hit rate because a slow max-effort job exceeds cache TTL).
    if (!require('./reviewer-study').usesRecords(run.reviewer?.study) && w1.length > 1 && workers > 1 && process.env.ARW_CACHE_WARM === 'on') {
      const idx = w1.findIndex(({ unit }) => !unit.hunt && !unit.plain);
      const leadIdx = idx >= 0 ? idx : 0;
      const lead = w1[leadIdx];
      const rest = w1.filter((_, i) => i !== leadIdx).map((j) => ({ kind: 'w1', ...j }));
      log(`W1 warming prefix cache with ${lead.unit.id}/${lead.role}`);
      const postWarm = [...initialStreamW3];
      await runW1Job(lead, (t) => postWarm.push(t));
      await runDynamicPool([...rest, ...postWarm], workers, runUnifiedTask, balance);
    } else {
      const tasks=w1.map(j=>({kind:'w1',...j}));
      const initial=require('./reviewer-study').usesRecords(run.reviewer?.study)?work.expand(tasks):tasks;
      await runDynamicPool([...initial, ...initialStreamW3], workers, runUnifiedTask, balance);
    }

    // Wait for all roles before replacing a failed node, then run newly
    // assigned leaves through the ordinary validated and budgeted packet job.
    if (review.context_data) state=collectState(runDir,context,review,grading);
    while (advance()) {
      estimates.clear();
      reportBudget();
      const validNow=validKeys();
      const fresh=jobsFor(review).filter(({unit,role})=>unit.context_parent && unit.kind!=='seam' &&
        !validNow.has(unit.id+'/'+role) && !jobsState[unit.id+'/'+role]);
      await runPool(fresh,workers,async ({unit,role})=>{
        const spec=packetJob(unit,role);
        setJob(spec.key,await runModelJob(env,spec));
      });
      state=collectState(runDir,context,review,grading);
    }

    // W2: seams (and sequential full-flow units when ARW_PARALLEL_FLOW=off) once every dependency packet is valid.
    state = collectState(runDir, context, review, grading);
    const valid = new Map(state.packets.map((p) => [`${p.unit_id}/${p.role}`, p]));
    const dependentUnits = review.units.filter((u) => u.kind === 'seam' || (!parallelFlow && u.kind === 'flow'));
    const dependentJobs = [];
    for (const unit of dependentUnits) {
      for (const role of unit.roles) {
        const key = `${unit.id}/${role}`;
        if (valid.has(key) || jobsState[key]?.context_overflow) continue;
        if (unit.kind === 'seam' && skipSeams) {
          setJob(key, { status: STATUS.SKIPPED, errors: ['skipped by --skip-seams (recorded opt-out)'] });
          continue;
        }
        const deps = (unit.depends_on || []).flatMap((d) => review.units.find((u) => u.id === d).roles.map((r) => valid.get(`${d}/${r}`)));
        if (deps.includes(undefined)) {
          setJob(key, { status: STATUS.NOT_RUN, errors: ['dependency packets are not all valid'] });
          continue;
        }
        dependentJobs.push(packetJob(unit, role, deps.map((d) => d.ref), deps.map((d) => path.join(dir, d.ref.path))));
      }
    }
    const seamCount = dependentJobs.filter((j) => j.unit.kind === 'seam').length;
    const flowCount = dependentJobs.filter((j) => j.unit.kind === 'flow').length;
    log(`W2 ${seamCount} seam, ${flowCount} flow job(s)`);
    // Hotspot Mask-and-Rehunt: after W1 finishes on the #1 highest-risk boosted
    // substantive unit (when it found >= 1 defect), run one focused 2nd-pass
    // hunter at high effort with prior findings explicitly masked out.
    const w2Jobs = [...dependentJobs];
    if (process.env.ARW_HOTSPOT_REHUNT === 'on' && (review.mode || 'multi-agent') === 'multi-agent') {
      const boosted = review.units.find((u) => u.effort_boost === true && ['business', 'technical', 'orphan'].includes(u.kind));
      if (boosted) {
        const rehuntUnit = rehuntUnitFor(boosted);
        const rehuntKey = `${rehuntUnit.id}/technical`;
        if (!valid.has(rehuntKey)) {
          const boostedDefects = state.packets
            .filter((p) => p.unit_id === boosted.id)
            .flatMap((p) => (p.packet.findings || []).filter((f) => !SUGGESTION.has(f.category)));
          if (boostedDefects.length >= 1) {
            const boostedFiles = new Set((boosted.covers || []).filter((c) => c.startsWith('file:')).map((c) => c.slice(5)));
            const priorFindings = state.packets
              .flatMap((p) => p.packet.findings || [])
              .filter((f) => (f.evidence || []).some((ev) => ev && ev.kind === 'code' && boostedFiles.has(ev.path)));
            log(`W2 hotspot mask-and-rehunt queued for ${rehuntUnit.id} (masking ${priorFindings.length} prior finding(s))`);
            w2Jobs.push({
              unit: rehuntUnit,
              packetRole: 'technical',
              key: rehuntKey,
              label: `${rehuntUnit.id}-technical`,
              outRel: packetRel(rehuntUnit.id, 'technical'),
              model: modelFor(boosted, models),
              effort: effortFor('rehunt', rehuntUnit, models.effort),
              outputSchema: outputSchema('review', 'packet',false,rehuntUnit.evidence_contract?.mode),
              fill: fillKnown({ schema_version: '1.0', context_digest: context.context_digest, unit_id: rehuntUnit.id, role: 'technical', dependency_refs: [] }),
              buildPrompt: (repair, opts = {}) => prompts.rehuntPrompt(runDir, context, { unit: boosted, rehuntUnit, priorFindings, repair, ...opts }),
              validate: (candidate) => validatePacket(candidate, { sources: env.sources, unit: rehuntUnit, role: 'technical', requirements: grading.requirements, items: grading.items, expectedDependencyRefs: [] }),
              salvage: (candidate) => salvagePacket(candidate, env.sources),
            });
          }
        }
      }
    }
    await runPool(w2Jobs, workers, async (spec) => setJob(spec.key, await runModelJob(env, spec)));

    if (context.execution.assurance==='review' && context.execution.assurance_escalate &&
        (review.mode || 'multi-agent')==='multi-agent' && envInt('ARW_MAX_INPUT_TOKENS',0)>0 &&
        envInt('ARW_MAX_CALLS',0)>0 && !Object.values(jobsState).some(j=>j.assurance_reason)) {
      const target = require('./assurance').independentTarget(review.units,state.packets,state.jobs,env.sources);
      if (target) {
        const flow=target.unit.obligations?.find(o=>o.rule==='CONSEQUENCE'&&o.id===target.reason);
        const job = packetJob(voteUnitFor(target.unit),'technical',[],[],{ reverseOrder:true, assuranceReason:target.reason, flow });
        log('Independent review '+job.key+' for unresolved '+target.reason);
        const result = await runModelJob(env,job);
        setJob(job.key,{...result,assurance_reason:target.reason});
      }
    }

    if(context.execution?.quality_mode==='deep'&&context.execution.quality_stage==='full'){
      const attempted=new Set();
      for(let round=0;round<2;round++){
        state=collectState(runDir,context,review,grading);
        const pending=require('./quality').inspect(review.units,state.packets).pending.filter(u=>!attempted.has(u.id));
        if(!pending.length) break;
        await runPool(pending,workers,async unit=>{
          attempted.add(unit.id);
          const spec=packetJob(unit,'technical');
          setJob(spec.key,await runModelJob(env,spec));
        });
      }
    }

    if(require('./quality').verifyAll(context)&&!skipRebuttals){
      state=collectState(runDir,context,review,grading);
      const targets=[...state.findingById.values()].filter(f=>!state.rebuttals.has(f.id)&&
        !SUGGESTION.has(f.category)&&['P1','P2','P3'].includes(f.severity));
      await runPool(targets,workers,runSingleRebuttal);
    }

    // W3: one blind rebuttal per cluster with challengeable members (P1..P3 by
    // default, configurable via ARW_REBUTTAL_SEVERITY); a withdrawal or an
    // unresolved verdict hands the cluster to its next challengeable member.
    state = collectState(runDir, context, review, grading);
    if (!skipRebuttals && !require('./quality').verifyAll(context)) {
      const preCheck = coverage.apply(computeOutcome({ packets: state.packets, jobs: state.jobs, clusters: state.clusters, rebuttals: state.rebuttals, items: grading.items, reviewable: context.source.reviewable, units: review.units, patch: patchText, sources: env.sources, staticLinters }),coverage.ledger(review,state.packets,context.execution?.context_budget?.coverage_evidence));
      const metaById = new Map(preCheck.findings.map((m) => [m.id, m]));
      const challengeable = (id) => {
        const f = state.findingById.get(id);
        const m = metaById.get(id);
        return Boolean(
          f &&
          SEVERITY_RANK[f.severity] <= SEVERITY_RANK[sevLimit] &&
          !SUGGESTION.has(f.category) &&
          !(m && m.pre_existing) &&
          !nonBlockingSkipReason(f, m),
        );
      };
      const targets = state.clusters
        .filter(
          (c) =>
            c.members.some(challengeable) &&
            !c.members.some((id) => state.rebuttals.get(id) && state.rebuttals.get(id).verdict === 'FINDING_STANDS') &&
            !isRedundantMultiTool(c, (id) => state.findingById.get(id)),
        )
        .sort((a, b) => w3PriorityRank(a, (id) => state.findingById.get(id)) - w3PriorityRank(b, (id) => state.findingById.get(id)) || (a.id || '').localeCompare(b.id || ''));
      log(`W3 ${targets.length} cluster(s) need a rebuttal (severity <= ${sevLimit})`);
      await runPool(targets, workers, async (cluster) => {
        const members = cluster.members.filter(challengeable);
        for (const id of members.slice(0, maxRebuttalRounds)) {
          const existing = state.rebuttals.get(id);
          if (existing && existing.verdict === 'FINDING_STANDS') return;
          if (existing) continue;
          const finding = state.findingById.get(id);
          const res = await runSingleRebuttal(finding);
          if (res.status === STATUS.PASS && res.value.verdict === 'FINDING_STANDS') return;
          if (res.status === STATUS.BLOCKED) return;
        }
      });
    }

    // W4: synthesis over the final packet set (skipped by default when
    // ARW_SKIP_SYNTHESIS=on; runtime deterministic outcome/report already suffices).
    state = collectState(runDir, context, review, grading);
    let outcome = coverage.apply(computeOutcome({ packets: state.packets, jobs: state.jobs, clusters: state.clusters, rebuttals: state.rebuttals, items: grading.items, reviewable: context.source.reviewable, units: review.units, patch: patchText, sources: env.sources, staticLinters }),coverage.ledger(review,state.packets,context.execution?.context_budget?.coverage_evidence));
    if (run.reviewer) {
      outcome.gaps.push(...require('./reviewer-snapshot').coverage(run.reviewer.files, review, state.packets, outcome).gaps);
      coverage.apply(outcome, []);
    }
    const effectiveSkipSynthesis = !run.reviewer && Boolean(skipSynthesis || skipSynthesisEnabled());
    const synth = synthesisCheck(runDir, context, state, outcome);
    if (!effectiveSkipSynthesis && state.packets.length && !synth.valid) {
      const packetRefs = state.packets.map((p) => p.ref);
      const rebuttalOutcomes = outcome.findings.filter((f) => BLOCKING.has(f.severity)).map((f) => ({ id: f.id, state: f.state, rebuttal_from: f.rebuttal_from }));
      const multi = state.clusters.filter((c) => c.members.length > 1);
      const res = await runModelJob(env, {
        label: 'synthesis',
        outRel: 'synthesis.json',
        model: models.judge,
        effort: effortFor('synthesis', null, models.effort),
        outputSchema: outputSchema('review', 'synthesis'),
        fill: fillKnown({ schema_version: '1.0', context_digest: context.context_digest, role: 'coordinator', packet_refs: packetRefs }),
        canonicalize: (candidate) => canonicalizeSynthesis(candidate),
        buildPrompt: (repair, opts = {}) =>
          prompts.synthesisPrompt(runDir, context, { packetRefs, clusters: multi, rebuttalOutcomes, gaps: outcome.gaps, recommendation: outcome.recommendation, repair, ...opts }),
        validate: (candidate) =>
          validateSynthesis(candidate, { qualityFindings:outcome.quality&&outcome.findings, sources: env.sources, expectedPacketRefs: packetRefs, findingIds: new Set(state.findingById.keys()), recommendation: outcome.recommendation }),
      });
      setJob('synthesis', res);
    }
    reportBudget();
    log('batch done');
    return finish(runDir, { skipSeams, skipRebuttals, skipSynthesis: effectiveSkipSynthesis });
  } finally {
    release();
  }
}

function sumUsage(receipts) {
  const usage = { calls: 0, repair_calls: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, elapsed_ms: 0 };
  for (const list of Object.values(receipts)) {
    for (const r of list) {
      usage.calls += 1;
      if (r.mode === 'repair') usage.repair_calls += 1;
      usage.elapsed_ms += r.elapsed_ms || 0;
      for (const k of ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens']) usage[k] += (r.usage && r.usage[k]) || 0;
    }
  }
  return usage;
}

// Packets reused from the previous push that are still valid here (the
// validator, not carried.json, decides whether they count).
function carriedOver(dir, state) {
  const carried = readJsonIfExists(path.join(dir, 'carried.json'));
  if (!carried) return null;
  const valid = new Set(state.packets.map((p) => `${p.unit_id}/${p.role}`));
  return {
    from_context_id: carried.from_context_id,
    packets: carried.packets.filter((k) => valid.has(k)),
    rebuttals: carried.rebuttals.length,
    invalidated_by_graph: Array.isArray(carried.invalidated_by_graph) ? carried.invalidated_by_graph : [],
    skipped: carried.skipped,
  };
}

// Model-free: re-validate all artifacts, compute the outcome, write
// validation.json and update unit statuses in run.json.
function finish(runDir, optOuts = {}) {
  const context = loadContext(runDir);
  const runFile = path.join(runDir, 'run.json');
  const run = readJson(runFile);
  const grading = gradingInputs(runDir, context);
  const dir = revisionDir(runDir, context.context_id);
  const drift = verifyContext(runDir, context);
  const review=splitter.load(dir,context,run.review);
  coverage.check(review);
  const state = collectState(runDir, context, review, grading);
  const ledger=coverage.ledger(review,state.packets,context.execution?.context_budget?.coverage_evidence);
  if (review.context_data) writeJsonAtomic(path.join(dir,'coverage-ledger.json'),{
    version:1,context_digest:context.context_digest,roots:ledger
  });
  if (review.context_data) writeJsonAtomic(path.join(dir,'context-summary.json'),{
    version:1,context_id:context.context_id,
    roots:ledger.map(({obligations,children,...root})=>({...root,children:children.map(({jobs,...child})=>child)}))
  });
  const patchText = readOrNull(path.join(dir, 'review.patch'));
  const staticLinters = (readJsonIfExists(evidenceFile(runDir,context,'static'), {}) || {}).linters || null;
  const sources = makeSources(runDir, context);
  const outcome = computeOutcome({ packets: state.packets, jobs: state.jobs, clusters: state.clusters, rebuttals: state.rebuttals, items: grading.items, reviewable: context.source.reviewable, units: review.units, patch: patchText, sources, staticLinters });
  const reviewerCoverage = run.reviewer && require('./reviewer-snapshot').coverage(run.reviewer.files, review, state.packets, outcome);
  if (reviewerCoverage) outcome.gaps.push(...reviewerCoverage.gaps);
  coverage.apply(outcome,ledger);
  const synth = synthesisCheck(runDir, context, state, outcome);
  if (reviewerCoverage && (!synth.present || !synth.valid)) {
    outcome.gaps.push('Required synthesis missing or invalid');
    coverage.apply(outcome, []);
  }
  if(drift.length&&context.execution?.quality_mode==='deep'){
    outcome.gaps.push('quality context drift. Refresh before relying on this review');
    coverage.apply(outcome,[]);
  }
  if(outcome.quality&&synth.present&&!synth.valid){
    outcome.gaps.push('quality invalid synthesis. Inspect the original findings');
    coverage.apply(outcome,[]);
  }
  const injection = readJsonIfExists(path.join(runDir, 'injection.json'), { hits: [] }).hits;
  const reviewReceipts = readJsonIfExists(path.join(dir, 'receipts.json'), {});
  const repairHistory=context.execution?.numbered_patch && !drift.length
    ? require('./draft-retention').history(reviewReceipts) : [];
  const usage = sumUsage(reviewReceipts);
  const integrity = Object.values(reviewReceipts).flatMap(history => {
    const accepted = history.findLast(r =>
      (r.output_sha256 && state.packets.some(p => p.ref.sha256 === r.output_sha256)) ||
      (r.salvage_outcome?.output_sha256 && state.packets.some(p => p.ref.sha256 === r.salvage_outcome.output_sha256)),
    );
    return accepted?.salvage_outcome?.evidence_integrity || accepted?.evidence_integrity || [];
  });
  // Planning happens before the freeze; its cost is reported, not hidden.
  usage.plan = sumUsage(readJsonIfExists(path.join(runDir, 'plan-work', 'receipts.json'), {}));
  const gate = readJsonIfExists(path.join(runDir, 'gates', 'REVIEW.json'));
  const status = drift.length ? 'INVALIDATED' : outcome.complete && (!synth.present || synth.valid) ? 'EXECUTED_PASS' : 'EXECUTED_FAIL';
  // The packets this decision was made on, hashed now: publishing, reporting
  // and the REVIEW gate check them, so an edit after validation is visible.
  const artifacts = {
    packets: state.packets
      .map((p) => ({ unit_id: p.unit_id, role: p.role, path: p.ref.path, sha256: p.ref.sha256 }))
      .sort((a, b) => `${a.unit_id}/${a.role}`.localeCompare(`${b.unit_id}/${b.role}`)),
  };
  const carriedInfo = carriedOver(dir, state);
  let deltaFindings = null;
  if (carriedInfo && carriedInfo.from_context_id) {
    try {
      deltaFindings = require('./carry-over').computeFindingDelta({
        runDir,
        fromContextId: carriedInfo.from_context_id,
        toValidation: { context_id: context.context_id, jobs: state.jobs, findings: outcome.findings },
      });
    } catch {
      deltaFindings = null;
    }
  }
  const staticEvidenceForQuality=context.execution?.quality_mode==='shadow'&&context.inputs.some(i=>i.id==='static')
    ?readJsonIfExists(evidenceFile(runDir,context,'static'),{}):null;
  let recorded = null;
  if (!drift.length && context.inputs.some(i => i.id === 'static')) {
    try { recorded = JSON.parse(readInput(runDir, context, 'static')); }
    catch { /* Older contexts may have unstructured static evidence. */ }
  }
  const validation = {
    ...require('./capabilities').fields(recorded),
    schema_version: '1.0',
    context_id: context.context_id,
    context_digest: context.context_digest,
    validated_at: nowIso(),
    status,
    drift,
    ...(outcome.quality?{quality:outcome.quality}:context.execution?.quality_mode==='shadow'
      ?{quality:{mode:'shadow',rows:require('./quality').plan(run.review.units,
        staticEvidenceForQuality?.impact?.edges,[],context.execution.quality_stage).map(u=>({unit:u.id,origin:u.origin,proposed:u.covers}))}}:{}),
    complete: outcome.complete,
    ...(reviewerCoverage ? { reviewer_coverage: reviewerCoverage } : {}),
    recommendation: outcome.recommendation,
    gaps: outcome.gaps,
    ...(outcome.payment_review ? {payment_review:outcome.payment_review} : {}),
    artifacts,
    items: outcome.items,
    hypotheses: outcome.hypotheses,
    ...(outcome.product_rules?{product_rules:outcome.product_rules}:{}),
    ...(repairHistory.length?{repair_history:repairHistory}:{}),
    checks: outcome.checks,
    impacts: outcome.impacts,
    leads: outcome.leads,
    warnings: injection.map((h) => ({ kind: `prompt-injection:${h.kind}`, where: `${h.where}:${h.line}`, text: h.text })),
    ...(ledger.length ? {context_coverage:ledger.map(({obligations,...row})=>row)} : {}),
    jobs: state.jobs,
    clusters: state.clusters,
    findings: outcome.findings,
    ...(integrity.length ? { evidence_integrity: integrity } : {}),
    ...(outcome.rebuttal_calibration ? {rebuttal_calibration:outcome.rebuttal_calibration} : {}),
    synthesis: synth,
    opt_outs: Object.entries(optOuts).filter(([, v]) => v).map(([k]) => k),
    carried_over: carriedInfo,
    ...(deltaFindings ? { delta_findings: deltaFindings } : {}),
    size: run.review.size || null,
    split: run.review.split || null,
    usage,
    human_gate: {
      gate: 'REVIEW',
      required: true,
      recorded: gate ? gate.decision : 'NOT_RECORDED',
      bound_to_current_context: Boolean(gate && gate.bound && gate.bound.context_digest === context.context_digest),
      note: 'The runtime never approves. Only `arw gate` run by a person records this decision.',
    },
  };
  if(require('./reviewer-study').usesRecords(run.reviewer?.study)) {
    const aliases=synth.valid?require('./outcome').effectiveAliases(readJson(path.join(dir,'synthesis.json')),outcome.findings):[];
    validation.claim_history=require('./claim-history').collect({dir,sources,units:review.units,
      packets:state.packets,findings:outcome.findings,aliases});
  }
  if(!drift.length&&context.inputs.some(i=>i.id==='evidence-graph')){
    const frozenGraph=readJson(evidenceFile(runDir,context,'evidence-graph'));
    const graph=require('./evidence-graph').review(frozenGraph,context,state);
    if (['shadow','review'].includes(context.execution.assurance)) {
      const input = id => context.inputs.some(i=>i.id===id) ? readJson(evidenceFile(runDir,context,id)) : null;
      validation.assurance = require('./assurance').project({
        rules: require('./project-policy').frozenRules(runDir, context),
        context, graph:frozenGraph, units:review.context_data ? review.units : readJson(path.join(dir,'units.json')).units,
        requirements:input('requirements')?.items || [], items:input('review-items') || [],
        validation, findings:state.findingById
      });
    }
    validation.evidence_digest=require('./util').sha256(JSON.stringify(graph));
    validation.evidence_gaps=graph.findings.filter(f=>f.limitations.length).map(f=>({id:f.id,limitations:f.limitations}));
    writeJsonAtomic(path.join(dir,'review-evidence-graph.json'),graph);
  }
  writeJsonAtomic(path.join(dir, 'validation.json'), validation);
  const byUnit = new Map();
  for (const j of state.jobs) {
    if (!byUnit.has(j.unit_id)) byUnit.set(j.unit_id, []);
    byUnit.get(j.unit_id).push(j.status);
  }
  for (const unit of run.review.units) {
    const root=ledger.find(r=>r.id===unit.id);
    const statuses = root ? root.children.flatMap(c=>byUnit.get(c.id)||[STATUS.NOT_RUN]) : byUnit.get(unit.id) || [];
    unit.status = statuses.every((s) => s === STATUS.PASS) ? STATUS.PASS : statuses.find((s) => s !== STATUS.PASS) || STATUS.NOT_RUN;
  }
  run.review.context_id = context.context_id;
  // Stored outside validation.json (a file cannot contain its own hash): a
  // later edit of validation.json is caught by publish and the report.
  run.validation_sha256 = validationDigest(validation);
  writeJsonAtomic(runFile, run);
  // Report the gate as it is now, not as it was when the run started: a gate
  // recorded before this validation (or one whose packets changed) is not
  // "bound to this context".
  try {
    const current = require('./runs').gateState(runDir, 'REVIEW');
    validation.human_gate.recorded = current.decision;
    validation.human_gate.bound_to_current_context = current.valid;
    writeJsonAtomic(path.join(dir, 'validation.json'), validation);
  } catch {
    /* a run without a gate keeps the NOT_RECORDED fields it has */
  }
  return validation;
}

// The model a unit's packet runs on: a free review may carry its own (one
// of ARW_HUNT_MODELS, in turn), else CODEX_HUNT_MODEL, else the review model.
function modelFor(unit, models) {
  if (unit && unit.hunt) return unit.model || models.hunt || models.review;
  return models.review;
}

module.exports = { runDynamicPool, reviewerOrder, voteUnitFor, runBatch, finish, collectState, runModelJob, acquireLock, acquireLockFile, reclaimStale, ContextDrift, STATUS, packetRel, modelFor, sumUsage };
