'use strict';
const path=require('node:path');
const {writeJsonAtomic,sha256Value,samePath}=require('../util');
const {registry,manifest}=require('./store');
const {sync,snapshot}=require('./sync');
const {overlay,select}=require('./overlay');
const {redactSecrets}=require('../guard');

function prepare(runDir,identity,log,env=process.env) {
  const mode=env.ARW_SKB_MODE;
  if(!['review','shadow'].includes(mode)) return null;
  let data;
  try {
    const repos=require('../github').reposConfig().repos;
    const names=env.ARW_SKB_SYSTEM?[env.ARW_SKB_SYSTEM]:registry('list');
    const matches=[];
    for(const id of names) for(const s of manifest(id).sources) {
      if(s.repo===identity.repo || (identity.local && repos[s.repo]?.checkout && samePath(repos[s.repo].checkout,identity.local.dir)))
        matches.push(JSON.stringify([id,s.repo]));
    }
    const unique=[...new Set(matches)];
    if(!unique.length && !env.ARW_SKB_SYSTEM) return null;
    if(unique.length!==1) throw Error(unique.length?'ambiguous System mapping':'no System source');
    const [id,repo]=JSON.parse(unique[0]);
    if(env.ARW_SKB_SYNC!=='manual') {
      const update=sync(id,repos);
      if(update.paused) throw Error('System scan is paused');
    } else {
      const check=sync(id,repos,{check:true});
      if(check.changed || check.freshness!=='CURRENT') throw Error('manual sync required');
    }
    data=overlay(id,{...identity,repo},repos);
    if(snapshot(id)?.id!==data.snapshot) throw Error('System changed during retrieval');
  } catch(e) {
    log('SKB unavailable: '+e.message);
    const gaps=[{reason:'SKB_UNAVAILABLE'}];
    data={digest:sha256Value([identity.head_sha,gaps]),flows:[],gaps,revisions:[]};
  }
  if(mode==='shadow') {
    writeJsonAtomic(path.join(runDir,'skb-shadow.json'),data);
    return null;
  }
  return data;
}

function relatedFor(entries,data,repos) {
  const result=entries.map(x=>({...x}));
  for(const r of data.revisions) {
    if(!r.sha || r.repo===data.repo || !repos[r.repo]?.checkout) continue;
    let current=result.find(x=>x.name===r.repo);
    if(!current) {
      current={name:r.repo,dir:repos[r.repo].checkout,sha:r.sha};
      result.push(current);
    }
    current.resolved_refs=[...(current.resolved_refs||[]),{ref:r.ref,sha:r.sha}];
  }
  return result;
}

function summary(data) {
  return {system:data.system,snapshot:data.snapshot,digest:data.digest,revisions:data.revisions,
    flows:[...new Set(data.flows.map(f=>f.name))],
    gaps:[...new Set([...data.gaps.map(g=>g.reason),...data.flows.flatMap(f=>f.gaps)])]};
}

function attach(built,data) {
  for(const unit of built.units) {
    if(unit.hunt || unit.plain) continue;
    const files=unit.covers.filter(c=>c.startsWith('file:')).map(c=>c.slice(5));
    const part=select(data,files);
    const checks=part.obligations.map(o=>({...o,id:'skb:'+o.flow.slice(0,19),
      paths:[...new Set(part.flows.filter(f=>f.id===o.flow).flatMap(f=>f.paths))]}));
    if(new Set(checks.map(c=>c.id)).size!==checks.length)
      for(const c of checks) c.id='skb:'+c.flow;
    const gaps=[...new Set([...part.gaps.map(g=>g.reason),...part.flows.flatMap(f=>f.gaps)])];
    unit.skb={digest:data.digest,checks,gaps};
  }
  if(built.units.length && !built.units.some(u=>u.skb))
    built.units[0].skb={digest:data.digest,checks:[],gaps:['UNSUPPORTED_REVIEW_MODE']};
}

function prompt(data,unit) {
  const part=select(data,unit.covers.filter(c=>c.startsWith('file:')).map(c=>c.slice(5)));
  const ids=new Map(unit.skb.checks.map(c=>[c.flow,c.id]));
  const relevant=part.flows.map(f=>({id:ids.get(f.id),side:f.revision,knowledge:f.knowledge,
    feedback:f.decisions.filter(d=>['confirm','correct'].includes(d.decision)),gaps:f.gaps,
    candidates:f.evidence.map(n=>n.repo===data.repo?[n.path,n.line,n.kind,n.name]:[n.repo,n.path,n.line,n.sha,n.kind,n.name])}));
  const text=redactSecrets(JSON.stringify(relevant)).text;
  return text.length>16000 ? text.slice(0,16000)+'\n[Orientation truncated. Required checks still apply. Mark unavailable evidence unverified.]' : text;
}
module.exports={prepare,relatedFor,summary,attach,prompt};
