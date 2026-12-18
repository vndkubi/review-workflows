'use strict';
// Cumulative, explicitly requested experiments. Missing counters stay unknown.
const profiles=['A1','B1','B2','B3','B4','B5','B6','B7','B7.1','B7.2','B7.3'];
const compact=profile=>enabled(profile,'B7.1');
const usesRecords=profile=>profile==='B7'||compact(profile);
function enabled(profile,stage) {
  return profiles.includes(stage) && profiles.indexOf(profile)>=profiles.indexOf(stage);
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
module.exports={compact,usesRecords,enabled,metrics,schedule,fingerprint};
