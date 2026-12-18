'use strict';
// An isolated experiment against a sealed historical snapshot. Never a review attempt.
const fs=require('node:fs'),path=require('node:path');
const {readJson,readJsonIfExists,writeJsonAtomic,ensureDir,sha256Value,nowIso}=require('./util');
const {RUNS,prDir}=require('./runs');
const session=require('./reviewer-session'),freeze=require('./freeze'),work=require('./reviewer-work');
const json=(dir,name)=>readJson(path.join(dir,name+'.json'));
function request(opts) {
  const packets=require('./reviewer-study').enabled(opts.study,'B7.5') && Array.isArray(opts.tasks) &&
    opts.tasks.every(t=>typeof t==='string' && /^T[1-9]\d*$/.test(t));
  if(typeof opts.repo!=='string'||typeof opts.source!=='string'||!session.idPattern.test(opts.source)||
    typeof opts.requestId!=='string'||!Array.isArray(opts.tasks)||!opts.tasks.length||
    (!packets && opts.tasks.some(t=>typeof t!=='string'||!/^T[1-9]\d*\.[1-9]\d*$/.test(t)))||
    new Set(opts.tasks).size!==opts.tasks.length||opts.unbounded!==true)
    throw Error('Select distinct benchmark tasks and confirm unbounded execution');
  const {study='B7.1'}=opts;
  if(!require('./reviewer-study').compact(study)) throw Error('Unsupported benchmark profile');
  const spec=session.request({repo:opts.repo,pr:opts.pr,requestId:opts.requestId,workers:opts.workers,study,unbounded:true});
  return {...spec,source:opts.source,tasks:opts.tasks};
}
function folder(id) {
  if(typeof id!=='string'||!session.idPattern.test(id)) throw Error('Invalid benchmark ID');
  return path.join(RUNS,'benchmarks',id);
}
function packetTasks(units) {
  return units.filter(u=>/^T[1-9]\d*$/.test(u.id) && u.kind==='technical' &&
    u.roles?.length===1 && u.roles[0]==='technical' && !u.depends_on?.length &&
    !u.hunt && !u.vote && !u.chunks && !u.plain)
    .map(u=>({id:u.id,type:'packet',count:u.covers.length+u.checks.length+u.impacts.length}));
}
function catalog(repo,pr) {
  const root=prDir(repo,pr);
  const pointer=json(root,'reviewer/current');
  const src=session.attemptDir(root,pointer.id),run=json(src,'run'),result=json(src,'result');
  if(!result.digest||pointer.result!==sha256Value(result)||run.identity.repo!==repo||
      run.identity.pr!==pr||result.id!==pointer.id) throw Error('A sealed review is required');
  if(['B7.4','B7.5','B7.5.1'].includes(run.reviewer?.study)) {
    const tasks=packetTasks(run.review.units);
    if(!tasks.length) throw Error('No independent technical packets');
    return {source:pointer.id,head:run.reviewer.remote.head,packets:true,tasks};
  }
  if(run.reviewer?.study!=='B7.1'||!result.progress)
    throw Error('A sealed B7.1 review with saved tasks is required');
  const tasks=run.review.units.filter(u=>u.chunks&&!u.hunt&&!u.vote).flatMap(work.plan)
    .map(({id,type,keys})=>({id,type,count:keys.length,pending:result.progress.pending.includes(id)}));
  return {source:pointer.id,head:run.reviewer.remote.head,tasks};
}
function selection(spec,info) {
  if(info.source!==spec.source || spec.tasks.some(id=>!info.tasks.some(t=>t.id===id)))
    throw Error('Stale benchmark source or unknown task');
  return spec.tasks.map(id=>info.tasks.find(t=>t.id===id));
}
// Integration sees the unresolved map from its dependencies, never the prior
// findings, source notes or the selected tasks' own answers.
function unresolved(records) {
  return records.filter(r=>r.kind==='caller'&&r.value.verdict==='cannot_determine'||
      r.kind==='file'&&r.value.disposition==='unverified')
    .map(({kind,value:v})=>kind==='file'?{kind,value:{id:v.id,disposition:v.disposition}}:
      {kind,value:{caller:v.caller,verdict:v.verdict}});
}
function prepare(spec,dir) {
  const tasks=selection(spec,catalog(spec.repo,spec.pr));
  const src=session.attemptDir(prDir(spec.repo,spec.pr),spec.source);
  const {result,snapshot}=require('./reviewer-proof').inspect(src);
  const old=freeze.loadContext(src),s=old.source,rev=freeze.revisionDir(src,old.context_id);
  const drift=freeze.verifyContext(src,old).filter(e=>!e.startsWith('tool source (src/lib, src/cli) changed since freeze;'));
  const compatible=tasks.every(t=>t.type==='packet') ?
    require('./reviewer-study').enabled(spec.study,'B7.5') && ['B7.4','B7.5','B7.5.1'].includes(snapshot.study) && snapshot.scope.mode==='diff-only' :
    snapshot.study==='B7.1';
  if(drift.length||s.related?.length||!compatible||snapshot.remote.repo!==spec.repo||
    snapshot.remote.pr!==spec.pr||old.execution.executor!=='codex'||old.execution.model!=='gpt-6-luna'||
    process.env.ARW_GRAPH_MCP==='off') throw Error('Incompatible benchmark snapshot: '+drift.join(', '));
  const {review}=json(src,'run'),dependencies={};
  for(const task of tasks.filter(t=>t.type==='integration')) {
    const unit=review.units.find(u=>u.id===task.id.split('.')[0]);
    const rows=[];
    for(const owner of work.plan(unit).slice(0,-1)) {
      const {hash,...doc}=json(rev,'b7/'+owner.id);
      if(hash!==sha256Value(doc)||doc.pending.length) throw Error('Missing integration dependency '+owner.id);
      rows.push(...unresolved(doc.records));
    }
    dependencies[task.id]=rows;
  }
  const inputs=old.inputs.filter(e=>!['policy','project'].includes(e.kind))
    .map(({id,kind})=>({id,kind,content:freeze.readInput(src,old,id)}));
  const manifest={spec,dependencies,sourceDigest:result.digest,sourceContext:old.context_digest};
  inputs.push({id:'task-benchmark',kind:'evidence',content:JSON.stringify(manifest)});
  const ctx=freeze.freezeContext({runDir:dir,checkout:s.checkout,base:s.base_sha,head:s.head_sha,
    changed:s.changed_files,reviewable:s.reviewable,patch:fs.readFileSync(path.join(rev,'review.patch'),'utf8'),
    review,inputs,project:old.project});
  if(ctx.plan_sha256!==old.plan_sha256||sha256Value(s)!==sha256Value(ctx.source)||
    sha256Value(ctx.inputs.filter(i=>i.id!=='task-benchmark'))!==sha256Value(old.inputs)||
    sha256Value(ctx.execution)!==sha256Value(old.execution)) throw Error('Snapshot or execution settings changed');
  review.context_id=ctx.context_id;
  writeJsonAtomic(path.join(dir,'run.json'),{kind:'task-benchmark',review,reviewer:snapshot,identity:{repo:spec.repo,pr:spec.pr}});
  const errors=freeze.verifyContext(dir,ctx);
  if(errors.length) throw Error(errors.join(', '));
  return {ctx,tasks,manifest};
}
async function dispatch({env,dir,review,workers,models,runDynamicPool,runModelJob,setJob,packetJob}) {
  const {spec,dependencies}=JSON.parse(freeze.readInput(env.runDir,env.context,'task-benchmark'));
  if(workers!==spec.workers||!env.mcpServer||models.review!=='gpt-6-luna') throw Error('Benchmark execution mismatch');
  require('./reviewer-chunks').warm(review.units,env.context.source);
  const chosen=spec.tasks.map(id=>{
    // Profile comes from the frozen experiment input. Keep the original plan intact.
    const unit={...review.units.find(u=>u.id===id.split('.')[0]),study:spec.study};
    if(!id.includes('.')) {
      if(!require('./reviewer-study').enabled(spec.study,'B7.5')||packetTasks([unit])[0]?.id!==id) throw Error('Invalid packet task');
      return {unit};
    }
    const owners=work.plan(unit),owner=owners.find(o=>o.id===id);
    return {unit,owner,group:{owners,final:owners.at(-1),benchmarkRows:dependencies[id]}};
  });
  await runDynamicPool(chosen,workers,async({unit,owner,group})=>{
    if(!owner) {
      const result=await runModelJob(env,packetJob(unit,'technical'));
      setJob(unit.id,result);
      return;
    }
    const job={model:models.review,effort:require('./effort').effortFor('packet',unit,models.effort)};
    const {result}=await work.runPart(env,dir,unit,owner,group,job,runModelJob);
    setJob(owner.id,result);
  });
  const drift=freeze.verifyContext(env.runDir,env.context);
  if(drift.length) throw Error('Benchmark drift: '+drift.join(', '));
}

function progress(id) {
  const dir=folder(id),meta=readJsonIfExists(path.join(dir,'benchmark.json'));
  if(!meta) return {status:'waiting',tasks:[]};
  const {context,started,ended,spec,status,error}=meta;
  const rev=context&&freeze.revisionDir(dir,context);
  const jobs=rev&&readJsonIfExists(path.join(rev,'jobs.json'),{});
  const calls=readJsonIfExists(path.join(dir,'ledger.json'),{calls:[]}).calls;
  const receipts=rev&&readJsonIfExists(path.join(rev,'receipts.json'));
  const repairs=label=>require('./reviewer-study').repairMetrics(receipts,label);
  const metrics=rows=>require('./reviewer-study').metrics(rows,{});
  const tasks=meta.tasks.map(task=>{
    const job=jobs?.[task.id],doc=rev&&readJsonIfExists(path.join(rev,'b7',task.id+'.json'));
    const label=task.type==='packet'?task.id+'-technical':task.id.replace('.','-b7-');
    const rows=calls.filter(c=>c.label===label);
    if(task.type==='packet') {
      const packet=job?.status==='EXECUTED_PASS' && readJsonIfExists(path.join(rev,'packets','technical',task.id+'.json'));
      return {...task,repairs:repairs(label),status:job?.status||(ended?'interrupted':rows.length?'running':'waiting'),
        saved:packet?task.count:0,rejected:null,diagnostics:[],recoveries:0,
        findings:(packet?.findings||[]).map(({id,title,severity})=>({id,title,severity})),
        errors:job?.errors||[],metrics:metrics(rows),active:rows.some(c=>c.status==='reserved')};
    }
    const findings=(doc?.records||[]).filter(r=>r.kind==='finding')
      .map(({value:f})=>({id:f.id,title:f.title,severity:f.severity}));
    return {...task,repairs:repairs(task.id.replace('.','-b7-')),status:job?.status||(ended?'interrupted':rows.length?'running':'waiting'),
      saved:task.count-(doc?.pending.length??task.count),rejected:doc?.rejected.length??0,
      findings,possibleDuplicates:doc?.possibleDuplicates||[],recoveries:doc?.recoveries?.length??0,diagnostics:(doc?.diagnostics||[]).slice(0,5).map(d=>d.message),
      errors:job?.errors||[],metrics:metrics(rows),active:rows.some(c=>c.status==='reserved')};
  });
  return {id,context,status,error,started,ended,repairs:repairs(),study:spec.study,simulated:meta.simulated,executorOverride:meta.executorOverride,workers:spec.workers,head:meta.head,tasks,
    elapsed:Math.max(0,Date.parse(ended||nowIso())-Date.parse(started)),metrics:metrics(calls)};
}

async function run(opts,models,simulate) {
  const spec=request(opts),dir=folder(spec.id);
  if(models.review!=='gpt-6-luna'||process.env.ARW_EXECUTOR_MODULE||process.env.ARW_EXECUTOR&&process.env.ARW_EXECUTOR!=='codex')
    throw Error('Task benchmarks require gpt-6-luna with the Codex executor');
  const tasks=selection(spec,catalog(spec.repo,spec.pr));
  ensureDir(path.dirname(dir));
  fs.mkdirSync(dir);
  const meta={spec,tasks,started:nowIso(),status:'preparing',simulated:Boolean(simulate),executorOverride:Boolean(process.env.CODEX_BIN)};
  const save=()=>writeJsonAtomic(path.join(dir,'benchmark.json'),meta);
  save();
  try {
    await require('./review-owner').withOwner(dir,'task-benchmark',async lease=>{
      const {ctx}=prepare(spec,dir);
      meta.context=ctx.context_id;
      meta.head=ctx.source.head_sha;
      meta.status='running';
      save();
      const budget=session.limits({...spec,nonce:lease.owner.nonce},dir);
      const engine=require('./executor').backend();
      const executor=budget.wrap(options=>(simulate||engine.run)({...options,timeoutMs:Infinity}));
      console.log(spec.study+' task benchmark',spec.id,meta.head,spec.tasks.join(', '),'workers='+spec.workers);
      await require('./driver').runBatch({runDir:dir,executor,workers:spec.workers,models});
      lease.check();
      meta.status=progress(spec.id).tasks.every(t=>t.status==='EXECUTED_PASS')?'finished':'incomplete';
    });
  } catch(err) {
    meta.status='failed';
    meta.error=err.message;
    throw err;
  } finally {
    meta.ended=nowIso();
    save();
  }
  const report=progress(spec.id);
  console.log(JSON.stringify(report));
  return report;
}
module.exports={catalog,request,selection,folder,prepare,unresolved,dispatch,run,progress,packetTasks};
