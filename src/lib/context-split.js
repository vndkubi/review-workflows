'use strict';
const path=require('node:path');
const fs=require('node:fs');
const {sha256Value,readJsonIfExists,writeJsonAtomic}=require('./util');
const {measure}=require('./context-budget');
const {hunkAnchors}=require('./anchors');
const derived=Symbol('runtime context plan');
const files=u=>u.covers.filter(c=>c.startsWith('file:')).map(c=>c.slice(5));
const active=c=>c?.context_guard==='enforce' && c.context_split==='auto';

// The only persisted decision is *which* frozen node to bisect. Assignments,
// dependencies and all obligations are derived again on every resume.
function inputs(patch,edges=[]) {
  return {anchors:hunkAnchors(patch),edges:edges.filter(e=>!e.repo && e.from?.path && e.to?.path)
    .map(e=>[e.from.path,e.to.path])};
}
function scopedAnchors(u,data) {
  const paths=new Set(files(u)), ids=u.context_hunks && new Set(u.context_hunks);
  return data.anchors.filter(a=>paths.has(a.path) && (!ids || ids.has(a.id)));
}

// Keep flow and caller neighbors together before falling back to path order.
function fileGroups(u,data) {
  const paths=files(u).sort();
  const links=new Map(paths.map(p=>[p,new Map()]));
  function link(a,b,w) {
    if (!links.has(a)||!links.has(b)||a===b) return;
    for (const [x,y] of [[a,b],[b,a]]) links.get(x).set(y,(links.get(x).get(y)||0)+w);
  }
  for (const f of u.flows||[]) for (const sink of f.sinks||[]) link(f.entrypoint?.path,sink.path,1000);
  for (const l of u.java_review?.links||[]) link(l.from?.file,l.to?.file,10);
  for (const [a,b] of data.edges) link(a,b,1);
  const remaining=new Set(paths), first=[], scores=new Map();
  while (first.length<Math.ceil(paths.length/2)) {
    let best=null;
    for (const p of remaining) if (!best || (scores.get(p)||0)>(scores.get(best)||0)) best=p;
    first.push(best);
    remaining.delete(best);
    for (const [n,w] of links.get(best)) scores.set(n,(scores.get(n)||0)+w);
  }
  return [first,[...remaining]];
}

function divide(u,data) {
  // A mapped cross-file contract has one owner. Do not duplicate it across
  // independent children or silently lose one endpoint.
  if(u.required_policy?.length||u.obligations?.some(o=>o.rule==='CONSEQUENCE'))return null;
  if (!['technical','business','orphan','viewpoint'].includes(u.kind) || u.plain || u.depends_on?.length) return null;
  const paths=files(u), anchors=scopedAnchors(u,data);
  if (!paths.length) return null;
  const facts=u.java_review?.semantic || [];
  let groups;
  if (paths.length>1) {
    groups=fileGroups(u,data).map(paths=>({paths,anchors:anchors.filter(a=>paths.includes(a.path)),
      facts:facts.filter(f=>paths.includes(f.file))}));
  } else {
    if (anchors.length<2) return null;
    // A method spanning adjacent hunks is a poorer cut than a method boundary.
    const keys=anchors.map(a=>new Set(facts.filter(f=>f.line>=a.start && f.line<=a.end)
      .map(f=>f.method || f.symbol).filter(Boolean)));
    let cut=1, cost=Infinity;
    for(let i=1;i<anchors.length;i++) {
      const crosses=[...keys[i-1]].some(k=>keys[i].has(k));
      const score=Math.abs(i-anchors.length/2)+(crosses?anchors.length:0);
      if(score<cost){cut=i;cost=score;}
    }
    groups=[anchors.slice(0,cut),anchors.slice(cut)].map(part=>({paths,anchors:part,facts:[]}));
    for (const fact of facts) {
      const side=groups.find(g=>g.anchors.some(a=>a.revision==='reviewed' && fact.line>=a.start && fact.line<=a.end));
      for (const g of side?[side]:groups) g.facts.push(fact);
    }
  }
  return groups.map((g,i)=>{
    const child={...u,id:u.id+'_c'+(i+1),context_parent:u.context_parent||u.id,
      context_depth:(u.context_depth||0)+1,context_hunks:g.anchors.map(a=>a.id),
      covers:u.covers.filter(c=>!c.startsWith('file:')||g.paths.includes(c.slice(5))),status:'NOT_RUN'};
    if (u.java_review) child.java_review={...u.java_review,semantic:g.facts,
      links:(u.java_review.links||[]).filter(l=>g.paths.includes(l.from?.file)||g.paths.includes(l.to?.file))};
    for (const k of ['impacts','leads']) if (u[k]) child[k]=u[k].filter(v=>{
      const p=k==='leads'?v.path:v.to?.path;
      return !paths.includes(p)||g.paths.includes(p);
    });
    return child;
  });
}

function expand(review,data,config,cuts) {
  const roots=new Map(review.units.map(u=>[u.id,u]));
  const used=new Set(roots.keys()), leaves=new Map(roots);
  const counts=new Map();
  for (const id of cuts) {
    const u=leaves.get(id);
    if (!u) throw Error('Unknown or duplicate split '+id);
    const root=u.context_parent || id;
    const n=counts.get(root)||1;
    if ((u.context_depth||0)>=config.context_split_max_depth || n>=config.context_split_max_children)
      throw Error('Split budget exceeded for '+root);
    const children=divide(u,data);
    if (!children) throw Error('No safe split for '+id);
    leaves.delete(id);
    counts.set(root,n+1);
    for (const c of children) {
      if (used.has(c.id)) throw Error('Split id collision');
      used.add(c.id);
      leaves.set(c.id,c);
    }
  }
  const children=new Map();
  for (const [root] of counts) children.set(root,[...leaves.values()].filter(u=>u.context_parent===root));
  const units=[...leaves.values()].map(u=>({...u,depends_on:(u.depends_on||[]).flatMap(id=>
    children.has(id)?children.get(id).map(c=>c.id):[id])}));
  for (const [root,group] of children) {
    const pairs=[];
    // One bounded interaction job per sibling pair. Covers both directions,
    // including shared state and dependencies that static analysis missed.
    for(let i=0;i<group.length;i++) for(let j=i+1;j<group.length;j++) {
      const a=group[i],b=group[j],id=root+'_x'+sha256Value([a.id,b.id]).slice(0,12);
      if (used.has(id)) throw Error('Seam id collision');
      used.add(id);
      const covers=[...new Set([...a.covers,...b.covers].filter(c=>c.startsWith('file:')))];
      const left=new Set(files(a)),right=new Set(files(b));
      const edges=data.edges.filter(([x,y])=>(left.has(x)&&right.has(y))||(left.has(y)&&right.has(x)));
      pairs.push({id,kind:'seam',context_parent:root,required:true,roles:['technical'],status:'NOT_RUN',
        covers,depends_on:[a.id,b.id],context_edges:edges,context_hunks:[...a.context_hunks,...b.context_hunks],
        desc:'Check both directions between '+a.id+' and '+b.id+
          ': callers, validation, authorization, side effects, shared state, error propagation, transactions and rollback. Check shared requirements '+a.covers.filter(c=>/^I[0-9]+$/.test(c)).join(',')});
    }
    for (const seam of require('./context-seams').group(root,pairs,group,data,config)) {
      if (seam.context_pairs && used.has(seam.id)) throw Error('Batch id collision');
      used.add(seam.id);
      units.push(seam);
    }
  }
  return {...review,[derived]:true,units,context_cuts:cuts,context_roots:[...children.keys()].map(id=>roots.get(id))};
}

function plan(review,data,config,oversized,initial=[]) {
  const cuts=[...initial];
  let result=expand(review,data,config,cuts);
  const queue=result.units.filter(u=>u.kind!=='seam');
  const counts=new Map();
  for (const u of queue) if (u.context_parent) counts.set(u.context_parent,(counts.get(u.context_parent)||0)+1);
  for (const u of queue) {
    const root=u.context_parent||u.id;
    if ((u.context_depth||0)>=config.context_split_max_depth ||
        (counts.get(root)||1)>=config.context_split_max_children ||
        !oversized(u) || !divide(u,data)) continue;
    counts.set(root,(counts.get(root)||1)+1);
    cuts.push(u.id);
    result=expand(review,data,config,cuts);
    queue.push(...result.units.filter(c=>c.id===u.id+'_c1' || c.id===u.id+'_c2'));
  }
  return result;
}

function prefreeze(review,patch,edges,config) {
  const data=inputs(patch,edges);
  const result=plan(review,data,config,u=>{
    const facts=u.java_review?.semantic||[];
    if (config.split_planner==='delivery') {
      // Conservative lower bound only. The full rendered request is checked
      // once frozen inputs, policy and native schema are available.
      if (!facts.length) return false;
      const presentation=config.semantic_presentation ?? 'legacy';
      const raw=require('./java-business').prompt(u,process.env,presentation);
      const options={config,hybrid:config.semantic_delivery==='hybrid'};
      const next=require('./context-recovery').prepare(raw,u,options);
      const info=measure(next?.prompt||raw,options);
      return info.blocked;
    }
    const cc=require('./context-compaction');
    const semantic=!facts.length ? '' : config.semantic_presentation==='compact_alias'
      ? cc.semanticView(facts,{presentation:'compact_alias'}).text : cc.compact(facts);
    const info=measure(JSON.stringify(u.covers)+semantic,{config});
    return info.effective_limit!=null && info.estimated_input_tokens>info.effective_limit*(u.context_parent ? .8 : 1);
  });
  return {version:1,cuts:result.context_cuts,data:{edges:data.edges,
    anchors:data.anchors.map(({id,path,revision,start,end})=>({id,path,revision,start,end}))}};
}

function load(dir,context,review) {
  const config=context.execution?.context_budget;
  if (!active(config) || review[derived]) return review;
  const binding=context.inputs.find(i=>i.id==='context-plan');
  if (!binding) return review;
  const raw=fs.readFileSync(path.join(dir,binding.snapshot),'utf8');
  if(require('./util').sha256(raw)!==binding.sha256) throw Error('Invalid context plan digest');
  const {data,cuts}=JSON.parse(raw);
  const manifest=readJsonIfExists(path.join(dir,'context-recovery.json'),null);
  if (manifest && (manifest.version!==1 || manifest.context_digest!==context.context_digest ||
      !Array.isArray(manifest.cuts) || !cuts.every((id,i)=>manifest.cuts[i]===id))) throw Error('Invalid context recovery binding');
  const result=expand(review,data,config,manifest?.cuts || cuts);
  if (manifest && manifest.assignment!==assignment(result)) throw Error('Context recovery assignment changed');
  return {...result,context_data:data};
}

function assignment(review) {
  return sha256Value(review.units.map(({status,...rest})=>rest));
}

function advance(dir,context,original,current,jobs,passed,oversized) {
  if (!current.context_data) return null;
  const config=context.execution.context_budget;
  const failed=u=>!u.roles.some(r=>passed.has(u.id+'/'+r)) &&
    (u.roles.some(r=>jobs[u.id+'/'+r]?.context_overflow) || !!oversized?.(u));
  if (!current.units.some(u=>u.kind!=='seam' && failed(u))) return null;
  const next=plan(original,current.context_data,config,failed,current.context_cuts);
  if (next.context_cuts.length===current.context_cuts.length) return null;
  writeJsonAtomic(path.join(dir,'context-recovery.json'),{version:1,context_digest:context.context_digest,
    cuts:next.context_cuts,assignment:assignment(next)});
  return {...next,context_data:current.context_data};
}
module.exports={active,inputs,scopedAnchors,divide,expand,plan,prefreeze,load,advance};
