'use strict';
const {sha256Value}=require('./util');
const {measure}=require('./context-budget');

// Pair membership is fixed independently of grouping. Every bucket contains
// at most three pair IDs and retains both dependency packets for every pair.
function group(root,pairs,leaves,data,config) {
  if(config.seam_batching!=='experimental') return pairs;
  const byId=new Map(leaves.map(u=>[u.id,u]));
  const anchors=new Map(data.anchors.map(a=>[a.id,a]));
  function side(id) {
    const leaf=byId.get(id);
    return {id,files:leaf.covers.filter(c=>c.startsWith('file:')).map(c=>c.slice(5)),
      hunks:leaf.context_hunks.map(h=>anchors.get(h)).filter(Boolean)
        .map(({id,path,start,end,revision})=>({id,path,start,end,revision}))};
  }
  const groups=[];
  function build(batch) {
    const interactions=batch.map(u=>({id:'interaction:'+u.depends_on.join('+'),
      sides:u.depends_on.map(side),edges:u.context_edges}));
    const merge=k=>[...new Set(batch.flatMap(u=>u[k]))];
    return {...batch[0],id:root+'_b'+sha256Value(interactions).slice(0,12),
      covers:merge('covers'),depends_on:merge('depends_on'),context_hunks:merge('context_hunks'),
      context_edges:[],context_pairs:interactions,
      desc:'Check each assigned pair in both directions for callers, validation, authorization, error propagation, transactions, rollback, side effects and shared state. '+batch[0].desc.split('Check shared requirements ').slice(1).map(s=>'Shared requirements '+s).join(' ')};
  }
  // Related pairs are adjacent in the stable sibling order. Preserve space
  // for policy, packet paths and schema. Normal admission still checks bytes.
  let pending=[];
  for (const pair of pairs) {
    const candidate=build([...pending,pair]);
    const info=measure(JSON.stringify(candidate),{config});
    if (pending.length && (pending.length===3 ||
        (info.effective_limit!=null && info.estimated_input_tokens+16000>info.effective_limit))) {
      groups.push(build(pending));
      pending=[];
    }
    pending.push(pair);
  }
  if (pending.length) groups.push(build(pending));
  return groups;
}

function supports(side,evidence) {
  return evidence.some(e=>e.kind==='code' && !e.repo && side.files.includes(e.path) &&
    (!side.hunks.length || side.hunks.some(a=>a.path===e.path && a.revision===(e.revision||'reviewed') &&
      e.start_line<=a.end && e.end_line>=a.start)));
}

function assertPairs(units) {
  const leaves=units.filter(u=>u.kind!=='seam');
  const expected=new Set();
  for(let i=0;i<leaves.length;i++) for(let j=i+1;j<leaves.length;j++)
    expected.add('interaction:'+leaves[i].id+'+'+leaves[j].id);
  for(const seam of units.filter(u=>u.kind==='seam')) {
    const actual=seam.context_pairs||[{id:'interaction:'+seam.depends_on.join('+'),sides:seam.depends_on.map(id=>({id}))}];
    for (const pair of actual) {
      if (!expected.delete(pair.id)||pair.id!=='interaction:'+pair.sides.map(s=>s.id).join('+') ||
          !pair.sides.every(s=>seam.depends_on.includes(s.id))) throw Error('Invalid or duplicate interaction');
    }
  }
  if (expected.size) throw Error('Missing interactions');
}
module.exports={group,supports,assertPairs};
