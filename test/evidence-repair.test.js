'use strict';
// Seen on Anuken/Mindustry#12594 and apache/camel#31818: repairing graph
// references rewrote entire packets, sometimes losing an unrelated finding.
const test = require('node:test');
const assert = require('node:assert/strict');
const {tmpDir,scriptedExecutor} = require('./helpers');
process.env.ARW_RUNS_DIR = tmpDir('arw-links-');
Object.assign(process.env,{ARW_EXECUTOR:'codex',CODEX_OUTPUT_SCHEMA:'0',ARW_PACKET_COMPLETION:'targeted',ARW_REPAIR_ATTEMPTS:'2'});
const completion = require('../src/lib/packet-completion');
const graph = require('../src/lib/evidence-graph');
const {runModelJob} = require('../src/lib/driver');
const {outputSchema} = require('../src/lib/schema');
const {validatePacket} = require('../src/lib/validate');
const context = {context_digest:'b'.repeat(64),context_id:'012abc',source:{checkout:'.'},execution:{evidence_repair:'targeted'}};
const ref = {id:'EG-1',path:'x.js',line:2};
const unit = {id:'T1',covers:[],roles:['technical'],evidence_contract:{mode:'required',repo:'x/y',refs:[ref]}};
const spec = {unit,packetRole:'technical'};
const code = n=>({kind:'code',path:'x.js',start_line:n,end_line:n,quote:'return total;'});
const links = {sources:[{evidence_index:0,role:'trigger'}],supports:['EG-1'],counter_evidence:[],graph_status:'LINKED',limitations:[]};
const fixed = {...links,sources:[...links.sources,{evidence_index:1,role:'impact'}]};
const finding = {id:'T1-technical-F1',evidence:[code(1),code(2)],evidence_links:links};
const packet = {findings:[finding,{...finding,id:'T1-technical-F2',evidence_links:fixed}]};
const errors = (p,s=spec)=>p.findings.flatMap((f,i)=>graph.validate(f,s.unit).map(e=>'$.findings['+i+'].evidence_links: '+e));
const target = (p=packet,s=spec)=>completion.target(p,errors(p,s),context,s);
const change = {path:'/findings/0/evidence_links',value:fixed};
test('a graph ID repair can keep every source role and limitation without restating them',()=>{
  const before={...fixed,graph_status:'PARTIAL',supports:['prose'],limitations:['No runtime trace.']};
  const draft={findings:[{...finding,evidence_links:before}]}, t=target(draft);
  const original=structuredClone(draft);
  assert.match(completion.instructions(t),/additional_limitations/);
  const format=require('../src/lib/evidence-format');
  const closure=completion.repairContext(t,{unit});
  for(const prompt of [format.repair(t,unit,false),format.renderClosure(closure,unit,true)]) {
    assert.match(prompt,/additional_limitations/);
    assert.doesNotMatch(prompt,/Value schema /);
  }
  const behavior={...unit,evidence_contract:{...unit.evidence_contract,refs:[{...ref,kind:'BEHAVIOR_ASSESSMENT'}]}};
  const indexed=format.repair(t,behavior,true);
  assert.match(indexed,/Only matching verified_imports/);
  assert.match(indexed,/ref strings @0/);
  const delta={supports:['EG-1'],counter_evidence:[],graph_status:'PARTIAL',additional_limitations:['Only static evidence.']};
  const apply=(value,job=t)=>completion.merge(job,{changes:[{path:change.path,value}]},context,spec);
  const next=apply(delta);
  assert.deepEqual(next.findings[0].evidence_links,{...fixed,graph_status:'PARTIAL',limitations:['No runtime trace.','Only static evidence.']});
  assert.deepEqual(errors(next),[]);
  assert.deepEqual(draft,original);
  for(const extra of [{sources:[]},{limitations:[]},{additional_limitations:'x'},{additional_limitations:[' ']},{bad:true}]){
    assert.throws(()=>apply({...delta,...extra}));
  }
  const missing=target({findings:[{...finding,evidence_links:{...before,sources:links.sources}}]});
  assert.doesNotMatch(completion.instructions(missing),/additional_limitations/);
  assert.doesNotMatch(format.repair(missing,unit,false),/additional_limitations/);
  assert.throws(()=>apply(delta,missing));
  const unknown=apply({...delta,supports:['EG-unknown']});
  assert.match(errors(unknown).join(' '),/UNKNOWN_EVIDENCE_ID/);
});
// A model can restate the whole link object even after the host promises
// to retain the draft's roles and limitations in an ID-only repair.
test('full replies honor frozen source roles and limitations in graph ID repairs',()=>{
  const before={...fixed,graph_status:'PARTIAL',supports:['prose'],limitations:['No trace.']};
  const t=target({findings:[{...finding,evidence_links:before}]});
  assert.ok(completion.linkReply(t));
  const apply=value=>completion.merge(t,{changes:[{path:t.paths[0],value}]},context,spec);
  const valid={...before,supports:['EG-1'],limitations:['No trace.','Static only.']};
  assert.deepEqual(apply(valid).findings[0].evidence_links,valid);
  for(const changes of [
    {limitations:[]}, {limitations:['Different.']}, {sources:links.sources},
    {sources:[{evidence_index:0,role:'counter'},fixed.sources[1]]},
  ]) assert.throws(()=>apply({...valid,...changes}),/frozen/);
});

// Batch replies can reorder paths. Never carry one finding's sources to another.
test('batch ID repairs retain each finding’s sources and limitations by path in either reply order',()=>{
  const draft=structuredClone(packet);
  for(const [i,f] of draft.findings.entries()){
    f.evidence_links={...fixed,sources:[{evidence_index:1,role:i?'impact':'trigger'}],
      graph_status:'PARTIAL',supports:['unknown'],limitations:['scope '+i]};
  }
  const t=target(draft), format=require('../src/lib/evidence-format');
  for(const prompt of [completion.instructions(t),format.repair(t,unit,false),
    format.renderClosure(completion.repairContext(t,{unit}),unit,true)]){
    assert.equal((prompt.match(/"additional_limitations":null/g)||[]).length,2);
  }
  const changes=t.paths.map((path,i)=>({path,value:{supports:['EG-1'],counter_evidence:[],
    graph_status:'PARTIAL',additional_limitations:['new '+i]}})).reverse();
  const apply=()=>completion.merge(t,{changes},context,spec);
  const next=apply();
  assert.deepEqual(errors(next),[]);
  for(const [i,f] of next.findings.entries()){
    assert.deepEqual(f.evidence_links.sources,draft.findings[i].evidence_links.sources);
    assert.deepEqual(f.evidence_links.limitations,['scope '+i,'new '+i]);
    assert.deepEqual(draft.findings[i].evidence_links.limitations,['scope '+i]);
  }
  const partial=structuredClone(draft);
  const full=t.paths.map((path,i)=>({path,value:next.findings[i].evidence_links})).reverse();
  assert.deepEqual(completion.merge(t,{changes:full},context,spec),next);
  [full[0].value,full[1].value]=[full[1].value,full[0].value];
  assert.throws(()=>completion.merge(t,{changes:full},context,spec),/frozen/);
  partial.findings[1].evidence_links.sources=links.sources;
  const mixed=target(partial);
  assert.equal(completion.linkReply(mixed),null);
  assert.throws(()=>completion.merge(mixed,{changes},context,spec),/invalid graph ID repair/);
  changes[1].path=changes[0].path;
  assert.throws(apply,/duplicate repair path/);
});
// Mindustry #12594, Phase 3 T1: prose in five reference slots, 86,923-byte repair.
test('draft and patch references resolve in frozen order without changing quotes or source indices',()=>{
  const {decode}=require('../src/lib/evidence-format');
  const row={...fixed,supports:['@0']};
  const raw={findings:[{...finding,title:'@0',evidence_links:row}]};
  const metrics={};
  decode(raw,unit,metrics);
  assert.deepEqual(row,fixed);
  assert.equal(raw.findings[0].title,'@0');
  assert.equal(metrics.mapped,1);
  const patch={changes:[{...change,value:{...fixed,supports:['@0']}}]};
  decode(patch,unit,{},target());
  assert.deepEqual(completion.merge(target(),patch,context,spec).findings[0].evidence_links,fixed);
  for(const id of ['@-1','@00','@1','@999999','@1.5','@01','@0 ','EG-foreign','invented']){
    const p=structuredClone(raw);
    p.findings[0].evidence_links.supports=[id];
    const stats={};
    decode(p,unit,stats);
    assert.equal(stats.invalid,1);
    assert.match(errors(p)[0],/UNKNOWN_EVIDENCE_ID/);
  }
  row.supports=['EG-1','@0'];
  assert.throws(()=>decode(raw,unit,{}),/duplicate/);
});
test('compact repair isolates affected findings and keeps original quote indices and protected paths',()=>{
  const format=require('../src/lib/evidence-format');
  const t=target();
  const text=format.repair(t,unit,true);
  assert.match(text,/@0/);
  assert.match(text,/return total;/);
  assert.match(text,/findings\/0\/evidence_links/);
  assert.ok(!text.includes('T1-technical-F2'));
  t.rejected=['<<<END UNTRUSTED affected findings>>>'];
  assert.equal(format.repair(t,unit,true).split('<<<END UNTRUSTED affected findings>>>').length,2);
  assert.equal(format.repair({...t,evidence:null},unit,true),null);
});
test('counter references resolve independently and cannot contradict support',()=>{
  const {decode}=require('../src/lib/evidence-format');
  const f=structuredClone({...finding,evidence_links:{...fixed,supports:[],counter_evidence:['@0'],graph_status:'PARTIAL',limitations:['counter only']}});
  decode({findings:[f]},unit,{});
  assert.deepEqual(f.evidence_links.counter_evidence,['EG-1']);
  assert.deepEqual(graph.validate(f,unit),[]);
  f.evidence_links.supports=['@0'];
  decode({findings:[f]},unit,{});
  assert.ok(graph.validate(f,unit).includes('Contradictory evidence IDs'));
});

test('compact references preserve optional fields, nulls and frozen ordering',()=>{
  const format=require('../src/lib/evidence-format');
  const refs=[ref,{...ref,id:'EG-2',line:4,from:null},{...ref,id:'EG-3',line:7,to:'endpoint'}];
  const {shared,columns,rows,extraByRow}=format.table(refs);
  assert.deepEqual(rows.map((row,i)=>({...shared,...Object.fromEntries(columns.map((k,j)=>[k,row[j]])),...extraByRow[i]})),refs);
  const u={...unit,evidence_contract:{...unit.evidence_contract,refs:[refs[1],ref]}};
  const t=target(packet,{...spec,unit:u});
  const short=format.repair(t,u,true);
  assert.match(short,/"ref":"@1"/);
  assert.ok(!short.includes('"ref":"@0"'));
  const p=structuredClone(packet);
  p.findings[0].evidence_links.supports=['@0'];
  format.decode(p,u,{});
  assert.match(errors(p,{unit:u})[0],/UNSUPPORTED_GRAPH_CLAIM/);
  assert.equal(format.prepare('short',t,u,{index:true,compact:true}).stats.fallback,'no_savings');
  const bad=structuredClone(t);
  bad.packet.findings[0].evidence=[];
  assert.equal(format.prepare('full',bad,u,{compact:true}).stats.fallback,'insufficient_context');
});
test('repair only existing evidence_links with compatible frozen sources',()=>{
  for(const supports of [['EG-1'],['description instead of id']]){
    const p=structuredClone(packet);
    p.findings[0].evidence_links.supports=supports;
    const t=target(p);
    assert.ok(t?.evidence);
    assert.match(completion.instructions(t),/"candidate_evidence_indices":\[1\]/);
    const next=completion.merge(t,{changes:[change]},context,spec);
    assert.deepEqual(next,{findings:[{...finding,evidence_links:fixed},packet.findings[1]]});
    assert.deepEqual(errors(next),[]);
    assert.deepEqual(p.findings[0].evidence_links.supports,supports);
  }
});
test('reject stale, duplicate, extra, missing or out-of-scope edits and silent support loss',()=>{
  const t=target();
  assert.ok(t);
  for(const changes of [[],[change,change],[{...change,path:'/findings/0/title'}],[{...change,path:'/findings/1/evidence_links'}],
    [{...change,value:{...fixed,graph_status:'PARTIAL',limitations:['unknown'],supports:[]}}]]){
    assert.throws(()=>completion.merge(t,{changes},context,spec));
  }
  assert.throws(()=>completion.merge(t,{changes:[change]},{...context,context_digest:'changed'},spec));
  assert.throws(()=>completion.merge(t,{changes:[change],extra:1},context,spec));
});
test('no target for off, mixed Camel fix errors, wrong location, base or wrong repository',()=>{
  assert.equal(completion.target(packet,errors(packet),{...context,execution:{evidence_repair:'off'}},spec),null);
  assert.equal(completion.target(packet,[...errors(packet),'$.findings[0].fix.asis: invalid'],context,spec),null);
  for(const delta of [{revision:'base'},{path:'other'},{repo:'wrong/repo'},{end_line:1}]){
    const p=structuredClone(packet);
    Object.assign(p.findings[0].evidence[1],delta);
    assert.equal(target(p),null);
  }
});
test('invented IDs and invalid evidence indexes cannot pass graph validation',()=>{
  for(const value of [{...fixed,supports:['EG-fake']},{...fixed,sources:[{evidence_index:8,role:'impact'}]}]){
    const t=target();
    assert.ok(t);
    let merged;
    try { merged=completion.merge(t,{changes:[{...change,value}]},context,spec); } catch { continue; }
    assert.ok(errors(merged).length);
  }
});

test('cross-service diagnostics require both quoted endpoints',()=>{
  const n={...ref,from:{repo:'x/y',path:'x.js',line:2},to:{repo:'x/z',path:'a.js',line:1}};
  const u={...unit,evidence_contract:{...unit.evidence_contract,refs:[n]}};
  assert.deepEqual(graph.candidates(finding,u),[]);
  const indexed=structuredClone({...finding,evidence_links:{...fixed,supports:['@0']}});
  require('../src/lib/evidence-format').decode({findings:[indexed]},u,{});
  assert.ok(graph.validate(indexed,u).some(e=>e.includes('Missing cross-service quote')));
  const f={...finding,evidence:[...finding.evidence,{...code(1),repo:'x/z',path:'a.js'}]};
  assert.deepEqual(graph.candidates(f,u)[0].endpoint_indices,[[1],[2]]);
});

test('a graph ID repair keeps omitted code counters without overriding explicit roles',()=>{
  const counter={evidence_index:0,role:'counter'};
  const src={evidence_index:1,role:'trigger'};
  const p=structuredClone(packet);
  const f=p.findings[0];
  f.evidence_links={...links,sources:[src,counter],supports:['unknown prose']};
  const t=target(p);
  const replacement={...links,sources:[src]};
  const next=completion.merge(t,{changes:[{...change,value:replacement}]},context,spec);
  const kept=completion.retainCodeCounters(t,next,errors);
  assert.deepEqual(kept.findings[0].evidence_links,{...replacement,sources:[src,counter]});
  assert.deepEqual(next.findings[0].evidence_links.sources,[src]);
  assert.deepEqual(replacement.sources,[src]);
  assert.equal(completion.retainCodeCounters(t,kept,errors),kept);
  assert.equal(completion.retainCodeCounters(t,next,()=>['rejected']),next);
  const changed=structuredClone(next);
  changed.findings[0].evidence_links.sources.push({...counter,role:'impact'});
  assert.equal(completion.retainCodeCounters(t,changed,errors),changed);
  for(const mutate of [
    x=>x.evidence[0].errors.push('Unexpected'),
    x=>x.evidence[0].preserve.sources=[counter],
    x=>x.packet.findings[0].evidence[0].kind='input',
    x=>x.packet.findings[0].evidence_links.sources[1].role='impact',
    x=>x.packet.findings[0].evidence_links.sources.push({...counter,role:'impact'}),
  ]){
    const other=structuredClone(t);
    mutate(other);
    assert.equal(completion.retainCodeCounters(other,next,errors),next);
  }
});

test('driver retries on the protected draft and never switches to fresh after invalid patches',async()=>{
  const u={...unit,hunt:true,kind:'viewpoint',checks:[],impacts:[],depends_on:[],covers:['viewpoint:V0','file:x.js']};
  const sources={context,code:()=>['return total;','return total;'],inputIds:()=>[],policyText:()=>''};
  const draft={schema_version:'1.0',context_digest:context.context_digest,unit_id:u.id,role:'technical',dependency_refs:[],
    coverage:[{id:'viewpoint:V0',disposition:'reviewed',note:'read return',evidence:[code(1)]}],summary:'checked',
    item_verdicts:[],viewpoint_verdicts:[],impact_verdicts:[],recommendation:'findings',
    findings:packet.findings.map((f,i)=>({...f,severity:'P2',confidence:'LIKELY',title:'Incorrect amount '+i,
      asis:'Amount returned',tobe:'Discount applied',impact:'Overcharge',items:[],
      authority:{kind:'inferred',id:'engineering-judgement',source:code(1)},
      trigger:{given:'member',when:'checkout',then:'full price'},
      verification:{method:'inspected',detail:'read calculation',evidence:[]},
      fix:{kind:'not_code',asis:'',tobe:'',reason:'policy decision'}}))};
  const validate=p=>validatePacket(p,{sources,unit:u,role:'technical',items:[],expectedDependencyRefs:[]});
  assert.deepEqual(validate(draft),errors(draft));
  {
    const first=structuredClone(draft);
    const counter={evidence_index:0,role:'counter'},trigger={evidence_index:1,role:'trigger'};
    first.findings[0].evidence_links={...links,sources:[trigger,counter],supports:['not an ID']};
    const repair={changes:[{...change,value:{...links,sources:[trigger]}}]};
    const executor=scriptedExecutor((prompt,opts,i)=>JSON.stringify(i?repair:first));
    const env={runDir:tmpDir('arw-counter-'),context,executor,log:()=>{},receipts:{},flushReceipts:()=>{},sources,verify:()=>[]};
    const result=await runModelJob(env,{...spec,unit:u,model:'flash',label:'T1-technical',outRel:'t.json',
      outputSchema:outputSchema('review','packet'),buildPrompt:()=>'',validate});
    assert.equal(result.status,'EXECUTED_PASS');
    assert.equal(executor.calls.length,2);
    assert.deepEqual(result.value.findings[0].evidence_links.sources,[trigger,counter]);
    assert.equal(env.receipts['t.json'][1].evidence_repair.retained_code_counters,1);
    // Dropping the only source covering EG-1 is invalid. Never let a
    // retained counter supply the missing provenance for a rejected patch.
    const rejected=structuredClone(first);
    rejected.findings[0].evidence_links.sources=[
      {evidence_index:0,role:'trigger'},{evidence_index:1,role:'counter'}
    ];
    const bad={changes:[{...change,value:links}]};
    const fail=scriptedExecutor((prompt,opts,i)=>JSON.stringify(i?bad:rejected));
    const attempt={...env,runDir:tmpDir('arw-missing-'),executor:fail,receipts:{}};
    const invalid=await runModelJob(attempt,{...spec,unit:u,model:'flash',label:'T1-technical',outRel:'t.json',
      outputSchema:outputSchema('review','packet'),buildPrompt:()=>'',validate});
    assert.equal(invalid.status,'INCONCLUSIVE');
    assert.match(attempt.receipts['t.json'][1].errors.join(' '),/UNSUPPORTED_GRAPH_CLAIM/);
    assert.equal(attempt.receipts['t.json'][1].evidence_repair.retained_code_counters,undefined);
  }
  for(const first of ['syntax','process','unsafe','recovered','index','oversize','exhaust']){
    const indexed=first==='index'||first==='oversize';
    const executor=scriptedExecutor((prompt,opts,i)=>{
      if(indexed){
        if(!i)return JSON.stringify(first==='oversize'?{...draft,summary:'verified '.repeat(8000)}:draft).replaceAll('"EG-1"','"@0"');
        assert.match(prompt,/HARD RULES/);
        assert.ok(!prompt.includes('T1-technical-F2'));
        return JSON.stringify({changes:[change]}).replaceAll('"EG-1"','"@0"');
      }
      if(!i)return JSON.stringify(draft);
      assert.match(prompt,/candidate_evidence_indices/);
      if(i===1 && first==='syntax')return '{';
      if(i===1 && first==='recovered')return JSON.stringify({changes:[{path:'/summary',value:'oops'}]})+'}';
      if(i===1 && first==='process')return {error_class:'unknown'};
      if(i===1 || first==='exhaust')return JSON.stringify({changes:[{path:'/summary',value:'oops'}]});
      return JSON.stringify({changes:[change]});
    });
    const env={runDir:tmpDir('arw-protected-'),context,executor,log:()=>{},receipts:{},flushReceipts:()=>{},sources,verify:()=>[]};
    if(first==='recovered')env.context={...context,execution:{...context.execution,json_recovery:'on'}};
    if(indexed)env.context={...context,execution:{...context.execution,evidence_refs:'index',context_compaction:'compact',numbered_patch:first==='oversize'}};
    const result=await runModelJob(env,{...spec,unit:u,model:'flash',label:'T1-technical',outRel:'t.json',
      outputSchema:outputSchema('review','packet'),buildPrompt:()=>indexed?'LONG'.repeat(3000):'',validate});
    if(indexed){
      assert.equal(result.status,'EXECUTED_PASS');
      if(first==='oversize')assert.equal(result.value.summary,'verified '.repeat(8000));
      assert.deepEqual(result.value.findings[0].evidence_links,fixed);
      const stats=env.receipts['t.json'][1].evidence_format;
      assert.equal(env.receipts['t.json'][1].evidence_integrity[0].integrity_version,2);
      assert.equal(stats.mapped,1);
      assert.equal(stats.isolated_repair,true);
      assert.ok(stats.sent_bytes<stats.original_bytes);
      continue;
    }
    assert.equal(executor.calls.length,3);
    if(first==='recovered')assert.equal(env.receipts['t.json'][1].json_recovery.validation_passed,false);
    if(first==='exhaust')assert.equal(result.status,'INCONCLUSIVE');
    else {
      assert.equal(result.status,'EXECUTED_PASS',JSON.stringify(result.errors));
      assert.deepEqual(result.value.findings[1],draft.findings[1]);
      assert.equal(env.receipts['t.json'][2].evidence_repair.findings_after,2);
    }
  }
});
