'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const java = require('../src/lib/java-business');
const matrix = require('../scripts/java-review-matrix');
const flags = require('../src/lib/java-capabilities');
const parsed = lines => [{path:'Sample.java',hunks:[{lines:lines.map((text,i)=>({type:'+',text,new_line:i+1}))}]}];

test('pilot keeps old E3 as control and isolates the two additional flags', () => {
  const [a,b] = matrix.cells('pilot-improvement');
  assert.equal(a.name,'E3');
  assert.equal(b.name,'E3plus');
  assert.deepEqual(Object.keys(b.env).filter(k=>a.env[k]!==b.env[k]),['ARW_JAVA_ASYNC_ORDERING','ARW_JAVA_REBUTTAL_FOLLOWUP']);
  assert.throws(()=>flags.features({ARW_JAVA_BUSINESS_CHECKS:'off',ARW_JAVA_ASYNC_ORDERING:'on'}), /BUSINESS/);
});

// Seen on keycloak/keycloak#40940: a reader can outlive the assertion.
test('concurrency questions include completion evidence and stay scoped', () => {
  for (const [start,end] of [['new Thread(task).start();','worker.join();'],['CompletableFuture.runAsync(task);','future.get();'],['source.flatMap(f);','source.concatMap(f);'],['@Async','@Asynchronous'],['ManagedExecutorService executor;','executor.submit(task);']]) {
    const data = {checks:[],edges:[],ordering:java.ordering(parsed([start,end,'assertTrue(ok);']))};
    const units = [{covers:['file:Sample.java']},{covers:['file:Other.java']}];
    java.attach(units,data);
    assert.match(java.prompt(units[0]), /Sample.java/);
    assert.match(java.prompt(units[0]), /"line":2/);
    assert.equal(java.prompt(units[1]),'');
  }
  assert.deepEqual(java.ordering(parsed(['assertTrue(ok);'])),[]);
});

test('only unresolved Java rebuttals get a targeted second look', () => {
  const finding={evidence:[{kind:'code',path:'A.java'}]};
  const answer={verdict:'UNRESOLVED',defense_attempted:'[GATES reachable=unknown concrete_harm=yes]'};
  assert.match(java.followup(finding,answer,[]),/reachable/);
  assert.equal(java.followup(finding,{...answer,verdict:'FINDING_WITHDRAWN'},[]),'');
  assert.equal(java.followup({evidence:[]},answer,[]),'');
});

// Seen on Anuken/Mindustry#12594: four flags changed together.
test('four anchors in a single PR do not outweigh a different PR', () => {
  const {quality}=require('../src/lib/java-pilot');
  const rows=[{id:'a',details:{expected:Array.from({length:4},(_,i)=>({id:String(i),root_cause_id:'r',found:true}))}},
    {id:'b',details:{expected:[{id:'b',found:false}]}},{id:'clean',details:{expected:[]}}];
  assert.deepEqual(quality(rows),{positive:2,full:1,macro:0.5,roots:2,root_recall:0.5});
});
test('an unresolved answer gets one validated follow-up and both receipts', async () => {
  const {tmpDir} = require('./helpers');
  const runDir = tmpDir('arw-ordering-');
  const {runModelJob} = require('../src/lib/driver');
  const prompts=[];
  let validations=0;
  const env={runDir,context:{context_id:'one',context_digest:'digest',source:{checkout:runDir}},
    executor:async ({prompt})=>{
      prompts.push(prompt);
      return {ok:true,output:'{"verdict":"UNRESOLVED"}',exit_code:0,elapsed_ms:1,usage:{input_tokens:3,output_tokens:1},model:'fake'};
    },log:()=>{},receipts:{},flushReceipts:()=>{},sources:{},verify:()=>[]};
  const result=await runModelJob(env,{label:'check',outRel:'check.json',buildPrompt:()=> 'base',
    validate:()=>{validations++;return [];},followup:()=> 'trace caller'});
  assert.equal(result.value.verdict,'UNRESOLVED');
  assert.deepEqual(prompts,['base','base\ntrace caller']);
  assert.equal(validations,2);
  assert.equal(env.receipts['check.json'].filter(r=>r.followup_requested).length,1);
});

test('pilot decision needs complete evidence and respects cost limits', () => {
  const {verdict}=require('../scripts/java-pilot-report');
  const a={recall:.75,macro:.625,root_recall:.6,full:2,precision:.75,tokens:100,p95_ms:100,alarms:2,invalid:0,gaps:0};
  const b={...a,recall:.875,macro:.75,full:3,root_recall:.8};
  assert.equal(verdict(a,b,[]),'PILOT_IMPROVED');
  assert.equal(verdict(a,a,[]),'NO_MEASURED_GAIN');
  assert.equal(verdict(a,b,['missing pair']),'INCONCLUSIVE');
  assert.equal(verdict(a,{...b,precision:null},[]),'INCONCLUSIVE');
  for (const change of [{lost:1},{tokens:116},{p95_ms:121},{alarms:3},{precision:.74},{invalid:1}])
    assert.equal(verdict(a,{...b,...change},[]),'REGRESSION');
});

test('pilot adjudication groups duplicate findings per PR and leaves precision open on blanks', () => {
  const {metrics}=require('../scripts/java-pilot-report');
  const ev=require('../src/lib/eval');
  const findings=[{id:'F1'},{id:'F2'},{id:'F3'}];
  const c={id:'p',clean:false,complete:true,status:'EXECUTED_PASS',verification_gaps:0,
    evidence:{final:{quotes:3,fabricated:0,unchecked:0}},cost:{input_tokens:200},wall_ms:50,
    details:{expected:[],findings}};
  const answers=new Map();
  const card={id:'a',cases:[c]};
  const key=id=>JSON.stringify(['a','p',id]);
  answers.set(key('F1'),{value:'tp',group:'issue'});
  answers.set(key('F2'),{value:'tp',group:'issue'});
  assert.equal(metrics(ev,card,answers,[]).precision,null);
  answers.set(key('F3'),{value:'fp',id:'B3'});
  assert.equal(metrics(ev,card,answers,[]).precision,.5);
  const missing=[];
  answers.set(key('F2'),{value:'fp',group:'issue'});
  metrics(ev,card,answers,missing);
  assert.match(missing.join(' '),/conflicting/);
});

test('pilot fingerprints change with labels and revision, experimental flags remain opt-in',()=>{
  const ev=require('../src/lib/eval');
  const row={id:'x',base:'b',head:'h',expected:[{id:'A'}]};
  assert.notEqual(ev.corpusDigest([row]),ev.corpusDigest([{...row,head:'y'}]));
  assert.notEqual(ev.corpusDigest([row]),ev.corpusDigest([{...row,expected:[{id:'B'}]}]));
  const {ARW_JAVA_ANALYSIS_LEVEL,...switches}=flags.settings({});
  assert.equal(ARW_JAVA_ANALYSIS_LEVEL,'diff');
  for(const [key,value] of Object.entries(switches)) {
    assert.equal(value,/_(CAPABILITIES|SEMANTIC_GRAPH|BUSINESS_CHECKS|SEMANTIC_CONTEXT)$/.test(key)?'on':'off',key);
  }
  const e3=matrix.cells('development').at(-1);
  assert.equal(flags.features(e3.env).ordering,false);
  assert.equal(flags.features(e3.env).followup,false);
});
