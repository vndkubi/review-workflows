'use strict';
// Read-only. Claim groups are analyst labels, never inferred from model IDs.
// node scripts/reviewer-stability.js --template <benchmark-dir> <benchmark-dir> ...
// node scripts/reviewer-stability.js <labels.json> <benchmark-dir> <benchmark-dir> ...
const path=require('node:path');
const {readJson,sha256Value,sha256File}=require('../src/lib/util');
const freeze=require('../src/lib/freeze'),work=require('../src/lib/reviewer-work');
const fs=require('node:fs');
function digest(dir) {
  const files=fs.readdirSync(dir,{recursive:true,withFileTypes:true}).filter(e=>e.isFile())
    .map(e=>path.relative(dir,path.join(e.parentPath||e.path,e.name))).sort();
  return sha256Value(files.map(f=>[f,sha256File(path.join(dir,f))]));
}
const {metrics}=require('../src/lib/reviewer-study');
const {key,tableFor}=require('../src/lib/reviewer-records');
// Historical ledgers predate executorOverride. Aggregate usage alone can
// come from a stand-in. Trace presence is a consistency check, not attestation.
function recordedSession(log) {
  let started=false,turn=false;
  for(const line of log.split('\n')) {
    if(!line.trim()) continue;
    const {type}=JSON.parse(line);
    if(type==='thread.started') started=true;
    if(type==='turn.started'&&started) turn=true;
    if(type==='turn.completed'&&turn) return true;
  }
  return false;
}
function readRun(dir) {
  const meta=readJson(path.join(dir,'benchmark.json')),ctx=freeze.loadContext(dir);
  // Compare historical snapshots with each other. Never adopt stale results.
  const errors=freeze.verifyContext(dir,ctx,{checkTool:false});
  if(errors.length) throw Error(errors.join(', '));
  const {spec,...manifest}=JSON.parse(freeze.readInput(dir,ctx,'task-benchmark'));
  if(meta.simulated!==false||meta.executorOverride||!meta.ended||!['finished','incomplete'].includes(meta.status)||
    meta.context!==ctx.context_id||meta.head!==ctx.source.head_sha||sha256Value(spec)!==sha256Value(meta.spec)||
    !spec.tasks.length||new Set(spec.tasks).size!==spec.tasks.length) throw Error('Expected a terminal real benchmark');
  const rev=freeze.revisionDir(dir,ctx.context_id),jobs=readJson(path.join(rev,'jobs.json'));
  const calls=readJson(path.join(dir,'ledger.json')).calls;
  const {review}=readJson(path.join(dir,'run.json'));
  const sources=require('../src/lib/validate').makeSources(dir,ctx);
  require('../src/lib/reviewer-chunks').warm(review.units,ctx.source);
  const findings=[],tasks=[];
  const attempts=path.join(rev,'attempts'),folders=require('node:fs').readdirSync(attempts);
  const labels=spec.tasks.map(t=>t.replace('.','-b7-'));
  if(!calls.length||calls.some(c=>!labels.includes(c.label)||c.model!==ctx.execution.model||c.status==='reserved'))
    throw Error('Unexpected calls');
  for(const task of spec.tasks) {
    const unit=review.units.find(u=>u.id===task.split('.')[0]);
    const owner=work.plan(unit).find(o=>o.id===task);
    if(!owner) throw Error('Unknown task');
    const {hash,...doc}=readJson(path.join(rev,'b7',task+'.json'));
    if(hash!==sha256Value(doc)||doc.scope!==sha256Value([ctx.context_digest,owner,tableFor(owner,unit,sources).hash]))
      throw Error('Invalid task ledger '+task);
    const saved=doc.records.filter(r=>r.kind!=='finding').map(key);
    if(new Set([...saved,...doc.pending]).size!==owner.keys.length||saved.length+doc.pending.length!==owner.keys.length||
      [...saved,...doc.pending].some(k=>!owner.keys.includes(k))) throw Error('Obligation mismatch '+task);
    for(const {kind,value} of doc.records) if(kind==='finding')
      findings.push({task,id:value.id,severity:value.severity,title:value.title,group:null});
    const rows=calls.filter(c=>c.label===task.replace('.','-b7-'));
    if(!rows.length||!jobs[task]) throw Error('Missing task outcome '+task);
    const prefix=task.replace('.','-b7-')+'-';
    if(!folders.some(f=>f.startsWith(prefix)&&recordedSession(
      require('node:fs').readFileSync(path.join(attempts,f,'events.jsonl'),'utf8'))))
      throw Error('Missing recorded Codex session for '+task);
    tasks.push({task,status:jobs[task].status,saved:saved.length,missing:doc.pending.length,rejected:doc.rejected.length});
  }
  const {id,study,...request}=spec;
  const snapshot=sha256Value([ctx.source,ctx.plan_sha256,ctx.execution,ctx.project,
    ctx.inputs.filter(i=>i.id!=='task-benchmark'),request,manifest]);
  const complete=tasks.every(t=>t.status==='EXECUTED_PASS'&&!t.missing&&!t.rejected);
  if(complete!==(meta.status==='finished')) throw Error('Conflicting benchmark status');
  return {id,study,tool:ctx.tool_sha256,snapshot,digest:digest(dir),tasks,complete,metrics:metrics(calls,{}),findings};
}
function annotate(run,labels) {
  const entry=labels[run.id];
  if(!entry||entry.digest!==run.digest||Object.keys(entry.groups).length!==run.findings.length)
    throw Error('Missing or stale claim labels for '+run.id);
  return {...run,findings:run.findings.map(f=>({...f,group:entry.groups[f.id]}))};
}
function compare(samples) {
  if(samples.length<2||new Set(samples.map(x=>x.id)).size!==samples.length) throw Error('Need distinct runs');
  const tools=new Map();
  const sets=samples.map(s=>{
    if(!s.snapshot||s.snapshot!==samples[0].snapshot) throw Error('Different source, execution, plan or tasks');
    if(tools.has(s.study)&&tools.get(s.study)!==s.tool) throw Error('Tool changed within profile');
    tools.set(s.study,s.tool);
    const all=new Set(),blocking=new Set(),duplicates=new Set();
    for(const f of s.findings) {
      if(typeof f.group!=='string'||!f.group.trim()||f.group!==f.group.trim()) throw Error('Unlabelled finding '+f.id);
      if(all.has(f.group)) duplicates.add(f.group);
      all.add(f.group);
      if(['P1','P2'].includes(f.severity)) blocking.add(f.group);
    }
    return {all,blocking,duplicates};
  });
  const diff=(a,b)=>[...a].filter(g=>!b.has(g)).sort();
  const baseline=sets[0],complete=samples.every(s=>s.complete);
  const shared=[...baseline.all].filter(g=>sets.every(s=>s.all.has(g))).sort();
  const runs=samples.map(({findings,...s},i)=>{
    const {all,blocking,duplicates}=sets[i],union=new Set([...all,...baseline.all]);
    const missing=diff(baseline.all,all);
    return {...s,records:findings.length,groups:all.size,duplicates:[...duplicates].sort(),
      missing,added:diff(all,baseline.all),lostBlocking:diff(baseline.blocking,blocking),
      jaccard:s.complete&&samples[0].complete&&union.size?(baseline.all.size-missing.length)/union.size:null};
  });
  return {kind:tools.size===1?'repeat':'cross-profile',complete,quality:'UNMEASURED',shared,runs};
}
function template(samples) {
  return Object.fromEntries(samples.map(s=>[s.id,{digest:s.digest,
    groups:Object.fromEntries(s.findings.map(f=>[f.id,null])),findings:s.findings}]));
}
if(require.main===module) {
  const [mode,...dirs]=process.argv.slice(2);
  if(dirs.length<2) throw Error('Expected --template or labels.json and at least two benchmark directories');
  const samples=dirs.map(readRun);
  const labels=mode==='--template'?null:readJson(mode);
  console.log(JSON.stringify(mode==='--template'?template(samples):compare(samples.map(s=>annotate(s,labels))),null,2));
}
module.exports={recordedSession,readRun,annotate,compare,template};
