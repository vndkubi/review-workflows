'use strict';
// Historical evidence for read-only comparisons. A current receipt and live
// checkout are still required by reviewer-proof for any human decision.
const fs = require('node:fs');
const path = require('node:path');
const { readJson, readJsonIfExists, sha256, sha256File, sha256Value } = require('../lib/util');
const { loadContext, revisionDir, planDigest } = require('../lib/freeze');
const { verifyArtifacts } = require('../lib/artifacts');
const study = require('../lib/reviewer-study');
const idPattern = /^[a-f0-9]{32}$/;

const {cost:usage} = require('./reviewer-analysis');

function capture(dir) {
  const json = key => readJson(path.join(dir, key + '.json'));
  const s = json('session'), r = json('result'), run = json('run'), snap = json('snapshot');
  const pointer = json('review/context');
  if (!idPattern.test(s.id) || path.basename(dir) !== s.id || r.id !== s.id ||
      !['partial','completed'].includes(r.status) || !r.digest ||
      !/^[a-f0-9]{16}$/.test(pointer.context_id) || run.identity.reviewer !== s.id ||
      run.identity.repo !== s.repo || run.identity.pr !== s.pr ||
      snap.remote.repo !== s.repo || snap.remote.pr !== s.pr || snap.study !== s.study ||
      sha256Value(run.reviewer) !== sha256Value(snap)) throw Error('Inconsistent reviewer attempt');
  const ctx = loadContext(dir);
  const rev = revisionDir(dir, pointer.context_id);
  const v = readJson(path.join(rev,'validation.json'));
  const bytes = fs.readFileSync(path.join(dir,'ledger.json'));
  const ledger = JSON.parse(bytes);
  const report = sha256File(path.join(rev,'report.md'));
  const digest = sha256Value({run,ctx,v,report,ledger:sha256(bytes),
    synthesis:readJsonIfExists(path.join(rev,'synthesis.json')),packets:v.artifacts.packets});
  if (r.digest !== digest || r.report !== report || sha256File(path.join(dir,'report.md')) !== report ||
      r.calls !== ledger.calls.length || ctx.context_id !== pointer.context_id || v.context_id !== ctx.context_id ||
      ctx.context_digest !== v.context_digest || ctx.source.head_sha !== snap.remote.head ||
      ctx.source.base_sha !== snap.base || sha256File(path.join(rev,'review.patch')) !== ctx.source.patch_sha256 ||
      ctx.plan_sha256 !== planDigest(run.review) || v.drift?.length || v.status === 'INVALIDATED' ||
      (s.study && (r.scopeHash !== study.fingerprint(snap,run.review.units) || r.measurements?.study !== s.study)))
    throw Error('Changed review evidence');
  let bound = false;
  for (const input of ctx.inputs) {
    if (!/^inputs\/[^/\\]+\.txt$/.test(input.snapshot)) throw Error('Invalid snapshot path');
    const data = fs.readFileSync(path.join(rev,input.snapshot),'utf8');
    if (sha256(data) !== input.sha256) throw Error('Changed frozen input');
    if (input.id === 'reviewer-snapshot') bound = sha256Value(JSON.parse(data)) === sha256Value(snap);
  }
  if (!bound) throw Error('Missing frozen snapshot');
  const packets = new Map();
  verifyArtifacts(dir,v,run,packets);
  const full = new Map(), unresolved = [];
  for (const bytes of packets.values()) {
    const packet = JSON.parse(bytes);
    for (const f of packet.findings || []) full.set(f.id,f);
    for (const c of packet.viewpoint_verdicts || []) {
      if (c.verdict!=='cannot_determine') continue;
      unresolved.push({unit_id:packet.unit_id,viewpoint:c.viewpoint,note:c.note,evidence:c.evidence});
    }
  }
  const findings = v.findings.map(({id,unit_id,role,canonical,cluster_id,severity,state,title,bucket}) => {
    const f = full.get(id);
    if (!f) throw Error('Finding is missing its packet');
    return {id,unit_id,role,canonical,cluster_id,severity,state,title,bucket,
      asis:f.asis,impact:f.impact,trigger:f.trigger,evidence:f.evidence};
  });
  const { reviewed, eligible, rows } = v.reviewer_coverage;
  if (r.status === 'completed' && (!v.complete || v.status !== 'EXECUTED_PASS' || v.gaps.length ||
      v.reviewer_coverage.gaps.length || reviewed !== eligible || ledger.stop)) throw Error('Incomplete review');
  const answered = list => list.filter(x => x.verdict && x.verdict !== 'not_answered').length;
  const receipts = readJsonIfExists(path.join(rev,'receipts.json'));
  const tasks = v.jobs.map(({unit_id,role,status,errors}) => {
    const task = {unit_id,role,status};
    if (status!=='EXECUTED_PASS') {
      task.error = errors?.[0];
      const history = receipts?.['packets/'+role+'/'+unit_id+'.json'] || [];
      task.diagnostic = history.map(r=>r.errors?.[0] || r.error_class).filter(Boolean);
    }
    return task;
  });
  const obligations = run.review.units.map(u => [u.id,u.roles,u.covers,u.checks,
    (u.impacts||[]).map(c => [c.id,c.from,c.to])]);
  const gate = require('../lib/runs').gateState(dir,'REVIEW');
  return {id:s.id,repo:s.repo,pr:s.pr,study:s.study || 'Standard',started:s.started,status:r.status,
    reason:r.reason,validation:v.status,decision:gate.valid?gate.decision:'NOT_RECORDED',
    decisionAt:gate.valid?gate.record.at:null,workers:s.workers,
    head:snap.remote.head,base:snap.base,target:snap.remote.target,patch:ctx.source.patch_sha256,
    tool:ctx.tool_sha256,scope:sha256Value([snap.scope,obligations]),scopeHash:r.scopeHash,
    conditions:sha256Value([ctx.execution,s.modelsHash,s.maxCalls,s.minutes,s.inputBudget,
      ctx.inputs.filter(i=>['policy','project'].includes(i.kind)).map(i=>i.sha256)]),
    digest,wall:r.measurements?.wall_ms ?? null,usage:usage(ledger,receipts),
    unresolved,sites:v.impacts.map(({unit_id,caller,from,to,verdict})=>({unit_id,caller,from,to,verdict})),
    files:[reviewed,eligible],callers:[answered(v.impacts),v.impacts.length],checks:[answered(v.checks),v.checks.length],
    gaps:v.gaps, tasks, fileGaps:rows.filter(x=>x.gap).map(x=>x.path),findings};
}

// The archive contains projections, never paths to open on the server.
// A checksum detects subsequent changes to the offline export.
function bundle(attempts) {
  if (!attempts.length || new Set(attempts.map(a=>a.id)).size !== attempts.length) throw Error('Expected distinct attempts');
  return {version:1,attempts,checksum:sha256Value(attempts)};
}
function readBundle(file) {
  const data = readJson(file);
  if (data.version !== 1 || !Array.isArray(data.attempts) || data.checksum !== bundle(data.attempts).checksum)
    throw Error('Review archive changed');
  return data.attempts;
}
module.exports = { capture, usage, bundle, readBundle, idPattern };
