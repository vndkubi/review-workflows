'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {fixture,commit}=require('./fixtures/skb');

test('audit validates source, missing code, contradictions and stale decisions independently of gates',async t=>{
  const {root,server,repos}=fixture(t);
  process.env.ARW_RUNS_DIR=path.join(root,'runs');
  const {registry}=require('../src/lib/skb/store');
  const {sync,snapshot}=require('../src/lib/skb/sync');
  const {reason,packFor}=require('../src/lib/skb/reason');
  const {audit,feedback,verify}=require('../src/lib/skb/audit');
  registry('init','a',{},repos);
  registry('add-source','a',{repo:'example/server',role:'backend'},repos);
  sync('a',repos);
  const s=snapshot('a'),flow=s.discovery.flows.find(f=>f.name==='POST /refund');
  const nodes=new Map(s.graph.nodes.map(n=>[n.id,n]));
  const ev=packFor(flow,nodes,repos).refs.E1;
  assert.ok(verify(ev,nodes,repos));
  for(const bad of [{sha:server.base},{path:'Other.java'},{start:0},{digest:'x'},{blob:'x'}])
    assert.equal(verify({...ev,...bad},nodes,repos),false);
  const result={feature:'Refund',claims:[{kind:'step',text:'refund called',basis:'OBSERVED',evidence:['E1']}],
    scenarios:[{kind:'success',text:'refund',evidence:['E1']},{kind:'failure',text:'unknown',evidence:[]}],gaps:['timeout']};
  await reason('a',{flow:flow.id,calls:1,input:20000,output:2000},repos,async()=>({ok:true,output:JSON.stringify(result),usage:{input_tokens:1,output_tokens:1}}));
  const a=audit('a',repos);
  assert.equal(a.coverage.reasoning.n,1);
  assert.equal(a.records[0].status,'SOURCE_MATCHED');
  assert.equal(audit('a',{}).records[0].status,'UNVERIFIED');
  const args={snapshot:s.id,flow:flow.id,subject:'limit',by:'user',decision:'confirm'};
  feedback('a',{...args,basis:'SPECIFIED',text:'30'});
  feedback('a',{...args,basis:'OBSERVED',text:'15'});
  assert.equal(audit('a',repos).contradictions.length,1);
  commit(server.dir,{'Refund.java':'@Path("/refund")\nclass Refund {\n @POST\n public void refund() { reject(); }\n}'});
  sync('a',repos);
  assert.throws(()=>feedback('a',{...args,text:'20',basis:'OBSERVED'}),/stale/);
  assert.equal(audit('a',repos).decisions.filter(d=>d.status==='STALE').length,2);
});
