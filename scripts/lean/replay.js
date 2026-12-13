'use strict';
const {performance} = require('node:perf_hooks');
const {compact,decode,variants} = require('./compact');
const {createHandler} = require('../../src/lib/mcp-graph-server');
const {mulberry32} = require('../../src/lib/eval-stats');
const {inside} = require('./artifacts');
const fs=require('node:fs'), path=require('node:path');
const bytes=Buffer.byteLength;
const sum=(xs,f)=>xs.reduce((n,x)=>n+f(x),0);
const grep = x=>x.tool==='arw_scoped_grep' && !x.error;

function percentiles(times) {
  const sorted=times.slice().sort((a,b)=>a-b);
  const p=q=>sorted[Math.ceil(q*sorted.length)-1]??null;
  return {n:times.length,p50:p(.5),p95:p(.95),p99:p(.99)};
}

function simulate(calls,getLength) {
  // Text-only scenarios. A burst of started events is not necessarily a model turn.
  const groups=calls.filter(x=>x.group!=null).map(x=>x.group);
  if (groups.length!==calls.length) return null;
  const last=Math.max(0,...groups);
  const total=cap=>sum(calls,x=>getLength(x)*Math.min(cap,last-x.group+1));
  return {once:total(1),two_groups:total(2),retained:total(Infinity)};
}

function measure(cases,encodings) {
  const calls=cases.flatMap(x=>x.jobs.flatMap(j=>j.calls));
  const selected=calls.filter(grep);
  const tools=Object.create(null);
  for (const x of calls) {
    const t=tools[x.tool] ||= {calls:0,bytes:0,errors:0,truncated:0};
    t.calls++; t.bytes+=bytes(x.text); t.errors+=Number(x.error);
    t.truncated+=Number(x.text.includes('(truncated at '));
    x.outputs={original:x.text};
    for (const v of variants) {
      const candidate=grep(x)?compact(x.text,v):{format:'original',text:x.text};
      if (decode(candidate)!==x.text) throw Error('Round-trip mismatch');
      x.outputs[v]=candidate.text;
    }
  }
  const summary={};
  for (const [metric,length] of Object.entries({bytes,...encodings})) {
    const values={};
    const cache=new Map();
    const size=text=>{
      if (!cache.has(text)) cache.set(text,length(text));
      return cache.get(text);
    };
    for (const variant of ['original',...variants]) {
      const count=x=>size(x.outputs[variant]);
      const scenario={once:0,two_groups:0,retained:0};
      let complete=true;
      const by_case=cases.map(({key,c,jobs})=>{
        let total=0,grep_total=0;
        for (const {calls} of jobs) {
          const s=simulate(calls,count);
          if (!s) complete=false;
          else for (const k in scenario) scenario[k]+=s[k];
          total+=sum(calls,count);
          grep_total+=sum(calls.filter(grep),count);
        }
        return {key,case:c.id,total,grep:grep_total};
      });
      values[variant]={total:sum(calls,count),grep:sum(selected,count),
        smaller:selected.filter(x=>count(x)<size(x.text)).length,
        larger:selected.filter(x=>count(x)>size(x.text)).length,
        simulated:complete?scenario:null,by_case};
    }
    summary[metric]=values;
  }
  return {tools,summary,grep_responses:selected.length,roundtrips:selected.length*variants.length};
}

// Time response formatting separately from git. Warm the same inputs and rotate order.
function micro(texts,rounds=100) {
  const rng=mulberry32(42), data={};
  const formats=['original',...variants];
  for (const v of formats) data[v]={samples:[],cpu_ms:0,wall_ms:0};
  let guard=0;
  for (let i=-20;i<rounds;i++) {
    const order=formats.slice();
    for (let k=order.length-1;k>0;k--) {
      const j=Math.floor(rng()*(k+1));
      [order[k],order[j]]=[order[j],order[k]];
    }
    for (const v of order) {
      const cpu=process.cpuUsage(),start=performance.now();
      for (const text of texts) {
        const t=performance.now();
        const out=v==='original'?text:compact(text,v).text;
        guard+=out.length;
        if (i>=0) data[v].samples.push(performance.now()-t);
      }
      if (i>=0) {
        const dt=process.cpuUsage(cpu);
        data[v].wall_ms+=performance.now()-start;
        data[v].cpu_ms+=(dt.user+dt.system)/1000;
      }
    }
  }
  return {guard,rounds,warmup:20,ms:Object.fromEntries(formats.map(v=>{
    const {samples,...rest}=data[v];
    return [v,{...percentiles(samples),...rest}];
  }))};
}

// Optional local replay, restricted to trusted clones below the explicit root.
// Only the fixed read-only grep tool is invoked. No execution of recorded commands.
function integration(cases,repoRoot,evalRoot,limit=6) {
  const stats=[],seen=new Set();
  const {quoteStats}=require('../../src/lib/eval-measure');
  const anchors={quotes:0,unchecked:0,fabricated:0};
  const paths=cases.map(({c,jobs,evidence})=>{
    const def=JSON.parse(fs.readFileSync(inside(evalRoot,'cases/'+c.id+'.json'),'utf8'));
    const checkout=inside(repoRoot,path.relative(repoRoot,def.repo));
    if (c.inputs.head!==def.head || !/^[0-9a-f]{40}$/.test(def.head)) throw Error('Pinned head required');
    if (c.inputs.base!==def.base || !/^[0-9a-f]{40}$/.test(def.base)) throw Error('Pinned base required');
    const checks=quoteStats({dir:checkout,base:def.base,head:def.head},[{evidence}]);
    for (const k in anchors) anchors[k]+=checks[k];
    if (checks.quotes!==evidence.length) throw Error('Missing evidence quote');
    return {id:c.id,checkout,head_sha:def.head,calls:jobs.flatMap(j=>j.calls).filter(grep)};
  });
  for (const {id,checkout,head_sha,calls} of paths) {
    if (seen.has(id)) continue;
    seen.add(id);
    const handler=createHandler({checkout,head_sha});
    for (const x of calls.slice(0,limit)) {
      for (let i=0;i<3;i++) {
        const t=performance.now();
        const res=handler({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'arw_scoped_grep',arguments:x.args}}).result;
        const ms=performance.now()-t;
        const text=res.content[0].text;
        const timing={original:ms};
        for (const v of variants) {
          const start=performance.now();
          compact(text,v);
          timing[v]=ms+performance.now()-start;
        }
        stats.push({id,pass:i,match:!res.isError && text===x.text,timing});
      }
    }
  }
  const result={anchors,samples:stats.length,mismatches:stats.filter(x=>!x.match).length};
  for (const key of ['first','repeat']) {
    const rows=stats.filter(x=>x.match && (key==='first')===(x.pass===0));
    result[key]=Object.fromEntries(['original',...variants].map(v=>[v,percentiles(rows.map(x=>x.timing[v]))]));
  }
  return result;
}
module.exports={measure,micro,integration,grep,percentiles,simulate};
