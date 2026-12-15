'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {settings,measure}=require('../src/lib/context-budget');
const {prefreeze,expand}=require('../src/lib/context-split');
const {sha256}=require('../src/lib/util');
const {fixture}=require('../scripts/context-trials');
test('delivery-aware prefreeze respects hybrid, compact fallback and complete coverage',()=>{
  const review=fixture(800);
  const cfg=settings({ARW_CONTEXT_GUARD:'enforce',ARW_CONTEXT_SPLIT:'auto',
    ARW_CONTEXT_MAX_INPUT_TOKENS:'40000',ARW_SEMANTIC_DELIVERY:'hybrid'});
  const a=prefreeze(review,'',[],cfg);
  const b=prefreeze(review,'',[],{...cfg,split_planner:'delivery'});
  assert.ok(a.cuts.length>b.cuts.length);
  const alt=expand(review,b.data,cfg,b.cuts);
  assert.equal(alt.units.flatMap(u=>u.java_review?.semantic||[]).length,800);
  const compact=prefreeze(review,'',[],{...cfg,split_planner:'delivery',semantic_delivery:'compact'});
  assert.ok(compact.cuts.length>=b.cuts.length);
});
test('index preserves duplicate symbol order, paging, fallback and per-query integrity',()=>{
  const {reader}=require('../src/lib/semantic-index');
  const raw=JSON.stringify([{id:'a',file:'x',symbol:'y',field:'y'},{id:'b',file:'x',operation:'y'}]);
  for(const limit of [1,10000]) {
    const cached=reader(sha256(raw),'lazy',limit),scan=reader(sha256(raw),'off');
    for(const q of [{id:'b'},{symbol:'y'},{file:'x'},{id:'missing'}])
      assert.deepEqual(cached(raw,q),scan(raw,q));
    assert.throws(()=>cached(raw+' ',{id:'b'}),/digest/);
  }
});
test('forecast uses remaining calls and never invents token usage',()=>{
  const {forecast}=require('../src/lib/context-forecast');
  const jobs=[{required:true,child:true,estimate:100},{required:true,seam:true,estimate:50},{required:false}];
  const f=forecast(jobs,[{usage:{input_tokens:60}}],{input:200,calls:3,repairs:2});
  assert.equal(f.status,'BUDGET_AT_RISK');
  assert.equal(f.remaining_calls,2);
  assert.equal(f.possible_repairs,4);
  assert.equal(forecast(jobs,[{}],{input:10000,repairs:0}).status,'UNKNOWN');
});
test('unmapped models keep legacy admission and mark calibration unknown',()=>{
  const config=settings({ARW_TOKEN_ESTIMATOR:'calibrated'});
  const info=measure('abc',{config,model:'nonexistent-lab-model'});
  assert.equal(info.calibration.calibration,'UNKNOWN');
  assert.equal(info.estimated_input_tokens,1);
});
