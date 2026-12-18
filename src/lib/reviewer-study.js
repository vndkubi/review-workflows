'use strict';
// Cumulative, explicitly requested experiments. Missing counters stay unknown.
const profiles=['A1','B1','B2','B3','B4','B5','B6','B7','B7.1','B7.2','B7.3','B7.4','B7.5','B7.5.1'];
const compact=profile=>enabled(profile,'B7.1');
const usesRecords=profile=>profile==='B7'||compact(profile);
function enabled(profile,stage) {
  return profiles.includes(stage) && profiles.indexOf(profile)>=profiles.indexOf(stage);
}

// The selected study is frozen in reviewer-snapshot or task-benchmark.
// Keep the shared execution manifest identical for isolated task comparisons.
function options(profile, execution={}) {
  return enabled(profile,'B7.4') ? {json_recovery:'on',mcp_compaction:'grep'} :
    {json_recovery:execution.json_recovery||'off',mcp_compaction:execution.mcp_compaction||'off'};
}

function metrics(calls,phases) {
  function count(c,k) {
    const n=c.usage?.[k]??c[k];
    return Number.isSafeInteger(n) && n>=0 && !c.missing_usage?.includes(k) &&
      !(k==='input_tokens' && c.missingInput) ? n : null;
  }
  const sum=k=>calls.every(c=>count(c,k)!=null)?calls.reduce((n,c)=>n+count(c,k),0):null;
  const input=sum('input_tokens'), cached=sum('cached_input_tokens'), output=sum('output_tokens');
  return {phases_ms:phases,attempts:calls.length,retries:calls.length-new Set(calls.map(c=>c.label)).size,
    failed:calls.filter(c=>c.status!=='returned').length,worker_ms:sum('elapsed_ms'),mcp_calls:sum('mcp_calls'),
    input,cached,output,reasoning:sum('reasoning_output_tokens'),
    fresh_input:input!=null && cached!=null && input>=cached?input-cached:null,
    known_tokens:calls.reduce((n,c)=>n+(count(c,'input_tokens')||0)+(count(c,'output_tokens')||0),0),
    total_tokens:input!=null && output!=null?input+output:null};
}
// Keep risk bands and lane positions. A larger number of frozen obligations
// breaks ties. No observed completion times or provider responses are inputs.
function schedule(jobs) {
  const bins=new Map();
  const load=u=>(u.covers?.length||0)+(u.impacts?.length||0)+(u.checks?.length||0)+
    (u.leads?.length||0)+(u.chunks||[]).reduce((n,g)=>n+(g.sites?.length||0)+Math.ceil(g.lines/100),0);
  const ordered=jobs.slice();
  jobs.forEach(({unit:u},i)=>{
    if(u.vote || u.effort_boost || !(u.hunt || u.chunks)) return;
    const band=Math.floor(Math.log2(Math.max(1,u.risk||0)));
    const key=[u.hunt?'hunt':'files',u.kind,band,jobs[i].required].join('/');
    if(!bins.has(key)) bins.set(key,[]);
    bins.get(key).push(i);
  });
  for(const indices of bins.values()) {
    const sorted=indices.map(i=>jobs[i]).sort((a,b)=>load(b.unit)-load(a.unit));
    indices.forEach((index,i)=>{ordered[index]=sorted[i];});
  }
  return ordered;
}
// Comparison only. The full plan digest still protects every field.
function fingerprint(snapshot,units) {
  const {remote,base,files,scope}=snapshot;
  const tasks=units.map(({status,study,impacts=[],...unit})=>({
    ...unit,impacts:impacts.map(({boundary,...edge})=>edge)
  }));
  return require('./util').sha256Value([remote.repo,remote.pr,remote.head,remote.target,base,files,scope,tasks]);
}
// Receipts distinguish a logical repair from a transport retry. A repair
// is charged to the rejection that triggered it, even when it also fails.
function repairMetrics(receipts,label) {
  if(!receipts) return null;
  const repairs=[],groups=new Map();
  let transportRetries=0;
  let recovered=0,notes=0,reusedNotes=0,checks=0,issues=0,checkErrors=0,failures=0,missing=0;
  function cause(prev) {
    if(!prev) return 'unknown';
    const r=prev.repair_reason;
    if(['syntax','semantic','evidence','placeholder','invalid_patch','reviewer_rows'].includes(r)) return r;
    const error=prev.errors?.[0]||'';
    if(/does not exist at head/.test(error)) return 'path';
    if(/evidence|quote/i.test(error)) return 'evidence';
    return prev.validation_errors?'validation':'other';
  }
  for(const rows of Object.values(receipts)) {
    let prev;
    if(!Array.isArray(rows)) continue;
    for(const r of rows) {
      if(!r || label && label!==r.label) continue;
      if(r.transport_retry && ['resume','network_retry','rate_limited'].includes(r.transport_mode)) transportRetries++;
      if(r.caller_precheck===null) missing++;
      checks+=r.caller_precheck?.calls||0;
      issues+=r.caller_precheck?.issues||0;
      checkErrors+=r.caller_precheck?.errors||0;
      if(r.validation_errors || r.errors?.length) failures++;
      if(r.output_sha256 && !r.validation_errors) {
        if(r.reviewer_path_recovered || r.reviewer_viewpoint_path || (r.json_recovery?.mode==='on' && r.json_recovery.validation_passed)) recovered++;
        if(r.scoped_repair?.kind==='caller_notes') notes++;
        reusedNotes+=r.notes_resolved||0;
      }
      if((r.logical_mode||r.mode)==='repair' && !r.transport_retry) {
        const reason=cause(prev);
        if(!groups.has(reason)) groups.set(reason,[]);
        groups.get(reason).push(r);
        repairs.push(r);
      }
      if(!r.transport_retry || r.errors?.length || r.output_sha256) prev=r;
    }
  }
  function totals(rows) {
    const m=metrics(rows,{});
    return {calls:rows.length,accepted:rows.filter(r=>r.output_sha256 && !r.validation_errors).length,
      tokens:m.total_tokens,fresh_input:m.fresh_input,worker_ms:m.worker_ms};
  }
  return {...totals(repairs),transportRetries,recovered,notes,reusedNotes,checks,issues,checkErrors,missing,failures,
    reasons:Array.from(groups,([reason,rows])=>({reason,...totals(rows)}))};
}
module.exports={repairMetrics,options,compact,usesRecords,enabled,metrics,schedule,fingerprint};
