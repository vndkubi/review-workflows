'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const {classifyError,summarizeEvents}=require('../src/lib/codex');
test('provider context rejection takes precedence over generic config',()=>{
  assert.equal(classifyError('invalid_request_error context_length_exceeded'),'context_overflow');
  assert.equal(classifyError('429 rate limit'),'rate_limit');
  assert.notEqual(classifyError('max_output_tokens exceeded'),'context_overflow');
  assert.deepEqual(summarizeEvents(JSON.stringify({type:'turn.failed',error:{code:'context_length_exceeded'}})).errors,['context_length_exceeded']);
});
test('loose job never retries a rejected input or accepts partial output',async t=>{
  const workDir=fs.mkdtempSync(path.join(os.tmpdir(),'context-'));
  t.after(()=>fs.rmSync(workDir,{recursive:true,force:true}));
  let calls=0;
  const r=await require('../src/lib/loose-job').runLooseJob({workDir,label:'spec',buildPrompt:()=>'abc',validate:()=>[],executor:async()=>{calls++;return {ok:false,error_class:'context_overflow',output:'{}'}}});
  assert.equal(calls,1);
  assert.equal(r.blocked,true);
});

const {settings,measure}=require('../src/lib/context-budget');
test('admission respects cap, reserve, unicode, unknown and resume',()=>{
  const config=settings({ARW_CONTEXT_GUARD:'enforce',ARW_CONTEXT_WINDOW_TOKENS:'100',ARW_CONTEXT_OUTPUT_RESERVE:'10',ARW_CONTEXT_OVERHEAD_TOKENS:'5'});
  assert.equal(measure('123',{config}).effective_limit,65);
  assert.equal(measure('123'.repeat(65),{config}).decision,'WARN');
  assert.equal(measure('123'.repeat(65),{config,schema:{}}).blocked,true);
  assert.equal(measure('abc',{config,resume:true}).decision,'UNKNOWN');
  assert.equal(measure('abc',{config:settings({})}).decision,'UNKNOWN');
  assert.equal(measure('x'.repeat(400),{config:settings({ARW_CONTEXT_MAX_INPUT_TOKENS:'1'})}).blocked,false);
  for(const tokens of [32000,128000,256000,1000000,3000000]){
    assert.equal(measure('abc'.repeat(tokens)+'!',{config:{...config,context_window_tokens:0,context_max_input_tokens:tokens}}).blocked,true);
  }
});

test('review guard preserves observe prompt, rejects oversized requests before reservation',async t=>{
  const {runModelJob}=require('../src/lib/driver');
  const runDir=fs.mkdtempSync(path.join(os.tmpdir(),'guard-'));
  t.after(()=>fs.rmSync(runDir,{recursive:true,force:true}));
  const payload='payload'.repeat(30);
  const calls=[];
  const env={runDir,log:()=>{},verify:()=>[],flushReceipts:()=>{},receipts:{},
    context:{context_id:'aaaa',source:{checkout:'.'}},
    executor:async args=>{calls.push(args.prompt);return {ok:false,error_code:'context_length_exceeded',output:'{}'}}};
  const spec={label:'review',outRel:'a.json',buildPrompt:()=>payload,validate:()=>[]};
  const old={...process.env};
  t.after(()=>{process.env=old});
  process.env.ARW_CONTEXT_MAX_INPUT_TOKENS='5';
  process.env.ARW_CONTEXT_GUARD='enforce';
  assert.equal((await runModelJob(env,spec)).status,'INCONCLUSIVE');
  assert.deepEqual(calls,[]);
  assert.deepEqual(env.receipts,{});
  process.env.ARW_CONTEXT_GUARD='observe';
  assert.equal((await runModelJob(env,spec)).status,'INCONCLUSIVE');
  assert.deepEqual(calls,[payload]);
  assert.equal(env.receipts['a.json'][0].context_budget.decision,'OVERSIZED');
  assert.equal(env.inflight,0);
});
test('paired judges leave overflowing pairs unscored',async()=>{
  const {judgePairwise}=require('../src/lib/eval-judge');
  const r=await judgePairwise([{id:'x',a:{},b:{}}],{judgeModel:'judge',executor:async()=>({error_class:'context_overflow',output:'{"winner":"A"}'})});
  assert.equal(r.results[0].winner,null);
  assert.equal(r.audit_passed,false);
});

test('Copilot structured context error beats 400, custom executor may throw a provider code',async()=>{
  const {classifyCopilot,summarizeCopilotEvents}=require('../src/lib/copilot');
  const err=summarizeCopilotEvents(JSON.stringify({type:'session.error',data:{code:'context_length_exceeded',statusCode:400}}));
  assert.equal(classifyCopilot(err),'context_overflow');
  const {direct}=require('../src/lib/context-budget');
  const res=await direct(async()=>{throw Object.assign(Error('invalid request'),{code:'context_length_exceeded'})},{prompt:'x'});
  assert.equal(res.error_class,'context_overflow');
  await assert.rejects(direct(async()=>{throw Error('disk read failure')},{prompt:'x'}),/disk read failure/);
});
