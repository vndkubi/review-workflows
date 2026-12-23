'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {tmpDir,scriptedExecutor}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('arw-p21-');
const repair=require('../src/lib/packet-completion'),{scenario}=require('./fixtures/phase2');
const validate=require('../src/lib/validate');
function setup(){
  const {unit,sources,answer,parsed,plan}=scenario('boundary','guard',false),context=sources.context;
  require('../src/lib/consequences').attach([unit],parsed,{scenarios:[plan],rules:[]},{head_sha:context.source.head_sha});
  const packet=answer(unit.obligations[0].id);
  unit.checks=['CK-PF-1'];unit.impacts=[{id:'C1',from:{line:4,path:packet.coverage[0].evidence[0].path},mismatch:'calls Other with 0 arguments'}];
  packet.impact_verdicts=[{caller:'C1',verdict:'not_affected',note:'Name is ambiguous.',evidence:structuredClone(packet.coverage[0].evidence)}];
  const spec={unit,packetRole:'technical'};
  const errors=p=>validate.validatePacket(p,{unit,sources,role:'technical',items:[],requirements:null,expectedDependencyRefs:[]});
  const target=repair.target(packet,errors(packet),context,spec,sources);
  return {packet,errors,target,spec,context,sources};
}
test('a check path change needs exact lines, unique file and explicit confirmation, with the verdict frozen',()=>{
  const {packet,spec,errors,context,sources}=setup();
  context.execution={numbered_patch:true};
  spec.validate=errors;
  const e=packet.coverage[0].evidence[0];
  context.source.reviewable=[e.path];
  packet.impact_verdicts=[{caller:'C1',verdict:'cannot_determine',note:'The reference may bind to another class.',evidence:[e]}];
  packet.viewpoint_verdicts=[{viewpoint:'CK-PF-1',verdict:'pass',note:'The limit applies.',evidence:[{...e,path:'old/'+e.path}]}];
  const t=repair.target(packet,errors(packet),context,spec,sources);
  assert.equal(t?.scoped?.kind,'confirmed_sources');
  assert.deepEqual(t.paths,['/viewpoint_verdicts/0/evidence/0/path']);
  const next=repair.merge(t,{base_hash:t.hash,confirm:[0]},context,spec);
  assert.deepEqual(errors(next),[]);
  next.viewpoint_verdicts[0].note='edited';
  assert.throws(()=>repair.scopeDelta(t,next));
  const dup='alt/'+e.path;context.source.reviewable.push(dup);
  const alt={...sources,code:(p,r)=>sources.code(p===dup?e.path:p,r)};
  assert.notEqual(repair.target(packet,errors(packet),context,spec,alt)?.scoped?.kind,'confirmed_sources');
  packet.viewpoint_verdicts[0].evidence=[{...e,quote:'some different value'}];
  const span=repair.target(packet,errors(packet),context,spec,sources);
  assert.equal(span?.scoped?.kind,'caller_range');
  assert.deepEqual(span.paths,['/viewpoint_verdicts/0/evidence/0']);
  assert.equal(span.scoped.ranges[0].text,e.quote);
});
test('numbered review never salvages a pass after losing even one citation among many',()=>{
  const {packet,context,sources}=setup();
  context.execution={numbered_patch:true};
  const e=packet.coverage[0].evidence[0],missing={...e,path:'missing/'+e.path};
  const valid={viewpoint:'CK-PF-1',verdict:'pass',note:'Remaining evidence',evidence:[e]};
  const row={...valid,evidence:[e,missing]};
  packet.viewpoint_verdicts=[row,structuredClone(valid),{...row,verdict:'fail'}];
  const before=structuredClone(packet.findings);
  const changes=validate.salvagePacket(packet,sources);
  assert.equal(row.verdict,'cannot_determine');
  assert.match(row.note,/cannot_determine/);
  assert.deepEqual(row.evidence,[e]);
  assert.deepEqual(packet.viewpoint_verdicts[1],valid);
  assert.equal(packet.viewpoint_verdicts[2].verdict,'fail');
  assert.ok(changes.some(c=>c.includes('pass -> cannot_determine')));
  assert.deepEqual(packet.findings,before);
  assert.deepEqual(validate.salvagePacket(packet,sources),[]);
});
test('a numbered technical unit without FLOW can append a missing assigned check without changing a sibling',()=>{
  const {packet,spec,context,sources,errors}=setup();
  context.execution={numbered_patch:'context'};
  delete spec.unit.obligations;
  packet.hypothesis_verdicts=[];
  packet.impact_verdicts[0].verdict='cannot_determine';
  spec.unit.checks.push('CK-CP-1');
  const other={viewpoint:'CK-CP-1',verdict:'pass',note:'Checked callers.',evidence:packet.coverage[0].evidence};
  packet.viewpoint_verdicts.push(other);
  const ask=()=>repair.target(packet,errors(packet),context,spec,sources);
  const t=ask();
  assert.deepEqual(errors(packet),['$.viewpoint_verdicts: missing a verdict for CK-PF-1']);
  assert.equal(t?.scoped?.kind,'obligation_rows');
  assert.deepEqual(t.scoped.checks,['CK-PF-1']);
  const row={viewpoint:'CK-PF-1',verdict:'cannot_determine',note:'The runtime maximum is not in the source.',evidence:[]};
  const patch={base_hash:t.hash,viewpoint_verdicts:[row],impact_verdicts:[]};
  const next=repair.merge(t,patch,context,spec);
  assert.deepEqual(errors(next),[]);
  assert.deepEqual(next,{...packet,viewpoint_verdicts:[other,row]});
  assert.throws(()=>repair.merge(t,{...patch,viewpoint_verdicts:[other]},context,spec));
  next.viewpoint_verdicts[0].note='unrelated';
  assert.throws(()=>repair.scopeDelta(t,next));
  context.execution={};
  assert.notEqual(ask()?.scoped?.kind,'obligation_rows');
});

test('a mismatched filename needs a unique assigned viewpoint site and an unchanged multiline quote',()=>{
  const {packet,spec,context,sources,errors}=setup();
  context.execution={numbered_patch:'context'};
  const file='src/Service.java',other='src/Second.java',lines=sources.code(file);
  context.source.reviewable=[file,other];
  packet.impact_verdicts[0].verdict='cannot_determine';
  const c=packet.hypothesis_verdicts[0].checks[3];
  c.evidence_indices=[2];
  const quote=lines.slice(3,6).join('\n');
  const bad={kind:'code',path:'src/bad/Wrong.java',start_line:4,end_line:5,quote};
  const row={viewpoint:'CK-PF-1',verdict:'pass',note:'Checked the committed operation.',evidence:[...packet.coverage[0].evidence,bad]};
  packet.viewpoint_verdicts.push(row);
  spec.unit.check_sites={'CK-PF-1':[{path:file,line:4}]};
  const job={...spec,validate:errors},ask=()=>repair.target(packet,errors(packet),context,job,sources);
  const t=ask();
  assert.equal(t?.scoped?.kind,'confirmed_sources');
  const patch={base_hash:t.hash,confirm:[0,1]};
  const next=repair.merge(t,patch,context,job);
  assert.deepEqual(errors(next),[]);
  const corrected=next.viewpoint_verdicts[0].evidence[1];
  assert.deepEqual(corrected,{...bad,path:file,end_line:6});
  assert.deepEqual(next.hypothesis_verdicts[0].checks[3].evidence_indices,[2,3]);
  assert.deepEqual(next.findings,packet.findings);
  assert.throws(()=>repair.merge(t,{...patch,confirm:[]},context,job));
  corrected.quote='different';assert.throws(()=>repair.scopeDelta(t,next));
  const no=()=>assert.notEqual(ask()?.scoped?.kind,'confirmed_sources');
  bad.quote=quote+' '; no(); bad.quote=quote;
  bad.end_line=4; no(); bad.end_line=5;
  bad.revision='base'; no(); delete bad.revision;
  spec.unit.check_sites['CK-PF-1'][0].line=5; no();spec.unit.check_sites['CK-PF-1'][0].line=4;
  const read=sources.code;
  sources.code=(p,r)=>p===other?lines:read(p,r);
  spec.unit.covers.push('file:'+other);
  packet.coverage.push({...packet.coverage[0],id:'file:'+other,evidence:[{...packet.coverage[0].evidence[0],path:other}]});
  row.evidence.push(packet.coverage[1].evidence[0]);
  spec.unit.check_sites['CK-PF-1'].push({path:other,line:4});
  assert.equal(errors(packet).length,2);
  no();
});

test('combine a missing check and invalid mismatch verdict without a full rewrite',()=>{
  const {packet,errors,target,spec,context}=setup();
  assert.equal(errors(packet).length,2);
  assert.equal(target?.scoped?.kind,'obligation_rows');
  assert.match(repair.instructions(target),/CK-PF-1/);
  const patch={base_hash:target.hash,viewpoint_verdicts:[{viewpoint:'CK-PF-1',verdict:'pass',note:'The bounded request remains inside the configured limit.',evidence:packet.coverage[0].evidence}],
    impact_verdicts:[{caller:'C1',verdict:'cannot_determine',note:'The static reference may resolve to a different class.'}]};
  const merge=p=>repair.merge(target,p,context,spec);
  const fixed=merge(patch);
  assert.deepEqual(errors(fixed),[]);
  assert.deepEqual(fixed.impact_verdicts[0].evidence,packet.impact_verdicts[0].evidence);
  assert.deepEqual(fixed.coverage,packet.coverage);
  assert.equal(packet.viewpoint_verdicts.length,0);
  repair.scopeDelta(target,fixed);
  for(const change of [
    p=>p.base_hash='stale',p=>p.findings=[],p=>p.viewpoint_verdicts[0].viewpoint='unknown',p=>p.viewpoint_verdicts=[],
    p=>p.impact_verdicts[0].evidence=[],p=>p.impact_verdicts[0].caller='C2',p=>p.impact_verdicts[0].verdict='compatible'
  ]){
    const bad=structuredClone(patch);change(bad);assert.throws(()=>merge(bad),String(change));
  }
  assert.throws(()=>repair.merge(target,patch,{...context,context_digest:'new'},spec));
  for(const change of [p=>p.impact_verdicts[0].evidence=[],p=>p.summary='new',p=>p.viewpoint_verdicts[0].viewpoint='other',p=>p.findings.push({id:'ghost'})]){
    const bad=structuredClone(fixed);change(bad);assert.throws(()=>repair.scopeDelta(target,bad));
  }
  assert.equal(repair.target(packet,[...errors(packet),'another failure'],context,spec),null);
});
test('two repeated directory segments can be restored only with matching verbatim lines',()=>{
  const {restoreViewpointPaths}=require('../src/lib/reviewer-repair');
  const real='foo/src/main/a.java',bad='foo/src/main/src/main/a.java';
  const sources={context:{source:{reviewable:[real]}},code:p=>p===real?['foo','bar']:null};
  const e=['foo','bar'].map((quote,i)=>({path:bad,start_line:i+1,end_line:i+1,quote,kind:'code'}));
  const p={viewpoint_verdicts:[{evidence:e}]};
  const errors=e.map((_,i)=>'$.viewpoint_verdicts[0].evidence['+i+'].path: "'+bad+'" does not exist at head');
  const fixed=restoreViewpointPaths(p,errors,sources);
  assert.deepEqual(fixed.packet.viewpoint_verdicts[0].evidence.map(x=>x.path),[real,real]);
  assert.equal(e[0].path,bad);assert.equal(fixed.origins.length,2);
  e[0].end_line=2;
  assert.equal(restoreViewpointPaths(p,errors,sources)?.origins.length,2);
  assert.equal(restoreViewpointPaths(p,errors,{...sources,code:p=>p===real?['foo','bar','foo']:null}),null);
  e[0].quote='fo';assert.equal(restoreViewpointPaths(p,errors,sources),null);
  e[0].quote='foo';
  e[1].quote='baz';assert.equal(restoreViewpointPaths(p,errors,sources),null);
});
test('isolated mismatch repair does not repeat the first task or request already answered checks',async()=>{
  const {packet,errors,spec,context}=setup();
  const complete=structuredClone(packet);
  complete.viewpoint_verdicts=[{viewpoint:'CK-PF-1',verdict:'pass',note:'The bounded request is finite.',evidence:packet.coverage[0].evidence}];
  const prompts=[];
  const executor=scriptedExecutor((prompt,opts,i)=>{
    prompts.push(prompt);
    if(!i)return JSON.stringify(complete);
    const r=JSON.parse(prompt.trim().split('\n').at(-1));
    r.impact_verdicts[0].verdict='cannot_determine';
    r.impact_verdicts[0].note='The ownership of this name is ambiguous.';
    return JSON.stringify(r);
  });
  const env={context:{...context,context_id:'1234abcd',execution:{context_compaction:'compact'},source:{...context.source,checkout:'.'}},
    executor,receipts:{},log:()=>{},flushReceipts:()=>{},runDir:tmpDir('arw-mismatch-'),verify:()=>[],
    sources:scenario('boundary','guard',false).sources};
  const result=await require('../src/lib/driver').runModelJob(env,{...spec,label:'T1-technical',outRel:'t1.json',model:'local',
    buildPrompt:()=>'ORIGINAL FULL REVIEW: CK-PF-1',validate:errors});
  assert.equal(prompts.length,2);
  assert.doesNotMatch(prompts[1],/ORIGINAL FULL REVIEW|CK-PF-1/);
  assert.deepEqual(result.value?.viewpoint_verdicts,complete.viewpoint_verdicts);
  assert.equal(result.value?.impact_verdicts[0].verdict,'cannot_determine');
});
test('an invalid quote covering the assigned caller can only be repaired at its original range',()=>{
  const {packet,spec,context,sources,errors}=setup();
  const row=packet.impact_verdicts[0],c=spec.unit.impacts[0];
  delete c.mismatch;
  spec.validate=errors;
  const e=row.evidence[0];
  packet.viewpoint_verdicts=[{viewpoint:'CK-PF-1',verdict:'pass',note:'The limit applies.',evidence:[{...e}]}];
  assert.deepEqual(errors(packet),[]);
  const original=structuredClone(packet);
  e.quote='wrong source quote';
  const plan=()=>repair.target(packet,errors(packet),context,spec,sources);
  const t=plan();
  assert.equal(t?.scoped?.kind,'confirmed_sources');
  const confirm=t=>({base_hash:t.hash,confirm:[0]});
  assert.deepEqual(t.paths,['/impact_verdicts/0/evidence/0/quote']);
  assert.deepEqual(repair.merge(t,confirm(t),context,spec),original);
  assert.throws(()=>repair.merge(t,{...confirm(t),confirm:[]},context,spec));
  e.revision='base';
  assert.notEqual(plan()?.scoped?.kind,'confirmed_sources');
  delete e.revision;
  const before=structuredClone(packet);
  for(const key of ['boundary','mismatch','repo']){
    c[key]='unavailable';
    assert.notEqual(plan()?.scoped?.kind,'confirmed_sources');
    delete c[key];
  }
  assert.deepEqual(packet,before);
  const at=errors(packet)[0];
  assert.notEqual(repair.target(packet,[at,'unrelated'],context,spec,sources)?.scoped?.kind,'confirmed_sources');
  assert.notEqual(repair.target(packet,[at],{...context,context_digest:'stale'},spec,sources)?.scoped?.kind,'confirmed_sources');
  assert.throws(()=>repair.merge(t,{...confirm(t),base_hash:'other'},context,spec));
  const lines=sources.code(e.path,'reviewed');
  e.start_line=1;
  const full=plan();
  assert.equal(full?.scoped?.kind,'confirmed_sources');
  const fixed=repair.merge(full,confirm(full),context,spec);
  assert.deepEqual(errors(fixed),[]);
  assert.equal(fixed.impact_verdicts[0].evidence[0].quote,lines.slice(0,e.end_line).join('\n'));
  assert.throws(()=>repair.merge(full,confirm(t),context,spec));
  c.from.line=99;
  assert.notEqual(plan()?.scoped?.kind,'confirmed_sources');
});

test('caller range repair requires a complete batch of assigned quotes',()=>{
  const {packet,spec,context,sources,errors}=setup();
  const row=packet.impact_verdicts[0],c=spec.unit.impacts[0];
  delete c.mismatch;
  spec.validate=errors;
  const e=row.evidence[0];
  packet.viewpoint_verdicts=[{viewpoint:'CK-PF-1',verdict:'pass',note:'Checked.',evidence:[{...e}]}];
  const lines=sources.code(e.path,'reviewed');
  const other={...e,start_line:1,end_line:e.end_line,quote:lines.slice(0,e.end_line).join('\n')};
  spec.unit.impacts.push({...c,id:'C2'});
  packet.impact_verdicts.push({...row,caller:'C2',evidence:[other]});
  const original=structuredClone(packet);
  assert.deepEqual(errors(original),[]);
  e.quote=other.quote='invalid quotation';
  const plan=()=>repair.target(packet,errors(packet),context,spec,sources);
  const t=plan();
  assert.equal(t?.scoped?.kind,'confirmed_sources');
  assert.deepEqual(t.paths,['/impact_verdicts/0/evidence/0/quote','/impact_verdicts/1/evidence/0/quote']);
  const answer={base_hash:t.hash,confirm:[0,1]};
  assert.deepEqual(repair.merge(t,answer,context,spec),original);
  assert.throws(()=>repair.merge(t,{...answer,confirm:[0]},context,spec));
  assert.throws(()=>repair.merge(t,{...answer,confirm:[1,0]},context,spec));
  assert.throws(()=>repair.merge(t,{...answer,verdict:'compatible'},context,spec));
  t.scoped.edits[0].value='tampered';
  assert.throws(()=>repair.merge(t,answer,context,spec));
  other.revision='base';
  assert.notEqual(plan()?.scoped?.kind,'confirmed_sources');
});

test('a rejected numbered caller reference allows only one exact source replacement',()=>{
  const {packet,spec,context}=setup(),sources=scenario('boundary','guard',false).sources;
  const row=packet.impact_verdicts[0],c=spec.unit.impacts[0];
  delete c.mismatch;
  const [quote]=row.evidence;row.evidence=['D9:4'];
  context.execution={numbered_patch:true};
  const error='$.impact_verdicts[0].evidence[0]: expected object, got string';
  const t=repair.target(packet,[error],context,spec,sources);
  assert.equal(t?.scoped?.kind,'caller_range');
  const patch=v=>({changes:[{path:'/impact_verdicts/0/evidence/0',value:v}]});
  const q=repair.merge(t,patch(quote),context,spec);
  assert.deepEqual(q.impact_verdicts[0].evidence,[quote]);
  assert.throws(()=>repair.merge(t,patch({...quote,quote:'wrong'}),context,spec));
  assert.throws(()=>repair.merge(t,patch({...quote,revision:'base'}),context,spec));
  q.summary='changed';assert.throws(()=>repair.scopeDelta(t,q));
  assert.equal(repair.target(packet,[error,'unrelated'],context,spec,sources),null);
});
test('malformed caller draft exposes hidden quote errors before choosing repair paths',()=>{
  const {packet,spec,context,errors}=setup(),sources=scenario('boundary','guard',false).sources;
  delete spec.unit.impacts[0].mismatch;
  context.execution={numbered_patch:true};
  const good=structuredClone(packet.coverage[0].evidence[0]);
  packet.impact_verdicts[0].evidence=['D99:4'];
  packet.viewpoint_verdicts=[{viewpoint:'CK-PF-1',verdict:'pass',note:'The request is bounded.',evidence:[{...good,quote:'unmatched text'}]}];
  const before=structuredClone(packet);
  const job={...spec,validate:errors};
  const target=()=>repair.target(packet,errors(packet),context,job,sources);
  const t=target();
  assert.deepEqual(t?.paths,['/impact_verdicts/0/evidence/0','/viewpoint_verdicts/0/evidence/0']);
  assert.deepEqual(packet,before);
  const fixed=repair.merge(t,{changes:t.paths.map(path=>({path,value:good}))},context,job);
  assert.deepEqual(errors(fixed),[]);
  packet.viewpoint_verdicts=[];
  assert.equal(target(),null);
});
test('explicit confirmation binds FLOW references and a verification path without rewriting claims',()=>{
  const c=scenario('boundary','risk',false),{unit,sources,plan,parsed}=c,ctx=sources.context;
  ctx.execution={numbered_patch:true};
  require('../src/lib/consequences').attach([unit],parsed,{scenarios:[plan],rules:[]},{head_sha:ctx.source.head_sha});
  const p=c.answer(unit.obligations[0].id),v=p.hypothesis_verdicts[0];
  const old=p.findings[0].verification.evidence[0];
  p.findings[0].verification.evidence=[{...old,path:'other/'+old.path}];
  v.checks[3].evidence_indices=[2];
  const spec={unit,packetRole:'technical',validate:q=>validate.validatePacket(q,{unit,sources,role:'technical',items:[],requirements:null,expectedDependencyRefs:[]})};
  const before=structuredClone(p);
  const t=repair.target(p,spec.validate(p),ctx,spec,sources);
  assert.equal(t?.scoped?.kind,'confirmed_sources');
  assert.deepEqual(p,before);
  const ok={base_hash:t.hash,confirm:[0,1]},q=repair.merge(t,ok,ctx,spec);
  assert.deepEqual(spec.validate(q),[]);
  assert.deepEqual(q.hypothesis_verdicts[0].checks[3].evidence_indices,[2,3]);
  assert.deepEqual(q.findings[0].verification.evidence,[old]);
  for(const patch of [{confirm:[0]},{confirm:[1,1]},{base_hash:'old'},{other:true}])
    assert.throws(()=>repair.merge(t,{...ok,...patch},ctx,spec));
  q.findings[0].impact='changed';assert.throws(()=>repair.scopeDelta(t,q));
  p.findings[0].verification.evidence[0].quote='invented';
  assert.notEqual(repair.target(p,spec.validate(p),ctx,spec,sources)?.scoped?.kind,'confirmed_sources');
});

// Seen on apache/camel#31818. An exact source was present inside a
// larger cited block. A full rewrite lost a different finding's proof.
for(const withSpec of [false,true])test('a single pinned line can be confirmed without replacing a cited range, spec='+withSpec,()=>{
  const c=scenario('boundary','risk',withSpec),{unit,sources,plan,parsed}=c,ctx=sources.context;
  ctx.execution={numbered_patch:'context'};
  require('../src/lib/consequences').attach([unit],parsed,{scenarios:[plan],rules:[]},
    {head_sha:ctx.source.head_sha,approved:withSpec,specDigest:plan.spec_digest});
  const p=c.answer(unit.obligations[0].id),v=p.hypothesis_verdicts[0],index=v.checks.findIndex(c=>c.id==='equal');
  const pin=v.evidence[index],line=pin.start_line;
  const whole={...pin,start_line:line-1,end_line:line+1,quote:sources.code(pin.path).slice(line-2,line+1).join('\n')};
  v.evidence[index]=whole;
  const spec={unit,packetRole:'technical',validate:q=>validate.validatePacket(q,{unit,sources,role:'technical',items:[],requirements:null,expectedDependencyRefs:[]})};
  const ask=()=>repair.target(p,spec.validate(p),ctx,spec,sources);
  assert.deepEqual(spec.validate(p),[unit.obligations[0].id+': missing exact source for equal']);
  const before=structuredClone(p),t=ask();
  assert.equal(t?.scoped?.kind,'confirmed_sources');
  assert.deepEqual(before,p);
  const confirm={base_hash:t.hash,confirm:t.paths.map((_,i)=>i)};
  const q=repair.merge(t,confirm,ctx,spec);
  assert.deepEqual(spec.validate(q),[]);
  const expected=structuredClone(before),h=expected.hypothesis_verdicts[0];
  h.checks[index].evidence_indices.push(h.evidence.length);
  h.evidence.push({...pin,revision:'reviewed'});
  assert.deepEqual(q,expected);
  q.hypothesis_verdicts[0].evidence[index].quote='invented';
  assert.throws(()=>repair.scopeDelta(t,q));
  for(const bad of [[],[0],[1,0]])assert.throws(()=>repair.merge(t,{...confirm,confirm:bad},ctx,spec));
  t.scoped.edits[0].value=[];
  assert.throws(()=>repair.merge(t,confirm,ctx,spec),/stale draft/);
  // The recorded range can include an additional closing line outside
  // the literal quotation. Only lines actually quoted can be pinned.
  whole.quote=sources.code(pin.path).slice(line-2,line).join('\n');
  assert.equal(ask()?.scoped?.kind,'confirmed_sources');
  whole.quote=sources.code(pin.path)[line-2];
  assert.notEqual(ask()?.scoped?.kind,'confirmed_sources');
  whole.quote=sources.code(pin.path).slice(line-2,line+1).join('\n');
  v.checks[index].evidence_indices=[0];
  assert.notEqual(ask()?.scoped?.kind,'confirmed_sources');
  v.checks[index].evidence_indices=[index];
  whole.quote='invented';
  assert.notEqual(ask()?.scoped?.kind,'confirmed_sources');
  whole.quote=sources.code(pin.path).slice(line-2,line+1).join('\n');
  whole.revision='base';
  assert.notEqual(ask()?.scoped?.kind,'confirmed_sources');
  delete whole.revision;
  unit.obligations[0].refs.equal.hash='0'.repeat(64);
  assert.notEqual(ask()?.scoped?.kind,'confirmed_sources');
});
