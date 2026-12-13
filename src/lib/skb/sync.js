'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {git}=require('../git');
const {readJson,writeJsonAtomic,sha256Value,sha256,nowIso}=require('../util');
const {folder,file,manifest,validRef,store}=require('./store');
const {resolveSources,scan,report,version:extractor}=require('./scan');
const {build}=require('./graph');
const version=sha256Value([extractor,sha256(fs.readFileSync(__filename)),sha256(fs.readFileSync(require.resolve('./flows')))]);

function lock(id,fn) {
  const dir=path.join(folder(id),'writer.lock');
  const pidFile=path.join(dir,String(process.pid));
  try { fs.mkdirSync(dir); } catch(err) {
    if (err.code!=='EEXIST') throw err;
    const names=fs.readdirSync(dir);
    const pid=Number(names[0]);
    if(names.length!==1 || !Number.isSafeInteger(pid) || pid<=0) throw Error('System busy');
    try { process.kill(pid,0); throw Error('System busy'); }
    catch(e) { if(e.code!=='ESRCH') throw Error('System busy'); }
    fs.unlinkSync(path.join(dir,String(pid)));
    fs.rmdirSync(dir);
    fs.mkdirSync(dir);
  }
  fs.writeFileSync(pidFile,'');
  const release=()=>{fs.unlinkSync(pidFile); fs.rmdirSync(dir);};
  let result;
  try { result=fn(); } catch(e) { release(); throw e; }
  if(result?.then) return result.finally(release);
  release();
  return result;
}

function pinned(id,hash) {
  if(!/^[0-9a-f]{64}$/.test(hash)) throw Error('Invalid snapshot id');
  return path.join(folder(id),'snapshots',hash+'.json');
}

function snapshot(id,hash=manifest(id).active) {
  if(!hash) return null;
  const {created,id:saved,...body}=readJson(pinned(id,hash));
  if(saved!==hash || sha256Value(body)!==hash) throw Error('Knowledge snapshot drift');
  return {id:saved,created,...body};
}
function history(id) { return manifest(id).history || []; }

function targets(system,repos,check=false) {
  const rows=resolveSources(system,repos);
  for(const r of rows) {
    const entry=repos[r.repo], dir=entry?.checkout;
    const remote=entry?.remote||'origin';
    if (!dir || !r.ref.startsWith(remote+'/')) continue;
    const branch=validRef(r.ref.slice(remote.length+1));
    validRef(remote);
    const ref='refs/heads/'+branch;
    const gitArgs=['-c','core.hooksPath=','-c','fetch.recurseSubmodules=false'];
    const tip=git(dir,[...gitArgs,'ls-remote','--exit-code','--refs',remote,ref],{allowFail:true})?.split(/\s/)[0];
    if(!tip || !/^[a-f0-9]{40,64}$/.test(tip)) {
      r.error='REMOTE_UNAVAILABLE'; r.sha=null; continue;
    }
    if(!check) {
      const local='refs/arw/knowledge/'+system.id+'/'+r.source+'/'+sha256Value(ref);
      const known=git(dir,['rev-parse','--verify','--quiet',local],{allowFail:true})?.trim();
      if(known!==tip) {
        const result=git(dir,[...gitArgs,'fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules',
          '--refmap=',remote,'+'+ref+':'+local],{allowFail:true});
        if(result===null || git(dir,['rev-parse',local],{allowFail:true})?.trim()!==tip) {
          r.sha=null; r.error='FETCH_FAILED_OR_MOVED'; continue;
        }
      }
    }
    r.sha=tip;
  }
  return rows;
}

function delta(before,after) {
  const old=new Map((before?.graph.nodes||[]).map(n=>[n.id,n]));
  const next=new Map(after.graph.nodes.map(n=>[n.id,n]));
  const added=[],removed=[],modified=[];
  for(const [id,n] of next) {
    if(!old.has(id)) added.push(id);
    else if(old.get(id).blob!==n.blob) modified.push(id);
  }
  for(const id of old.keys()) if(!next.has(id)) removed.push(id);
  const queue=[...added,...removed,...modified],seen=new Set(queue);
  const edges=g=>new Map((g?.edges||[]).map(e=>[sha256Value(e),e]));
  const prior=edges(before?.graph), latest=edges(after.graph);
  for (const [left,right] of [[prior,latest],[latest,prior]]) {
    for(const [key,e] of left) if(!right.has(key) && !seen.has(e.from)) {
      seen.add(e.from); queue.push(e.from);
    }
  }
  const graphs=[before?.graph,after.graph].filter(Boolean);
  // Walk both graphs so a deleted contract still reaches its old clients.
  for(let i=0;i<queue.length;i++) for(const g of graphs)
    for(const parent of g.reverse[queue[i]]||[]) if(!seen.has(parent)) { seen.add(parent); queue.push(parent); }
  const affected=queue.filter(id=>next.has(id)||old.has(id)).map(id=>{
    const {source,ref,path,name,kind}=next.get(id)||old.get(id);
    return {id,source,ref,path,name,kind};
  });
  return {added,removed,modified,affected};
}

function sync(id,repos,{check=false}={}) {
  return lock(id,()=>{
    const system=manifest(id);
    const before=snapshot(id);
    const revisions=targets(system,repos,check);
    const freshness=revisions.some(r=>!r.sha)?'UNKNOWN':'CURRENT';
    const changed=!before || before.version!==version || sha256Value(revisions)!==sha256Value(before.revisions);
    const summary={changed,freshness,ai_calls:0,revisions};
    if(check) return summary;
    if(!changed && before.coverage.status==='READY') return {...summary,id:before.id,coverage:before.coverage};
    const {hits,misses,...coverage}=scan(id,repos,{revisions});
    if(coverage.pending) return {...summary,coverage,paused:true};
    const inventory=readJson(report(id));
    const db=store(id);
    let graph;
    try { graph=build(inventory.revisions,db); } finally { db.close(); }
    // Keep previously fetched commits reachable after a force push.
    for(const r of revisions) if(r.sha) {
      git(repos[r.repo].checkout,['-c','core.hooksPath=','update-ref','refs/arw/snapshots/'+id+'/'+r.sha,r.sha]);
    }
    const discovery=require('./flows').discover(graph);
    const body={system:id,version,sources:system.sources,revisions,coverage,graph,freshness,discovery};
    const hash=sha256Value(body);
    const target=pinned(id,hash);
    if(!fs.existsSync(target)) writeJsonAtomic(target,{id:hash,created:nowIso(),...body});
    const saved=snapshot(id,hash);
    if(!saved) throw Error('Missing snapshot');
    const diff=delta(before,saved);
    if(hash!==system.active) {
      system.active=hash;
      system.history=[...(system.history||[]),{id:hash,at:nowIso(),status:coverage.status,freshness}];
    }
    system.checked_at=nowIso();
    writeJsonAtomic(file(id),system);
    return {...summary,id:hash,coverage,hits,misses,delta:diff};
  });
}

function command(action,id,args,repos=require('../github').reposConfig().repos) {
  if(action==='audit') return require('./audit').audit(id,repos);
  if(action==='feedback') return require('./audit').feedback(id,args);
  if(action==='flows') {
    const current=snapshot(id,args.snapshot);
    if(!current) throw Error('Run kb sync first');
    return current.discovery || require('./flows').discover(current.graph);
  }
  if(action==='sync') return sync(id,repos,args);
  if(action==='diff') return delta(snapshot(id,args.from),snapshot(id,args.to));
  if(action==='history') return history(id);
  const run=()=>require('./scan').command(action,id,args,repos);
  if(['scan','resume','retry','remove-source','add-source','update-source'].includes(action)) return lock(id,run);
  return run();
}
module.exports={command,lock,targets,snapshot,history,delta,sync};
