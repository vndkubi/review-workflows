'use strict';
// A manual, single-revision review. It deliberately has no PR, merge base,
// "introduced by" judgment, automatic approval or publishing action.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { isDeepStrictEqual } = require('node:util');
const { sha256Value, sha256File, writeFileAtomic, writeJsonAtomic, readJson, readJsonIfExists, ensureDir, nowIso } = require('./util');
const { RUNS } = require('./runs');
const { runDynamicPool, runModelJob, acquireLock, ContextDrift, STATUS } = require('./driver');
const { ProviderBreaker } = require('./provider-breaker');
const { toolDigest, policyInputs, executionManifest, revisionDir } = require('./freeze');
const { outputSchema } = require('./schema');
const { repositoryPrompt } = require('./prompts');
const { validateRepositoryPacket } = require('./validate');
const { evidenceMode, definition, lineTable, decodeSelections, relocateQuotes } = require('./repository-evidence');
const { redactSecrets } = require('./guard');
const { revision, planRepository, readUnit } = require('./repository-source');
const { summary, markdown } = require('./repository-report');

const { newId, repositoryDir, saveReport, readReport } = require('./repository-store');

function binding(plan, options) {
  return {
    kind:'repository', scope:plan.digest, project:options.project || null,
    evidence_mode:evidenceMode(options.evidenceMode), evidence_version:1,
    model:options.model, judge:options.judge || options.model, effort:options.effort || null,
    language:process.env.ARW_OUTPUT_LANGUAGE || 'English',
    tool_sha256:toolDigest(), policy_sha256:sha256Value(policyInputs(options.project)),
    execution:executionManifest(),
  };
}

function packetPath(id, judge) {
  return 'repository/' + id + (judge ? '-assessment' : '') + '.json';
}

function jobOf(plan, unit, ranges, packet) {
  const job = { unit:unit.id, sha:plan.sha, ranges };
  if (packet) job.claims = packet.findings.map((f, i) => ({ ...f, id:'F' + (i+1) }));
  return job;
}

// Keep identifiable claims on a repair, even though a repository packet does
// not use PR finding IDs or the diff-specific packet completion machinery.
function claimCounts(findings) {
  const counts = new Map();
  for (const f of Array.isArray(findings) ? findings : []) {
    if (![f?.title,f?.trigger,f?.impact].every(s => typeof s === 'string' && s.trim())) continue;
    const claim = { title:f.title, trigger:f.trigger, impact:f.impact };
    const key = sha256Value(claim);
    counts.set(key,{ ...claim, count:(counts.get(key)?.count || 0) + 1 });
  }
  return counts;
}

function specFor(job, config, receipts, id, digest) {
  const judge = Boolean(job.claims);
  const table = config.evidence_mode==='id' ? lineTable(job,id,digest) : null;
  const wire = table?.wire || job;
  const outRel = packetPath(job.unit, judge);
  const saved = receipts[outRel]?.findLast(r => r.pending_claims)?.pending_claims || [];
  const protectedClaims = new Map(saved.map(({count,...claim}) => [sha256Value(claim),{...claim,count}]));
  return {
    label:'repository-' + job.unit + (judge ? '-assessment' : ''),
    outRel, model:judge ? config.judge : config.model, effort:config.effort,
    outputSchema:outputSchema('repository', definition(job,Boolean(table))),
    preserveNulls:config.evidence_mode!=='literal',
    sourceBlock:'\n'+JSON.stringify(wire.ranges)+'\n<<<END UNTRUSTED REPOSITORY>>>',
    buildPrompt:repair => repositoryPrompt(wire, repair, [...protectedClaims.values()]),
    validate(packet) {
      const receipt = receipts[outRel].at(-1);
      const issues = [];
      const decoded = table ? decodeSelections(packet,job,table,issues) : {canonical:packet,errors:[]};
      if (config.evidence_mode==='quote') {
        const changes = relocateQuotes(packet,job);
        if (changes.length) receipt.repository_corrections = changes;
      }
      const errors = decoded.errors.length ? decoded.errors : validateRepositoryPacket(decoded.canonical, job, issues);
      if (!judge) {
        const claims = claimCounts(packet?.findings);
        for (const [key, prior] of protectedClaims) {
          if ((claims.get(key)?.count || 0) < prior.count) {
            issues.push({at:'findings',code:'CLAIM_LOST'});
            errors.push('A repair lost or changed a finding. Preserve title, trigger and impact.');
          }
        }
        if (errors.length) {
          for (const [key, claim] of claims) {
            if ((protectedClaims.get(key)?.count || 0) < claim.count) protectedClaims.set(key,claim);
          }
          // The driver flushes this receipt with its validation outcome.
          // Reopening a limited run must not reset the protection.
          if (protectedClaims.size) receipt.pending_claims = [...protectedClaims.values()];
        }
      }
      if (issues.length) receipt.repository_issues = issues;
      // Keep the wire answer for the repair prompt. Only an accepted packet
      // may persist the host's reconstruction in place of the selectors.
      if (table && !errors.length) Object.assign(packet,decoded.canonical);
      return errors;
    },
  };
}

function loadAccepted(folder, receipts, job) {
  const name = packetPath(job.unit, Boolean(job.claims));
  const file = path.join(folder, name);
  const hash = receipts[name]?.at(-1)?.output_sha256;
  if (!hash && !fs.existsSync(file)) return null;
  if (!hash || !fs.existsSync(file) || sha256File(file) !== hash) throw new ContextDrift('Packet changed or lacks an acceptance receipt: ' + name);
  const value = readJson(file);
  if (validateRepositoryPacket(value, job).length) throw new ContextDrift('Stored packet integrity failure: ' + name);
  return value;
}

function loadReceipts(dir, file, id, runs, digest) {
  try {
    const receipts = readJsonIfExists(file, {});
    if (fs.existsSync(path.join(dir,'summary.json'))) {
      const previous = readReport(id,runs);
      // A killed continuation may have appended receipts since the previous
      // complete report. Verify its prefix without throwing away newer work.
      const prefix = Object.fromEntries(Object.entries(previous.receipt_counts).map(([name,n])=>[name, receipts[name].slice(0,n)]));
      if (digest !== previous.context_digest || sha256Value(prefix) !== previous.receipts_sha256) throw Error();
    }
    return receipts;
  } catch { throw new ContextDrift('Repository receipts or report integrity failure'); }
}

function verifyRun(plan, options, config, manifest, hash, workspace) {
  const errors = [];
  try {
    if (revision(plan.root, plan.ref) !== plan.sha) errors.push('selected ref moved');
    if (sha256File(manifest) !== hash) errors.push('repository plan changed');
    if (!isDeepStrictEqual(config, binding(plan, options))) errors.push('runtime, policy or execution changed');
    if (fs.readdirSync(workspace).length) errors.push('worker directory changed');
  } catch { errors.push('frozen repository inputs unavailable'); }
  return errors;
}

async function reviewRepository(options) {
  const { executor, workers = 4, maxCalls, continueFrom, runs = RUNS, project = null, log = () => {} } = options;
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 8) throw Error('workers must be 1 to 8');
  if (maxCalls !== undefined && (!Number.isSafeInteger(maxCalls) || maxCalls < 1)) throw Error('Invalid max calls');
  if (typeof executor !== 'function' || !options.model) throw Error('A repository review requires an executor and model');
  const started = nowIso();
  const plan = planRepository(options);
  if (options.expectedScope && options.expectedScope !== plan.digest) throw Error('Scope changed since preview. Preview this revision again.');
  const config = binding(plan, options);
  const id = continueFrom || options.requestId || newId();
  const dir = repositoryDir(id, runs);
  if (!continueFrom) {
    ensureDir(path.dirname(dir));
    fs.mkdirSync(dir, { mode:0o700 });
  }
  if (!fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink()) throw Error('Unknown repository review');
  const release = acquireLock(dir);
  let workspace;
  try {
    const digest = sha256Value(config);
    const manifest = path.join(dir, 'manifest.json');
    if (continueFrom) {
      const prior = readJson(manifest);
      if (!isDeepStrictEqual(prior.plan,plan) || !isDeepStrictEqual(prior.config,config)) {
        throw Error('Repository, scope, tool or policy changed. Start a new review.');
      }
      if (fs.existsSync(path.join(dir,'invalidated.json'))) throw Error('Cannot resume an invalidated review');
    } else writeJsonAtomic(manifest, { plan, config, started });
    const hash = sha256File(manifest);
    workspace = fs.mkdtempSync(path.join(os.tmpdir(),'arw-repository-'));
    const context = { ...config, context_id:digest.slice(0,16), context_digest:digest, inputs:[],
      source:{ checkout:workspace, head_sha:plan.sha } };
    const folder = revisionDir(dir, context.context_id);
    const receiptFile = path.join(folder, 'receipts.json');
    const receipts = loadReceipts(dir,receiptFile,id,runs,digest);
    const verify = () => verifyRun(plan, options, config, manifest, hash, workspace);
    const ensureValid = () => {
      const errors = verify();
      if (errors.length) throw new ContextDrift('Repository drift: ' + errors.join(', '));
    };
    let calls = 0, stopped = null;
    const activeSources = new Map();
    const dispatch = async request => {
      const prompt = redactSecrets(request.prompt).text;
      const source = activeSources.get(request.reviewLabel);
      if (!source || !prompt.includes(source)) {
        throw new ContextDrift('Repository primary lines changed before dispatch');
      }
      calls++;
      const res = await executor({ ...request, promptOnly:true, ephemeral:true, prompt });
      // Never continue a worker session across read scopes.
      if (res.commands || res.mcp_calls || res.model && res.model !== request.model) {
        return { ...res, ok:false, output:null, thread_id:null, error_class:'integrity', error_message:'Unexpected tool use or model change' };
      }
      return { ...res, thread_id:null };
    };
    dispatch.reviewAdmission = () => stopped || (maxCalls && calls >= maxCalls ? 'Repository call limit reached' : null);
    // Parse errors can include excerpts from the rejected answer. The public
    // job log only needs the event and unit, never the text of the draft.
    const progress = message => {
      const event = /^(start|accepted|blocked|stopped|rejected|progress|process failure) (repository-U\d+(?:-assessment)?)\b/.exec(message);
      if (event) log(event[0]);
    };
    const previous = new WeakSet(Object.values(receipts).flat());
    const flushReceipts = () => {
      // Failures before validation never visit specFor.validate. Keep the
      // immutable prefix of any previous invocation byte-for-byte intact.
      for (const list of Object.values(receipts)) {
        const r = list.at(-1);
        if (!r || previous.has(r) || r.repository_issues) continue;
        if (r.error_class) r.repository_issues = [{at:'$',code:'PROVIDER'}];
        else if (r.repair_reason === 'syntax') r.repository_issues = [{at:'$',code:'JSON_SYNTAX'}];
      }
      writeJsonAtomic(receiptFile, receipts,{retryRename:true});
    };
    const env = { runDir:dir, context, executor:dispatch, verify, receipts, breaker:new ProviderBreaker(),
      flushReceipts, log:progress };
    const results = new Map();
    const state = { id, dir, project, context, plan, results, receipts, started:readJson(manifest).started };
    ensureValid();
    // Revalidate existing outputs before spending any additional budget.
    if (continueFrom) for (const unit of plan.units) {
      const name = packetPath(unit.id, false);
      if (!receipts[name]?.at(-1)?.output_sha256 && !fs.existsSync(path.join(folder,name))) continue;
      const ranges = readUnit(plan, unit);
      const packet = loadAccepted(folder, receipts, jobOf(plan, unit, ranges));
      const assessment = packet.findings.length ? loadAccepted(folder, receipts, jobOf(plan, unit, ranges, packet)) : null;
      results.set(unit.id, {packet, assessment, status:assessment || !packet.findings.length ? STATUS.PASS : STATUS.NOT_RUN});
    }
    const waiting = plan.units.filter(u => results.get(u.id)?.status !== STATUS.PASS);
    log(`Repository ${id} at ${plan.sha} · ${waiting.length}/${plan.units.length} units pending`);
    const next = async job => {
      if (options.signal?.aborted) return {status:STATUS.NOT_RUN};
      const spec = specFor(job,config,receipts,id,digest);
      activeSources.set(spec.label,spec.sourceBlock);
      try {
        const out = await runModelJob(env,spec);
        if (out.status === STATUS.BUDGET || out.status === STATUS.BLOCKED) stopped = out.status;
        return out;
      } finally { activeSources.delete(spec.label); }
    };
    await runDynamicPool(waiting, workers, async unit => {
      if (stopped || options.signal?.aborted) return;
      const ranges = readUnit(plan, unit);
      const entry = results.get(unit.id) || {};
      results.set(unit.id, entry);
      if (!entry.packet) {
        const result = await next(jobOf(plan, unit, ranges));
        entry.status = result.status;
        if (!result.value) return;
        entry.packet = result.value;
      }
      if (entry.packet.findings.length && !entry.assessment) {
        const result = await next(jobOf(plan, unit, ranges, entry.packet));
        entry.status = result.status;
        entry.assessment = result.value;
      }
    });
    ensureValid();
    try {
      if (sha256Value(readJsonIfExists(receiptFile,{})) !== sha256Value(receipts)) throw Error();
      for (const unit of plan.units) {
        const entry = results.get(unit.id);
        if (!entry?.packet) continue;
        for (const judge of entry.assessment ? [false,true] : [false]) {
          const name = packetPath(unit.id, judge);
          if (sha256File(path.join(folder,name)) !== receipts[name].at(-1).output_sha256) throw Error();
        }
      }
    } catch { throw new ContextDrift('Repository receipts or output changed'); }
    const report = summary(state);
    writeFileAtomic(path.join(dir,'report.md'),markdown(report));
    saveReport(report,runs);
    return report;
  } catch (err) {
    if (err instanceof ContextDrift) {
      writeJsonAtomic(path.join(dir,'invalidated.json'), { at:nowIso(), reason:err.message });
    }
    throw err;
  } finally {
    release();
    if (workspace) {
      // Only remove our own empty scratch directory. Never traverse worker files.
      try { fs.rmdirSync(workspace); } catch { /* leave a changed directory for inspection */ }
    }
  }
}

module.exports = { reviewRepository };
