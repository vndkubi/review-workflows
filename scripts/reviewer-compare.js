'use strict';
// Offline only. Compare historical diff-only sessions without copying packets
// into a new context or granting a decision. Never treat a matching ID as a
// matching claim. Keep every prior finding visible for human reconciliation.
const path = require('node:path');
const fs = require('node:fs');
const {readJson,sha256File,sha256Value} = require('../src/lib/util');
const {loadContext,readInput,revisionDir} = require('../src/lib/freeze');
const {validatePacket,makeSources} = require('../src/lib/validate');
const {packetRel} = require('../src/lib/driver');
const {replay} = require('./reviewer-replay');

function session(dir) {
  const read = n=>readJson(path.join(dir,n+'.json'));
  const input=read('session'), outcome=read('result'), run=read('run'), calls=read('ledger').calls;
  const context=loadContext(dir), snap=JSON.parse(readInput(dir,context,'reviewer-snapshot'));
  if (outcome.id!==input.id || run.identity.reviewer!==input.id || input.repo!==snap.remote.repo ||
      input.pr!==snap.remote.pr || snap.remote.head!==context.source.head_sha || snap.base!==context.source.base_sha ||
      sha256Value(snap)!==sha256Value(run.reviewer) || sha256Value(snap)!==sha256Value(read('snapshot')) ||
      snap.scope.mode!=='diff-only') throw Error('Inconsistent reviewer session');
  const rev=revisionDir(dir,context.context_id), receipts=readJson(path.join(rev,'receipts.json'));
  const replayed=replay(dir);
  const sources=makeSources(dir,context), findings=[], covered=new Set(), accepted=[];
  for (const unit of run.review.units) for (const role of unit.roles) {
    const rel=packetRel(unit.id,role), file=path.join(rev,rel);
    if (!fs.existsSync(file)) continue;
    const sha=sha256File(file);
    if (!receipts[rel]?.some(r=>r.output_sha256===sha)) throw Error('Unmatched packet receipt '+rel);
    const packet=readJson(file);
    if (unit.depends_on?.length || validatePacket(packet,{sources,unit,role,requirements:null,items:[],expectedDependencyRefs:[]}).length)
      throw Error('Unverified or unsupported packet '+rel);
    accepted.push(unit.id+'/'+role);
    for (const c of packet.coverage) if (c.id.startsWith('file:') && c.disposition==='reviewed') covered.add(c.id.slice(5));
    for (const f of packet.findings) findings.push({
      id:f.id, title:f.title, severity:f.severity, packet:rel, sha,
      fingerprint:sha256Value({...f,id:undefined}),
      locations:f.evidence.filter(e=>e.kind==='code').map(e=>({
        repo:e.repo||input.repo,path:e.path,revision:e.revision||'reviewed',
        start:e.start_line,end:e.end_line,quoteHash:sha256Value(e.quote)
      }))
    });
  }
  const comparable={repo:input.repo,pr:input.pr,head:snap.remote.head,target:snap.remote.target,
    base:snap.base,scope:snap.scope,manifest:sha256Value(snap.files),plan:context.plan_sha256,
    model:context.execution.model,effort:context.execution.effort};
  const sum=k=>calls.reduce((n,c)=>n+(c.usage?.[k]||0),0);
  const missingUsage=calls.filter(c=>c.status==='reserved'||c.missingInput||c.missing_usage?.length||
    ['input_tokens','output_tokens','cached_input_tokens'].some(k=>!Number.isSafeInteger(c.usage?.[k])||c.usage[k]<0)).length;
  const recovered=replayed.rows.filter(r=>r.after===0);
  return {id:input.id,comparable,context:context.context_id,status:outcome.status,reason:outcome.reason,
    calls:calls.length,missingUsage,callMismatch:calls.length!==outcome.calls,
    input:sum('input_tokens'),output:sum('output_tokens'),cached:sum('cached_input_tokens'),
    inputBudget:input.inputBudget,accepted,covered:[...covered].sort(),findings,
    replayOnly:{additionalModelCalls:0,
      noResponse:replayed.rows.filter(r=>r.status==='NO_RESPONSE').map(r=>r.id),
      units:[...new Set(recovered.map(r=>r.unit+'/'+r.role))],
      files:[...new Set(recovered.flatMap(r=>r.reviewed))].sort(),
      recovered:recovered.filter(r=>r.before>0).map(r=>({draft:r.id,callerCopies:r.callerCopies,aliases:r.graphAliases,closingQuote:r.closingQuote}))}};
}

function compare(before,after) {
  if(before.id===after.id || sha256Value(before.comparable)!==sha256Value(after.comparable))
    throw Error('Expected two distinct sessions with the same PR, scope, head, target, merge base, manifest, plan, model and effort');
  const prior=before.findings.map(f=>{
    const exact=after.findings.filter(g=>f.fingerprint===g.fingerprint);
    const overlap=after.findings.filter(g=>f.locations.some(a=>g.locations.some(b=>
      a.repo===b.repo && a.path===b.path && a.revision===b.revision &&
      a.start<=b.end && b.start<=a.end)));
    return {id:f.id,title:f.title,packet:f.packet,severity:f.severity,
      relation:exact.length===1?'IDENTICAL':overlap.length?'CHECK_OVERLAP':'NOT_REPEATED',
      candidates:(exact.length?exact:overlap).map(g=>({id:g.id,title:g.title,severity:g.severity}))};
  });
  const reasons=[];
  if(before.status!=='completed' || after.status!=='completed') reasons.push('INCOMPLETE_SESSION');
  const usageComplete=![before,after].some(r=>r.missingUsage || r.callMismatch || r.replayOnly?.noResponse?.length);
  if (!usageComplete) reasons.push('UNVERIFIED_USAGE');
  if (prior.some(f=>f.relation!=='IDENTICAL')) reasons.push('PRIOR_CLAIMS_NEED_REVIEW');
  if (before.covered.some(file=>!after.covered.includes(file))) reasons.push('FILE_COVERAGE_LOST');
  if (before.accepted.some(id=>!after.accepted.includes(id))) reasons.push('PACKET_LOST');
  const inputLimit=Math.min(before.input,after.inputBudget??Infinity);
  if(after.input>inputLimit) reasons.push('INPUT_OVER_BUDGET');
  if(after.output>before.output) reasons.push('OUTPUT_INCREASED');
  if(after.input-after.cached>before.input-before.cached) reasons.push('UNCACHED_INPUT_INCREASED');
  return {status:reasons.length?'HOLD':'HUMAN_REVIEW_REQUIRED',reasons,
    usageComplete,inputLimit,inputExcess:usageComplete?Math.max(0,after.input-inputLimit):null,
    outputDelta:usageComplete?after.output-before.output:null,
    prior,before,after};
}

if(require.main===module) {
  const args=process.argv.slice(2);
  if(args.length!==2) throw Error('Pass a baseline and a candidate reviewer directory');
  const report=compare(...args.map(session));
  console.log(JSON.stringify(report,null,2));
  if(report.status==='HOLD') process.exitCode=2;
}
module.exports={session,compare};
