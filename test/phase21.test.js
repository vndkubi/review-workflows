'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {names,scenario}=require('./fixtures/phase2');
const flow=require('../src/lib/consequences'),hyp=require('../src/lib/hypotheses');
const completion=require('../src/lib/packet-completion');
const validate=require('../src/lib/validate');
function sample(family,variant,spec,options={}){
  const c=scenario(family,variant,spec);
  const {sources,unit,parsed,plan}=c;
  flow.attach([unit],parsed,{scenarios:[plan],rules:[]},{head_sha:sources.context.source.head_sha,approved:spec,specDigest:plan.spec_digest,...options});
  const o=unit.obligations[0],packet=structuredClone(c.answer(o.id));
  const v=packet.hypothesis_verdicts[0];
  const expected=structuredClone(packet);
  for(const check of v.checks)for(const i of check.evidence_indices)v.evidence[i]={anchor:'F1.'+check.id};
  if(packet.findings.length)packet.findings[0].evidence=[{anchor:'F1.change'}];
  return {c,packet,v,expected,o,unit,sources,
    apply:()=>flow.expand(packet,hyp.assigned(unit,'technical'),sources),
    errors:()=>validate.validatePacket(packet,{sources,unit,role:'technical',items:[],requirements:null,expectedDependencyRefs:[]})};
}
test('verification can repeat a pinned FLOW change only after resolving its exact source',()=>{
  for(const stale of [false,true]){
    const r=sample('boundary','risk',false);
    const f=r.packet.findings[0];
    f.verification.evidence=['E0'];
    if(stale)r.sources.code=()=>null;
    require('../src/lib/numbered-patch').expand({byKey:new Map()},r.packet,r.sources,hyp.assigned(r.unit,'technical'));
    if(stale){
      assert.deepEqual(f.verification.evidence,['E0']);
      assert.ok(r.errors().length);
    }else{
      assert.deepEqual(f.verification.evidence,[r.expected.findings[0].evidence[0]]);
      assert.deepEqual(r.errors(),[]);
    }
  }
});
// Seen on apache/camel#31818. The draft repeated the same FLOW entry
// and caller in a finding and selected both again in verification.
for(const approved of [false,true])test('numbered findings can repeat checked FLOW code without changing a verdict, SPEC='+approved,()=>{
  const r=sample('compatibility','risk',approved),f=r.packet.findings[0];
  f.evidence.push({anchor:'F1.entry'},{anchor:'F1.caller'});
  f.verification.evidence=['E1','E2'];
  const before=structuredClone(r.packet);
  const edits=require('../src/lib/numbered-patch').expand({byKey:new Map()},r.packet,r.sources,hyp.assigned(r.unit,'technical'));
  assert.deepEqual(f.evidence.slice(1),r.expected.hypothesis_verdicts[0].evidence.slice(1,3));
  assert.deepEqual(f.verification.evidence,f.evidence.slice(1));
  assert.equal(edits.filter(e=>e.includes('repeated FLOW')).length,2);
  assert.deepEqual(r.packet.hypothesis_verdicts,r.expected.hypothesis_verdicts);
  assert.deepEqual(r.errors(),[]);
  r.packet.findings[0].evidence=before.findings[0].evidence.slice(1);
  require('../src/lib/numbered-patch').expand({byKey:new Map()},r.packet,r.sources,hyp.assigned(r.unit,'technical'));
  assert.ok(r.errors().length,'the separate change pin is still required');
});
test('a FLOW repeat needs an assigned, supported, indexed code pin in this packet',()=>{
  for(const mutate of [
    r=>r.v.id='other',r=>r.v.checks[2].result='unknown',r=>r.v.checks[2].evidence_indices=[1],
    r=>r.v.evidence[2]={anchor:'F1.entry'},r=>r.v.evidence[2]={anchor:'F1.caller',extra:true},
    r=>r.v.checks.push({...r.v.checks[2]}),r=>r.packet.hypothesis_verdicts.push(structuredClone(r.v)),
    r=>r.sources.code=()=>null,r=>r.o.refs.caller.hash='d'.repeat(64),
    (r,e)=>e.anchor='F1.invariant',(r,e)=>e.anchor='F1.old_new',(r,e)=>e.anchor='F2.caller',
    (r,e)=>e.other=1
  ]){
    const r=sample('compatibility','risk',true),f=r.packet.findings[0],e={anchor:'F1.caller'};
    f.evidence.push(e);f.verification.evidence=['E1'];mutate(r,e);
    require('../src/lib/numbered-patch').expand({byKey:new Map()},r.packet,r.sources,hyp.assigned(r.unit,'technical'));
    assert.equal(f.evidence[1],e,String(mutate));
    assert.deepEqual(f.verification.evidence,['E1']);assert.ok(r.errors().length);
  }
  const r=sample('compatibility','risk',false),e={anchor:'F1.caller'};
  r.packet.findings[0].evidence.push(e);r.apply();
  assert.equal(r.packet.findings[0].evidence[1],e);
});
for(const family of names)test('FLOW draft cites exact pinned lines or keeps gaps for '+family,()=>{
  for(const spec of [true,false])for(const variant of ['guard','risk','missing']){
    const r=sample(family,variant,spec);
    assert.ok(r.errors().length);
    assert.ok(r.apply().length);
    assert.deepEqual(r.errors(),[]);
    assert.deepEqual(r.packet,r.expected);
    assert.deepEqual(r.apply(),[]);
  }
});
test('misleading and stale shorthand cannot replace evidence or bypass source checks',()=>{
  for(const mutate of [
    r=>r.v.evidence[0].quote='wrong',r=>r.v.evidence[0].anchor='F2.entry',
    r=>r.v.evidence[0].anchor='F1.entry',r=>r.o.refs.entry.hash='0'.repeat(64),
    r=>r.sources.context.inputs[0].sha256='0'.repeat(64),r=>r.sources.code=()=>null,
    r=>r.v.checks.push({...r.v.checks[0],id:'rounding'}),r=>r.packet.findings=[],
    r=>r.v.id='other',r=>r.packet.findings[0].evidence[0].anchor='F1.receiver'
  ]){
    const r=sample('boundary','risk',true);
    mutate(r);r.apply();assert.ok(r.errors().length,String(mutate));
  }
});
test('FLOW prompt names exactly the required keys and unresolved conditions',()=>{
  const r=sample('boundary','missing',false);
  const s=hyp.prompt(r.unit,'technical',{compact:true,sources:r.sources});
  assert.match(s,/F1.change/);assert.match(s,/equal.*unknown/);
  assert.doesNotMatch(s,/Check rounding separately/);
  assert.ok(!s.includes('H01 requires'));
  assert.match(JSON.stringify(completion.template(r.unit,'technical').$defs.hypothesisVerdict),/F1.change/);
  assert.ok(!hyp.prompt(r.unit,'technical').includes('F1.change'));
});
test('compiled compatibility is explicit, hashed and cannot reinterpret other families',()=>{
  const {sha256}=require('../src/lib/util');
  for(const family of ['compatibility','boundary']){
    const {plan,unit,parsed}=scenario(family,'guard',false);
    const m={repo:'test',owner:'test',checklist_sha256:sha256(''),rules:[],scenarios:[plan]};
    const check=()=>flow.checkManifest(m,'test','',[]);
    plan.surface='arbitrary';
    assert.throws(check);
    plan.surface='compiled_client';
    if(family!=='compatibility'){assert.throws(check);continue;}
    check();flow.attach([unit],parsed,m,{head_sha:'a'.repeat(40)});
    assert.match(hyp.prompt(unit,'technical'),/client compiled/);
    assert.equal(unit.obligations[0].required_checks.length,13);
  }
});
test('ambiguous duplicate keys and controls cannot be silently accepted',()=>{
  const parse=require('../src/lib/util').parseModelJson;
  for(const raw of ['{"x":1,"x":2}','{"a":[{"x":"ok","\\u0078":"changed"}]}','{"quote":"a\u0001b"}'])
    assert.throws(()=>parse(raw));
  assert.deepEqual(parse('{"a":[{"x":"}}"},{"x":"{"}]}'),{a:[{x:'}}'},{x:'{'}]});
});
test('diagnostics map errors to runtime owners, never to model-supplied edit paths',()=>{
  const {unit,o}=sample('boundary','guard',true);
  const errors=[o.id+': missing exact source for above',o.id+': unexpected condition rounding',
    o.id+': missing exact source for rounding','$.impact_verdicts[99]: bad','$.findings[0].evidence_links: UNKNOWN_EVIDENCE_ID prose'];
  const result=flow.diagnostics(unit,errors);
  assert.equal(result.length,5);
  assert.equal(result[0].key,'above');
  assert.equal(result[1].group,result[2].group);
  assert.equal(result[3].owner,null);
  assert.equal(result[4].code,'GRAPH_LINK');
  assert.ok(!JSON.stringify(result).includes('prose'));
});
test('restore a unique pinned Java line prefix only, leaving ambiguous or significant whitespace unresolved',()=>{
  for (const mode of ['unique','repeated','wrong','python','range','wrong-revision','invisible']) {
    const {unit,expected:p,sources,o}=sample('boundary','guard',false);
    const ev=p.hypothesis_verdicts[0].evidence[3],ref=o.refs.change;
    const text=sources.code(ref.path);
    const full='    '+ev.quote;
    text[3]=full;ref.hash=require('../src/lib/util').sha256(full);
    if(mode==='repeated')text.push(full);
    if(mode==='wrong')ev.quote+='x';
    if(mode==='python')ev.path=ref.path='a.py';
    if(mode==='range')ev.end_line++;
    if(mode==='wrong-revision')ev.revision='base';
    if(mode==='invisible')ev.quote='\u200b'+ev.quote;
    const snapshot=structuredClone(ev);
    const changes=flow.expand(p,unit.obligations,sources);
    assert.equal(changes.length,mode==='unique'?1:0,mode);
    assert.deepEqual(ev,mode==='unique'?{...snapshot,quote:full}:snapshot);
  }
});
