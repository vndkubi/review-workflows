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

test('Java ranges require an isolated declaration and a uniquely identified invocation',()=>{
  const {javaRanges}=require('../src/web/discovery');
  const file='src/main/java/OrderController.java', text='@Override\r\nvoid send() {\r\n  store.save(order);\r\n}\r\n';
  const event={file,in:'send',line:3,name:'save',owner:'OrderService',params:1};
  const call={op:'METHOD_INVOCATION',name:'save',owner:event.owner,line:3,target:'OrderService#save(Order)',args:[{}]};
  const method={file,kind:'METHOD',method:'Orders#send()',line:1,end:4,resolution:'RESOLVED',
    body:{op:'BLOCK',line:2,args:[call]}};
  const lookup=(program,source=text)=>javaRanges({analysis:{program}},[{file,text:source}]);
  const range=lookup([method,{...method,file:'Other.java'}]);
  assert.deepEqual(range(event),{start:1,end:4});
  for (const patch of [{line:2},{in:'other'},{owner:'OtherService'},{name:'store'},{params:2}])
    assert.equal(range({...event,...patch}),null);
  for (const patch of [{file:'Other.java'},{kind:'CONSTRUCTOR'},{resolution:'UNKNOWN'},{end:20},{body:null}])
    assert.equal(lookup([{...method,...patch}])(event),null);
  for (const args of [[call,call],[{...call,op:'MEMBER_REFERENCE'}],[call,{op:'LAMBDA_EXPRESSION'}],
    [call,{op:'NEW_CLASS',anonymous:true}],[{...call,target:null}]])
    assert.equal(lookup([{...method,body:{...method.body,args}}])(event),null);
  for (const line of [1,3,4]) assert.equal(lookup([method,{...method,line,end:line}])(event),null);
  assert.equal(lookup(undefined)(event),null);
  assert.equal(lookup([method],text.replace('\r\n','\r'))(event),null);
  assert.equal(lookup([method],text.replace('void','\\u000avoid'))(event),null);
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

function exampleBounds() {
  const form = {rules:[{field:'phone',bound:'minLength',limit:10},{field:'phone',bound:'maxLength',limit:10}]};
  const field = {key:'phone',min:1,max:20,low:{line:2},high:{line:3}};
  const op = {file:'api.yml',body:{ref:{line:1},fields:[field]}};
  const cite = ref=>ref;
  return {form,op,field,cite};
}

test('length comparisons include both directions and safe adjacent ASCII lengths',()=>{
  const { compareLengths } = require('../src/web/discovery');
  const {form,op,field,cite} = exampleBounds();
  const [phone] = compareLengths(form,op,cite);
  assert.deepEqual(phone.cases.map(c=>c.n),[0,1,2,9,10,11,19,20,21]);
  assert.deepEqual(phone.cases.slice(3,6),[
    {n:9,client:false,api:true},{n:10,client:true,api:true},{n:11,client:false,api:true}]);
  assert.equal(phone.differs,true);
  field.min = field.max = 10;
  assert.equal(compareLengths(form,op,cite)[0].differs,false);
  field.min = 11;
  field.max = 100;
  assert.deepEqual(compareLengths(form,op,cite)[0].cases.find(c=>c.n === 10),{n:10,client:true,api:false});
});

test('ambiguous fields, incomplete ranges or missing references yield no length comparison',()=>{
  const { compareLengths } = require('../src/web/discovery');
  const {form,op,field,cite} = exampleBounds();
  for (const other of [null,{}, {rules:form.rules.slice(1)}, {rules:[...form.rules,...form.rules]},
    {rules:form.rules.map(r=>({...r,field:'Phone'}))}]) assert.deepEqual(compareLengths(other,op,cite),[]);
  for (const fields of [[field,field],[{...field,min:-1}],[{...field,max:Number.MAX_SAFE_INTEGER}],
    [{...field,min:21}],[{...field,min:null}],[{...field,low:null}]]) {
    assert.deepEqual(compareLengths(form,{...op,body:{...op.body,fields}},cite),[]);
  }
  assert.deepEqual(compareLengths(form,op,()=>null),[]);
  assert.deepEqual(compareLengths(form,null,cite),[]);
});
