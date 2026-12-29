'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {readJson,writeJsonAtomic,writeFileAtomic,sha256Value,sha256File}=require('./util');
const {loadContext,verifyContext,revisionDir,readInput,freezeContext}=require('./freeze');
const {makeSources,validatePacket}=require('./validate');
const checkpoints=require('./reviewer-checkpoints');
const json=(dir,name)=>readJson(path.join(dir,name+'.json'));

function progress(dir,verify=false) {
  const run=json(dir,'run');
  const groups=run.review?.units.flatMap(u=>u.chunks||[])||[];
  if(!groups.length || !fs.existsSync(path.join(dir,'review','context.json'))) return;
  const ctx=loadContext(dir);
  if(require('./reviewer-study').usesRecords(run.reviewer?.study)) {
    const rev=revisionDir(dir,ctx.context_id);
    const hashes=[],pending=[],reviewed=new Set(),counts={};
    if(verify) require('./reviewer-chunks').warm(run.review.units,ctx.source);
    const sources=verify?makeSources(dir,ctx):null;
    const work=require('./reviewer-work');
    const units=run.review.units.filter(work.recordUnit);
    for(const unit of units) {
      for(const owner of work.plan(unit)) {
        const file=path.join(rev,'b7',owner.id+'.json');
        if(!fs.existsSync(file)) {pending.push(owner.id);continue;}
        const doc=readJson(file);
        if(verify) require('./reviewer-records').open(rev,owner,unit,sources);
        hashes.push([owner.id,sha256File(file)]);
        if(doc.pending.length||doc.rejected.length) pending.push(owner.id);
        for(const {kind,value} of doc.records) {
          counts[kind]=(counts[kind]||0)+1;
          if(kind==='file'&&value.disposition==='reviewed') reviewed.add(value.id);
        }
      }
    }
    const readPaths=new Set(json(dir,'ledger').calls.flatMap(c=>c.readPaths||[]));
    const tasks=units.reduce((n,u)=>n+work.plan(u).length,0);
    const quality=run.review.units.filter(u=>u.quality&&u.chunks);
    if(quality.length) {
      const rows=checkpoints.read(dir,ctx.context_digest);
      for(const data of rows) {
        const u=quality.find(q=>q.chunks.some(c=>c.id===data.chunk));
        if(!u) throw Error('Unknown quality checkpoint');
        if(verify) checkpoints.validate(u,sources,data);
      }
      counts.qualityCheckpoints=rows.length;
      hashes.push(['quality',sha256Value(rows)]);
    }
    return {groups:tasks,tasks,assigned:units.flatMap(u=>u.chunks).reduce((n,g)=>n+g.paths.length,0),
      saved:tasks-pending.length,verified:reviewed.size,readRequests:readPaths.size,pending,counts,
      context:ctx.context_digest,run:sha256Value(run),ledger:sha256File(path.join(dir,'ledger.json')),
      hash:sha256Value(hashes)};
  }
  const rows=checkpoints.read(dir,ctx.context_digest);
  if(verify) {
    if(rows.length && require('./reviewer-study').enabled(run.reviewer?.study,'B1'))
      require('./reviewer-chunks').warm(run.review.units,ctx.source);
    const sources=makeSources(dir,ctx);
    for(const data of rows) {
      const unit=run.review.units.find(u=>u.chunks?.some(g=>g.id===data.chunk));
      if(!unit) throw Error('Unknown saved group');
      checkpoints.validate(unit,sources,data);
    }
  }
  const readPaths=new Set(json(dir,'ledger').calls.flatMap(c=>c.readPaths||[]));
  return {groups:groups.length,assigned:groups.reduce((n,g)=>n+g.paths.length,0),
    readRequests:readPaths.size,
    saved:rows.length,verified:rows.reduce((n,d)=>n+d.coverage.length,0),
    pending:groups.filter(g=>!rows.some(d=>d.chunk===g.id)).map(g=>g.id),
    context:ctx.context_digest,run:sha256Value(run),ledger:sha256File(path.join(dir,'ledger.json')),
    hash:rows.length?sha256File(checkpoints.file(dir)):null};
}

// Called under the PR lease, before changing the current pointer.
function authorize(dir,spec,models) {
  const {result}=require('./reviewer-proof').inspect(dir,true);
  const old=json(dir,'session');
  if(old.study || spec.study) throw Error('Study requires a fresh attempt');
  if(!result.progress || !['partial','failed','cancelled','interrupted'].includes(result.status) ||
     old.ticket!==spec.ticket || old.repo!==spec.repo || old.pr!==spec.pr ||
     old.modelsHash!==sha256Value(models||{})) throw Error('Incompatible continuation');
  const ctx=loadContext(dir);
  const snapshot=json(dir,'snapshot');
  if(ctx.source.related?.length || ctx.inputs.some(i=>i.id==='context-plan') ||
     verifyContext(dir,ctx).length || sha256Value(snapshot)!==sha256Value(JSON.parse(readInput(dir,ctx,'reviewer-snapshot'))) ||
     require('./reviewer-snapshot').freshness(snapshot).status!=='current_at_check')
    throw Error('Continuation requires unchanged inputs and a current, supported context');
  return {id:old.id,result:sha256Value(result),calls:(result.previousCalls||0)+result.calls};
}

// Re-freeze exactly the admitted inputs in a new checkout. Never copy job
// state, receipts, dependent packets, votes, rebuttals, synthesis or gates.
function restore(parent,runDir,run) {
  const dir=path.join(path.dirname(runDir),parent.id);
  const result=json(dir,'result');
  const old=loadContext(dir);
  const rev=revisionDir(dir,old.context_id);
  const before=json(dir,'run');
  const signature=({checked_at,...s})=>sha256Value(s);
  if(sha256Value(result)!==parent.result || sha256Value(progress(dir,true))!==sha256Value(result.progress) ||
    signature(before.reviewer)!==signature(run.reviewer) || verifyContext(dir,old).length)
    throw Error('Continuation source changed');
  const inputs=old.inputs.filter(i=>!['policy','project'].includes(i.kind)).map(({id,kind})=>({
    id,kind,content:id==='reviewer-snapshot'?JSON.stringify(run.reviewer):readInput(dir,old,id)
  }));
  run.review=before.review;
  for(const unit of run.review.units) delete unit.status;
  const ctx=freezeContext({runDir,checkout:run.identity.checkout,base:run.identity.base_sha,head:run.identity.head_sha,
    changed:old.source.changed_files,reviewable:old.source.reviewable,review:run.review,project:old.project,inputs,
    gradingDigest:old.grading_sha256,
    patch:fs.readFileSync(path.join(rev,'review.patch'),'utf8')});
  const stable=({context_digest,context_id,frozen_at,source:{checkout,...source},inputs,...rest})=>
    sha256Value({...rest,source,inputs:inputs.filter(i=>i.id!=='reviewer-snapshot')});
  if(stable(ctx)!==stable(old)) throw Error('Frozen inputs differ');
  writeFileAtomic(path.join(runDir,'pr-review-plan.md'),readInput(runDir,ctx,'plan'));
  const sources=makeSources(runDir,ctx);
  for(const data of checkpoints.read(dir,old.context_digest)) {
    const unit=run.review.units.find(u=>u.chunks?.some(g=>g.id===data.chunk));
    checkpoints.save(runDir,ctx.context_digest,unit,sources,data);
  }
  const accepted=[];
  if(result.digest) {
    const v=json(rev,'validation');
    const bytes=new Map();
    require('./artifacts').verifyArtifacts(dir,v,json(dir,'run'),bytes);
    const requirements=JSON.parse(readInput(runDir,ctx,'requirements')||'null');
    const items=JSON.parse(readInput(runDir,ctx,'review-items')||'[]');
    for(const unit of run.review.units) {
      if(!['business','technical','orphan','viewpoint'].includes(unit.kind)||unit.depends_on?.length) continue;
      for(const role of unit.roles) {
        const rel=require('./driver').packetRel(unit.id,role);
        if(!bytes.has(rel)) continue;
        const packet=JSON.parse(bytes.get(rel));
        if(packet.context_digest!==old.context_digest) throw Error('Wrong source packet');
        packet.context_digest=ctx.context_digest;
        const errors=validatePacket(packet,{unit,role,sources,requirements,items,expectedDependencyRefs:[]});
        if(errors.length) throw Error('Cannot reuse '+rel+': '+errors[0]);
        writeJsonAtomic(path.join(revisionDir(runDir,ctx.context_id),rel),packet);
        accepted.push(rel);
      }
    }
  }
  run.continuation={...parent,accepted};
  return ctx;
}
module.exports={progress,authorize,restore};
