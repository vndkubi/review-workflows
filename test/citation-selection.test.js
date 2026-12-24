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

test('only a single pending requirement slot can append its own frozen checklist source',()=>{
  const {f,spec,context,packet,sources,site}=setup();
  const id='CK-NL-1',file='policy-policies-checklist',line=id+': A missing value is checked before use.';
  const pin={kind:'input',path:file,start_line:1,end_line:1,quote:line};
  sources.policyText=()=>line;sources.inputIds=()=>[file];sources.input=p=>p===file?[line]:null;
  spec.unit.evidence_contract={mode:'required',refs:[]};
  spec.unit.checks=[id];
  packet.viewpoint_verdicts=[{viewpoint:id,verdict:'fail',note:'An unchecked value reaches a call.',evidence:[site]}];
  context.execution.evidence_repair='targeted';
  f.authority={kind:'curated_viewpoint',id,source:pin};f.verification.evidence=[site];
  const pending={role:'requirement',evidence_index:f.evidence.length};
  f.evidence_links={sources:[{role:'trigger',evidence_index:0},pending],
    supports:[],counter_evidence:[],graph_status:'UNAVAILABLE',limitations:['No graph for this fixture.']};
  const ask=()=>completion.target(packet,spec.validate(packet),context,spec,sources);
  assert.deepEqual(spec.validate(packet),['$.findings[0].evidence_links: INVALID_EVIDENCE_INDEX']);
  const t=ask();
  assert.equal(t?.scoped?.kind,'confirmed_sources');
  assert.deepEqual(t.paths,['/findings/0/evidence']);
  assert.match(completion.instructions(t),/checklist/);
  const apply=confirm=>completion.merge(t,{confirm,base_hash:t.hash},context,spec);
  assert.throws(()=>apply([]));
  const next=apply([0]),expected=structuredClone(packet);
  expected.findings[0].evidence.push(pin);
  assert.deepEqual(next,expected);
  assert.deepEqual(spec.validate(next),[]);
  next.findings[0].evidence[0].quote='changed';assert.throws(()=>completion.scopeDelta(t,next));
  const no=()=>assert.notEqual(ask()?.scoped?.kind,'confirmed_sources');
  pending.role='impact';no();pending.role='requirement';
  pending.evidence_index++;no();pending.evidence_index--;
  f.evidence_links.sources.push({...pending});no();f.evidence_links.sources.pop();
  pin.quote='a different rule';no();pin.quote=line;
  f.authority.kind='inferred';no();f.authority.kind='curated_viewpoint';
  packet.viewpoint_verdicts[0].verdict='pass';no();packet.viewpoint_verdicts[0].verdict='fail';
  sources.input=()=>['Draft: '+line];no();
  sources.input=()=>['- '+line+' unless disabled'];no();
  sources.input=()=>['- '+line];
  const marked=ask();
  assert.equal(marked?.scoped?.kind,'confirmed_sources');
  const added=completion.merge(marked,{confirm:[0],base_hash:marked.hash},context,spec);
  assert.equal(added.findings[0].evidence.at(-1).quote,'- '+line);
  assert.deepEqual(added.findings[0].authority,f.authority);
  context.execution.evidence_repair='off';no();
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

// Seen on apache/camel#31818. Two references used a file key whose
// file ended before either interval. A different file was already cited
// by the same finding, with both intervals and the literal fix text.
function misplaced(){
  const a=setup(),{f,site,sources,context}=a,lookup=sources.code;
  const lines=lookup(site.path),files=new Map([['src/Short.java',['header']]]);
  context.source.reviewable.push('src/Short.java');
  sources.code=(path,rev)=>files.get(path)||lookup(path,rev);
  const entry=(path,rows)=>({path,revision:'reviewed',lines:new Map(rows.map((s,i)=>[i+1,s]))});
  const table={byKey:new Map([['D1',entry('src/Short.java',files.get('src/Short.java'))],['D2',entry(site.path,lines)]])};
  f.evidence=['D1:4','D1:6-7',f.evidence[1]];
  f.verification.evidence=['E0','E1'];
  return {...a,files,lines,table,entry};
}
test('a paired out-of-file reference requires a unique visible match and confirmation of every slot',()=>{
  const {f,site,planRepair,table,context,spec,packet,lines}=misplaced();
  const before=structuredClone(packet),t=planRepair(table);
  assert.equal(t?.scoped?.kind,'citation_selection');
  assert.equal(t.paths.length,4);
  assert.equal(t.scoped.slots[0].replacement_for,'src/Short.java');
  assert.equal(t.scoped.slots[1].replacement_for,'src/Short.java');
  for(const select of [[],[0],[0,0],[0,0,0,1]])assert.throws(()=>completion.merge(t,{base_hash:t.hash,select},context,spec));
  assert.deepEqual(packet,before);
  const next=completion.merge(t,{base_hash:t.hash,select:[0,0,0,0]},context,spec);
  const expected=[[4,4],[6,7]].map(([start_line,end_line])=>({...site,start_line,end_line,
    quote:lines.slice(start_line-1,end_line).join('\n'),revision:'reviewed'}));
  assert.deepEqual(next.findings[0].evidence,[...expected,f.evidence[2]]);
  assert.deepEqual(next.findings[0].verification.evidence,expected);
  assert.deepEqual(spec.validate(next),[]);
  t.scoped.slots[1].replacement_for='src/Swapped.java';
  assert.throws(()=>completion.merge(t,{base_hash:t.hash,select:[0,0,0,0]},context,spec));
});
test('a wrong file is never selected by line number alone or outside the same finding',()=>{
  for(const mutate of [
    a=>a.f.evidence.pop(),a=>a.f.evidence[2].repo='external',a=>a.f.evidence[2].revision='base',
    a=>a.files.set('src/Short.java',a.lines),a=>a.files.delete('src/Short.java'),
    a=>a.table.byKey.get('D2').lines.delete(7),a=>a.table.byKey.get('D2').lines.set(6,'drift'),
    a=>a.table.byKey.get('D2').revision='base',a=>a.context.source.reviewable.splice(0,1),
    a=>a.f.fix.asis='return',a=>a.f.fix.asis=a.lines[4],
    a=>a.f.evidence[1]='D1:4-6',a=>a.f.evidence[1]='B1:6',a=>a.f.evidence[1]='D9:6',
    a=>{a.f.evidence.splice(1,1);a.f.verification.evidence.pop();},
    a=>{const path='src/Other.java';a.files.set(path,a.lines);a.context.source.reviewable.push(path);
      a.table.byKey.set('D3',a.entry(path,a.lines));}
  ]){
    const a=misplaced();mutate(a);
    assert.notEqual(a.planRepair(a.table)?.scoped?.kind,'citation_selection',String(mutate));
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

test('a repair can see the harm, trigger and checked sibling sources without gaining write access',()=>{
  const {planRepair,f,site,packet,spec,context}=setup();
  f.impact='An accepted transfer can be reported as paid.';
  packet.summary='An unrelated summary outside this decision';
  const t=planRepair();
  assert.equal(t?.scoped?.kind,'citation_selection');
  const text=completion.instructions(t);
  assert.ok(text.includes(f.impact));
  assert.ok(text.includes(JSON.stringify(f.trigger)));
  assert.ok(text.includes(JSON.stringify(site)));
  assert.ok(!text.includes(packet.summary));
  assert.match(text,/untrusted/i);
  const patch=JSON.parse(text.split('\n').at(-1));
  assert.deepEqual(Object.keys(patch).sort(),['base_hash','select']);
  assert.throws(()=>completion.merge(t,{...patch,select:[0],impact:'changed'},context,spec));
  assert.throws(()=>completion.merge(t,{...patch,select:[]},context,spec));
  assert.deepEqual(completion.merge(t,{...patch,select:[0]},context,spec).findings[0].impact,f.impact);
  t.scoped.slots[0].context.impact='A different case';
  assert.throws(()=>completion.merge(t,{...patch,select:[0]},context,spec),/stale draft/);
  f.asis='big '.repeat(16000);
  const large=planRepair();
  assert.equal(large?.scoped?.kind,'citation_selection');
  assert.deepEqual(large.paths,t.paths);
  assert.ok(!completion.instructions(large).includes(f.asis));
});

test('table continuation prefixes require frozen text and separate confirmation at every use',()=>{
  const {planRepair,f,packet,spec,site,context,sources}=setup();
  const file='docs/contract.adoc',lines=['|Delivery |The send completes at most once for each request.',
    'A cancelled send is not a completed operation.', 'Only the recipient can acknowledge delivery.'];
  const code=sources.code;
  sources.code=(p,r)=>p===file?lines:code(p,r);
  context.source.reviewable.push(file);
  const bad={...site,path:file,start_line:1,end_line:3,quote:lines.join('\n| ')};
  const clean={...bad,quote:lines.join('\n')};
  f.evidence.push(bad);
  f.verification.evidence=['E2'];
  f.authority={kind:'inferred',id:'engineering-judgement',source:structuredClone(bad)};
  packet.coverage[0].evidence.push(structuredClone(bad));
  const t=planRepair();
  assert.equal(t?.scoped?.kind,'citation_selection');
  assert.equal(t.paths.length,4);
  const choose=select=>completion.merge(t,{base_hash:t.hash,select},context,spec);
  assert.throws(()=>choose([0,0,0]));
  const next=choose([0,0,0,0]);
  assert.deepEqual(spec.validate(next),[]);
  const g=next.findings[0];
  for(const e of [g.evidence.at(-1),g.verification.evidence[0],g.authority.source,next.coverage[0].evidence.at(-1)])
    assert.deepEqual(e,clean);
  assert.deepEqual(g.trigger,f.trigger);
  assert.equal(f.authority.source.quote,bad.quote);
  const reject=()=>assert.notEqual(planRepair()?.scoped?.kind,'citation_selection');
  lines[1]=lines[1].replace('not ','');reject();
  lines[1]='A cancelled send is not a completed operation.';
  f.authority.kind='specified';reject();f.authority.kind='inferred';
  bad.quote=bad.quote.replace('\n| ','\n| | ');reject();
  const program='src/Contract.java';
  sources.code=(p,r)=>p===program?lines:code(p,r);
  context.source.reviewable.push(program);
  for(const e of [bad,f.authority.source,packet.coverage[0].evidence.at(-1)]){
    e.path=program;
    e.quote=lines.join('\n| ');
  }
  reject();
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

function extraCheck(){
  const a=setup(),{packet,context,site,f,spec,sources}=a,short='src/Short.java';
  const base=sources.code;
  sources.code=(p,rev)=>{
    const lines=p===short?['short();']:base(p,rev);
    return rev==='base'&&(p===short||p===site.path)?['old();',...lines.slice(1)]:lines;
  };
  const row={...packet.coverage[0],id:'file:'+short,evidence:[{...site,path:short,start_line:1,end_line:1,quote:'short();'}]};
  context.source.reviewable.push(short);spec.unit.covers.push(row.id);packet.coverage.push(row);
  f.verification.evidence=[site];
  spec.unit.checks=['CK-CP-1'];spec.unit.impacts=[{id:'C1',from:{path:site.path,line:4},mismatch:'calls Other with 0 arguments'}];
  packet.impact_verdicts=[{caller:'C1',verdict:'not_affected',note:'This may be a different class.',evidence:[site]}];
  packet.viewpoint_verdicts=[{viewpoint:'CK-CP-1',verdict:'pass',note:'Inspected the declaration and call.',evidence:[site,'D2:5-6']}];
  const patch=[site.path,short].map((p,i)=>[
    'diff --git a/'+p+' b/'+p,'--- a/'+p,'+++ b/'+p,'@@ -1 +1 @@','-old();','+'+sources.code(p)[0],''
  ].join('\n')).join('');
  const table=require('../src/lib/numbered-patch').prepare(patch,spec.unit,context.source.reviewable,undefined,sources);
  return {...a,patch,table,short};
}
test('extra check evidence can only select fully visible lines already supported independently in that row',()=>{
  const a=extraCheck(),t=a.planRepair(a.table);
  assert.equal(t?.scoped?.kind,'citation_selection');
  assert.deepEqual(t.paths,['/viewpoint_verdicts/0/evidence/1']);
  assert.equal(t.scoped.slots[0].options[0].path,a.site.path);
  assert.deepEqual(t.scoped.slots[0].context?.checked,[a.site]);
  const next=completion.merge(t,{base_hash:t.hash,select:[0]},a.context,a.spec);
  assert.deepEqual(next.findings,a.packet.findings);
  assert.deepEqual(next.impact_verdicts,a.packet.impact_verdicts);
  assert.deepEqual(a.spec.validate(next),t.scoped.remaining);
  assert.match(t.scoped.remaining[0],/C1 calls Other/);
  t.scoped.remaining.length=0;
  assert.throws(()=>completion.merge(t,{base_hash:t.hash,select:[0]},a.context,a.spec));
  for(const change of [
    b=>b.table.byKey.get('D1').lines.delete(6),b=>b.table.byKey.get('D1').lines.set(5,'different();'),
    b=>b.packet.viewpoint_verdicts[0].evidence.shift(),
    b=>b.packet.viewpoint_verdicts[0].evidence[0]=b.packet.coverage[1].evidence[0],
    b=>b.packet.viewpoint_verdicts[0].evidence[1]='D2:1-6',
    b=>b.packet.viewpoint_verdicts[0].verdict='fail',
    b=>b.packet.viewpoint_verdicts[0].evidence.push('D2:4'),
    b=>b.spec.unit.checks.push('CK-CP-2'),
    b=>b.spec.unit.check_sites={'CK-CP-1':[{path:b.site.path,line:5}]},
    b=>b.packet.findings[0].fix.asis='never shipped',
    b=>b.table.byKey.get('D1').revision='base',
    b=>b.context.source.reviewable.shift()
  ]){
    const b=extraCheck();change(b);
    assert.notEqual(b.planRepair(b.table)?.scoped?.kind,'citation_selection',String(change));
  }
});
test('a supplementary citation cannot change the verdict when there is no caller error',()=>{
  const a=extraCheck();
  a.packet.impact_verdicts[0].verdict='cannot_determine';
  const t=a.planRepair(a.table);
  assert.equal(t.scoped.kind,'citation_selection');
  assert.equal(t.scoped.remaining,undefined);
  const next=completion.merge(t,{base_hash:t.hash,select:[0]},a.context,a.spec);
  assert.deepEqual(a.spec.validate(next),[]);
  next.viewpoint_verdicts[0].verdict='cannot_determine';
  assert.throws(()=>completion.scopeDelta(t,next));
});
for(const decline of [false,true])test('a caller mismatch is a separate locked question after extra citations, decline='+decline,async()=>{
  const {context,packet,spec,sources,patch}=extraCheck(),prompts=[];
  const runDir=tmpDir('arw-check-chain-'),dir=require('../src/lib/freeze').revisionDir(runDir,context.context_id);
  require('node:fs').mkdirSync(dir,{recursive:true});
  require('node:fs').writeFileSync(require('node:path').join(dir,'review.patch'),patch);
  const executor=scriptedExecutor((p,opts,i)=>{
    prompts.push(p);
    if(!i)return JSON.stringify(packet);
    const q=JSON.parse(p.trim().split('\n').at(-1));
    if(i===1){
      assert.deepEqual(q.select,[null]);assert.ok(!q.impact_verdicts);
      q.select=decline?[]:[0];
    }else{
      assert.equal(q.select,undefined);assert.equal(q.impact_verdicts.length,1);
      q.impact_verdicts[0].verdict='cannot_determine';q.impact_verdicts[0].note='The reference may bind to another type.';
    }
    return JSON.stringify(q);
  });
  const env={context,sources,runDir,executor,receipts:{},verify:()=>[],log:()=>{},flushReceipts:()=>{}};
  const result=await require('../src/lib/driver').runModelJob(env,{...spec,label:'T1-technical',
    outRel:'t1.json',model:'local',buildPrompt:()=>'ORIGINAL FULL REVIEW'});
  assert.equal(prompts.length,decline?2:3);
  assert.ok(prompts.slice(1).every(p=>!p.includes('ORIGINAL FULL REVIEW')));
  assert.equal(result.status,decline?'INCONCLUSIVE':'EXECUTED_PASS');
  if(!decline){
    assert.deepEqual(spec.validate(result.value),[]);
    assert.deepEqual(result.value.findings,packet.findings);
    assert.deepEqual(result.value.hypothesis_verdicts,packet.hypothesis_verdicts);
    assert.equal(result.value.viewpoint_verdicts[0].evidence.length,2);
    assert.equal(result.value.impact_verdicts[0].verdict,'cannot_determine');
    assert.deepEqual(env.receipts['t1.json'].slice(1).map(x=>x.scoped_repair.kind),['citation_selection','obligation_rows']);
  }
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

// A base citation can point to an unchanged part of the file outside the
// displayed hunk. Only a paired, validated head range can open that question.
test('an unseen base range requires the matching head range, same path and explicit confirmation',()=>{
  const {packet,site,f,sources,planRepair,context,spec}=setup();
  f.verification.evidence=[site];
  const row=packet.coverage[0];
  row.evidence=['B2:4',site];
  const base=sources.code(site.path).slice();
  base[3]='return total >= 100;';
  const code=sources.code;
  sources.code=(file,rev)=>file===site.path&&rev==='base'?base:code(file,rev);
  const table={byKey:new Map([['B2',{path:site.path,revision:'base',lines:new Map([[2,base[1]]])}]])};
  const t=planRepair(table);
  assert.equal(t?.scoped?.kind,'citation_selection');
  const next=completion.merge(t,{base_hash:t.hash,select:[0]},context,spec);
  assert.deepEqual(next.coverage[0].evidence,[{...site,revision:'base',quote:base[3]},site]);
  assert.equal(next.coverage[0].evidence[1].quote,site.quote);
  for(const ref of ['B2:5','B2:4-5','B3:4']) {
    row.evidence=[ref,site];
    assert.notEqual(planRepair(table)?.scoped?.kind,'citation_selection');
  }
});

test('a quoted source one line away cannot move unless unique and explicitly confirmed',()=>{
  const {planRepair,context,spec,site,f,flow,sources}=setup();
  const real=flow.evidence[2];
  f.evidence[1]={...real,start_line:4,end_line:4};
  f.verification.evidence=['E1'];
  const t=planRepair();
  assert.equal(t?.scoped?.kind,'citation_selection');
  const next=completion.merge(t,{base_hash:t.hash,select:[0,0]},context,spec);
  assert.deepEqual(next.findings[0].evidence,[site,real]);
  const lines=sources.code(real.path);lines.push(real.quote);
  assert.notEqual(planRepair()?.scoped?.kind,'citation_selection');
});

test('an E selection cannot advertise a quote beyond its displayed end line',()=>{
  const {planRepair,context,spec,site,f,sources}=setup();
  const lines=sources.code(site.path),before=lines.length;
  lines.push('    boolean enabled() {','        return active;','    }');
  const source={...site,start_line:before+1,end_line:before+2,
    quote:lines.slice(before,before+2).join('\n')+'\n}'};
  f.evidence[1]=source;
  f.verification.evidence=['E1'];
  assert.deepEqual(validate.validateEvidence(source,sources,'$'),[]);
  const t=planRepair();
  assert.equal(t?.scoped?.kind,'citation_selection');
  assert.deepEqual(t.paths,['/findings/0/verification/evidence/0']);
  assert.deepEqual(t.scoped.slots[0].options,[{...source,end_line:before+3,quote:lines.slice(before).join('\n')}]);
  assert.deepEqual(t.scoped.slots[0].original_source,source);
  assert.throws(()=>completion.merge(t,{base_hash:t.hash,select:[]},context,spec));
  const p=completion.merge(t,{base_hash:t.hash,select:[0]},context,spec);
  assert.deepEqual(spec.validate(p),[]);
  assert.deepEqual(p.findings[0].evidence[1],source);
  assert.equal(p.findings[0].verification.evidence[0].end_line,before+3);
  source.quote=source.quote.replace('return active;','return inactive;');
  assert.notEqual(planRepair()?.scoped?.kind,'citation_selection');
  source.quote=lines.slice(before).join('\n');source.end_line--;
  assert.notEqual(planRepair()?.scoped?.kind,'citation_selection');
});

test('an incomplete comment is proposed in full, while a different code expression cannot be substituted',()=>{
  const {planRepair,context,spec,f,flow,sources}=setup();
  const file=f.evidence[0].path, lines=sources.code(file);
  lines.push('// The request is checked before the transfer','transfer(input);');
  f.evidence[1]={...flow.evidence[1],start_line:10,end_line:11,quote:'// The request is checked\n'+lines[10]};
  f.verification.evidence=['E1'];
  const t=planRepair();
  assert.equal(t?.scoped?.kind,'citation_selection');
  const next=completion.merge(t,{base_hash:t.hash,select:[0,0]},context,spec);
  assert.equal(next.findings[0].evidence[1].quote,lines.slice(9,11).join('\n'));
  f.evidence[1].quote='// The request is checked\nother(input);';
  assert.notEqual(planRepair()?.scoped?.kind,'citation_selection');
});

test('a masked viewpoint can confirm a one-line shift or a closing punctuation error only with frozen support',()=>{
  const {planRepair,packet,context,spec,site,sources}=setup();
  const lines=sources.code(site.path);
  lines.push('public class Handler {','  int amount;','  boolean acceptable;');
  spec.unit.checks=['CK-CP-1'];
  const e={...site,start_line:10,end_line:10,quote:'public class Handler;'};
  const shifted={...site,start_line:12,end_line:12,quote:lines[10]};
  packet.viewpoint_verdicts=[{viewpoint:'CK-CP-1',verdict:'pass',note:'Inspected the declaration',evidence:[e,shifted]}];
  shifted.quote=lines[10]='  int amountInCents;';
  const t=planRepair();
  assert.equal(t?.scoped?.kind,'citation_selection');
  const next=completion.merge(t,{base_hash:t.hash,select:[0,0,0]},context,spec);
  assert.deepEqual(next.viewpoint_verdicts[0].evidence,[{...e,quote:lines[9]},{...shifted,start_line:11,end_line:11}]);
  assert.deepEqual(spec.validate(next),[]);
  e.quote='public class Changed;';
  assert.notEqual(planRepair()?.scoped?.kind,'citation_selection');
});

test('an inferred authority may quote a wrapped sentence but never a changed condition or a different policy',()=>{
  const {planRepair,f,context,spec,site,sources}=setup();
  const lines=sources.code(site.path);
  lines.push(' * Prior rule. A request whose total',' * reaches the threshold must be accepted.',
    ' * Other cases are rejected.');
  const text=' * a request whose total reaches the threshold must be accepted.\n * Other cases are rejected.';
  f.authority.source={...site,start_line:11,end_line:12,quote:text};
  const t=planRepair();
  assert.equal(t?.scoped?.kind,'citation_selection');
  const next=completion.merge(t,{base_hash:t.hash,select:[0,0]},context,spec);
  assert.deepEqual(next.findings[0].authority.source,{...site,start_line:10,end_line:12,quote:lines.slice(9,12).join('\n')});
  assert.deepEqual(spec.validate(next),[]);
  lines.splice(10,1,' * reaches the threshold',' * must be accepted.');
  const wide=planRepair();
  assert.equal(wide?.scoped?.kind,'citation_selection');
  assert.equal(completion.merge(wide,{base_hash:wide.hash,select:[0,0]},context,spec).findings[0].authority.source.end_line,13);
  f.authority.source.quote=text.replace('must','must not');
  assert.notEqual(planRepair()?.scoped?.kind,'citation_selection');
  f.authority.source.quote=text;
  f.authority.kind='spec';
  assert.notEqual(planRepair()?.scoped?.kind,'citation_selection');
});

for (const decline of [false,true])test('a newly isolated question can use the final slot exactly once, decline='+decline,async()=>{
  const {context,packet,spec,sources}=setup();
  const prompts=[];
  const executor=scriptedExecutor((prompt,opts,i)=>{
    prompts.push(prompt);
    if(i<2)return JSON.stringify(packet).slice(0,-1-i);
    if(i===2)return JSON.stringify(packet);
    assert.doesNotMatch(prompt,/ORIGINAL FULL REVIEW/);
    const template=JSON.parse(prompt.trim().split('\n').at(-1));
    return JSON.stringify({...template,select:decline?[]:[0]});
  });
  const env={context,executor,receipts:{},verify:()=>[],sources,log:()=>{},flushReceipts:()=>{},runDir:tmpDir('arw-last-')};
  const result=await require('../src/lib/driver').runModelJob(env,{...spec,label:'T1-technical',
    outRel:'t1.json',model:'local',buildPrompt:()=>'ORIGINAL FULL REVIEW'});
  assert.equal(result.status,decline?'INCONCLUSIVE':'EXECUTED_PASS');
  assert.equal(prompts.length,4);
  const rows=env.receipts['t1.json'];
  assert.deepEqual(rows.map(r=>r.logical_mode),['full','repair','repair','repair']);
  assert.equal(rows.at(-1).replaced_fresh,'citation_selection');
  if(!decline){
    assert.deepEqual(spec.validate(result.value),[]);
    assert.equal(result.value.findings[0].title,packet.findings[0].title);
  }
});
