'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'arw-data-'));
process.env.ARW_RUNS_DIR=root;
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
const {fixture,dataCases}=require('./fixtures/phase1-data');
const {offlinePilot}=require('../src/lib/executor');
const {sha256Value}=require('../src/lib/util');
test('all 18 product, decision and entry combinations obey admission',async()=>{
  const cases=await dataCases();
  assert.equal(cases.length,18);
  for(const c of cases){
    assert.ok(c.ok,JSON.stringify(c));
    if(c.sent){
      assert.equal(c.audit.cleaned,true);
      assert.equal(c.audit.identity,'fixture-'+c.product);
      assert.equal(c.audit.gate,'PENDING');
      assert.equal(c.audit.destination,'internal-fixture');
      assert.equal(c.audit.policy,sha256Value(fixture(c.product).policy));
      assert.notEqual(c.audit.session,c.previous?.session);
      assert.deepEqual(c.audit.grants,['snapshot:read','scratch:write']);
    }
  }
});
test('policy absence, drift, retention, request mismatch and unavailable gateway block before dispatch',async()=>{
  let calls=0;
  for(const key of ['product','storage','account','destination','classification','snapshot','stage','owner','retention','policy','lock','receiver']){
    const opts={...fixture(),receiver:async()=>{calls++;}};
    const args={...opts.request,stage:'resume'};
    if(key==='owner'||key==='retention'){
      delete opts.policy[key];
      opts.lock=sha256Value([opts.policy,args.snapshot]);
    } else if(['policy','lock','receiver'].includes(key))delete opts[key];
    else args[key]='other';
    const result=await offlinePilot(opts)(args);
    assert.equal(result.audit.blocked,true,key);
  }
  assert.equal(calls,0);
});
test('trusted product identity comes from the frozen owner policy',async()=>{
  const {policy,request}=fixture('delta');
  const run=offlinePilot({policy,lock:sha256Value([policy,request.snapshot]),receiver:async()=>({ok:true})});
  policy.destination='other';
  const result=await run({...request,stage:'fresh'});
  assert.ok(result.ok);
  assert.equal(result.audit.identity,'fixture-delta');
});
test('two active workers receive independent scratch and read-only snapshots. Interruption clears both',async()=>{
  const dirs=[],received=[];
  let unblock;
  const ready=new Promise(resolve=>{unblock=resolve;});
  const results=await Promise.all(['red','blue'].map(async product=>{
    const opts=fixture(product);
    const run=offlinePilot({...opts,receiver:async args=>{
      received.push(args);
      dirs.push(fs.readdirSync(root));
      if(received.length===2)unblock();
      await ready;
      throw Error('fixture interruption');
    },scratch:root});
    return run({...opts.request,stage:'retry',prompt:'not part of snapshot'});
  }));
  assert.equal(received.length,2);
  assert.equal(dirs[1].length,2);
  assert.equal(new Set(results.map(r=>r.audit.session)).size,2);
  for(const r of results){
    assert.equal(r.ok,false);
    assert.equal(r.audit.cleaned,true);
    assert.equal(r.audit.reason,'RECEIVER_INTERRUPTED');
  }
  for(const args of received){
    assert.deepEqual(Object.keys(args).sort(),['account','destination','prompt']);
    assert.deepEqual(JSON.parse(args.prompt),fixture(args.account.split('-')[1]).request.snapshot);
  }
  assert.deepEqual(fs.readdirSync(root),[]);
});
