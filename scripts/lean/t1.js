'use strict';
const {performance}=require('node:perf_hooks');
const {percentiles}=require('./replay');

function parse(x) {
  if (x.tool!=='arw_read_lines'||x.error) return null;
  const {path,revision='head'}=x.args;
  const [header,...body]=x.text.split('\n');
  const prefix=path+' ('+revision+') lines ';
  if (!header.startsWith(prefix)) return null;
  const m=/^(\d+)-(\d+) of \d+:$/.exec(header.slice(prefix.length));
  if (!m || !body.length || body.length!==+m[2]-m[1]+1) return null;
  const rows=[];
  for (const line of body) {
    const r=/^ *(\d+)\| (.*)$/u.exec(line);
    if (!r || +r[1]!==+m[1]+rows.length) return null;
    rows.push({line,num:+r[1],key:JSON.stringify([path,revision,+r[1],r[2]])});
  }
  return {header,rows,path,revision};
}

// Use only pre-review changed ranges. Findings never guide the selection.
function narrow(p,changed) {
  if (p.revision!=='head'||p.rows.length<100) return p.rows;
  const lo=p.rows[0].num,hi=p.rows.at(-1).num;
  const matches=changed.filter(x=>x.path===p.path && x.lines?.[0]<=hi && x.lines[1]>=lo);
  if (matches.length!==1) return p.rows;
  const [a,b]=matches[0].lines;
  if (!Number.isInteger(a)||!Number.isInteger(b)||a<lo||b>hi||a>b) return p.rows;
  return p.rows.filter(r=>r.num>=a-5 && r.num<=b+5);
}

function replay(calls,changed) {
  const seen=new Map();
  return calls.map((x,i)=>{
    const p=parse(x);
    const base={tool:x.tool,original:x.text,range:x.text,reuse:x.text,wideCeiling:x.text,repeatCeiling:x.text};
    if (!p) return base;
    const {rows,header}=p;
    const retained=narrow(p,changed);
    if (rows.length>=100) base.wideCeiling='';
    if (retained.length<rows.length)
      base.range=[header,'[subset '+retained[0].num+'-'+retained.at(-1).num+']',...retained.map(r=>r.line)].join('\n');
    let repeated=0;
    const fresh=[],parts=[];
    for (const row of rows) {
      const ref=seen.get(row.key);
      if (ref!==undefined) {
        repeated++;
        const last=parts.at(-1);
        if (last?.ref===ref) last.end=row.num;
        else parts.push({ref,start:row.num,end:row.num});
      } else {
        seen.set(row.key,i+1);
        fresh.push(row.line);
        parts.push({line:row.line});
      }
    }
    if (repeated) {
      base.repeatCeiling=fresh.join('\n');
      const text=[header,...parts.map(r=>r.line??('[MCP #'+r.ref+' lines '+r.start+'-'+r.end+']'))].join('\n');
      if (Buffer.byteLength(text)<Buffer.byteLength(x.text)) base.reuse=text;
    }
    return {...base,p,retained,repeated};
  });
}

function audit(jobs,changed,evidence,encoders) {
  const outputs=jobs.map(j=>replay(j.calls,changed));
  const totals={attempts:jobs.length,input:0,cache:0,retryInput:0,resumeInput:0,repairInput:0,stalls:0,checks:jobs[0].unit.checks.length,
    calls:0,reads:0,unparsed:0,wide:0,narrowed:0,new:0,partial:0,full:0,lines:0,duplicates:0,
    rangeLost:0,quotes:evidence.length,covered:0,lostQuotes:0};
  const tools=Object.create(null),metrics={};
  const keys=['original','range','reuse','wideCeiling','repeatCeiling'];
  for (const m of Object.keys(encoders))
    metrics[m]=Object.fromEntries(keys.map(k=>[k,{once:0,two:0,retained:0}]));
  const before=new Set(),after=new Set();
  for (const [i,j] of jobs.entries()) {
    const u=j.r.usage;
    totals.input+=u.input_tokens;
    totals.cache+=u.cached_input_tokens;
    if (j.r.mode!=='full') totals.retryInput+=u.input_tokens;
    if (j.r.mode==='resume') totals.resumeInput+=u.input_tokens;
    if (j.r.mode==='repair') totals.repairInput+=u.input_tokens;
    if (j.r.error_class==='stall') totals.stalls++;
    const last=Math.max(0,...j.calls.map(x=>x.group));
    for (const [k,out] of outputs[i].entries()) {
      totals.calls++;
      const weight=last-j.calls[k].group+1;
      if (out.tool==='arw_read_lines') totals.reads++;
      if (out.p) {
        const {rows}=out.p;
        totals.lines+=rows.length;
        totals.duplicates+=out.repeated;
        totals[out.repeated===0?'new':out.repeated===rows.length?'full':'partial']++;
        if (rows.length>=100) totals.wide++;
        if (out.range!==out.original) totals.narrowed++;
        for (const r of rows) before.add(r.key);
        for (const r of out.retained) after.add(r.key);
      } else if (out.tool==='arw_read_lines') totals.unparsed++;
      for (const [m,count] of Object.entries(encoders)) {
        for (const key of keys) {
          const n=count(out[key]),t=metrics[m][key];
          t.once+=n;
          t.two+=n*Math.min(2,weight);
          t.retained+=n*weight;
          if (key==='original' && m==='o200k_base') {
            const tool=tools[out.tool]??={once:0,retained:0,calls:0};
            tool.once+=n;tool.retained+=n*weight;tool.calls++;
          }
        }
      }
    }
  }
  totals.rangeLost=before.size-after.size;
  const locations=set=>new Set([...set].map(s=>JSON.stringify(JSON.parse(s).slice(0,3))));
  const old=locations(before),now=locations(after);
  for (const e of evidence) {
    const covers=set=>{
      for(let n=e.start_line;n<=e.end_line;n++)
        if (!set.has(JSON.stringify([e.path,e.revision||'head',n]))) return false;
      return true;
    };
    if (covers(old)) {
      totals.covered++;
      if (!covers(now)) totals.lostQuotes++;
    }
  }
  return {totals,metrics,tools};
}

function timing(items) {
  const ms=[];
  for (let i=-10;i<50;i++) for (const {jobs,changed} of items) for(const j of jobs) {
    if (!j.calls.length) continue;
    const t=performance.now();
    replay(j.calls,changed);
    if (i>=0) ms.push(performance.now()-t);
  }
  return percentiles(ms);
}
module.exports={audit,replay,parse,timing};
