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
function normRev(rev){
  return !rev||rev==='head'?'reviewed':rev;
}
function normPath(p){
  if(typeof p!=='string')return '';
  return p.replace(/\\/g,'/').replace(/^(?:\.\/)+/,'').trim();
}
function mcpFailed(t){
  return t?.status==='failed'||t?.result?.isError===true||t?.result?.is_error===true||t?.error!=null;
}
// Keep offsets into the existing hashed requests. A number reuses the whole
// range, [index,start,end] records a different interval. Never cache source text.
function receivedRange(q,item,index,batch){
  if(item?.status==='ERROR')return 'ERROR';
  if(index==null||q.repo||typeof item?.text!=='string')return null;
  if(batch&&item.status==='TRUNCATED'&&item.text===''&&item.next_start===q.start)return 'EMPTY';
  const text=item.text,cut=text.indexOf('\n');
  if(cut<0)return null;
  const m=/^(.+) \((head|base)\) lines (\d+)-(\d+) of (\d+):( \[N\|code\])?$/.exec(text.slice(0,cut));
  if(!m||normPath(q.path)!==m[1]||(q.revision===undefined?'head':q.revision)!==m[2])return null;
  const [start,end,total]=m.slice(3,6).map(Number);
  if(![start,end,total].every(Number.isSafeInteger)||start<1||start>end||end>total||end-start>=150)return null;
  if((batch&&q.start>total)||start!==Math.min(total,q.start))return null;
  const target=Math.min(total,q.end);
  if(end>target)return null;
  if(batch&&(end<target?item.status!=='TRUNCATED'||item.next_start!==end+1:item.status!=='OK'||item.next_start!==undefined))return null;

  // Validate every line prefix without allocating a string per source line.
  let offset=cut+1;
  for(let line=start;line<=end;line++){
    let bar=offset+m[4].length;
    if(m[6]){
      bar=offset;
      while(bar-offset<16&&text.charCodeAt(bar)>=48&&text.charCodeAt(bar)<=57)bar++;
    }
    if(text[bar]!=='|'||(!m[6]&&text[bar+1]!==' '))return null;
    let j=bar,num=line;
    do{
      if(--j<offset||text.charCodeAt(j)!==48+num%10)return null;
      num=Math.floor(num/10);
    }while(num);
    if(m[6]&&j!==offset)return null;
    while(j>offset)if(text[--j]!==' ')return null;
    const next=text.indexOf('\n',offset);
    if((next<0)!==(line===end))return null;
    offset=next+1;
  }
  return start===q.start&&end===q.end?index:[index,start,end];
}
function receivedRanges(t,slots){
  const text=t.result?.content?.[0]?.text;
  if(t.server!=='arw_graph'||t.status!=='completed'||mcpFailed(t)||typeof text!=='string')return null;
  if(t.tool==='arw_read_lines')return [receivedRange(t.arguments,{text},slots[0],false)];
  const qs=t.arguments.requests;
  let rows;
  try{rows=JSON.parse(text)?.results;}catch{return null;}
  if(!Array.isArray(rows)||rows.length!==qs.length)return null;
  const ordered=[];
  for(const row of rows){
    const i=row?.index;
    if(!Number.isInteger(i)||i<0||i>=qs.length||ordered[i])return null;
    ordered[i]=row;
  }
  return qs.map((q,i)=>receivedRange(q,ordered[i],slots[i],true));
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
      const args=t.arguments&&typeof t.arguments==='object'&&!Array.isArray(t.arguments)?t.arguments:{};
      const key=sha256(JSON.stringify([t.server,t.tool,stable(args)]));
      const bytes=t.result==null?null:Buffer.byteLength(JSON.stringify(t.result.content??t.result.structured_content??t.result));
      const failed=mcpFailed(t);
      if(name==='arw_read_lines'){
        const p=normPath(args.path);
        const read=!failed&&p.length>0&&valid(args.start)&&args.start>0&&valid(args.end)&&args.end>=args.start;
        const entry=read?{file:sha256(JSON.stringify([args.repo||'',normRev(args.revision),p])),start:args.start,end:args.end}:null;
        const received=receivedRanges(t,read?[0]:[]);
        tools.push({name,key,bytes,received,logical_reads:read?1:0,reads:entry?[entry]:[],...(entry||{})});
      }else if(name==='arw_read_batch'){
        const validEnv=!failed&&Object.keys(args).every(k=>k==='requests')&&Array.isArray(args.requests)&&args.requests.length>=1&&args.requests.length<=4;
        const reads=[],slots=[];
        if(validEnv){
          for(const [i,r] of args.requests.entries()){
            if(!r||typeof r!=='object'||Array.isArray(r))continue;
            if(!Object.keys(r).every(k=>k==='path'||k==='start'||k==='end'||k==='revision'))continue;
            const p=normPath(r.path);
            if(!p||!valid(r.start)||r.start<=0||!valid(r.end)||r.end<r.start)continue;
            if(r.revision!==undefined&&r.revision!=='head'&&r.revision!=='base')continue;
            slots[i]=reads.length;
            reads.push({file:sha256(JSON.stringify(['',normRev(r.revision),p])),start:r.start,end:r.end});
          }
        }
        const received=validEnv?receivedRanges(t,slots):null;
        tools.push({name,key,bytes,received,logical_reads:validEnv?args.requests.length:0,reads});
      }else{
        tools.push({name,key,bytes,logical_reads:0});
      }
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
    if(!groups.has(t.name))groups.set(t.name,{name:t.name,calls:0,logical_reads:0,bytes:0,unknown_bytes:0,repeated:0,overlap:0,quoted_reads:0});
    const g=groups.get(t.name);
    g.calls++;
    g.logical_reads+=t.logical_reads||0;
    if(t.bytes==null)g.unknown_bytes++;else g.bytes+=t.bytes;
    const reads=Array.isArray(t.reads)?t.reads:(t.file?[t]:[]);
    if(reads.length){
      for(const r of reads){
        const exact=JSON.stringify([r.file,r.start,r.end]);
        const prior=seen.get(exact);
        if(prior)g.repeated++;
        if(prior?.has(stage==='Technical'?'Free review':'Technical')&&['Technical','Free review'].includes(stage))cross++;
        if(!ranges.has(r.file))ranges.set(r.file,[]);
        const list=ranges.get(r.file);
        if(!prior&&list.some(x=>x.start<=r.end&&r.start<=x.end))g.overlap++;
        list.push(r);
        if(quotes.some(q=>q.file===r.file&&q.start<=r.end&&r.start<=q.end))g.quoted_reads++;
        if(!prior)seen.set(exact,new Set([stage]));else prior.add(stage);
      }
    }else{
      const prior=seen.get(t.key);
      if(prior)g.repeated++;
      if(!prior)seen.set(t.key,new Set([stage]));else prior.add(stage);
    }
  }
  return {tools:[...groups.values()].sort((a,b)=>b.bytes-a.bytes),cross_reads:cross};
}
function returnedSummary(entries,quotes=[]){
  const counts={unknownCalls:0,unknownItems:0,empty:0,error:0,ranges:0,lines:0},received=[];
  for(const {stage,tools} of entries){
    const items=[];
    for(const t of tools){
      if(t.name!=='arw_read_lines'&&t.name!=='arw_read_batch')continue;
      if(!t.received){counts.unknownCalls++;continue;}
      const reads=[];
      for(const v of t.received){
        if(v==null){counts.unknownItems++;continue;}
        if(v==='ERROR'){counts.error++;continue;}
        if(v==='EMPTY'){counts.empty++;continue;}
        const r=Array.isArray(v)?{file:t.reads[v[0]].file,start:v[1],end:v[2]}:t.reads[v];
        reads.push(r);
        counts.ranges++;
        counts.lines+=r.end-r.start+1;
      }
      if(reads.length)items.push({name:t.name,reads});
    }
    if(items.length)received.push({stage,tools:items});
  }
  const {tools,cross_reads}=toolSummary(received,quotes);
  return {...counts,cross_reads,tools:tools.map(({name,repeated,overlap,quoted_reads})=>({name,repeated,overlap,quoted_reads}))};
}
function receiptAttempts(base, planning=false) {
  const receipts=readJsonIfExists(path.join(base,'receipts.json'),{});
  return Object.entries(receipts).flatMap(([output,list])=>list.map(r=>({
    ...r,output,planning,
    attempt_dir:r.attempt_dir||(r.attempt==null?null:'attempts/'+String(r.label||output).replace(/[^A-Za-z0-9_-]/g,'_')+'-'+r.attempt)
  })));
}

// Older runs can have several receipts for one directory after a restart.
// Its surviving log cannot establish which call produced it. Preserve the
// receipt counters, but never assign those observed events to any call.
function sharedAttempts(paths) {
  const first=new Map(), shared=new Set();
  paths.forEach((file,i)=>{
    if(!file)return;
    const normalized=path.normalize(file);
    const key=process.platform==='win32'?normalized.toLowerCase():normalized;
    if(first.has(key)) {
      shared.add(first.get(key));
      shared.add(i);
    } else first.set(key,i);
  });
  return shared;
}

function reviewAttempts(dir,revision) {
  const rows=[...receiptAttempts(path.join(dir,'plan-work'),true),...(revision?receiptAttempts(revision):[])]
    .sort((a,b)=>String(a.at).localeCompare(String(b.at)));
  const shared=sharedAttempts(rows.map(r=>r.attempt_dir?path.join(r.planning?'plan-work':'review',r.attempt_dir):null));
  return {rows,shared};
}

function attribution(dir,revision,snapshot=reviewAttempts(dir,revision)){
  const plan=path.join(dir,'plan-work');
  const {rows,shared}=snapshot;
  const report=summarize(rows),entries=[],quotes=[];
  let missing=0;
  for(const [i,r] of rows.entries()){
    const base=r.planning?plan:revision;
    const events=r.label==='preflight'||shared.has(i)?null:loadEvents(base,r.attempt_dir);
    if(events)entries.push({stage:report.calls[i].stage,tools:events.tools});
    if(r.label!=='preflight'&&(!events||events.partial||valid(r.mcp_calls)&&r.mcp_calls!==events.tools.length))missing++;
    report.calls[i].tools=events?.tools.length??num(r.mcp_calls);
    if(shared.has(i)&&valid(r.mcp_calls))report.calls[i].toolsFromReceipt=true;
  }
  const v=revision?readJsonIfExists(path.join(revision,'validation.json'),{}):{};
  for(const p of v.artifacts?.packets||[]){
    if(!/^packets\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\.json$/.test(p.path))continue;
    const packet=readJsonIfExists(path.join(revision,p.path),{});
    for(const f of packet.findings||[])for(const e of f.evidence||[])if(e.kind==='code')
      quotes.push({file:sha256(JSON.stringify([e.repo||'',normRev(e.revision),normPath(e.path)])),start:e.start_line,end:e.end_line});
  }
  return {...report,...toolSummary(entries,quotes),returned:returnedSummary(entries,quotes),incomplete_logs:missing,quotes_available:!!v.artifacts};
}
module.exports={attribution,summarize,eventStats,toolSummary,returnedSummary,reviewAttempts,receiptAttempts,sharedAttempts};
