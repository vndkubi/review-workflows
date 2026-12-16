'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {tmpDir}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('arw-compact-');
delete process.env.ARW_SEMANTIC_PRESENTATION;
const facts=Array.from({length:100},(_,i)=>({id:String(i),kind:'GUARD',line:i+1,file:'src/path/to/LongClass.java',
  method:'approveTransaction',resolution:'UNRESOLVED',origins:[['src/path/to/LongClass.java',5,'Transaction']],execution:'UNKNOWN',laterSourceReads:Array(30).fill(5)}));
const unit={java_review:{ids:[],links:[],semantic:facts}};
const prompt=require('../src/lib/java-business').prompt(unit);
test('lossless table preserves order, duplicates, nested objects and missing values',()=>{
  const {encode,decode,compact}=require('../src/lib/context-compaction');
  const original=[...facts,facts[0],{id:'missing',extra:{$:2},origins:[null,'abc']}];
  assert.deepEqual(decode(encode(original)),original);
  assert.ok(compact(original).length<JSON.stringify(original).length*.75);
  assert.equal(compact([{id:'1'}]),'[{"id":"1"}]');
});
test('overflow recovery starts fresh, charges both calls and verifies both boundaries',async()=>{
  const {runModelJob}=require('../src/lib/driver');
  let verified=0;
  const calls=[];
  const env={runDir:tmpDir('arw-recover-'),context:{context_id:'cafe',source:{checkout:'.'}},
    log:()=>{},verify:()=>{verified++;return []},receipts:{},flushReceipts:()=>{},
    executor:async args=>{
      calls.push(args);
      return calls.length===1 ? {ok:false,error_class:'context_overflow',usage:{input_tokens:20},thread_id:'first'} :
        {ok:true,output:'{}',usage:{input_tokens:10}};
    }};
  const spec={unit,label:'review',outRel:'p.json',buildPrompt:()=>prompt,validate:()=>[]};
  process.env.ARW_CONTEXT_GUARD='enforce';
  const r=await runModelJob(env,spec);
  assert.equal(r.status,'EXECUTED_PASS');
  assert.equal(verified,4);
  assert.equal(calls.length,2);
  assert.equal(calls[1].resumeThreadId,undefined);
  assert.ok(calls[1].prompt.length<calls[0].prompt.length);
  assert.equal(env.inflight,0);
  assert.equal(env.receipts['p.json'].length,2);
  assert.equal(env.receipts['p.json'][1].context_budget.recovery_attempt,1);
});

test('MCP cursor binds filter and digest, missing and oversized facts are explicit',()=>{
  const fs=require('node:fs'),path=require('node:path');
  const file=path.join(tmpDir('arw-mcp-sem-'),'facts.json');
  const raw=JSON.stringify([...facts,{id:'big',method:'big',data:'X'.repeat(20000)}]);
  fs.writeFileSync(file,raw);
  const handler=require('../src/lib/mcp-graph-server').createHandler({head_sha:'abc',semantic_json:file,semantic_digest:require('../src/lib/util').sha256(raw)});
  const get=args=>handler({id:1,method:'tools/call',params:{name:'arw_semantic_get',arguments:args}}).result;
  const read=args=>JSON.parse(get(args).content[0].text);
  assert.deepEqual(read({id:'0'}).facts,[facts[0]]);
  const first=read({file:facts[0].file});
  assert.ok(first.next_cursor);
  assert.ok(read({file:facts[0].file,cursor:first.next_cursor}).records.length);
  assert.equal(get({symbol:facts[0].method,cursor:first.next_cursor}).isError,true);
  assert.equal(get({file:'../../missing'}).isError,true);
  assert.equal(read({id:'big'}).records[0].omitted,true);
  fs.writeFileSync(file,'[]');
  assert.equal(get({id:'0'}).isError,true);
});
test('hybrid optional support requires MCP, required facts stay inline',()=>{
  const {candidates}=require('../src/lib/context-recovery');
  assert.equal(candidates(prompt,unit,{hybrid:false}).at(-1).delivery,'compact');
  const hybrid=candidates(prompt,unit,{hybrid:true}).at(-1);
  assert.equal(hybrid.delivery,'hybrid');
  assert.match(hybrid.prompt,/arw_semantic_get/);
  const required={java_review:{...unit.java_review,semantic:facts.map(f=>({...f,required:true}))}};
  const p=require('../src/lib/java-business').prompt(required);
  assert.equal(candidates(p,required,{hybrid:true}).at(-1).delivery,'compact');
});

test('provider recovery is bounded even with many validator repairs and a resumable thread',async t=>{
  const {runModelJob}=require('../src/lib/driver');
  const old={...process.env};
  t.after(()=>{process.env=old});
  process.env.ARW_CONTEXT_GUARD='enforce';
  process.env.ARW_REPAIR_ATTEMPTS='8';
  process.env.ARW_CONTEXT_MAX_RECOVERY='1';
  const calls=[];
  const env={runDir:tmpDir('arw-cap-'),context:{context_id:'feed',source:{checkout:'.'}},
    log:()=>{},verify:()=>[],receipts:{},flushReceipts:()=>{},
    executor:async args=>{
      calls.push(args);
      return {ok:false,error_class:'context_overflow',usage:{input_tokens:123},thread_id:'rejected',output:'{}'};
    }};
  const spec={unit,label:'review',outRel:'p.json',buildPrompt:()=>prompt,validate:()=>[]};
  const r=await runModelJob(env,spec);
  assert.equal(r.status,'INCONCLUSIVE');
  assert.equal(calls.length,2);
  assert.ok(calls.every(c=>!c.resumeThreadId));
  assert.equal(env.receipts['p.json'].length,2);
  assert.equal(env.inflight,0);
  process.env.ARW_MAX_CALLS='1';
  env.receipts={};
  calls.length=0;
  assert.equal((await runModelJob(env,spec)).status,'BUDGET_EXCEEDED');
  assert.equal(calls.length,1);
  assert.equal(env.inflight,0);
});
test('an oversized repair is blocked even if the first call is below the limit',async t=>{
  const old={...process.env};
  t.after(()=>{process.env=old});
  process.env.ARW_CONTEXT_GUARD='enforce';
  process.env.ARW_CONTEXT_MAX_INPUT_TOKENS='50';
  const env={runDir:tmpDir('arw-repair-cap-'),context:{context_id:'cafe',source:{checkout:'.'}},
    log:()=>{},verify:()=>[],receipts:{},flushReceipts:()=>{},
    executor:async()=>({ok:true,output:'{}',usage:{input_tokens:1000001}})};
  const result=await require('../src/lib/driver').runModelJob(env,{label:'repair',outRel:'r.json',
    buildPrompt:repair=>repair?'abc'.repeat(60):'small',validate:()=>['invalid']});
  assert.equal(result.status,'INCONCLUSIVE');
  assert.equal(env.receipts['r.json'].length,1);
  assert.equal(env.receipts['r.json'][0].context_budget.peak_context_tokens,null);
});
