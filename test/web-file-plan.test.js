'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {planDigest} = require('../src/lib/freeze');
const {validationDigest} = require('../src/lib/artifacts');
const {filePlan} = require('../src/web/file-plan');

function fixture() {
  const review = {context_id:'rev',units:[
    {id:'B1',roles:['business','technical'],required:true,covers:['file:a/F.java','file:a/F.java','item:X']},
    {id:'B10',roles:['technical'],required:true,covers:['file:ab/F.java']},
    {id:'V0',roles:['technical'],required:false,covers:['file:a/F.java','file:ab/F.java']}
  ]};
  const context = {context_id:'rev',context_digest:'d',plan_sha256:planDigest(review),
    source:{reviewable:['a/F.java','ab/F.java','unassigned.md']}};
  const validation = {context_id:'rev',context_digest:'d',drift:[],status:'EXECUTED_PASS',
    jobs:review.units.flatMap(u=>u.roles.map(role=>({unit_id:u.id,role,required:u.required,
      status:role==='business'||!u.required?'INCONCLUSIVE':'EXECUTED_PASS'})))};
  const run = {review,validation_sha256:validationDigest(validation)};
  return {review,context,validation,run};
}

test('file assignments keep every role and distinguish required, optional and unassigned work',()=>{
  const {context,run,validation}=fixture();
  const plan=filePlan(context,run,validation);
  assert.deepEqual(plan.files,context.source.reviewable);
  assert.equal(plan.bound,true);
  assert.deepEqual(plan.units.map(u=>u.files),[[0],[1],[0,1]]);
  assert.deepEqual(plan.units[0].jobs,[
    {role:'business',status:'INCONCLUSIVE'},{role:'technical',status:'EXECUTED_PASS'}]);
  assert.equal(plan.units[2].required,false);
});

test('missing, changed or stale validation never supplies execution status',()=>{
  for(const alter of [
    f=>{f.validation=null;},
    f=>{f.validation.jobs[0].status='EXECUTED_PASS';},
    f=>{f.run.validation_sha256=null;},
    ...[v=>{v.context_digest='other';},v=>{v.context_id='old';},v=>{v.drift=['changed'];},
        v=>{v.status='INVALIDATED';}].map(change=>f=>{
      change(f.validation);f.run.validation_sha256=validationDigest(f.validation);
    })
  ]) {
    const f=fixture();alter(f);
    const plan=filePlan(f.context,f.run,f.validation);
    assert.equal(plan.bound,false);
    assert.ok(plan.units.every(u=>u.jobs.every(j=>j.status===null)));
  }
});

test('changed plans have no index and ambiguous role outcomes stay unknown',()=>{
  const f=fixture();
  f.validation.jobs.push({...f.validation.jobs[0]});
  f.validation.jobs.splice(1,1);
  f.run.validation_sha256=validationDigest(f.validation);
  assert.deepEqual(filePlan(f.context,f.run,f.validation).units[0].jobs.map(j=>j.status),[null,null]);
  f.review.units[0].covers=[];
  assert.equal(filePlan(f.context,f.run,f.validation),null);
});

test('each of 2048 paths retains its module and shared assignment, even with repeated names',()=>{
  const files=Array.from({length:2048},(_,i)=>'module-'+(i%64)+'/src/Case'+Math.floor(i/64)+'.java');
  const units=Array.from({length:65},(_,i)=>({
    id:i===64?'V0':'B'+i,roles:['technical'],required:true,
    covers:files.filter((_,j)=>i===64||i===j%64).map(f=>'file:'+f)
  }));
  const {run,context,validation}=fixture();
  run.review.units=units;
  context.plan_sha256=planDigest(run.review);
  context.source.reviewable=files;
  validation.jobs=units.map(u=>({unit_id:u.id,role:'technical',required:true,
    status:u.id==='B39'?'INCONCLUSIVE':'EXECUTED_PASS'})).reverse();
  run.validation_sha256=validationDigest(validation);
  const result=filePlan(context,run,validation);
  const owners=files.map(()=>[]);
  for(const u of result.units) for(const index of u.files) owners[index].push([u.id,u.jobs[0].status]);
  files.forEach((file,i)=>{
    const moduleId='B'+file.split('/')[0].slice(7);
    assert.deepEqual(owners[i],[[moduleId,moduleId==='B39'?'INCONCLUSIVE':'EXECUTED_PASS'],['V0','EXECUTED_PASS']]);
  });
});
