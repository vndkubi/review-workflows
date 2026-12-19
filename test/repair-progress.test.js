'use strict';
// Seen on apache/camel#31818. The same invalid response and syntax error
// were sent through two indistinguishable repair prompts in V0_1.
const test=require('node:test');
const assert=require('node:assert/strict');
const {scriptedExecutor,tmpDir}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('arw-repeat-');
const {runModelJob}=require('../src/lib/driver');
const {scenario}=require('./fixtures/phase2');
function job(fn,options={}) {
  const {unit,sources,answer}=scenario('boundary',options.claim?'risk':'guard',false);
  const context=sources.context;
  context.context_id='0000000000000001';
  context.execution=options.legacy?{}:{numbered_patch:'context'};
  const good=answer('H1');
  good.hypothesis_verdicts=[];
  const validate=p=>require('../src/lib/validate').validatePacket(p,{unit,sources,role:'technical',items:[],
    requirements:null,expectedDependencyRefs:[]});
  assert.deepEqual(validate(good),[]);
  const executor=scriptedExecutor((p,opts,i)=>fn(i,structuredClone(good),p));
  const env={context,executor,receipts:{},verify:()=>[],log:()=>{},flushReceipts:()=>{},
    sources,runDir:tmpDir('arw-repeat-job-')};
  const spec={label:'T1-technical',outRel:'t1.json',packetRole:'technical',model:'local',unit,
    buildPrompt:repair=>repair?'REPAIR '+repair.previous:'REVIEW',validate:options.validate||validate};
  return {run:()=>runModelJob(env,spec),calls:executor.calls,rows:()=>env.receipts['t1.json']};
}
const raw='{"coverage":[}';
test('repeated syntax errors skip the duplicate repair but allow an independent fresh read without claims',async()=>{
  const j=job((i,p,prompt)=>i===0||prompt.startsWith('REPAIR')?raw:JSON.stringify(p));
  const r=await j.run();
  assert.equal(r.status,'EXECUTED_PASS');
  const rows=j.rows();
  assert.deepEqual(rows.map(x=>x.mode),['full','repair','fresh']);
  assert.equal(rows[1].no_progress.first_attempt,1);
  assert.equal(rows[1].no_progress.skipped,1);
  assert.match(rows[1].no_progress.fingerprint,/^[a-f0-9]{64}$/);
  assert.equal(new Set(j.calls.map(x=>x.prompt)).size,3);
  assert.doesNotMatch(j.calls.at(-1).prompt,/coverage/);
});

test('same diagnostic on a changed draft retains the next repair',async()=>{
  const j=job((i,p)=>i<2?raw+' '.repeat(i):JSON.stringify(p));
  assert.equal((await j.run()).status,'EXECUTED_PASS');
  assert.deepEqual(j.rows().map(x=>x.mode),['full','repair','repair']);
  assert.equal(j.rows().some(x=>x.no_progress),false);
});

test('a repeated invalid packet keeps the original finding protected, even when keys are reordered',async()=>{
  const j=job((i,p)=>JSON.stringify(i?Object.fromEntries(Object.entries(p).reverse()):p),
    {claim:true,validate:()=>['rule unresolved']});
  const r=await j.run();
  assert.equal(r.status,'INCONCLUSIVE');
  assert.deepEqual(j.rows().map(x=>x.mode),['full','repair']);
  assert.equal(j.rows()[1].no_progress.skipped,1);
  assert.ok(r.errors.includes('rule unresolved'));
});

test('a change beyond the five reported errors still counts as progress',async()=>{
  let n=0;
  const j=job((i,p)=>JSON.stringify(p),{claim:true,validate:()=>++n<3?['a','b','c','d','e','remaining '+n]:[]});
  assert.equal((await j.run()).status,'EXECUTED_PASS');
  assert.deepEqual(j.rows().map(x=>x.mode),['full','repair','repair']);
  assert.ok(!j.rows().some(x=>x.no_progress));
});

test('legacy jobs preserve the configured attempt sequence',async()=>{
  const j=job((i,p)=>i<3?raw:JSON.stringify(p),{legacy:true});
  assert.equal((await j.run()).status,'EXECUTED_PASS');
  assert.deepEqual(j.rows().map(x=>x.mode),['full','repair','repair','fresh']);
});

test('a repeated invalid delta never falls back to a full review when repairs remain',async t=>{
  const prev=process.env.ARW_REPAIR_ATTEMPTS;
  t.after(()=>{if(prev===undefined)delete process.env.ARW_REPAIR_ATTEMPTS;else process.env.ARW_REPAIR_ATTEMPTS=prev;});
  process.env.ARW_REPAIR_ATTEMPTS='4';
  const j=job((i,p)=>{
    if(i)return '{"base_hash":"bad","select":[]}';
    p.findings[0].verification.evidence=['E9'];
    return JSON.stringify(p);
  },{claim:true});
  const r=await j.run();
  assert.equal(r.status,'INCONCLUSIVE');
  assert.deepEqual(j.rows().map(x=>x.mode),['full','repair','repair']);
  assert.equal(j.rows()[2].no_progress.first_attempt,2);
  assert.equal(j.rows()[2].no_progress.skipped,2);
  assert.notEqual(j.calls[1].prompt,j.calls[2].prompt);
});
