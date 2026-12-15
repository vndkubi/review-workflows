'use strict';
// Receipt totals and observed MCP payloads describe different quantities.
// No tool content or argument text leaves this module.
const fs=require('node:fs');
const path=require('node:path');
const {sha256,readJsonIfExists}=require('./util');
const {diagnostics}=require('./evidence-integrity');
const valid=n=>Number.isSafeInteger(n)&&n>=0;
const num=n=>valid(n)?n:null;
function stage(r) {
  const l=r.label||'';
  if(l==='preflight')return 'Preflight';
  if(r.planning)return 'Planning';
  if(l.startsWith('rebuttal-'))return 'Rebuttal';
  if(l==='synthesis')return 'Synthesis';
  if(/^V0(?:_|-)/.test(l))return 'Free review';
  if(/^[SF]\d/.test(l))return 'Seam / Flow';
  if(/-business$/.test(l))return 'Business';
  if(/-technical$/.test(l))return 'Technical';
  return 'Other';
}
function attempt(r) {
  if(r.transport_retry||['resume','network_retry','rate_limited'].includes(r.mode))return 'Transport';
  if(r.mode==='repair')return r.completion_mode==='targeted'?'Targeted':'Full repair';
  return r.mode==='fresh'?'Fresh':'Initial';
}
function bucket(){
  return {calls:0,input:0,cached:0,uncached:0,output:0,reasoning:0,elapsed_ms:0,missing:0};
}
function increment(b,row){
  b.calls++;
  if(row.input==null || row.output==null)b.missing++;
  for(const k of ['input','cached','uncached','output','reasoning','elapsed_ms'])
    b[k]=b[k]==null||row[k]==null?null:b[k]+row[k];
}
function summarize(receipts){
  const stages={},attempts={},total=bucket(),retry=bucket();
  const calls=receipts.map(r=>{
    const u=r.usage||{},missing=new Set(r.missing_usage||[]);
    const get=k=>r.turns===0||missing.has(k)?null:num(u[k]);
    const input=get('input_tokens'),hit=get('cached_input_tokens');
    const cached=input!=null&&hit!=null&&hit<=input?hit:null;
    const row={stage:stage(r),attempt:attempt(r),label:r.label,number:r.attempt,mode:r.mode,at:r.at,
      input,cached,uncached:cached==null?null:input-cached,output:get('output_tokens'),reasoning:get('reasoning_output_tokens'),
      elapsed_ms:num(r.elapsed_ms),prompt_bytes:num(r.prompt_bytes),output_bytes:num(r.output_bytes??r.repair_output_bytes),
      rejected:!!r.validation_errors||['syntax','invalid_patch'].includes(r.repair_reason),
      error:r.error_class||r.repair_reason||(r.exit_code?'process':null),
      recovery:r.json_recovery||null,evidence:r.evidence_integrity||[]};
    increment(total,row);
    increment(stages[row.stage]??=bucket(),row);
    increment(attempts[row.attempt]??=bucket(),row);
    if(row.attempt!=='Initial')increment(retry,row);
    return row;
  });
  return {total,stages,attempts,calls,retry_input:retry.input,
    rejected:calls.filter(x=>x.rejected).length,
    recovered:calls.filter(x=>x.recovery?.mode==='on'&&x.recovery.validation_passed).length,
    warnings:calls.flatMap(x=>x.evidence.flatMap(e=>diagnostics(e)
      .filter(d=>d.level!=='info').map(d=>({id:e.id,warning:d.code}))))};
}
function stable(v){
  if(Array.isArray(v))return v.map(stable);
  if(!v||typeof v!=='object')return v;
  return Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])]));
}
function eventStats(text){
  const tools=[];
  let partial=false;
  for(const line of text.split('\n')){
    if(!line.trim())continue;
    try{
      const {type,item:t}=JSON.parse(line);
      if(type!=='item.completed'||t?.type!=='mcp_tool_call')continue;
      const name=/^arw_[a-z0-9_]{1,64}$/.test(t.tool)?t.tool:'other';
      const args=t.arguments||{};
      const key=sha256(JSON.stringify([t.server,t.tool,stable(args)]));
      const bytes=t.result==null?null:Buffer.byteLength(JSON.stringify(t.result.content??t.result.structured_content??t.result));
      const read=name==='arw_read_lines' && typeof args.path==='string' && valid(args.start)&&args.start>0&&valid(args.end)&&args.end>=args.start;
      tools.push({name,key,bytes,...(read?{file:sha256(JSON.stringify([args.repo||'',args.revision||'reviewed',args.path])),start:args.start,end:args.end}:{})});
    }catch{partial=true;}
  }
  return {tools,partial};
}
const cache=new Map();
function loadEvents(base,rel){
  if(!base||!/^attempts\/[a-zA-Z0-9_-]+$/.test(rel))return null;
  const file=path.join(base,rel,'events.jsonl');
  try{
    const stat=fs.statSync(file);
    if(!stat.isFile()||stat.size>32*1024*1024 || !fs.realpathSync(file).startsWith(fs.realpathSync(base)+path.sep))return null;
    const key=file+'|'+stat.size+'|'+stat.mtimeMs;
    if(!cache.has(key)){
      const result=eventStats(fs.readFileSync(file,'utf8'));
      if(cache.size>=128)cache.delete(cache.keys().next().value);
      cache.set(key,result);
    }
    return cache.get(key);
  }catch{return null;}
}
function toolSummary(entries,quotes=[]){
  const groups=new Map(),seen=new Map(),ranges=new Map();
  let cross=0;
  for(const {stage,tools} of entries)for(const t of tools){
    if(!groups.has(t.name))groups.set(t.name,{name:t.name,calls:0,bytes:0,unknown_bytes:0,repeated:0,overlap:0,quoted_reads:0});
    const g=groups.get(t.name);
    g.calls++;
    if(t.bytes==null)g.unknown_bytes++;else g.bytes+=t.bytes;
    const exact=t.file?JSON.stringify([t.file,t.start,t.end]):t.key;
    const prior=seen.get(exact);
    if(prior)g.repeated++;
    if(t.file){
      if(prior?.has(stage==='Technical'?'Free review':'Technical')&&['Technical','Free review'].includes(stage))cross++;
      if(!ranges.has(t.file))ranges.set(t.file,[]);
      const list=ranges.get(t.file);
      if(!prior&&list.some(x=>x.start<=t.end&&t.start<=x.end))g.overlap++;
      list.push(t);
      if(quotes.some(q=>q.file===t.file&&q.start<=t.end&&t.start<=q.end))g.quoted_reads++;
    }
    if(!prior)seen.set(exact,new Set([stage]));else prior.add(stage);
  }
  return {tools:[...groups.values()].sort((a,b)=>b.bytes-a.bytes),cross_reads:cross};
}
function attribution(dir,revision){
  const flat=p=>Object.values(readJsonIfExists(path.join(p,'receipts.json'),{})).flat();
  const plan=path.join(dir,'plan-work');
  const rows=[...flat(plan).map(r=>({...r,planning:true})),...(revision?flat(revision):[])].sort((a,b)=>String(a.at).localeCompare(String(b.at)));
  const report=summarize(rows),entries=[],quotes=[];
  let missing=0;
  for(const [i,r] of rows.entries()){
    const base=r.planning?plan:revision;
    const rel=r.attempt_dir||'attempts/'+String(r.label).replace(/[^A-Za-z0-9_-]/g,'_')+'-'+r.attempt;
    const events=r.label==='preflight'?null:loadEvents(base,rel);
    if(events)entries.push({stage:report.calls[i].stage,tools:events.tools});
    if(r.label!=='preflight'&&(!events||events.partial||valid(r.mcp_calls)&&r.mcp_calls!==events.tools.length))missing++;
    report.calls[i].tools=events?.tools.length??num(r.mcp_calls);
  }
  const v=revision?readJsonIfExists(path.join(revision,'validation.json'),{}):{};
  for(const p of v.artifacts?.packets||[]){
    if(!/^packets\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\.json$/.test(p.path))continue;
    const packet=readJsonIfExists(path.join(revision,p.path),{});
    for(const f of packet.findings||[])for(const e of f.evidence||[])if(e.kind==='code')
      quotes.push({file:sha256(JSON.stringify([e.repo||'',e.revision||'reviewed',e.path])),start:e.start_line,end:e.end_line});
  }
  return {...report,...toolSummary(entries,quotes),incomplete_logs:missing,quotes_available:!!v.artifacts};
}
module.exports={attribution,summarize,eventStats,toolSummary};
