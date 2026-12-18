'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {tmpDir,scriptedExecutor}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('arw-b751-');
process.env.ARW_PACKET_COMPLETION='targeted';
process.env.CODEX_OUTPUT_SCHEMA='0';
process.env.ARW_EXECUTOR='codex';
const {restoreViewpointPath}=require('../src/lib/reviewer-repair');
const {runModelJob}=require('../src/lib/driver');
const {limits,request}=require('../src/lib/reviewer-session');
const {acquire}=require('../src/lib/review-owner');
const good='a/src/api/F.java',bad='a/src/api/src/api/F.java';
const ev={kind:'code',path:bad,start_line:1,end_line:2,quote:'one\ntwo'};
function packet(e=ev) {
  return {summary:'test',findings:[],recommendation:'no_findings',coverage:[],impact_verdicts:[],
    viewpoint_verdicts:[{viewpoint:'CK-TS-1',verdict:'pass',note:'checked',evidence:[e]}],lead_verdicts:[]};
}
const errors=p=>['$.viewpoint_verdicts[0].evidence[0].path: "'+p.viewpoint_verdicts[0].evidence[0].path+'" does not exist at head'];
const sources={context:{source:{reviewable:[good]}},code:p=>p===good?['one','two']:null};
function job(study='B7.5.1') {
  const context={context_id:'face',context_digest:'a'.repeat(64),inputs:[{id:'reviewer-snapshot'}],
    source:{checkout:'.',reviewable:[good]},execution:{json_recovery:'off'}};
  const unit={id:'T1',study,kind:'technical',roles:['technical'],checks:['CK-TS-1'],impacts:[],depends_on:[],covers:['file:'+good]};
  const draft={...packet(),schema_version:'1.0',context_digest:context.context_digest,unit_id:unit.id,
    role:'technical',dependency_refs:[],item_verdicts:[],
    coverage:[{id:'file:'+good,disposition:'reviewed',note:'checked',evidence:[{...ev,path:good}]}]};
  const env={runDir:tmpDir('arw-b751-'),context,reviewer:true,study,verify:()=>[],log:()=>{},receipts:{},flushReceipts:()=>{},
    sources:{...sources,context,inputIds:()=>[],policyText:()=>''},executor:scriptedExecutor(()=>JSON.stringify(draft))};
  const spec={unit,packetRole:'technical',label:'T1-technical',model:'flash',outRel:'T1.json',buildPrompt:()=> 'review',
    validate:p=>require('../src/lib/validate').validatePacket(p,{sources:env.sources,unit,role:'technical',items:[],requirements:[],expectedDependencyRefs:[]})};
  return {env,spec,draft};
}
test('B7.5.1 revalidates the full packet and records the recovered viewpoint path',async()=>{
  const {env,spec,draft}=job();
  assert.deepEqual(spec.validate(draft),errors(draft));
  const r=await runModelJob(env,spec);
  assert.equal(r.status,'EXECUTED_PASS',JSON.stringify(r.errors));
  assert.equal(env.executor.calls.length,1);
  assert.equal(env.receipts['T1.json'][0].reviewer_viewpoint_path.to,good);
  assert.equal(require('../src/lib/reviewer-study').repairMetrics(env.receipts).recovered,1);
});
// Seen on apache/camel#32135. One repeated directory discarded 54 T1 obligations.
test('a viewpoint path needs one exact tandem duplication and the frozen head quote',()=>{
  const p=packet(), before=structuredClone(p);
  assert.deepEqual(restoreViewpointPath(p,errors(p),sources).packet,packet({...ev,path:good}));
  assert.deepEqual(p,before);
  for(const change of [{quote:'one\ntwo '},{end_line:3},{start_line:0},{repo:'owner/r'},{anchor:'H1'},
    {revision:'base'},{source_ref_id:'A'},{path:'a/src/api/src/other/F.java'},{path:'a/../src/api/F.java'},
    {path:'a/src/other/src/api/F.java'}]) {
    const q=packet({...ev,...change});
    assert.equal(restoreViewpointPath(q,errors(q),sources),null);
  }
  assert.equal(restoreViewpointPath(p,[...errors(p),'unrelated error'],sources),null);
  assert.equal(restoreViewpointPath(p,errors(p),{...sources,code:()=>['one','two']}),null);
  assert.equal(restoreViewpointPath(p,errors(p),{...sources,context:{source:{reviewable:[]}}}),null);
  const q=packet({...ev,path:'x/y/x/y/a/b/a/b/F.java'});
  const choices=['x/y/a/b/a/b/F.java','x/y/x/y/a/b/F.java'];
  assert.equal(restoreViewpointPath(q,errors(q),{context:{source:{reviewable:choices}},code:f=>choices.includes(f)?['one','two']:null}),null);
});

function budget(t,opts={}) {
  const dir=tmpDir('rv-transport-'),lease=acquire(dir,'test');
  t.after(()=>lease.release());
  return limits({nonce:lease.owner.nonce,study:'B7.5.1',unbounded:true,...opts},dir);
}
test('B7.5.1 preserves one content repair after a transport resume, B7.5 stays bounded as before',async t=>{
  for(const study of ['B7.5.1','B7.5']) {
    const {env,spec,draft}=job(study), b=budget(t,{study});
    let calls=0;
    env.executor=b.wrap(async opts=>{
      calls++;
      const res={ok:true,exit_code:0,thread_id:'same',usage:{input_tokens:5,output_tokens:8},turns:1};
      if(calls===1) return {...res,ok:false,turns:0,error_class:'timeout'};
      if(calls===2) {
        assert.equal(opts.resumeThreadId,'same');
        return {...res,output:'invalid'};
      }
      assert.equal(opts.resumeThreadId,undefined);
      draft.viewpoint_verdicts[0].evidence[0]={...ev,path:good};
      return {...res,output:JSON.stringify(draft)};
    });
    const result=await runModelJob(env,spec);
    const current=study==='B7.5.1';
    assert.equal(result.status,current?'EXECUTED_PASS':'INCONCLUSIVE',JSON.stringify(result.errors));
    assert.equal(calls,current?3:2);
    assert.equal(b.ledger.calls[1].transport,current?'resume':undefined);
    const metrics=require('../src/lib/reviewer-study').repairMetrics(env.receipts);
    assert.equal(metrics.transportRetries,1);
    assert.equal(metrics.calls,current?1:0);
    assert.equal(b.check(spec.label),'NO_PROGRESS');
    assert.equal(b.ledger.stop,null);
  }
});
test('a path correction must pass the whole validator and is opt-in',async()=>{
  for(const study of ['B7.5.1','B7.5']) {
    const {env,spec}=job(study);
    const validate=spec.validate;
    let rechecked=0;
    spec.validate=p=>{
      const errs=validate(p);
      if(errs.length) return errs;
      rechecked++;
      return ['other validation issue'];
    };
    env.executor.reviewAdmission=()=>env.executor.calls.length?'NO_PROGRESS':null;
    const r=await runModelJob(env,spec);
    assert.equal(r.status,'INCONCLUSIVE');
    assert.equal(rechecked,study==='B7.5.1'?1:0);
    assert.equal(env.receipts['T1.json'][0].reviewer_viewpoint_path,undefined);
  }
});
test('all transports count against global budgets and cannot buy a third logical attempt',async t=>{
  const call=async()=>({ok:true,usage:{input_tokens:7,output_tokens:1}});
  const send=(b,reviewTransport)=>b.invoke('T1',call,{reviewTransport});
  const b=budget(t);
  for(const mode of [undefined,'resume','network_retry',undefined,'rate_limited']) await send(b,mode);
  assert.equal(b.ledger.calls.length,5);
  assert.equal(b.check('T1'),'NO_PROGRESS');
  for(const [opts,reason] of [[{unbounded:false,maxCalls:2,workUntil:Date.now()+60000},'BUDGET_EXHAUSTED'],
    [{inputBudget:14},'INPUT_BUDGET']]) {
    const limited=budget(t,opts);
    await send(limited);await send(limited,'resume');
    await assert.rejects(send(limited,'resume'),new RegExp(reason));
  }
  const expired=budget(t,{unbounded:false,workUntil:0,maxCalls:3});
  await assert.rejects(send(expired,'resume'),/DEADLINE/);
  assert.equal(request({repo:'acme/shop',pr:1,requestId:'f'.repeat(32),workers:4,study:'B7.5.1',unbounded:true}).study,'B7.5.1');
});
