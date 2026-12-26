'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {sha256Value,writeJsonAtomic}=require('../src/lib/util');
const {validationDigest}=require('../src/lib/artifacts');
const {contract,evidence,tree}=require('./fixtures/paired-benchmark');
const b=require('../scripts/autonomous/benchmark');
const {verdict}=require('../scripts/autonomous/paired-stats');
const {capture}=require('../scripts/autonomous/capture');

function sample(changes={},kind='simulation') {
  const files=new Map();
  function put(x) {
    const hash=sha256Value(x);
    files.set(hash,x);
    return {hash,file:hash+'.json'};
  }
  const read=r=>files.get(r.hash);
  const c=contract(put,changes);
  const i={id:'trial',scope:b.scope(c),b0:tree('original'),best:tree('best'),candidate:tree('candidate'),contractHash:sha256Value(c)};
  i.tools=Object.fromEntries(['b0','best','candidate'].map(a=>[a,require('../src/lib/util').sha256(i[a])]));
  const d=evidence(c,i,put,kind);
  const objects=Object.fromEntries(['measurement','traces','offline','assurance','labels'].map(k=>[k,read(d[k])]));
  return {c,i,d,read,put,...objects,run:()=>b.evaluate(c,d,i,read)};
}

for (const model of ['gpt-6-luna','deepseek-flash']) {
  test(model+' alone supports four arms, paired order and separate estimates',()=>{
    const s=sample({model});
    const tasks=b.plan(s.c,s.i).rows;
    assert.equal(tasks.length,240);
    assert.deepEqual([...new Set(tasks.map(x=>x.model))],[model]);
    assert.deepEqual(tasks.slice(0,4).map(x=>x.arm),['basic','b0','best','candidate']);
    assert.deepEqual(tasks.slice(120,124).map(x=>x.arm),['candidate','best','b0','basic']);
    const out=s.run();
    assert.equal(out.decision,'KEEP');
    assert.equal(out.frontier,'NOT_EVALUATED');
    assert.equal(out.crossModel,'NOT_EVALUATED');
    const {incremental,architecture,cumulative}=out.metrics;
    assert.equal(incremental.clusters,30);
    assert.equal(incremental.metrics.tokens.delta,0.2);
    assert.notEqual(architecture.metrics.tokens.delta,incremental.metrics.tokens.delta);
    assert.equal(cumulative.metrics.cost.delta,0.2);
    assert.deepEqual(s.run(),out);
    const packet=b.blind(s.traces);
    assert.equal(packet.length,240);
    assert.ok(packet.every(p=>!('arm' in p || 'run' in p || 'model' in p || 'elapsedMs' in p)));
    const report=b.render(s.c,s.d,s.i,out);
    for (const arm of ['A','B','C']) assert.ok(report.includes('D so với '+arm));
    assert.match(report,/NOT_EVALUATED/);
  });
}

test('locked primary and margins, equality at the limit, no tolerance or rounding',()=>{
  const {c}=sample();
  const m=Object.fromEntries(['precision','recall','completion','stability'].map(k=>[k,{lo:-c.policy.margins[k],hi:0.01}]));
  m.tokens={lo:0.05,hi:0.12};
  assert.equal(verdict(c,{metrics:m}).decision,'KEEP');
  m.precision.lo=-0.020001;
  assert.equal(verdict(c,{metrics:m}).decision,'INCONCLUSIVE');
  m.precision.lo=-0.02;
  m.tokens.lo=0.04999999;
  assert.equal(verdict(c,{metrics:m}).decision,'INCONCLUSIVE');
  m.tokens.hi=0.04999999;
  assert.equal(verdict(c,{metrics:m}).decision,'DISCARD');
  m.precision.hi=0.03;
  assert.equal(verdict(c,{metrics:m},true).decision,'NOT_EVALUATED');
  m.precision.hi=0.01;
  assert.equal(verdict(c,{metrics:m},true).decision,'NOT_EVALUATED');
  for(const patch of [{primary:'latency',minimum:0.099},{minimum:0.049},{primary:'cost'},
    {model:'UNKNOWN'},{policy:{...c.policy,margins:{...c.policy.margins,recall:0.021}}}])
    assert.throws(()=>b.validate({...c,...patch}),/G01/);
});

test('paired precision at the permitted minus two points uses counts before division',()=>{
  const {interval}=require('../scripts/autonomous/paired-stats');
  const row=tp=>({tp,reported:100,expected:100,complete:1,findings:[],tokens:20,cost:4,latency:3});
  const pairs=Array.from({length:30},(_,j)=>({repo:String(j),control:[row(72)],candidate:[row(70)]}));
  const stats=interval(pairs,{draws:2000,seed:42,stability:false,minClusters:30,cluster:'pr'});
  assert.equal(stats.metrics.precision.delta,-0.02);
  assert.equal(stats.metrics.precision.lo,null,'zero-width CI is still inconclusive');
  assert.equal(stats.metrics.recall.delta,-0.02);
});

test('holdout approval, labels, cluster count and zero denominators fail closed',()=>{
  const s=sample({workload:'approved-spec'});
  assert.ok(s.c.cases.every(x=>x.spec));
  const pilot=s.read(s.c.pilot);
  pilot.cases[0]=s.c.cases[0];
  assert.throws(()=>s.run(),/G04/);
  const r=sample({workload:'repository'});
  assert.ok(r.c.cases.every(x=>x.base===null));
  const small=sample({minCases:31});
  small.c.policy.cluster='repo';
  for(const x of small.c.cases) x.repo='one';
  small.c.groundTruth=sha256Value(small.read(small.c.oracle));
  const {interval}=require('../scripts/autonomous/paired-stats');
  const row={tp:0,reported:0,expected:0,complete:0,tokens:0,cost:0,latency:0,findings:[]};
  const stats=interval(small.c.cases.map(x=>({repo:x.repo,control:[row,row],candidate:[row,row]})),small.c.policy);
  assert.equal(stats.clusters,1);
  assert.equal(stats.metrics.recall.lo,null);
  assert.equal(stats.metrics.precision.delta,null);
  assert.equal(verdict(small.c,stats).decision,'INCONCLUSIVE');
});

test('a case cannot override the generated tree, role or repetition number',()=>{
  for (const field of ['tree','arm','rep','index']) {
    const {c}=sample();
    c.cases[0][field]='other';
    assert.throws(()=>b.validate(c),/G01/);
  }
});

for(const [name,change,code] of [
  ['missing pair',s=>s.measurement.rows.pop(),'G14'],
  ['swapped order',s=>s.measurement.rows.reverse(),'G04'],
  ['wrong SHA',s=>s.traces.runs[3].task.revision=tree('different'),'G04'],
  ['other model',s=>s.traces.runs[0].receipts[0].model='other','G14'],
  ['lost check',s=>s.traces.runs[3].covered=[],'G10'],
  ['evidence revision',s=>s.traces.runs[3].findings[0].revision=tree('wrong'),'G18'],
  ['bad approval',s=>s.offline.fixtures[0].verdict='FAIL','G07'],
  ['missing label',s=>s.labels.scores.pop(),'G09'],
  ['lost critical',s=>s.labels.scores[3].matches.shift(),'G11'],
  ['unknown receipt',s=>delete s.measurement.rows[0].receipts[0].usage,'G14'],
  ['missing native evidence',s=>delete s.traces.runs[2].capture,'G08'],
  ['wrong ARW digest',s=>s.traces.runs[2].capture.tool=s.i.tools.candidate,'G08'],
  ['SPEC leaked into diff only',s=>s.traces.runs[2].capture.spec=sha256Value('spec'),'G08'],
  ['mock provider',s=>s.traces.runs[2].capture.executor='mock','G08'],
  ['wrong input usage',s=>s.traces.runs[2].capture.usage[0].input++,'G08'],
  ['artifact marked simulation',s=>s.traces.kind='simulation','G08']
]) test(name+' prevents a live-shaped fixture from passing',()=>{
  const s=sample({},'live');
  change(s);
  const result=s.run();
  assert.notEqual(result.decision,'KEEP');
  assert.ok(result.reasons.some(x=>x.startsWith(code)),result.reasons.join(','));
});

test('receipt capture verifies an isolated ARW packet binding before importing',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'arw-capture-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const write=(p,x)=>writeJsonAtomic(path.join(dir,p),x);
  const source={head_sha:tree('h'),base_sha:tree('b')};
  const body={execution:{model:'local',executor:'mock'},source,tool_sha256:sha256Value('tool')};
  const context_digest=sha256Value(body),context_id=context_digest.slice(0,16);
  const prefix='review/revisions/'+context_id+'/';
  const v={context_id,status:'EXECUTED_PASS',jobs:[],artifacts:{packets:[]}};
  write('review/context.json',{context_id,context_digest});
  write(prefix+'context.json',{...body,context_id,context_digest});
  write(prefix+'validation.json',v);
  write('run.json',{kind:'pr-review',identity:source,validation_sha256:validationDigest(v)});
  write(prefix+'receipts.json',{one:[{model:'local',usage:{input_tokens:2,output_tokens:3}}]});
  assert.deepEqual(capture(dir).usage,[{model:'local',input:2,output:3}]);
  write(prefix+'validation.json',{...v,status:'CHANGED'});
  assert.throws(()=>capture(dir),/changed/);
});
