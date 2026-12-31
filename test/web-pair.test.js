'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');
process.env.ARW_RUNS_DIR = tmpDir('arw-pair-');
const { sha256Value, sha256 } = require('../src/lib/util');
const { packetHashes, validationDigest } = require('../src/lib/artifacts');
const { prDetail } = require('../src/web/data');

test('pair pins require the original run, complete validation and unchanged packets', () => {
  const id = 'team__app__42', dir = path.join(process.env.ARW_RUNS_DIR,'prs',id);
  const patch = ['diff --git a/a.ts b/a.ts','--- a/a.ts','+++ b/a.ts','@@ -0,0 +1,2 @@',
    '+minLength(path.zip, 3);','+maxLength(path.zip, 5);',''].join('\n');
  const source = {patch_sha256:sha256(patch),base_sha:'a'.repeat(40), head_sha:'b'.repeat(40)};
  const digest = sha256Value({source});
  const pointer = {context_id:digest.slice(0,16),context_digest:digest};
  const rev = path.join(dir,'review','revisions',pointer.context_id);
  fs.mkdirSync(path.join(rev,'packets','technical'),{recursive:true});
  const save = (f, data) => fs.writeFileSync(path.join(rev,f),JSON.stringify(data));
  const job = {unit_id:'V0',role:'technical',status:'EXECUTED_PASS'};
  save('../../context.json',pointer);
  save('context.json',{...pointer,source});
  save('packets/technical/V0.json',{...job,context_digest:digest});
  const validation = {...pointer,status:'EXECUTED_PASS',complete:true,jobs:[job],gaps:[],drift:[],
    artifacts:{packets:packetHashes(dir,pointer.context_id,[job])}};
  const identity = {repo:'team/app',pr:42,...source};
  const run = {kind:'pr-review',identity,phases:{batch:{status:'EXECUTED_PASS'}}};
  function bind(v = validation, r = run) {
    save('validation.json',v);
    save('../../../run.json',{validation_sha256:validationDigest(v),...r});
  }
  const read = () => prDetail(id,'pair-pin');
  bind();
  assert.deepEqual(read(),{id,repo:identity.repo,base:source.base_sha,head:source.head_sha,
    context:digest,validation:validationDigest(validation),lengths:[]});
  const file = path.join(rev,'review.patch');
  fs.writeFileSync(file,patch);
  assert.deepEqual(read().lengths,[{side:'head',file:'a.ts',line:1,end:2,field:'zip',min:3,max:5}]);
  fs.writeFileSync(file,patch.replace('5','9'));
  assert.deepEqual(read().lengths,[]);
  for (const mode of ['branch','range']) {
    bind(validation, {...run,identity:{...identity,local:{mode}}});
    assert.equal(read().head,source.head_sha);
  }
  for (const change of [{gaps:['gap']},{drift:['change']},{complete:false},{context_digest:'stale'}]) {
    bind({...validation,...change});
    for (const view of ['pair-writes','pair-api']) assert.throws(()=>prDetail(id,view),/unavailable/);
    assert.throws(read,/unavailable/);
  }
  for (const change of [{identity:{...identity,head_sha:source.base_sha}},
    {payment_data:'restricted'},{identity:{...identity,local:{mode:'staged'}}},
    {identity:{...identity,repo:'other/app'}},{validation_sha256:null}]) {
    bind(validation,{...run,...change});
    assert.throws(read,/unavailable/);
  }
  bind();
  save('packets/technical/V0.json',{});
  assert.throws(read,/unavailable/);
});

test('E2E SPEC is opt-in and bound to review inputs, independent of the live ticket', () => {
  const id = 'team__shop__43', dir = path.join(process.env.ARW_RUNS_DIR,'prs',id);
  const source = {base_sha:'a'.repeat(40),head_sha:'b'.repeat(40)};
  const ac = {id:'AC1',given:'a',when:'b',then:'c',kind:'inferred',evidence:'private'};
  const item = {id:'I1',kind:'ac',acs:['AC1'],expected:'c'};
  const content = {requirements:JSON.stringify({items:[ac]}),'review-items':JSON.stringify([item])};
  const inputs = Object.entries(content).map(([id,text])=>({id,kind:'requirement-unapproved',
    snapshot:'inputs/'+id+'.txt',sha256:sha256(text)}));
  const digest = sha256Value({source,inputs});
  const pointer = {context_id:digest.slice(0,16),context_digest:digest};
  const rev = path.join(dir,'review','revisions',pointer.context_id);
  fs.mkdirSync(path.join(rev,'inputs'),{recursive:true});
  fs.mkdirSync(path.join(rev,'packets','technical'),{recursive:true});
  const save = (f, data) => fs.writeFileSync(path.join(rev,f),JSON.stringify(data));
  save('../../context.json',pointer);
  save('context.json',{...pointer,source,inputs});
  const job = {unit_id:'V0',role:'technical',status:'EXECUTED_PASS'};
  const note = {unit_id:'V0',role:'technical',note:'check',verdict:'unknown'};
  const evidence = [{kind:'code',path:'order.js',start_line:1,end_line:1,quote:'created'}];
  const packet = {...job,context_digest:digest,item_verdicts:[{...note,item:'I1',evidence}]};
  save('packets/technical/V0.json',packet);
  const validation = {...pointer,status:'EXECUTED_PASS',complete:true,jobs:[job],gaps:[],drift:[],
    items:[{id:'I1',kind:'ac',result:'unknown',verdicts:[note]}],artifacts:{packets:packetHashes(dir,pointer.context_id,[job])}};
  save('validation.json',validation);
  save('../../../run.json',{kind:'pr-review',identity:{repo:'team/shop',pr:43,...source},
    phases:{batch:{status:'EXECUTED_PASS'}},validation_sha256:validationDigest(validation)});
  const read = () => prDetail(id,'pair-spec').basis;
  assert.equal(prDetail(id,'pair-pin').basis,undefined);
  assert.equal(read().state,'Unknown');
  for (const e of inputs) fs.writeFileSync(path.join(rev,e.snapshot),content[e.id]);
  assert.equal(read().state,'Unapproved at review time');
  assert.equal(read().criteria[0].kind,'inferred');
  assert.equal(read().criteria[0].evidence,undefined);
  assert.deepEqual(read().criteria[0].checks,[{id:'I1',result:'unknown'}]);
  assert.equal(prDetail(id,'pair-spec').answers,undefined);
  const detail = () => prDetail(id,'pair-evidence');
  assert.deepEqual(detail().answers,[{id:'I1',notes:[{...note,evidence}]}]);
  save('packets/technical/V0.json',{...packet,item_verdicts:[]});
  assert.throws(detail,/unavailable/);
  save('packets/technical/V0.json',packet);
  note.note = 'changed';
  save('validation.json',validation);
  save('../../../run.json',{kind:'pr-review',identity:{repo:'team/shop',pr:43,...source},
    phases:{batch:{status:'EXECUTED_PASS'}},validation_sha256:validationDigest(validation)});
  assert.equal(detail().answers[0].notes[0].evidence,null);
  for (const e of inputs) {
    fs.writeFileSync(path.join(rev,e.snapshot),content[e.id]+' ');
    assert.equal(read().state,'Unknown');
    assert.deepEqual(detail().answers,[]);
    fs.writeFileSync(path.join(rev,e.snapshot),content[e.id]);
  }
});
