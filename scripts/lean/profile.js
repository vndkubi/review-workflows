'use strict';
const {findingStage}=require('../../src/lib/eval-yield');
const {jaccard}=require('../../src/lib/eval-stats');
const {hash}=require('./artifacts');

function span(rows) {
  const events=rows.flatMap(({start,end})=>[[start,1],[end,-1]]).sort(([a,i],[b,j])=>a-b||i-j);
  let peak=0,active=0,prev=0,ms=0;
  for (const [time,delta] of events) {
    if (active>0) ms+=time-prev;
    active+=delta;
    peak=Math.max(peak,active);
    prev=time;
  }
  return {ms,peak};
}

function timeline({jobs,c,phases}) {
  const rows=jobs.map(({stage,job,r,unit,calls})=>{
    const end=Date.parse(r.at);
    if (!Number.isFinite(end) || !(r.elapsed_ms>=0) || !r.usage) throw Error('Missing receipt timing or usage');
    return {job,stage,kind:unit?.kind,attempt:r.attempt??1,start:end-r.elapsed_ms,end,
      elapsed_ms:r.elapsed_ms,prompt_bytes:r.prompt_bytes,commands:r.commands,mcp:calls.length,
      input_tokens:r.usage.input_tokens,cached_input_tokens:r.usage.cached_input_tokens,
      output_tokens:r.usage.output_tokens,reasoning:r.usage.reasoning_output_tokens};
  });
  const total=span(rows);
  const slowest=rows.reduce((a,b)=>a.elapsed_ms>b.elapsed_ms?a:b);
  const savings={};
  for (const pct of [10,20,30]) savings[pct]=total.ms-span(rows.map(row=>row===slowest?
    {...row,end:row.end-row.elapsed_ms*pct/100}:row)).ms;
  return {rows,wall_ms:c.wall_ms,union_ms:total.ms,peak:total.peak,remainder_ms:c.wall_ms-total.ms,
    slowest:slowest.job,fixed_start_savings_ms:savings,
    repair_union_delta_ms:total.ms-span(rows.filter(x=>x.attempt===1)).ms,
    phases:Object.fromEntries(Object.entries(phases).map(([k,v])=>[k,v.at]))};
}

function overlap(jobs) {
  const sets=new Map(), requests=new Set(),lines=new Set();
  let n=0,repeated=0,within=0,cross=0;
  for (const {job,stage,calls} of jobs) {
    if (!sets.has(job)) sets.set(job,{stage,rows:new Set(),files:new Set(),symbols:new Set()});
    const local=sets.get(job);
    for (const {tool,args,text,error} of calls) {
      if (error) continue;
      const key=hash(JSON.stringify([tool,args,text]));
      if (requests.has(key)) repeated++;
      requests.add(key);
      if (args.symbol) local.symbols.add(args.symbol);
      if (tool!=='arw_read_lines') continue;
      const file=JSON.stringify([args.revision||'head',args.path]);
      local.files.add(file);
      for (const m of text.matchAll(/^ *(\d+)\| (.*)$/gm)) {
        const id=hash(JSON.stringify([file,m[1],m[2]]));
        n++;
        if (local.rows.has(id)) within++;
        else if (lines.has(id)) cross++;
        lines.add(id);
        local.rows.add(id);
      }
    }
  }
  const pairs=[],list=[...sets];
  for (const [i,[a,x]] of list.entries()) for (const [b,y] of list.slice(i+1)) {
    const pair={a,b};
    for (const k of ['rows','files','symbols'])
      pair[k]=x[k].size+y[k].size?jaccard(x[k],y[k]):null;
    pairs.push(pair);
  }
  return {repeated,read_lines:n,distinct:lines.size,within,cross,pairs};
}

function contribution({c,units}) {
  const labels=[],roots=new Map();
  for (const e of c.details.expected) {
    const root=e.root_cause_id||e.id;
    if (!roots.has(root)) roots.set(root,new Set());
    const stages=new Set();
    if (e.found) {
      for (const id of e.by) stages.add(findingStage(id,units,false));
      if (!stages.size) stages.add('other');
      for (const s of stages) roots.get(root).add(s);
    }
    labels.push({id:e.id,root,stages:[...stages],aliased:e.aliased_by?.length,withdrawn:e.withdrawn_by?.length});
  }
  return {labels,roots:[...roots].map(([id,set])=>({id,stages:[...set]})),
    unlabelled:c.details.findings.filter(f=>f.verdict==='unlabelled').length};
}

function profile(run,problems) {
  const stages=Object.create(null),cases=[];
  for (const item of run.cases) {
    const {key,c,jobs,evidence}=item;
    const time=timeline(item),hits=contribution(item);
    if (time.rows.length!==c.cost.calls) problems.push(key+' call mismatch');
    // scoreCase adds planner tokens and calls but elapsed_ms excludes planning.
    for (const k of ['input_tokens','output_tokens','cached_input_tokens','elapsed_ms'])
      if (time.rows.filter(r=>k!=='elapsed_ms' || r.stage!=='plan').reduce((n,r)=>n+r[k],0)!==c.cost[k]) problems.push(key+' mismatch '+k);
    if (hits.labels.some(x=>x.stages.includes('other'))) problems.push(key+' unknown attribution');
    for (const r of time.rows) {
      const s=stages[r.stage] ||= {calls:0,input_tokens:0,output_tokens:0,cached_input_tokens:0,
        elapsed_ms:0,mcp:0,commands:0,unique_labels:0,unique_roots:0};
      s.calls++;
      for (const k of ['input_tokens','output_tokens','cached_input_tokens','elapsed_ms','mcp','commands'])
        s[k]+=r[k]??0;
    }
    for (const k of ['labels','roots']) for (const {stages:ss} of hits[k])
      if (ss.length===1 && stages[ss[0]]) stages[ss[0]]['unique_'+k]++;
    cases.push({key,time,hits,overlap:overlap(jobs),quotes:evidence.length,gaps:c.verification_gaps});
  }
  return {id:run.id,stages,cases};
}
module.exports={profile,span,timeline,overlap,contribution};
