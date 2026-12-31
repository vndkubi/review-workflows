'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('discovery only resolves local branches, remote tracking refs or a full commit',()=>{
  const { revision } = require('../src/web/discovery');
  assert.equal(revision('master'),'refs/heads/master');
  assert.equal(revision('release/mobile'),'refs/heads/release/mobile');
  assert.equal(revision('refs/remotes/origin/main'),'refs/remotes/origin/main');
  assert.equal(revision('a'.repeat(40)),'a'.repeat(40));
  for (const ref of ['','-h','a..b','HEAD^','a:b','main@{1}','refs/tags/a',null]) assert.throws(()=>revision(ref));
});

test('discovery keeps ambiguous implementations and controller calls unresolved',()=>{
  const { connect } = require('../src/web/discovery');
  const op={operation:'create',root:'a',verb:'post',path:'/orders'};
  const call={...op,file:'orders.service.ts',serviceClass:'Orders',method:'send'};
  const ui={service:call.file,serviceClass:'Orders',method:call.method};
  const action={file:'OrderController.java',in:'create',owner:'orders.OrderService',name:'saveOrder',params:1};
  const impl={file:'OrderServiceImpl.java',supers:[action.owner]};
  const save={file:impl.file,in:action.name,name:'save',owner:'orders.OrderRepository',params:1};
  const link=(events,types=[impl],views=[ui])=>connect(call,[op],views,events,types);
  assert.equal(link([action,save]).save,save);
  assert.equal(link([action,save]).ui,ui);
  assert.equal(link([action,save],[impl],[{...ui,serviceClass:'Other'}]).ui,null);
  assert.equal(link([action,save],[impl,impl]).save,null);
  assert.equal(link([action,action,save]).action,null);
  assert.equal(link([action,save,save]).save,null);
  assert.equal(link([action,save],[impl],[ui,ui]).ui,null);
  assert.equal(link([action,save],[impl],[{...ui,service:'wrong.ts'}]).ui,null);
  assert.equal(connect(call,[op,op],[ui],[action,save],[impl]).action,null);
  assert.equal(link([{...action,in:'other'},save]).save,null);
});

test('discovery rejects changed reports, incomplete jobs, altered pins and restricted access',t=>{
  const fs = require('node:fs'), path = require('node:path');
  const {readReport} = require('../src/web/discovery');
  const dir = path.join(require('../src/lib/runs').RUNS,'.jobs');
  const id = Date.now().toString(36)+'-'+require('node:crypto').randomBytes(3).toString('hex');
  const file = path.join(dir,id+'.flows.json');
  const job = {id,kind:'discovery',args:['client','sha','server','sha'],status:'succeeded'};
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(file,JSON.stringify({args:job.args,flows:[{}]}),{flag:'wx'});
  t.after(()=>fs.unlinkSync(file));
  job.flowDigest = readReport(job,true).digest;
  assert.equal(readReport(job).report.flows.length,1);
  assert.throws(()=>readReport({...job,status:'cancelled'}));
  assert.throws(()=>readReport({...job,args:[]}));
  assert.throws(()=>readReport({...job,id:'../other'}));
  const prev = process.env.ARW_PAYMENT_DATA;
  try {
    process.env.ARW_PAYMENT_DATA = 'restricted';
    assert.throws(()=>readReport(job),/restricted/);
  } finally {
    if (prev === undefined) delete process.env.ARW_PAYMENT_DATA;
    else process.env.ARW_PAYMENT_DATA = prev;
  }
  fs.appendFileSync(file,' ');
  assert.throws(()=>readReport(job));
});
