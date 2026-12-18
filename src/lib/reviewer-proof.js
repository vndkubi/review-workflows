'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { sha256Value, sha256File, readJson, readJsonIfExists, writeJsonAtomic, nowIso } = require('./util');
const { rootOf } = require('./review-owner');
const { verifyArtifacts } = require('./artifacts');
const { loadContext, verifyContext, readInput, revisionDir } = require('./freeze');
const { authority, freshness } = require('./reviewer-snapshot');

const currentFile = dir => path.join(rootOf(dir), 'reviewer', 'current.json');
const file = (dir, name) => path.join(dir, name + '.json');
function assertCurrent(dir, session) {
  const pointer = readJson(currentFile(dir));
  if (path.basename(dir) !== session.id || pointer.id !== session.id || pointer.session !== sha256Value(session))
    throw Error('Different reviewer attempt is current');
  return pointer;
}

function evidence(dir, session, full) {
  const run = readJson(file(dir, 'run'));
  const ctx = loadContext(dir);
  const rev = revisionDir(dir, ctx.context_id);
  const v = readJson(file(rev, 'validation'));
  const snapshot = run.reviewer;
  if (sha256Value(snapshot) !== sha256Value(readJson(file(dir, 'snapshot'))) ||
      run.identity.reviewer !== session.id || run.identity.repo !== session.repo || run.identity.pr !== session.pr ||
      ctx.context_id !== v.context_id || ctx.context_digest !== v.context_digest ||
      ctx.source.head_sha !== snapshot.remote.head || ctx.source.base_sha !== snapshot.base ||
      sha256Value(JSON.parse(readInput(dir, ctx, 'reviewer-snapshot'))) !== sha256Value(snapshot) ||
      !v.reviewer_coverage || v.drift?.length || v.status === 'INVALIDATED') throw Error('Snapshot changed');
  verifyArtifacts(dir, v, run);
  if (full) {
    const drift = require('./git').boundedRead(Date.now() + 10000, () => verifyContext(dir, ctx));
    if (drift.length) throw Error('Snapshot changed: ' + drift[0]);
    if (sha256Value(authority(session).scope) !== sha256Value(snapshot.scope)) throw Error('Approved SPEC changed');
  }
  const report = sha256File(path.join(rev, 'report.md'));
  if (report !== sha256File(path.join(dir, 'report.md'))) throw Error('Reports differ');
  const digest = sha256Value({ run, ctx, v, report, ledger: sha256File(file(dir, 'ledger')),
    synthesis: readJsonIfExists(file(rev, 'synthesis')), packets: v.artifacts.packets });
  const c = v.reviewer_coverage;
  const complete = v.status === 'EXECUTED_PASS' && v.complete === true && !v.gaps.length &&
    c.eligible > 0 && c.reviewed === c.eligible && !c.skipped && !c.gaps.length;
  const active = v.findings.filter(f => f.state !== 'withdrawn');
  return { snapshot, digest, report, complete, outcome: !complete ? 'undetermined' : active.length ? 'findings_present' : 'zero_findings' };
}

// Publish receipt last. A batch status or a report alone never commits a run.
function seal(dir, session, status, reason) {
  const pointer = assertCurrent(dir, session);
  if (pointer.result || fs.existsSync(file(dir, 'result'))) throw Error('Attempt already sealed');
  const ledger = readJson(file(dir, 'ledger'));
  const result = { version: 1, id: session.id, at: nowIso(), calls: ledger.calls.length, status, reason, outcome: 'undetermined' };
  const progress = require('./reviewer-continuation').progress(dir,true);
  if (progress) result.progress = progress;
  if (session.parent) Object.assign(result,{previousCalls:session.parent.calls,continuedFrom:session.parent.id});
  if (status === 'validated') {
    const proof = evidence(dir, session, true);
    result.digest = proof.digest;
    result.report = proof.report;
    if(session.study) {
      const {units}=readJson(file(dir,'run')).review;
      result.scopeHash=require('./reviewer-study').fingerprint(proof.snapshot,units);
      if(proof.snapshot.study!==session.study || units.some(u=>u.study!==session.study))
        throw Error('Study profile changed');
    }
    result.status = proof.complete && !ledger.stop ? 'completed' : 'partial';
    result.reason = ledger.stop || (proof.complete ? 'REVIEW_COMPLETE' : 'INCOMPLETE');
    if (result.status === 'completed') result.outcome = proof.outcome;
  }
  if (result.status === 'no_changes') result.outcome = 'not_applicable';
  if (session.study) result.measurements={study:session.study,wall_ms:Date.now()-Date.parse(session.started),
    ...require('./reviewer-study').metrics(ledger.calls,ledger.phases||{})};
  if (result.status === 'completed' && (Date.now() >= (session.deadline??Infinity) || fs.existsSync(path.join(dir, 'cancel')))) {
    throw Error('Review expired or was cancelled during verification. Completion not recorded.');
  }
  writeJsonAtomic(file(dir, 'result'), result);
  const digest = sha256Value(result);
  if (sha256Value(readJson(file(dir, 'result'))) !== digest) throw Error('Receipt readback failed');
  writeJsonAtomic(currentFile(dir), { ...pointer, result: digest });
  if (assertCurrent(dir, session).result !== digest) throw Error('Receipt pointer not committed');
  return result;
}

function inspect(dir, full = false) {
  const session = readJson(file(dir, 'session'));
  const pointer = assertCurrent(dir, session);
  const result = readJson(file(dir, 'result'));
  if (result.id !== session.id || !pointer.result || pointer.result !== sha256Value(result)) throw Error('Unsealed reviewer attempt');
  if (result.progress && sha256Value(result.progress)!==sha256Value(require('./reviewer-continuation').progress(dir)))
    throw Error('Saved progress changed');
  if (result.digest) {
    const proof = evidence(dir, session, full);
    if (proof.digest !== result.digest || (result.status === 'completed' && !proof.complete)) throw Error('Reviewed artifacts changed');
    return { result, snapshot: proof.snapshot };
  }
  return { result };
}

function view(dir, live = false) {
  const lock = path.join(rootOf(dir), 'owner.lock');
  try {
    const { result, snapshot } = inspect(dir, live);
    const observed = snapshot && live ? freshness(snapshot) : null;
    return { ...result, observed, writable: Boolean(snapshot && observed?.status === 'current_at_check') };
  } catch (err) {
    let reason = err.code === 'ENOENT' ? 'Missing receipt or artifact. Check the job log.' : err.message;
    let status = 'interrupted';
    if (fs.existsSync(lock)) {
      status = 'unconfirmed';
      reason = 'Owner lock present. Check the running job and any child processes before recovery.';
    } else if (reason.includes('Different reviewer attempt')) status = 'superseded';
    let progress;
    if (status==='unconfirmed') {
      try { progress=require('./reviewer-continuation').progress(dir); } catch { /* writer still preparing */ }
    }
    return { status, reason, outcome: 'undetermined', writable: false, ...(progress?{progress}:{}) };
  }
}

function checkDecision(dir, decision) {
  const { result, snapshot } = inspect(dir, true);
  if (!snapshot || decision === 'approved' && result.status !== 'completed') throw Error('Cannot decide on this result');
  const observed = freshness(snapshot);
  if (observed.status !== 'current_at_check') {
    const err = Error(observed.reason);
    if (observed.status === 'unknown') err.code = 'REMOTE_UNKNOWN';
    throw err;
  }
  inspect(dir, true);
  return observed;
}

module.exports = { seal, view, inspect, checkDecision, currentFile };
