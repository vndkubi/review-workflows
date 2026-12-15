'use strict';
const assert=require('node:assert/strict');
const {plan}=require('../src/lib/context-split');
const {ledger,check}=require('../src/lib/coverage-ledger');
const {settings}=require('../src/lib/context-budget');

function comparePairs(n) {
  const names=Array.from({length:n},(_,i)=>'file'+i);
  const review={units:[{id:'T1',kind:'technical',roles:['technical'],required:true,
    depends_on:[],covers:names.map(x=>'file:'+x)}]};
  const data={anchors:[],edges:names.map((name,i)=>[name,names[(i+1)%n]])};
  function variant(mode) {
    const config={...settings({}),context_split_max_depth:5,context_split_max_children:16,
      seam_batching:mode,context_max_input_tokens:128000};
    const r=plan(review,data,config,()=>true);
    r.context_data=data;
    check(r);
    return {units:r.units,jobs:r.units.filter(u=>u.kind==='seam').length,
      ids:ledger(r,[])[0].obligations.map(o=>o.id).sort()};
  }
  const a=variant('off'),b=variant('experimental');
  assert.deepEqual(a.ids,b.ids);
  return {n,before:a.jobs,after:b.jobs,obligations:b.ids.length,units:b.units};
}

function runC() {
  const pairs=[2,4,8,16].map(n=>{
    const {units,...stats}=comparePairs(n);
    assert.equal(stats.after,Math.ceil(stats.before/3));
    return stats;
  });
  const {fixture,planning}=require('./context-trials');
  const {partition}=require('../src/lib/context-shadow');
  const review=fixture();
  const unit=review.units[0];
  const {measure}=require('../src/lib/context-budget');
  const options={config:settings({ARW_CONTEXT_GUARD:'enforce',ARW_CONTEXT_MAX_INPUT_TOKENS:'1000000'}),hybrid:true};
  const raw=require('../src/lib/java-business').prompt(unit);
  const million=require('../src/lib/context-recovery').candidates(raw,unit,options).map(x=>{
    const {prompt_bytes,estimated_input_tokens,blocked}=measure(x.prompt,options);
    return {delivery:x.delivery,prompt_bytes,estimated_input_tokens,blocked};
  });
  assert.deepEqual(million.map(x=>[x.delivery,x.blocked]),[['inline',true],['compact',true],['hybrid',false]]);
  const groups=partition(unit,unit.covers.map(c=>({path:c.slice(5),start:1,end:3})));
  assert.equal(groups.critical.length,12000);
  const combined=[128000,256000,512000].map(cap=>({cap,...planning(review,cap,true,'delivery','experimental')}));
  assert.ok(combined.every(x=>!x.oversized && x.preserved));
  const {telemetry}=require('../src/lib/context-experiments');
  const sample={usage:{input_tokens:1000000},max_turn_input:600000};
  const unknown=telemetry(sample),observed=telemetry({...sample,context_samples:[30000,65000]});
  assert.equal(unknown.peak_context_tokens,null);
  assert.equal(observed.peak_context_tokens,65000);
  const {forecast}=require('../src/lib/context-forecast');
  const forecastTrial=forecast([{required:true,estimate:6000},{required:true,estimate:6000,seam:true}],
    [],{calls:1,input:10000,repairs:2});
  assert.equal(forecastTrial.status,'BUDGET_AT_RISK');
  return {million,pairs,combined,semantic:{total:unit.java_review.semantic.length,critical:groups.critical.length,
    removed:0},unknown,observed,forecastTrial};
}
module.exports={comparePairs,runC};
