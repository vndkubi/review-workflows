'use strict';
const path=require('node:path');
const {sha256Value,readJsonIfExists,writeJsonAtomic,nowIso}=require('../util');
const {git,showFile}=require('../git');
const {snapshot,lock}=require('./sync');
const {folder}=require('./store');
const {load}=require('./reason');
const {redactSecrets}=require('../guard');

function verify(e,nodes,repos,cache=new Map()) {
  const n=nodes.get(e.id);
  if(!n || !['source','ref','sha','repo','blob','path'].every(k=>n[k]===e[k])) return false;
  if(!Number.isInteger(e.start)||!Number.isInteger(e.end)||e.start<1||e.start>n.line||e.end<n.line) return false;
  const cwd=repos[e.repo]?.checkout;
  if(!cwd) return false;
  const key=JSON.stringify([e.repo,e.sha,e.path,e.blob]);
  if(!cache.has(key)) {
    const blob=git(cwd,['rev-parse','--verify',e.sha+':'+e.path],{allowFail:true})?.trim();
    cache.set(key,blob===e.blob?showFile(cwd,e.sha,e.path)?.split('\n'):null);
  }
  const lines=cache.get(key);
  return !!lines && e.end<=lines.length && sha256Value(lines.slice(e.start-1,e.end).join('\n'))===e.digest;
}
const ledger=id=>path.join(folder(id),'feedback.json');
const decisions=id=>readJsonIfExists(ledger(id),[]);
const ratio=(n,total)=>({n,total,ratio:total?n/total:null});

function feedback(id,args) {
  return lock(id,()=>{
    const s=snapshot(id);
    if(!s || args.snapshot!==s.id) throw Error('Feedback refers to a stale snapshot');
    const flow=s.discovery.flows.find(f=>f.id===args.flow);
    if(!flow || !['confirm','reject','correct','retire'].includes(args.decision) ||
        !['SPECIFIED','OBSERVED','TEST_EXPECTED','CLIENT_EXPECTED','INFERRED'].includes(args.basis))
      throw Error('Invalid feedback scope or decision');
    for(const field of ['subject','text','by']) if(typeof args[field]!=='string'||!args[field].trim()||args[field].length>2000)
      throw Error('Missing or invalid '+field);
    const row={snapshot:s.id,flow:flow.id,artifact:flow.fingerprint,subject:args.subject.trim(),
      basis:args.basis,text:redactSecrets(args.text.trim()).text,decision:args.decision,by:args.by,at:nowIso()};
    const signed={...row,digest:sha256Value(row)};
    writeJsonAtomic(ledger(id),[...decisions(id),signed]);
    return signed;
  });
}

function audit(id,repos,s=snapshot(id)) {
  if(!s?.discovery) throw Error('Run kb sync first');
  const nodes=new Map(s.graph.nodes.map(n=>[n.id,n]));
  const {flows,gaps:flowGaps,coverage}=s.discovery;
  const records=[],cache=new Map(),gaps=[...s.coverage.gaps,...flowGaps];
  let verified=0,required=0;
  for(const flow of flows) {
    let record;
    try { record=load(id,s,flow); } catch { gaps.push({flow:flow.id,reason:'INVALID_RECORD'}); continue; }
    if(!record) { gaps.push({flow:flow.id,reason:'AI_PENDING'}); continue; }
    const refs=new Set([...record.value.claims,...record.value.scenarios].flatMap(c=>c.evidence));
    const bad=[...refs].filter(k=>!flow.nodes.includes(record.refs[k]?.id)||!verify(record.refs[k],nodes,repos,cache));
    verified+=refs.size-bad.length;
    required+=refs.size;
    records.push({...record,status:bad.length?'UNVERIFIED':'SOURCE_MATCHED'});
    if(bad.length) gaps.push({flow:flow.id,reason:'INVALID_SOURCE',refs:bad});
    for(const why of [...record.gaps,...record.value.gaps]) gaps.push({flow:flow.id,reason:'REASONING_GAP',detail:why});
  }
  const fingerprints=new Map(flows.map(f=>[f.id,f.fingerprint]));
  const latest=new Map();
  const reviewed=decisions(id).map(({digest,...d})=>{
    const status=digest!==sha256Value(d)?'INVALID':d.artifact!==fingerprints.get(d.flow)?'STALE':'CURRENT';
    const row={...d,digest,status};
    if(status==='CURRENT') latest.set(JSON.stringify([d.flow,d.subject,d.basis]),row);
    else gaps.push({reason:status+'_FEEDBACK',flow:d.flow});
    return row;
  });
  const grouped=new Map();
  for(const row of latest.values()) if(['confirm','correct'].includes(row.decision)) {
    const k=JSON.stringify([row.flow,row.subject]);
    if(!grouped.has(k)) grouped.set(k,[]);
    grouped.get(k).push(row);
  }
  const contradictions=[...grouped.values()].filter(rows=>new Set(rows.map(r=>r.text)).size>1);
  const {counts,total}=s.coverage;
  const parseTotal=total-['BINARY','EXCLUDED_GENERATED','EXCLUDED_VENDOR','SYMLINK'].reduce((a,k)=>a+(counts[k]||0),0);
  const edges=s.graph.edges;
  return {snapshot:s.id,freshness:s.freshness,records,decisions:reviewed,contradictions,gaps,
    status:gaps.length || contradictions.length || s.coverage.status!=='READY'?'PARTIAL':'CHECKED',
    coverage:{inventory:ratio(Object.values(counts).reduce((a,b)=>a+b,0),total),
      parsing:ratio(counts.INDEXED||0,parseTotal),relationships:ratio(edges.filter(e=>e.status==='RESOLVED').length,edges.length),
      entries:ratio(flows.filter(f=>f.nodes.length>1).length,coverage.entries),
      effects:ratio(coverage.mapped_effects,coverage.effects),
      reasoning:ratio(records.length,flows.length),evidence:ratio(verified,required),
      revisions:ratio(s.revisions.filter(r=>r.sha).length,s.revisions.length)}};
}
module.exports={verify,feedback,audit};
