'use strict';
// Both runs of appsmithorg/appsmith#42390 cited the implementation, not
// the caller, at C30. A simultaneous graph error forced an entire rewrite.
const test=require('node:test');
const assert=require('node:assert/strict');
const pc=require('../src/lib/packet-completion');
const ef=require('../src/lib/evidence-format');
const graph=require('../src/lib/evidence-graph');
const old={kind:'code',path:'Flag.java',start_line:1,end_line:1,quote:'return true;'};
const added={kind:'code',path:'Caller.java',start_line:2,end_line:2,quote:'return flag.get();'};
const sources={code:file=>file==='Caller.java'?['void x() {',added.quote,'}']:[old.quote]};
const unit={id:'T1',roles:['technical'],covers:['file:Flag.java'],
  impacts:[{id:'C30',from:{path:'Caller.java',line:2,symbol:'x'},to:{path:'Flag.java',symbol:'get'}}],
  evidence_contract:{mode:'required',refs:[{id:'EG-a',path:'Flag.java',line:1}]}};
const spec={unit,packetRole:'technical'};
const ctx={context_digest:'a'.repeat(64),inputs:[{id:'reviewer-snapshot'}],execution:{evidence_repair:'targeted'}};
const diag='$.impact_verdicts[0]: "compatible" needs code evidence in the caller Caller.java (around line 2); without it use "cannot_determine"';
const path='/impact_verdicts/0/evidence';
function setup(mixed=false){
  const packet={unit_id:'T1',role:'technical',context_digest:ctx.context_digest,summary:'unrelated draft',
    impact_verdicts:[{caller:'C30',verdict:'compatible',note:'Checked flag',evidence:[old]}],findings:[]};
  const errors=[diag];
  if(mixed){
    const f={id:'T1-technical-F1',evidence:[old],evidence_links:{
      supports:['unknown'],counter_evidence:[],graph_status:'LINKED',limitations:['keep'],
      sources:[{evidence_index:0,role:'trigger'}]}};
    packet.findings.push(f);
    errors.push(...graph.validate(f,unit).map(e=>'$.findings[0].evidence_links: '+e));
  }
  const t=pc.target(packet,errors,ctx,spec,sources);
  return {packet,errors,t};
}
test('a reviewer can only append a frozen caller quote, without replacing the callee or verdict',()=>{
  const {packet,t}=setup();
  assert.deepEqual(t?.paths,[path]);
  const change=value=>pc.merge(t,{changes:[{path,value}]},ctx,spec);
  const good=change([old,added]);
  assert.deepEqual(good.impact_verdicts[0],{...packet.impact_verdicts[0],evidence:[old,added]});
  for(const bad of [[added],[old,old],[old,{...added,start_line:3,end_line:3}],
    [old,{...added,revision:'base'}],[old,{...added,quote:'fabricated'}],[old,{...added,repo:'other'}]])
    assert.throws(()=>change(bad),/caller evidence/);
  good.impact_verdicts[0].verdict='cannot_determine';
  assert.throws(()=>pc.scopeDelta(t,good),/protected/);
});
test('mixed repair isolates only the required caller and affected graph links',()=>{
  const {packet,t}=setup(true);
  assert.deepEqual(t?.paths,['/findings/0/evidence_links',path]);
  const closure=pc.repairContext(t,{unit,sources});
  const {prompt,stats}=ef.prepare('x'.repeat(100000),t,unit,{compact:true,closure});
  assert.equal(stats.isolated_repair,true);
  assert.ok(prompt.includes(added.quote)&&prompt.includes('EG-a')&&!prompt.includes(packet.summary));
  const links={...packet.findings[0].evidence_links,supports:['EG-a']};
  const merge=value=>pc.merge(t,{changes:[{path,value:[old,added]},{path:t.paths[0],value}]},ctx,spec);
  assert.equal(merge(links).findings[0].id,packet.findings[0].id);
  assert.throws(()=>merge({...links,sources:[]}),/source link/);
  assert.throws(()=>merge({...links,limitations:[]}),/limitations/);
  assert.throws(()=>merge({...links,graph_status:'UNAVAILABLE',supports:[]}),/graph_status/);
});
test('no caller edit from forged diagnostics, unavailable lines, unrelated roles or regular reviews',()=>{
  const {packet,errors}=setup();
  for(const [e,c,s,src] of [[[diag.replace('2)','8)')],ctx,spec,sources],[errors,{...ctx,inputs:[]},spec,sources],
    [errors,ctx,{...spec,packetRole:'business'},sources],[errors,ctx,spec,{code:()=>null}],
    [[diag,diag],ctx,spec,sources],[errors,ctx,spec,null]]){
    assert.equal(pc.target(packet,e,c,s,src),null);
  }
});

test('a budgeted review starts at least one explicit file check when the queue is dominated by hunts',()=>{
  const {reviewerOrder}=require('../src/lib/driver');
  const job=(id,hunt,required=true)=>({unit:{id,hunt,covers:['file:x','viewpoint:'+id]},role:'technical',required});
  const jobs=[job('a',true),job('b',true),job('c',true),job('d',true),job('e',true),job('vote',false,false),job('f',false),job('g',false)];
  assert.deepEqual(reviewerOrder(jobs,4).map(j=>j.unit.id),['a','b','c','f','d','e','vote','g']);
  assert.deepEqual(reviewerOrder(jobs,1).map(j=>j.unit.id),['a','f','b','c','d','e','vote','g']);
  assert.deepEqual(reviewerOrder(jobs.slice(0,5),4),jobs.slice(0,5));
  assert.deepEqual(reviewerOrder(jobs.slice(4),4),jobs.slice(4));
  assert.equal(jobs[3].unit.id,'d');
});

function dispatch(){
  const call={...added,quote:'return flag.get();'};
  const base=setup(true);
  const spec2=structuredClone(spec),u=spec2.unit;
  u.impacts[0].confidence='ast-dispatch';
  u.impacts[0].via='FlagBase';
  u.impacts[0].to.symbol='Flag.get';
  u.impacts.push({id:'C15',from:structuredClone(u.impacts[0].from),to:{symbol:'FlagBase.get',path:'FlagBase.java'},confidence:'ast'});
  u.evidence_contract.refs[0].program_id='d'.repeat(24);
  base.packet.findings[0].evidence_links.supports=['d'.repeat(24)];
  base.packet.impact_verdicts[0].evidence=[{...old,quote:'public boolean get() { return true; }'}];
  base.packet.impact_verdicts.push({caller:'C15',verdict:'compatible',evidence:[call],note:'Caller reads get'});
  const src={code:file=>file===old.path?['public boolean get() { return true; }']:sources.code(file)};
  const errors=()=>[diag,...graph.validate(base.packet.findings[0],u).map(e=>'$.findings[0].evidence_links: '+e)];
  return {packet:base.packet,unit:u,repair:()=>pc.repairReviewerDispatch(base.packet,errors(),ctx,spec2,src)};
}
test('a uniquely bound dispatch reuses only an existing validated caller excerpt and exact program IDs',()=>{
  const {packet,repair}=dispatch(),before=structuredClone(packet);
  const result=repair();
  assert.deepEqual(packet,before);
  const expected=structuredClone(packet);
  expected.findings[0].evidence_links.supports=['EG-a'];
  expected.impact_verdicts[0].evidence.push(added);
  assert.deepEqual(result?.packet,expected);
  assert.deepEqual(result?.origins,[{from:'C15',to:'C30'}]);
});
test('no inferred call, changed code, conflicting verdict, ambiguous program ID or role conversion',()=>{
  for(const change of [
    x=>x.unit.impacts[0].via='Other',x=>x.unit.impacts[1].from.line=3,
    x=>x.unit.impacts[1].to.symbol='FlagBase.set',x=>x.packet.impact_verdicts[1].verdict='not_affected',
    x=>x.packet.impact_verdicts[1].evidence[0].quote='return fake();',
    x=>x.packet.impact_verdicts[0].evidence[0].quote='get() { return false; }',
    x=>x.unit.evidence_contract.refs.push({...x.unit.evidence_contract.refs[0],id:'EG-b'}),
    x=>x.packet.findings[0].evidence_links.supports=['e'.repeat(24)],
    x=>x.packet.findings[0].evidence_links.counter_evidence=['EG-a']]){
    const x=dispatch();change(x);
    assert.equal(x.repair(),null);
  }
});
