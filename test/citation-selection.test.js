'use strict';
// Seen on apache/camel#31818. A verification array used E1 through E11
// with eleven sources. A full rewrite lost the original FLOW binding.
const test = require('node:test');
const assert = require('node:assert/strict');
const {tmpDir, scriptedExecutor} = require('./helpers');
process.env.ARW_RUNS_DIR = tmpDir('arw-citations-');
const {scenario} = require('./fixtures/phase2');
const validate = require('../src/lib/validate');
const completion = require('../src/lib/packet-completion');

function setup(withSpec=false) {
  const c = scenario('boundary','risk',withSpec);
  const {unit, sources, parsed, plan} = c, context = sources.context;
  context.context_id='0000000000000000';
  context.execution = {numbered_patch:'context', context_compaction:'compact'};
  require('../src/lib/consequences').attach([unit],parsed,{scenarios:[plan],rules:[]},
    {head_sha:context.source.head_sha,approved:withSpec,specDigest:plan.spec_digest});
  const packet = c.answer(unit.obligations[0].id), f = packet.findings[0];
  const flow = packet.hypothesis_verdicts[0], site=f.evidence[0];
  context.source.reviewable=[site.path];
  f.evidence.push(structuredClone(flow.evidence[1]));
  f.verification.evidence=[structuredClone(f.evidence[1]), 'E2'];
  const spec={unit,packetRole:'technical',validate:p=>validate.validatePacket(p,{
    unit,sources,role:'technical',items:[],requirements:null,expectedDependencyRefs:[]})};
  const planRepair=table=>completion.target(packet,completion.diagnostics(packet,unit,'technical',sources),context,spec,sources,table);
  return {context,packet,f,flow,site,sources,spec,planRepair};
}

for(const withSpec of [false,true])test('an unresolved verification slot requires explicit local selection, spec='+withSpec,()=>{
  const {packet,context,planRepair,spec,site}=setup(withSpec);
  const before=structuredClone(packet),t=planRepair();
  assert.equal(t?.scoped?.kind,'citation_selection');
  assert.deepEqual(t.paths,['/findings/0/verification/evidence/1']);
  assert.deepEqual(packet,before);
  const apply=o=>completion.merge(t,o,context,spec);
  const valid={base_hash:t.hash,select:[0]};
  for(const bad of [{...valid,base_hash:'stale'},{...valid,select:[]},{...valid,select:[1]},
    {...valid,select:['0']},{...valid,select:[0,0]},{...valid,findings:[]},{...valid,select:[-1]}])
    assert.throws(()=>apply(bad));
  const next=apply(valid);
  const expected=structuredClone(before);
  expected.findings[0].verification.evidence[1]=site;
  assert.deepEqual(next,expected);
  assert.deepEqual(spec.validate(next),[]);
  next.findings[0].title='replacement';
  assert.throws(()=>completion.scopeDelta(t,next));
  const tampered=apply(valid);
  tampered.findings[0].verification.evidence[1].quote='other text';
  assert.throws(()=>completion.scopeDelta(t,tampered));
  assert.throws(()=>completion.merge(t,valid,{...context,context_digest:'z'},spec));
  t.packet.summary='new draft';
  assert.throws(()=>apply(valid));
});

test('a masked FLOW error can add only an already pinned index with separate confirmation',()=>{
  const {flow,packet,planRepair,context,spec}=setup();
  const check=flow.checks[2], intended=check.evidence_indices[0];
  check.evidence_indices=[1];
  const t=planRepair();
  assert.equal(t?.scoped?.kind,'citation_selection');
  assert.deepEqual(t.paths,['/findings/0/verification/evidence/1','/hypothesis_verdicts/0/checks/2/evidence_indices']);
  assert.throws(()=>completion.merge(t,{base_hash:t.hash,select:[0]},context,spec));
  const next=completion.merge(t,{base_hash:t.hash,select:[0,0]},context,spec);
  assert.deepEqual(next.hypothesis_verdicts[0].checks[2].evidence_indices,[1,intended]);
  assert.deepEqual(spec.validate(next),[]);
  next.hypothesis_verdicts[0].checks[2].reason='edited elsewhere';
  assert.throws(()=>completion.scopeDelta(t,next));
  assert.deepEqual(packet.hypothesis_verdicts[0].checks[2].evidence_indices,[1]);
});

test('no guessing missing aliases, external evidence, invalid paths or unsupported findings',()=>{
  for(const change of [
    a=>{a.context.execution.numbered_patch=false;},
    a=>{a.f.verification.evidence[1]='unknown';},
    a=>{a.f.evidence[0]={...a.site,repo:'other'};},
    a=>{a.f.evidence[0]={...a.site,path:'../Service.java'};},
    a=>{a.f.evidence[0]={...a.site,path:'old/Service.java'};a.context.source.reviewable.push('alt/Service.java');},
    a=>{a.f.title=null;},
    a=>{a.flow.evidence=[];},
    a=>{a.f.verification.evidence[0]=a.site; a.f.verification.evidence.push(a.f.evidence[1]);}
  ]){
    const a=setup();change(a);
    assert.notEqual(a.planRepair()?.scoped?.kind,'citation_selection');
  }
});

test('a coverage range crossing a gap in displayed lines stays on its named file and revision',()=>{
  const {packet,site,f,sources,planRepair,context,spec}=setup();
  f.verification.evidence=[site];
  const row=packet.coverage[0];row.evidence=['D2:3-5'];
  const lines=sources.code(site.path);
  const table={byKey:new Map([['D2',{path:site.path,revision:'reviewed',lines:new Map([[3,lines[2]]])}]])};
  const t=planRepair(table);
  assert.equal(t?.scoped?.kind,'citation_selection');
  const next=completion.merge(t,{base_hash:t.hash,select:[0]},context,spec);
  assert.deepEqual(next.coverage[0].evidence,[{...site,start_line:3,end_line:5,revision:'reviewed',quote:lines.slice(2,5).join('\n')}]);
  assert.deepEqual(next.findings,packet.findings);
  for(const ref of ['D1:3-5','B2:3-5','D2:1-3','D2:3-1000','D2:0']) {
    row.evidence=[ref];
    assert.notEqual(planRepair(table)?.scoped?.kind,'citation_selection');
  }
});

test('a malformed source and its E reference require both confirmations and the same frozen lines',()=>{
  const {planRepair,f,packet,spec,site,context}=setup();
  const original=f.evidence[1];
  f.evidence[1]={...original,path:'src/duplicated/Service.java'};
  f.verification.evidence=['E1'];
  const t=planRepair();
  assert.equal(t?.scoped?.kind,'citation_selection');
  assert.deepEqual(t.paths,['/findings/0/evidence/1','/findings/0/verification/evidence/0']);
  const next=completion.merge(t,{base_hash:t.hash,select:[0,0]},context,spec);
  assert.deepEqual(next.findings[0].verification.evidence,[original]);
  assert.deepEqual(next.findings[0].evidence,[site,original]);
  assert.deepEqual(next.hypothesis_verdicts,packet.hypothesis_verdicts);
  f.evidence[1].quote='a completely unrelated statement';
  assert.notEqual(planRepair()?.scoped?.kind,'citation_selection');
});

test('a schema error cannot conceal a wrong authority quote or change the authority itself',()=>{
  const {planRepair,f,packet,spec,context,site}=setup();
  const original=structuredClone(f.authority);
  f.authority.source={...site,quote:'return <b>total</b> > 100;'};
  const t=planRepair();
  assert.equal(t?.scoped?.kind,'citation_selection');
  assert.ok(t.paths.includes('/findings/0/authority/source'));
  const next=completion.merge(t,{base_hash:t.hash,select:[0,0]},context,spec);
  assert.deepEqual(next.findings[0].authority,original);
  assert.deepEqual(spec.validate(next),[]);
  next.findings[0].authority.id='different';
  assert.throws(()=>completion.scopeDelta(t,next));
  packet.findings[0].authority.source.quote='authorize unlimited access';
  assert.notEqual(planRepair()?.scoped?.kind,'citation_selection');
});

test('an oversized invalid verification index sends one short question and preserves the finding',async()=>{
  const {context,packet,spec,sources}=setup();
  packet.summary='Private unrelated content '.repeat(3100);
  const prompts=[];
  const executor=scriptedExecutor((prompt,opts,i)=>{
    prompts.push(prompt);
    if(!i)return JSON.stringify(packet);
    const template=JSON.parse(prompt.trim().split('\n').at(-1));
    assert.deepEqual(template.select,[null]);
    return JSON.stringify({...template,select:[0]});
  });
  const env={context,executor,receipts:{},verify:()=>[],sources,log:()=>{},flushReceipts:()=>{},runDir:tmpDir('arw-single-')};
  const result=await require('../src/lib/driver').runModelJob(env,{...spec,label:'T1-technical',
    outRel:'t1.json',model:'local',buildPrompt:()=>'ORIGINAL FULL REVIEW'});
  assert.equal(result.status,'EXECUTED_PASS');
  assert.equal(prompts.length,2);
  assert.doesNotMatch(prompts[1],/ORIGINAL FULL REVIEW|Private unrelated content/);
  assert.ok(Buffer.byteLength(prompts[1])<16000);
  assert.deepEqual(result.value.hypothesis_verdicts,packet.hypothesis_verdicts);
  assert.equal(result.value.findings[0].title,packet.findings[0].title);
});

test('a declined selection cannot approve a packet, silently modify a claim or request a full rewrite',async()=>{
  const {context,packet,spec,sources}=setup(true);
  const before=structuredClone(packet),prompts=[];
  const executor=scriptedExecutor((prompt,opts,i)=>{
    prompts.push(prompt);
    if(!i)return JSON.stringify(packet);
    const reply=JSON.parse(prompt.trim().split('\n').at(-1));
    return JSON.stringify({...reply,select:[]});
  });
  const env={context,executor,receipts:{},verify:()=>[],sources,log:()=>{},flushReceipts:()=>{},runDir:tmpDir('arw-decline-')};
  const result=await require('../src/lib/driver').runModelJob(env,{...spec,label:'T1-technical',
    outRel:'t1.json',model:'local',buildPrompt:()=>'ORIGINAL FULL REVIEW'});
  assert.equal(result.status,'INCONCLUSIVE');
  assert.equal(prompts.length,2);
  assert.equal(env.receipts['t1.json'][1].no_progress.reason,'declined');
  assert.ok(prompts.slice(1).every(p=>!p.includes('ORIGINAL FULL REVIEW')));
  assert.deepEqual(packet,before);
});

test('aliases with multiple possible sources require a choice from the same claim',()=>{
  const {f,planRepair,packet,context,spec,site}=setup();
  f.verification.evidence=['E9'];
  const t=planRepair();
  assert.equal(t?.scoped?.slots[0].options.length,2);
  const next=completion.merge(t,{base_hash:t.hash,select:[1]},context,spec);
  assert.deepEqual(next.findings[0].verification.evidence,[f.evidence[1]]);
  assert.notDeepEqual(next.findings[0].verification.evidence,[site]);
  assert.deepEqual(next.hypothesis_verdicts,packet.hypothesis_verdicts);
  t.scoped.slots[0].options[1].quote='forged';
  assert.throws(()=>completion.merge(t,{base_hash:t.hash,select:[1]},context,spec),/stale draft/);
});
