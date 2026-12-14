'use strict';
// Offline only. Never execute a recorded tool request or persist source text.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {transform,decode} = require('../src/lib/mcp-compaction');
const {collect,hash,inside} = require('./lean/artifacts');
const {summarize} = require('../src/lib/token-attribution');
const out = '_study/phase4-d3/';
const bytes = Buffer.byteLength;
const modes = ['off','grep','read','both'];
const targets = ['arw_scoped_grep','arw_read_lines'];
const sources = [], issues = [], rows = new Map(), totals = new Map();
const integrity = {comparisons:0,changed:0,losses:0,larger:0,quotes:0,available:0,retained:0};
const enc = process.argv.includes('--tokens') ? require('js-tiktoken').getEncoding('o200k_base') : null;
const tokens = s=>enc ? enc.encode(s,[],[]).length : null;
const save = (file,obj)=>fs.writeFileSync(out+file+'.json',JSON.stringify(obj,null,2)+'\n');
function read(file) {
  const buf=fs.readFileSync(file);
  sources.push({file:path.relative('runs',file).replaceAll('\\','/'),sha256:hash(buf)});
  return buf.toString('utf8');
}
function json(file){return JSON.parse(read(file));}
function bucket(map,fields) {
  const key=JSON.stringify(fields);
  if(!map.has(key))map.set(key,{...fields,calls:0,errors:0,changed:0,original:0,sent:0,
    json_before:0,json_after:0,proxy_before:enc?0:null,proxy_after:enc?0:null,times:[],fallbacks:{}});
  return map.get(key);
}
function finish(row) {
  const {times,...rest}=row;
  times.sort((a,b)=>a-b);
  const pct=p=>times.length?times[Math.ceil(times.length*p)-1]/1000:null;
  return {...rest,reduction:row.original?1-row.sent/row.original:0,p50_us:pct(.5),p95_us:pct(.95),p99_us:pct(.99)};
}
function quoteKeys(quotes) {
  return quotes.filter(q=>q.kind==='code'&&!q.repo&&q.quote).map(q=>({
    path:q.path,rev:q.revision==='base'?'base':'head',start:q.start_line,end:q.end_line,
    text:q.quote.replace(/\r\n/g,'\n').replace(/\n$/,''),
  }));
}
// Conservative quote check: a complete verbatim match within a single response,
// at the recorded revision, file and line numbers. Never infer from overlap.
function available(call,text,quotes,found) {
  const lines=text.split('\n');
  if(call.tool===targets[1]){
    const header=lines.shift();
    const m=/^(.+) \((base|head)\) lines (\d+)-(\d+) of \d+:$/.exec(header);
    if(!m)return;
    for(const [i,q] of quotes.entries()) {
      if(q.path!==m[1]||q.rev!==m[2]||q.start<+m[3]||q.end>+m[4])continue;
      const part=lines.slice(q.start-m[3],q.end-m[3]+1);
      if(part.map(s=>s.replace(/^ *\d+\| /,'')).join('\n')===q.text)found.add(i);
    }
  } else if(call.tool===targets[0]) {
    for(const [i,q] of quotes.entries()){
      if(q.rev!=='head')continue;
      const code=q.text.split('\n');
      if(code.length!==q.end-q.start+1)continue;
      if(code.every((s,j)=>[':', '-'].some(sep=>lines.includes(q.path+sep+(q.start+j)+sep+s))))found.add(i);
    }
  }
}
function replay(repo,profile,jobs,evidence) {
  const quotes=quoteKeys(evidence), before=new Set(), after=modes.map(()=>new Set());
  integrity.quotes+=quotes.length;
  for(const {stage,calls} of jobs)for(const call of calls){
    const {tool,text,error}=call;
    const target=targets.includes(tool);
    const payload=s=>bytes(JSON.stringify([{type:'text',text:s}]));
    const original=bytes(text),wire=payload(text),cost=tokens(text);
    const cache=new Map([[text,cost]]);
    if(!error&&target)available(call,text,quotes,before);
    for(const [i,mode] of modes.entries()){
      const start=process.hrtime.bigint();
      const result=transform(tool,text,mode,error);
      const elapsed=Number(process.hrtime.bigint()-start);
      const decoded=decode(result);
      assert.ok(decoded===text,'lossy MCP response');
      const sent=bytes(result.text),wireAfter=payload(result.text);
      assert.ok(sent<=original && wireAfter<=wire,'larger MCP response');
      if(!error&&target)available(call,decoded,quotes,after[i]);
      if(!cache.has(result.text))cache.set(result.text,tokens(result.text));
      integrity.comparisons++;
      if(text!==result.text)integrity.changed++;
      for(const b of [bucket(totals,{repo,profile,mode}),bucket(rows,{repo,profile,stage,tool,mode})]){
        b.calls++; b.errors+=Number(error); b.changed+=Number(text!==result.text);
        b.original+=original; b.sent+=sent; b.json_before+=wire; b.json_after+=wireAfter;
        if(enc){b.proxy_before+=cost;b.proxy_after+=cache.get(result.text);}
        if(result.reason!=='disabled'){
          b.times.push(elapsed);
          if(result.reason)b.fallbacks[result.reason]=(b.fallbacks[result.reason]||0)+1;
        }
      }
    }
  }
  for(const found of after)assert.deepEqual(found,before);
  integrity.available+=before.size;
  integrity.retained+=after[3].size;
}
function pilot(profile) {
  const camel=profile.startsWith('live');
  const repo=camel?'Camel':'Mindustry';
  const d='runs/'+profile+'/prs/'+(camel?'apache__camel__31818':'local__mind12594__476844');
  const r=inside(path.resolve(d),'review/revisions/'+json(d+'/review/context.json').context_id);
  const evidence=[];
  for(const ref of json(r+'/validation.json').artifacts.packets){
    const raw=read(inside(r,ref.path));
    assert.equal(hash(raw),ref.sha256);
    for(const f of JSON.parse(raw).findings)evidence.push(...f.evidence);
  }
  const jobs=[],seen=new Set();
  for(const receipt of Object.values(json(r+'/receipts.json')).flat().reverse()){
    const dir=receipt.attempt_dir;
    if(!dir || seen.has(dir)){
      issues.push({profile,dir,reason:dir?'duplicate attempt path':'missing path',expected:receipt.mcp_calls});
      continue;
    }
    seen.add(dir);
    if(!fs.existsSync(path.join(r,dir,'events.jsonl'))){
      issues.push({profile,dir,reason:'missing events',expected:receipt.mcp_calls});
      continue;
    }
    const calls=[];
    for(const line of read(inside(r,dir+'/events.jsonl')).split('\n')){
      if(!line.trim())continue;
      const {item,type}=JSON.parse(line);
      if(type!=='item.completed'||item?.type!=='mcp_tool_call')continue;
      const content=item.result?.content;
      if(content?.length!==1||typeof content[0]?.text!=='string'){
        issues.push({profile,dir,reason:'missing or multipart text'});continue;
      }
      calls.push({tool:item.tool,text:content[0].text,error:Boolean(item.error||item.result.isError)});
    }
    if(calls.length!==receipt.mcp_calls)issues.push({profile,dir,reason:'count mismatch',expected:receipt.mcp_calls,actual:calls.length});
    jobs.push({stage:summarize([receipt]).calls[0].stage,calls});
  }
  replay(repo,profile,jobs,evidence);
}
async function main(){
  fs.mkdirSync(out,{recursive:true});
  for(const profile of ['evidence-ab-p3','evidence-ab-a1','evidence-ab-a2','evidence-ab-b2','live-camel-31818'])pilot(profile);
  const dir='evals/java-study/runs';
  const ids=fs.existsSync(dir)?fs.readdirSync(dir).filter(x=>/-java-pilot-improvement-E3(plus)?$/.test(x)):[];
  if(ids.length){
    const {runs,problems}=await collect(dir,ids);
    issues.push(...problems);
    for(const run of runs){
      sources.push({run:run.id,hashes:run.hashes});
      for(const c of run.cases)replay(c.c.id,run.id,c.jobs,c.evidence);
    }
  }else issues.push('lean corpus unavailable');
  const matrix=[...totals.values()].map(finish);
  const groups=[...rows.values()].map(finish);
  const cell=x=>'"'+String(typeof x==='object'&&x?JSON.stringify(x):x??'').replace(/^[=+@-]/,"'$&").replaceAll('"','""')+'"';
  const keys=Object.keys(groups[0]);
  fs.writeFileSync(out+'tool-breakdown.csv',[keys,...groups.map(g=>keys.map(k=>g[k]))].map(r=>r.map(cell).join(',')).join('\n')+'\n');
  save('matrix',matrix);
  save('baseline',{node:process.version,proxy:enc?'o200k_base':null,sources,issues,original:matrix.filter(r=>r.mode==='off')});
  save('integrity',integrity);
  console.log(integrity,issues.length,'issues');
  console.table(matrix.filter(r=>r.mode==='both'&&!ids.includes(r.profile)).map(({profile,calls,original,sent,reduction})=>({profile,calls,original,sent,reduction})));
}
main().catch(e=>{console.error(e);process.exitCode=1;});
