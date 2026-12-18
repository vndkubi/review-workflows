'use strict';
// Offline diagnostics for two study attempts. No current-pointer promotion,
// network access, model calls or decisions. Keep full plan verification
// per run, then compare the profile-independent obligation digest.
const path=require('node:path');
const {readJson,readJsonIfExists,sha256Value,sha256File}=require('../src/lib/util');
const {loadContext,revisionDir,readInput,verifyContext}=require('../src/lib/freeze');
const {verifyArtifacts}=require('../src/lib/artifacts');
const {fingerprint,metrics}=require('../src/lib/reviewer-study');

function sample(dir) {
  const file=(d,name)=>path.join(d,name+'.json');
  const json=name=>readJson(file(dir,name));
  const session=json('session'),result=json('result'),ledger=json('ledger'),run=json('run');
  const {id,study,workers}=session;
  if(!study || result.id!==id || run.identity.reviewer!==id || result.measurements?.study!==study ||
      result.calls!==ledger.calls.length) throw Error('Inconsistent study attempt');
  const usage={...metrics(ledger.calls,ledger.phases||{}),wall_ms:result.measurements.wall_ms};
  const row={id,study,workers,status:result.status,reason:result.reason,usage,findings:[]};
  if(!result.digest) {
    if(result.status==='completed') throw Error('Missing study digest');
    return row;
  }
  const ctx=loadContext(dir),rev=revisionDir(dir,ctx.context_id),v=readJson(file(rev,'validation'));
  const snap=JSON.parse(readInput(dir,ctx,'reviewer-snapshot'));
  const report=sha256File(path.join(rev,'report.md'));
  const digest=sha256Value({run,ctx,v,report,ledger:sha256File(file(dir,'ledger')),
    synthesis:readJsonIfExists(file(rev,'synthesis')),packets:v.artifacts.packets});
  verifyArtifacts(dir,v,run);
  if(digest!==result.digest || result.report!==report || ctx.context_digest!==v.context_digest ||
      snap.study!==study || sha256Value(run.reviewer)!==sha256Value(snap) ||
      fingerprint(snap,run.review.units)!==result.scopeHash || verifyContext(dir,ctx,{checkTool:false}).length)
    throw Error('Changed study inputs or outputs');
  if(result.status==='completed' && (v.status!=='EXECUTED_PASS' || !v.complete || v.gaps.length ||
      v.reviewer_coverage.gaps.length || v.reviewer_coverage.reviewed!==snap.files.length || ledger.stop))
    throw Error('Incomplete study reported as complete');
  const conditions=sha256Value([ctx.tool_sha256,ctx.execution,ctx.source.patch_sha256,
    ctx.inputs.filter(i=>['policy','project'].includes(i.kind)).map(i=>i.sha256),
    session.modelsHash,session.maxCalls,session.minutes,session.inputBudget]);
  const findings=v.findings.map(f=>({id:f.id,severity:f.severity,title:f.title,state:f.state,hash:sha256Value(f)}));
  return {...row,scopeHash:result.scopeHash,conditions,findings,coverage:v.reviewer_coverage.reviewed,
    gaps:v.gaps.length+v.reviewer_coverage.gaps.length};
}

function compare(before,after) {
  if(before.id===after.id || before.workers!==after.workers ||
      (before.scopeHash && after.scopeHash && (before.scopeHash!==after.scopeHash || before.conditions!==after.conditions)))
    throw Error('Expected distinct attempts with the same scope, workers and execution conditions');
  const ready=[before,after].every(s=>s.status==='completed' && s.scopeHash && s.conditions &&
    Number.isSafeInteger(s.usage.total_tokens) && Number.isSafeInteger(s.usage.wall_ms));
  const unmatched=(a,b)=>a.findings.filter(f=>!b.findings.some(g=>f.hash===g.hash)).map(f=>f.id);
  const prior=unmatched(before,after),added=unmatched(after,before);
  return {status:ready && !prior.length && !added.length?'HUMAN_REVIEW_REQUIRED':'HOLD',
    change:ready?{tokens:after.usage.total_tokens-before.usage.total_tokens,
      wall_ms:after.usage.wall_ms-before.usage.wall_ms}:null,prior,added,before,after};
}
if(require.main===module) {
  const args=process.argv.slice(2);
  if(args.length!==2) throw Error('Pass two study attempt directories');
  const result=compare(...args.map(sample));
  console.log(JSON.stringify(result,null,2));
  if(result.status==='HOLD') process.exitCode=2;
}
module.exports={sample,compare};
