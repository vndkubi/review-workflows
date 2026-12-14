'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {evidenceSha}=require('../src/lib/related');
test('pinned related sources remain disambiguated',()=>{
 const r={sha:'a',source_refs:['a','b']};
 assert.equal(evidenceSha(r),null);
 assert.equal(evidenceSha(r,'b'),'b');
 assert.equal(evidenceSha(r,'c'),null);
});
const {tmpDir}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('arw-p5-');
test('rejection hints survive retirement of project knowledge storage',()=>{
  const {renderRejected}=require('../src/lib/memory');
  const text=renderRejected({changedFiles:[{path:'src/a.java'}],rejected:[
    {title:'untouched',anchor:{path:'b'}},{title:'touched first',anchor:{path:'src/a.java'}}]});
  assert.ok(text.indexOf('touched first')<text.indexOf('untouched'));
  assert.match(text,/NEVER cite/);
});
test('historical knowledge checks do not create new coverage obligations',()=>{
  const ids=require('../src/lib/validate').coverageIds({covers:['file:a','viewpoint:x'],skb:{checks:[{id:'skb:old'}]}});
  assert.deepEqual(ids,['file:a','viewpoint:x']);
});

test('multi-version evidence cannot fall back to another SHA',t=>{
  const root=process.env.ARW_RUNS_DIR,client=require('./helpers').makeRepo();
  const {makeSources,validateEvidence}=require('../src/lib/validate');
  const {freezeRelated}=require('../src/lib/related');
  const related=freezeRelated([{name:'example/client',dir:client.dir,sha:client.head,resolved_refs:[
    {ref:'HEAD',sha:client.head},{ref:'v1',sha:client.base}]}]);
  const sources=makeSources(root,{context_id:'test',source:{related}});
  const ev={kind:'code',repo:'example/client',path:'billing/fees.py',start_line:1,end_line:1,
    quote:'def late_fee(days):'};
  assert.ok(validateEvidence(ev,sources,'e').length);
  assert.ok(validateEvidence({...ev,source_ref_id:client.head},sources,'e').length);
  assert.ok(validateEvidence({...ev,source_ref_id:'a'.repeat(40)},sources,'e').length);
  assert.deepEqual(validateEvidence({...ev,source_ref_id:client.base},sources,'e'),[]);
  const schema=require('../src/lib/schema');
  for(const def of ['evidence','verdictEvidence']) {
    assert.deepEqual(schema.validateAgainst('review',{...ev,source_ref_id:client.base},def),[]);
    assert.ok(schema.validateAgainst('review',{...ev,source_ref_id:'v1'},def).length);
    assert.ok(schema.strictSchema(schema.prunedSchema('review',def)));
  }
  const single=makeSources(root,{context_id:'single',source:{related:freezeRelated([{name:ev.repo,dir:client.dir,sha:client.base}])}});
  assert.deepEqual(validateEvidence(ev,single,'e'),[]);
});
