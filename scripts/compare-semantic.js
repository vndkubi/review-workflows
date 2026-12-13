'use strict';
// Compare multisets. IDs include revision-local fact keys and can legitimately
// change when extraction improves. Keep multiplicity and source coordinates.
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function changeKey(c){
  const point=f=>f?[f.file,f.line,f.operation,f.condition,f.target,f.symbol?.replace(/@\d+$/,''),f.expression,f.object_key,f.field]:null;
  return JSON.stringify([c.file,c.method,c.category,point(c.base),point(c.head)]);
}
function subtract(a,b){
  const counts=new Map();
  for(const c of b){const key=changeKey(c);counts.set(key,(counts.get(key)||0)+1);}
  return a.filter(c=>{
    const key=changeKey(c),n=counts.get(key);
    if(!n)return true;
    counts.set(key,n-1);return false;
  });
}
// A compiler can enrich the same site with new binding or expression
// information. Keep both records for manual inspection. Never pair ambiguous sites.
function partition(before,after){
  const removed=subtract(before,after),added=subtract(after,before);
  function index(list){
    const map=new Map();
    for(const c of list){
      const site=f=>f?[f.file,f.line,f.symbol?.replace(/@\d+$/,'')]:null;
      const k=JSON.stringify([c.method,c.category,site(c.base),site(c.head)]);
      map.set(k,map.has(k)?null:c);
    }
    return map;
  }
  const prior=index(removed),next=index(added),matched=new Set(),updated=[];
  for(const [key,x] of prior){
    const y=next.get(key);
    if(!x||!y||(x.object_key&&y.object_key&&x.object_key!==y.object_key))continue;
    matched.add(x);matched.add(y);updated.push({before:x,after:y});
  }
  return {added:added.filter(x=>!matched.has(x)),removed:removed.filter(x=>!matched.has(x)),updated};
}
function median(list){
  const v=list.slice().sort((a,b)=>a-b),mid=Math.floor(v.length/2);
  return v.length%2?v[mid]:(v[mid]+v[mid-1])/2;
}
function compareResults(before,after){
  if(!same(before.config,after.config)||before.split!==after.split||before.scope!==after.scope)
    throw Error('Incompatible benchmark settings');
  const index=new Map(after.rows.map(r=>[r.id,r]));
  if(!before.rows.length||before.rows.length!==index.size||index.size!==after.rows.length||
    new Set(before.rows.map(r=>r.id)).size!==index.size)throw Error('Different case sets');
  const rows=before.rows.map(a=>{
    const b=index.get(a.id);
    if(!b||a.head!==b.head||a.base!==b.base)throw Error('Unpaired revision '+a.id);
    if(a.blocked||b.blocked)return {id:a.id,blocked:true,baseline:a.reason,candidate:b.reason};
    if(!a.scope_hash||a.scope_hash!==b.scope_hash)throw Error('Different files '+a.id);
    const pairs={};
    for(const key of ['files','methods','initializers','index_ms','diff_ms','behavior_ms','total_ms','peak_node_rss_kb','semantic_gaps','bytes','callers','readers','behavior_changes'])
      pairs[key]=[a[key],b[key]];
    return {id:a.id,base:a.base,head:a.head,...pairs,changes:[a.changes.length,b.changes.length],
      counts:[a.counts,b.counts],mapping:[a.mapping,b.mapping],gaps:[a.gaps,b.gaps],
      ...partition(a.changes,b.changes)};
  });
  const metrics={};
  if(!rows.some(r=>r.blocked))for(const key of ['total_ms','peak_node_rss_kb']){
    const values=[0,1].map(i=>rows.map(r=>r[key][i]));
    const medians=values.map(median);
    const delta=100*(medians[1]/medians[0]-1);
    metrics[key]={median:medians,max:values.map(v=>Math.max(...v)),delta_pct:+delta.toFixed(2),
      within_budget:delta<=(key==='total_ms'?20:25)};
  }
  return {baseline:before.tool,candidate:after.tool,scope:before.scope,config:before.config,metrics,rows};
}
module.exports={compareResults};
