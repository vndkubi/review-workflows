'use strict';
const {sha256Value}=require('../util');
const {changedFiles}=require('../git');
const {store}=require('./store');
const {snapshot}=require('./sync');
const {scan}=require('./scan');
const {build}=require('./graph');
const {discover}=require('./flows');
const {audit}=require('./audit');

function overlay(id,identity,repos) {
  const {repo,checkout,base_sha:base,head_sha:head}=identity;
  const s=snapshot(id);
  if(!s || !s.sources.some(x=>x.repo===repo)) throw Error('No matching system source');
  for(const sha of [base,head]) if(!/^[a-f0-9]{40,64}$/.test(sha)) throw Error('Unpinned PR revision');
  const changed=changedFiles(checkout,base,head).flatMap(f=>[f.path,f.old_path].filter(Boolean));
  const maps={...repos,[repo]:{checkout}};
  const targets=s.sources.filter(x=>x.repo===repo);
  const other=s.graph.nodes.filter(n=>n.repo!==repo);
  const db=store(id);
  const gaps=[...s.coverage.gaps];
  if(s.coverage.status!=='READY') gaps.push({reason:'PARTIAL_SYSTEM_INVENTORY',counts:s.coverage.counts});
  const checked=audit(id,repos,s);
  const byFlow=new Map(checked.records.filter(r=>r.status==='SOURCE_MATCHED').map(r=>[r.flow,r]));
  function view(sha,revision) {
    const revisions=targets.map(x=>({source:x.id,repo,root:x.root,ref:x.tracking_ref,sha}));
    const result=scan(id,maps,{revisions,transient:true});
    if(result.coverage.status!=='READY') gaps.push({reason:'PARTIAL_PR_INVENTORY',revision,counts:result.coverage.counts});
    const graph=build(result.revisions,db);
    // Keep related repo versions pinned, but re-match clients against this side of the PR.
    const nodes=[...graph.nodes,...other];
    const edges=[...graph.edges,...s.graph.edges.filter(e=>otherIDs.has(e.from))].filter(e=>e.kind!=='CONSUMES');
    require('./clients').match(nodes,(from,to,kind,status)=>edges.push({from:from.id,to:to.id,kind,status,name:from.name}));
    const d=discover({nodes,edges});
    const lookup=new Map(nodes.map(n=>[n.id,n]));
    const byNode=new Map();
    for(const g of d.gaps) {
      if(!byNode.has(g.node)) byNode.set(g.node,new Set());
      byNode.get(g.node).add(g.reason);
    }
    const flows=[];
    for(const f of d.flows) {
      const deps=f.nodes.map(k=>lookup.get(k));
      const paths=[...new Set(deps.filter(n=>n.repo===repo && changed.includes(n.path)).map(n=>n.path))];
      if(!paths.length) continue;
      const record=byFlow.get(f.id);
      const usable=record && record.fingerprint===f.fingerprint && s.freshness==='CURRENT';
      const relevantGaps=[...new Set(f.nodes.flatMap(k=>[...(byNode.get(k)||[])]))];
      if(!usable) relevantGaps.push(record?'STALE_REASONING':'AI_PENDING');
      const decisions=checked.decisions.filter(x=>x.flow===f.id && x.status==='CURRENT' && x.artifact===f.fingerprint);
      flows.push({id:f.id,name:f.name,revision,paths,fingerprint:f.fingerprint,gaps:relevantGaps,
        knowledge:usable?record.value:null,decisions,
        evidence:deps.map(({source,repo,ref,sha,path,line,kind,name,blob})=>({source,repo,ref,sha,path,line,kind,name,blob}))});
    }
    return flows;
  }
  const otherIDs=new Set(other.map(n=>n.id));
  try {
    const flows=[...view(base,'base'),...view(head,'reviewed')];
    for(const path of changed) if(!flows.some(f=>f.paths.includes(path))) gaps.push({path,reason:'NO_MAPPED_FLOW'});
    const result={system:id,snapshot:s.id,repo,base,head,revisions:s.revisions,flows,gaps};
    return {...result,digest:sha256Value(result)};
  } finally { db.close(); }
}

function select(data,files) {
  const paths=new Set(files);
  const flows=data.flows.filter(f=>f.paths.some(p=>paths.has(p)));
  const consumers=new Map(),checks=new Map();
  for(const f of flows) {
    for(const n of f.evidence) if(n.kind==='consumer') consumers.set(sha256Value(n),n);
    const prior=checks.get(f.id)||{flow:f.id,name:f.name,base:null,reviewed:null};
    prior[f.revision]=f.fingerprint;
    checks.set(f.id,prior);
  }
  const obligations=[...checks.values()].map(c=>({...c,change:!c.base?'added':!c.reviewed?'removed':c.base!==c.reviewed?'changed':'recheck'}));
  return {snapshot:data.snapshot,digest:data.digest,flows,consumers:[...consumers.values()],obligations,
    gaps:data.gaps.filter(g=>!g.path||paths.has(g.path))};
}
module.exports={overlay,select};
