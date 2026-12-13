'use strict';
const {sha256Value}=require('../util');

function entry(n) {
  return ['endpoint','listener','consumer','action','webhook','cli'].includes(n.kind)
    || (n.kind==='annotation' && ['Scheduled','WebServlet'].includes(n.name));
}
const effect=n=>['write','publisher','external','mutation'].includes(n.kind);
function adjacency(edges,reverse) {
  const out=new Map();
  for(const e of edges) {
    const from=reverse?e.to:e.from;
    if(!out.has(from)) out.set(from,[]);
    out.get(from).push(reverse?e.from:e.to);
  }
  return out;
}

// Iterative Kosaraju. Each cycle is one component for forward and reverse traversal.
function components(ids,out,back) {
  const seen=new Set(),order=[],group=new Map(),members=[];
  for(const root of ids) {
    if(seen.has(root)) continue;
    const stack=[[root,false]];
    while(stack.length) {
      const [id,done]=stack.pop();
      if(done) { order.push(id); continue; }
      if(seen.has(id)) continue;
      seen.add(id);
      stack.push([id,true]);
      for(const to of out.get(id)||[]) if(!seen.has(to)) stack.push([to,false]);
    }
  }
  for(const root of order.reverse()) {
    if(group.has(root)) continue;
    const index=members.length, part=[],stack=[root];
    members.push(part);
    while(stack.length) {
      const id=stack.pop();
      if(group.has(id)) continue;
      group.set(id,index); part.push(id);
      for(const to of back.get(id)||[]) if(!group.has(to)) stack.push(to);
    }
  }
  return {group,members};
}

function discover(graph,{maxVisits=3000}={}) {
  const nodes=new Map(graph.nodes.map(n=>[n.id,n]));
  const entries=graph.nodes.filter(entry),effects=graph.nodes.filter(effect);
  const gaps=[],edges=[];
  for(const e of graph.edges) {
    if(e.status!=='RESOLVED') gaps.push({node:e.from,reason:e.status,relation:e.kind,target:e.to});
    if(['RESOLVED','CANDIDATE'].includes(e.status) && nodes.has(e.to) && nodes.has(e.from)) edges.push(e);
  }
  for(const n of graph.nodes) if(n.kind==='gap') gaps.push({node:n.id,reason:n.name});
  const {group,members}=components(nodes.keys(),adjacency(edges,false),adjacency(edges,true));
  const dag=edges.map(e=>({from:group.get(e.from),to:group.get(e.to)})).filter(e=>e.from!==e.to);
  const down=adjacency(dag,false),up=adjacency(dag,true);
  function trace(start,direction) {
    const links=direction==='down'?down:up;
    const queue=[group.get(start)], seen=new Set(queue),ids=[];
    let i=0;
    while(i<queue.length && ids.length<maxVisits) {
      const g=queue[i++];
      for(const id of members[g]) ids.push(id);
      for(const next of links.get(g)||[]) if(!seen.has(next)) { seen.add(next); queue.push(next); }
    }
    if(i<queue.length) gaps.push({node:start,direction,reason:'TRAVERSAL_PENDING',frontier:queue.slice(i).map(g=>members[g][0])});
    return ids;
  }
  const byOrigin=new Map(),outgoing=new Map();
  for(const e of graph.edges) {
    if(!outgoing.has(e.from)) outgoing.set(e.from,[]);
    outgoing.get(e.from).push([e.kind,e.to,e.status]);
  }
  for(const g of gaps) {
    if(!byOrigin.has(g.node)) byOrigin.set(g.node,[]);
    byOrigin.get(g.node).push(g);
  }
  const flows=entries.map(n=>{
    const ids=trace(n.id,'down');
    const deps=ids.map(id=>nodes.get(id));
    const fingerprint=sha256Value(deps.map(d=>[d.id,d.blob,d.name,d.kind,outgoing.get(d.id)||[],byOrigin.get(d.id)||[]]));
    if(ids.length===1) gaps.push({node:n.id,reason:'UNLINKED_ENTRY'});
    return {id:'BF-'+n.id,entry:n.id,name:n.name,source:n.source,ref:n.ref,
      nodes:ids,effects:deps.filter(effect).map(d=>d.id),fingerprint,
      status:'CANDIDATE'};
  });
  const triggers={};
  let orphan=0;
  for(const n of effects) {
    triggers[n.id]=trace(n.id,'up').filter(id=>entry(nodes.get(id)));
    if(!triggers[n.id].length) { orphan++; gaps.push({node:n.id,reason:'UNEXPLAINED_EFFECT'}); }
  }
  return {flows,triggers,gaps,cycles:members.filter(m=>m.length>1),
    coverage:{entries:entries.length,effects:effects.length,mapped_effects:effects.length-orphan,orphan_effects:orphan}};
}
module.exports={discover,entry,effect};
