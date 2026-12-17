'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {compare}=require('../scripts/reviewer-compare');

function baseline() {
  const location={repo:'acme/shop',path:'item.js',revision:'reviewed',start:3,end:5};
  return {id:'a',status:'completed',comparable:{head:'a',target:'b',scope:'diff-only',plan:'x'},
    covered:['item.js'],accepted:['T1/technical'],input:100,cached:60,output:10,
    findings:[{id:'T1-technical-F1',title:'First',fingerprint:'old',locations:[location]}]};
}

test('a reused finding ID is not evidence of preserved meaning or approval',()=>{
  const before=baseline(),after=baseline();
  after.id='b';
  assert.equal(compare(before,after).status,'HUMAN_REVIEW_REQUIRED');
  after.findings[0].fingerprint='new';
  assert.equal(compare(before,after).prior[0].relation,'CHECK_OVERLAP');
  after.findings[0].locations[0].revision='base';
  const diff=compare(before,after);
  assert.equal(diff.status,'HOLD');
  assert.equal(diff.prior[0].relation,'NOT_REPEATED');
  assert.equal(diff.prior[0].title,'First');
});
test('a narrower comparison or duplicate session cannot support a quality claim',()=>{
  for (const field of ['head','target','scope','plan']){
    const after=baseline();
    after.id='b';
    after.comparable[field]='different';
    assert.throws(()=>compare(baseline(),after),/same PR/);
  }
  assert.throws(()=>compare(baseline(),baseline()),/distinct/);
});
test('account for incomplete usage, lost checks, cached tokens and both directions of token growth',()=>{
  const before=baseline();
  const after={...baseline(),id:'b',missingUsage:1,covered:[],accepted:[],status:'partial',inputBudget:89,input:90,cached:35,output:12};
  const result=compare(before,after);
  assert.equal(result.inputExcess,null);
  assert.equal(result.outputDelta,null);
  assert.equal(compare(before,{...after,missingUsage:0}).inputExcess,1);
  assert.equal(result.usageComplete,false);
  assert.deepEqual(result.reasons,['INCOMPLETE_SESSION','UNVERIFIED_USAGE','FILE_COVERAGE_LOST','PACKET_LOST',
    'INPUT_OVER_BUDGET','OUTPUT_INCREASED','UNCACHED_INPUT_INCREASED']);
});

test('a timeout without output is a gap, never a replay or a hash exemption for existing data',t=>{
  const {checkedDraft}=require('../scripts/reviewer-replay');
  const fs=require('node:fs'), path=require('node:path');
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'review-replay-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const timeout={error_class:'timeout',exit_code:1,turns:0,output_bytes:null,candidate_sha256:null};
  // appsmithorg/appsmith#42390: the synthesis process stalled before
  // producing an answer. The other packets were still verifiable.
  const stall={...timeout,error_class:'stall'};
  assert.equal(checkedDraft(dir,stall),'NO_RESPONSE');
  for(const call of [{...stall,turns:1},{...stall,output_sha256:'x'},{...stall,error_class:'unknown'}])
    assert.throws(()=>checkedDraft(dir,call));
  assert.equal(checkedDraft(dir,timeout),'NO_RESPONSE');
  for(const call of [{}, {...timeout,turns:1},{...timeout,output_bytes:5},{...timeout,exit_code:0},{...timeout,output_sha256:'x'},
      {...timeout,candidate_sha256:'x'}]) assert.throws(()=>checkedDraft(dir,call));
  for(const file of ['draft.json','raw-candidate.txt','last-message.txt']){
    fs.writeFileSync(path.join(dir,file),'{}');
    assert.throws(()=>checkedDraft(dir,timeout));
    assert.throws(()=>checkedDraft(dir,stall));
    fs.unlinkSync(path.join(dir,file));
  }
  fs.writeFileSync(path.join(dir,'raw-candidate.txt'),'{}');
  const sha=require('../src/lib/util').sha256File(path.join(dir,'raw-candidate.txt'));
  assert.throws(()=>checkedDraft(dir,{candidate_sha256:'wrong'}));
  assert.equal(checkedDraft(dir,{candidate_sha256:sha}),'NO_DRAFT');
  fs.writeFileSync(path.join(dir,'draft.json'),'{}');
  assert.equal(checkedDraft(dir,{candidate_sha256:sha}),null);
});
