'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {fixture,commit}=require('./fixtures/skb');

test('manual reasoning checks refs and quotas, resumes receipts, caches accepted output and never runs on sync',async t=>{
  const {root,repos,server}=fixture(t);
  process.env.ARW_RUNS_DIR=path.join(root,'runs');
  const {registry}=require('../src/lib/skb/store');
  const {sync,snapshot}=require('../src/lib/skb/sync');
  const {reason}=require('../src/lib/skb/reason');
  registry('init','a',{},repos);
  registry('add-source','a',{repo:'example/server',role:'backend'},repos);
  sync('a',repos);
  const flow=snapshot('a').discovery.flows.find(f=>f.name==='POST /refund');
  let calls=0;
  const executor=async ({model,prompt})=>{
    assert.equal(model,'gpt-6-luna');
    assert.match(prompt,/refund/);
    calls++;
    const output={feature:'Refund',claims:[{kind:'step',text:'Refund calls payment',basis:'OBSERVED',evidence:[calls===1?'fake':'E1']}],
      scenarios:[{kind:'success',text:'Refund saved',evidence:['E1']},{kind:'failure',text:'Provider behavior unknown',evidence:[]}],
      gaps:['Unknown provider behavior']};
    return {ok:true,model,output:JSON.stringify(output),usage:{input_tokens:500,output_tokens:60}};
  };
  const args={flow:flow.id,calls:1,input:20000,output:5000};
  await assert.rejects(reason('a',{},repos,executor),/budget/);
  const first=await reason('a',args,repos,executor);
  assert.equal(first.status,'BLOCKED');
  assert.equal(first.calls,1);
  const blocked=await reason('a',args,repos,executor);
  assert.equal(blocked.calls,1);
  const done=await reason('a',{...args,calls:2},repos,executor);
  assert.equal(done.status,'COMPLETE');
  assert.equal(done.calls,2);
  assert.equal(done.input_tokens,1000);
  assert.equal((await reason('a',args,repos,executor)).cached,1);
  commit(server.dir,{'extra.txt':'unrelated'});
  sync('a',repos);
  assert.equal((await reason('a',args,repos,executor)).cached,1);
  assert.equal(calls,2);
});
