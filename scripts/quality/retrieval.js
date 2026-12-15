'use strict';
const fs=require('node:fs');
const readline=require('node:readline');
const crypto=require('node:crypto');
const {inside,hash}=require('../lean/artifacts');

// Stream one attempt at a time. Never retain MCP source or count reuse between
// isolated workers as free. A missing log is a gap, not a zero-byte read.
async function retrieval(attempts,labels=[]) {
  const result={attempts:attempts.length,missing:0,lines:0,within:0,bytes:0,repeated_bytes:0,hashes:[]};
  for(const {folder,rel,count,stage} of attempts) {
    if(!rel){result.missing++;continue;}
    try {
      const observed=new Set();
      const seen=new Set(),digest=crypto.createHash('sha256');
      let calls=0,lines=0,within=0,bytes=0,repeated=0;
      const stream=fs.createReadStream(inside(folder,rel+'/events.jsonl'));
      stream.on('data',b=>digest.update(b));
      for await(const line of readline.createInterface({input:stream,crlfDelay:Infinity})) {
        if(!line.trim()) continue;
        const {type,item}=JSON.parse(line);
        if(type!=='item.completed'||item?.type!=='mcp_tool_call') continue;
        calls++;
        const a=item.arguments;
        if(item.tool!=='arw_read_lines'||item.error||item.result?.isError||!a?.path) continue;
        for(const block of item.result?.content||[]) for(const m of (block.text||'').matchAll(/^ *(\d+)\| (.*)$/gm)) {
          if(!a.repo&&a.revision!=='base') for(const {trace:t} of labels){
            if(t?.paths.includes(a.path)&&t.lines&&Number(m[1])>=t.lines[0]&&Number(m[1])<=t.lines[1]) observed.add(t);
          }
          const k=hash(JSON.stringify([a.repo,a.revision||'head',a.path,m[1],m[2]]));
          const n=Buffer.byteLength(m[0]);
          if(seen.has(k)){within++;repeated+=n;}
          seen.add(k);
          lines++;
          bytes+=n;
        }
      }
      if(calls!==count){result.missing++;continue;}
      for(const trace of observed){
        trace.source_reads='MCP_LINE_RETURNED';
        (trace.read_stages??=[]).push(stage);
      }
      result.hashes.push(digest.digest('hex'));
      result.lines+=lines;
      result.within+=within;
      result.bytes+=bytes;
      result.repeated_bytes+=repeated;
    } catch {result.missing++;}
  }
  result.status=result.missing||!result.attempts?'UNKNOWN':'OBSERVED';
  return result;
}
module.exports={retrieval};
