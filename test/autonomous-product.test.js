'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {run}=require('../scripts/autonomous/controller');
const {tree,contract,evidence}=require('./fixtures/paired-benchmark');
const {artifacts}=require('../scripts/autonomous/store');
const {sha256,sha256Value}=require('../src/lib/util');

function sandbox(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'arw-product-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const s={branch:'main',tree:tree('base'),staged:tree('base'),committedTree:tree('base'),head:tree('parent'),remote:''};
  const git={snapshot:()=>({...s}),runtimeDigest:sha256,changedPaths:()=>['src/web/public/app.js']};
  const call=(cmd,id='m1',input)=>run(root,git,cmd,id,input);
  const {put,read}=artifacts(root);
  return {root,s,git,call,put,read};
}

test('no policy, no implicit program grant, no second active MVP',t=>{
  const {call,put}=sandbox(t);
  assert.throws(()=>call('history'),/INIT_REQUIRED/);
  assert.ok(call('readiness').blockers.includes('INIT_REQUIRED'));
  assert.throws(()=>call('init','-',{schema_version:1,mode:'live',required:['correctness'],maxUses:1}),
    /PROGRAM_BUDGET_MISSING/);
  const policy=call('init','-',{schema_version:1,mode:'simulation',required:['correctness'],maxUses:1});
  const c=contract(put,{model:policy.model});
  call('register','m1',c);
  assert.throws(()=>call('register','m2',{...c,hypothesis:'different'}),/ACTIVE_MVP/);
  assert.ok(call('readiness').blockers.includes('PROGRAM_BUDGET_MISSING'));
});

const {program,product}=require('./fixtures/paired-benchmark');
const benchmark=require('../scripts/autonomous/benchmark');
const {types,observations}=require('../scripts/autonomous/product');

function scenario(t,options={}) {
  const w=sandbox(t);
  const {call,put,s}=w;
  const init=call('init','-',{schema_version:1,mode:'simulation',required:['correctness'],maxUses:2,
    program:options.program===null?undefined:options.program||program()});
  const m={...product('m1',s.tree),opportunity:'O02',type:'UI_UX',unit:'task',...options.product};
  const c=contract(put,{product:m,model:init.model,primary:'taskCompletion',minimum:0.1,
    obligations:['correctness','UI_UX'],...options.contract});
  function register(){return call('register','m1',c);}
  function freeze(){
    register();
    s.tree=s.staged=tree('candidate');
    const {identity}=call('freeze');
    const d=evidence(c,identity,put);
    const labels=w.read(d.labels),measurement=w.read(d.measurement);
    for(const [n,row] of measurement.rows.entries()){
      const {arm,index}=row.task;
      if(!['best','candidate'].includes(arm)) continue;
      const control=arm==='best';
      labels.scores[n].outcome={id:'obs'+n,blind:row.blind,metric:c.primary,unit:m.unit,
        revision:row.task.revision,source:'fixture:'+n,method:'human-task',viewport:'390x844',
        workflow:control?m.alternative:'candidate',value:control?Number(index%3===0):1};
    }
    d.labels=put(labels);
    return {d,labels,measurement,identity};
  }
  function prepare(){
    const x=freeze();
    call('offline','m1',x.d.offline);
    call('reserve','m1',{tokens:1500});
    return x;
  }
  return {...w,register,freeze,prepare,c,init};
}

test('ten types have a bounded objective and do not inherit a UI quality uplift',t=>{
  const {c}=scenario(t);
  assert.equal(Object.keys(types).length,10);
  for(const [type,metrics] of Object.entries(types)){
    for(const primary of metrics){
      const x={...c,primary,costBudgetMicros:10000,product:{...c.product,type}};
      assert.doesNotThrow(()=>benchmark.validate(x));
    }
  }
  assert.throws(()=>benchmark.validate({...c,primary:'precision'}),/MVP_TYPE/);
  assert.equal(observations.userErrors,'errorRate');
});

test('a pilot cap does not become a program grant or prevent a distinct funded confirmation',t=>{
  assert.throws(()=>scenario(t,{program:null}).register(),/PROGRAM_BUDGET_MISSING/);
  assert.throws(()=>scenario(t,{program:{...program(),priorTokens:0}}).register(),/PILOT_UNRECONCILED/);
  assert.throws(()=>scenario(t,{program:{...program(),tokens:1000}}).register(),/PROGRAM_BUDGET_EXHAUSTED/);
  assert.throws(()=>scenario(t,{product:{mvpTokens:1000}}).register(),/MVP_BUDGET/);
  const {call,prepare}=scenario(t);
  prepare();
  assert.equal(call('readiness').budget.tokens,97500);
  assert.equal(call('status').checkpoint.remaining.engineeringMinutes,490);
  assert.equal(call('resume').dispatchAuthorized,false);
  assert.throws(()=>call('park','m1',{reason:'pending'}),/INVALID_TRANSITION/);
});

test('registry rejects baseline drift, absent oracle, scope drift, duplicate cases and missing approved minimum',t=>{
  assert.throws(()=>scenario(t,{product:{best:tree('wrong')}}).register(),/BASELINE/);
  assert.throws(()=>scenario(t,{contract:{minimum:0.01}}).register(),/PRIMARY_NOT_AUTHORIZED/);
  const w=scenario(t);
  w.c.cases[1]=w.c.cases[0];
  assert.throws(w.register,/unique cases/);
  const a=scenario(t);
  delete a.c.oracle;
  assert.throws(a.register,/oracle/);
  const b=scenario(t);
  b.git.changedPaths=()=>['other.js'];
  assert.throws(b.freeze,/ALLOWED_PATHS/);
});

test('failed preflight and altered offline artifact cannot reserve',t=>{
  const w=scenario(t);
  const {d}=w.freeze();
  assert.throws(()=>w.call('reserve','m1',{tokens:1300}),/OFFLINE_REQUIRED/);
  assert.throws(()=>w.call('offline','m1',w.put({...w.read(d.offline),failed:1})),/G07/);
  assert.throws(()=>w.call('offline','m1',w.put({...w.read(d.offline),engineeringMinutes:11})),/G07/);
  w.call('offline','m1',d.offline);
  fs.appendFileSync(path.join(w.root,'objects',d.offline.file),' ');
  assert.throws(()=>w.call('reserve','m1',{tokens:1300}),/STALE_EVIDENCE/);
  assert.equal(w.call('resume').next,'resolve blockers');
});

test('park keeps evidence and blocks a recycled opportunity without new evidence',t=>{
  const w=scenario(t);
  w.register();
  assert.throws(()=>w.call('park','m1',{}),/PARK_REASON/);
  w.call('park','m1',{reason:'missing owner',missing:'labels',next:'obtain labels'});
  assert.equal(w.call('status').checkpoint.blockers[0].missing,'labels');
  assert.throws(()=>w.call('register','m2',{...w.c,hypothesis:'reworded',
    product:{...w.c.product,experiment:'m2'}}),/UNRESOLVED_MVP_BLOCKER/);
});

for(const type of ['UI_UX','NEW_FEATURE']) test(type+' paired human outcome is independent from model scoring',t=>{
  const w=scenario(t,type==='UI_UX'?{}:{product:{type,alternative:'manual'},contract:{primary:'acceptance'}});
  const {d}=w.prepare();
  assert.equal(w.call('measure','m1',d).phase,'EVALUATED');
  const result=w.call('compare');
  assert.ok(result.metrics.incremental.metrics[w.c.primary].lo>0.1);
  assert.equal(result.totals.input+result.totals.output,result.consumed);
  assert.equal(result.totals.toolMs,null);
  assert.match(w.call('report').body,/Ngân sách kỹ thuật/);
  const g=w.call('gate');
  assert.equal(g.stages.EXPERIMENT_KEEP,false);
  assert.equal(g.eligibility,'BLOCKED');
  assert.ok(g.reasons.includes('G08_SIMULATION_ONLY'));
});

test('UI improvement can pass with unchanged quality estimates and nondegenerate intervals',()=>{
  const {verdict}=require('../scripts/autonomous/paired-stats');
  const policy={stability:false,margins:{precision:.02,recall:.02,completion:.01}};
  const c={policy,primary:'userErrors',minimum:.1};
  const tie={delta:0,lo:-.005,hi:.005};
  const metrics={precision:tie,recall:tie,completion:tie,userErrors:{delta:.2,lo:.15,hi:.25}};
  assert.equal(verdict(c,{metrics}).decision,'KEEP');
  metrics.precision={lo:-.1,hi:-.05};
  assert.equal(verdict(c,{metrics}).decision,'DISCARD');
  metrics.precision={lo:null,hi:null};
  assert.equal(verdict(c,{metrics}).decision,'INCONCLUSIVE');
});

for(const fault of ['missing','duplicate','AI-only','wrong-workflow']) test('reject outcome '+fault,t=>{
  const w=scenario(t);
  const {d,labels}=w.prepare();
  const [a,b]=labels.scores.filter(x=>x.outcome);
  if(fault==='missing') delete a.outcome;
  if(fault==='duplicate') a.outcome.id=b.outcome.id;
  if(fault==='AI-only') a.outcome.method='walkthrough';
  if(fault==='wrong-workflow') a.outcome.workflow='manual';
  const r=w.call('measure','m1',{...d,labels:w.put(labels)});
  assert.ok(r.reasons.includes('G09_PRODUCT_OUTCOME'));
  assert.notEqual(r.phase,'EVALUATED');
});

test('missing traces and live substitution cannot release',t=>{
  const w=scenario(t);
  const {d}=w.prepare();
  assert.throws(()=>w.call('measure','m1',{...d,kind:'live'}),/MODE_MISMATCH/);
  delete d.traces;
  assert.notEqual(w.call('measure','m1',d).phase,'EVALUATED');
  assert.equal(w.call('gate').stages.EXECUTION_COMPLETE,false);
  assert.match(w.call('report').body,/G08_TRACES/);
});

for(const fault of ['critical','minutes','interruption','zero control']) test('blocks '+fault,t=>{
  const w=scenario(t,fault==='zero control'?{contract:{primary:'steps'},
    program:{...program(),minimum:{steps:.1}}}:{});
  const {d,measurement,labels}=w.prepare();
  const proof=w.read(d.assurance);
  if(fault==='critical') proof.unresolvedCritical=['regression'];
  if(fault==='minutes') proof.engineeringMinutes=11;
  if(fault==='interruption') {
    measurement.rows[0].status='interrupted';
    d.measurement=w.put(measurement);
  }
  if(fault==='zero control') {
    for(const x of labels.scores) if(x.outcome?.workflow==='existing') x.outcome.value=0;
    d.labels=w.put(labels);
  }
  d.assurance=w.put(proof);
  const r=w.call('measure','m1',d);
  const reason={critical:'G11_CRITICAL_UNRESOLVED',minutes:'G15_ENGINEERING_USAGE',
    interruption:'G08_INTERRUPTED','zero control':'G13_PRIMARY_CI'}[fault];
  assert.ok(r.reasons.includes(reason));
  assert.equal(w.call('gate').stages.EXPERIMENT_KEEP,false);
  if(fault==='zero control') assert.match(w.call('report').body,/steps NOT_APPLICABLE/);
});

test('explicit unlimited Luna grant keeps usage and reservations separate and cannot authorize dispatch',t=>{
  const grant={...program(),tokens:'unlimited'};
  const w=scenario(t,{program:grant});
  const {d,identity}=w.prepare();
  assert.equal(identity.policy,sha256Value(grant));
  const budget=(reserved,consumed)=>({tokens:'unlimited',priorTokens:1000,reserved,consumed,engineeringMinutes:490});
  assert.deepEqual(w.call('readiness').budget,budget(1500,0));
  const pending=w.call('resume');
  assert.equal(pending.budget.usage,'UNKNOWN');
  assert.deepEqual(pending.remaining,budget(1500,0));
  assert.equal(w.call('readiness').dispatchAuthorized,false);
  assert.equal(w.call('measure','m1',d).phase,'EVALUATED');
  const result=w.call('compare');
  assert.ok(result.totals.input+result.totals.output>0);
  assert.deepEqual(w.call('status').checkpoint.remaining,budget(0,result.totals.input+result.totals.output));
  w.call('report');
  const g=w.call('gate');
  assert.ok(!g.reasons.includes('G15_PROGRAM_BUDGET_EXHAUSTED'));
  assert.ok(g.reasons.includes('G08_SIMULATION_ONLY'));
  assert.equal(g.eligibility,'BLOCKED');
});

test('missing receipts under unlimited Luna stay pending until reconciled',t=>{
  const w=scenario(t,{program:{...program(),tokens:'unlimited'}});
  const {d,measurement}=w.prepare();
  const partial=structuredClone(measurement);
  delete partial.rows[0].receipts[0].usage;
  const result=w.call('measure','m1',{...d,measurement:w.put(partial)});
  assert.equal(result.phase,'MEASUREMENT_PENDING');
  assert.equal(w.call('resume').remaining.reserved,1500);
  assert.equal(w.call('gate').stages.EXPERIMENT_KEEP,false);
  assert.equal(w.call('measure','m1',d).phase,'EVALUATED');
  assert.equal(w.call('readiness').budget.reserved,0);
});

test('unlimited does not supersede pilot reconciliation, engineering or the locked experiment',t=>{
  const grant={...program(),tokens:'unlimited'};
  assert.throws(()=>scenario(t,{program:{...grant,priorTokens:0}}).register(),/PILOT_UNRECONCILED/);
  assert.throws(()=>scenario(t,{program:{...grant,engineeringMinutes:9}}).register(),/PROGRAM_BUDGET_EXHAUSTED/);
  const w=scenario(t,{program:grant});
  const {d}=w.freeze();
  w.call('offline','m1',d.offline);
  assert.throws(()=>w.call('reserve','m1',{tokens:w.c.budget+1}),/G15_BUDGET_EXHAUSTED/);
  assert.equal(w.call('readiness').budget.reserved,0);
});

test('unlimited requires explicit Luna policy and valid counters',t=>{
  const {balance}=require('../scripts/autonomous/product');
  const grant={...program(),tokens:'unlimited'};
  for(const tokens of [undefined,null,0,-1,'Infinity','UNLIMITED',true])
    assert.throws(()=>scenario(t,{program:{...grant,tokens}}),/G15_PROGRAM_POLICY/);
  const state={program:grant,model:'gpt-6-luna',records:{}};
  assert.throws(()=>balance({...state,model:'other'}),/G06_LUNA_REQUIRED/);
  for(const consumed of [null,undefined,-1,1.5,Number.MAX_SAFE_INTEGER]){
    const row={budget:{reserved:1,consumed},contract:{}};
    assert.throws(()=>balance({...state,records:{a:row}}),/G15_PROGRAM_ACCOUNTING/);
  }
});
