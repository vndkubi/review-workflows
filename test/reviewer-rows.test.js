'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const tmp=()=>fs.mkdtempSync(path.join(require('node:os').tmpdir(),'arw-rows-'));
const scratch=tmp();
Object.assign(process.env,{ARW_RUNS_DIR:scratch,ARW_EXECUTOR:'codex',CODEX_OUTPUT_SCHEMA:'0',
  ARW_PACKET_COMPLETION:'targeted',ARW_REPAIR_ATTEMPTS:'2'});
test.after(()=>fs.rmSync(scratch,{recursive:true,force:true}));
const refs=require('../src/lib/reviewer-refs');
const rows=require('../src/lib/reviewer-rows');

function fixture() {
  const unit={id:'T5',study:'B6',chunks:[{id:'T5.1',paths:['a','b']}],covers:['file:a','file:b'],
    impacts:['C557','C80','C109','C1'].map(id=>({id,from:{path:'a',line:1},to:{path:'b'}}))};
  const sources={code:()=>['call();'],checkpoints:()=>[{concerns:[{path:'b',note:'check'}]}]};
  const table=refs.view(unit,'digest',[{path:'a',line:1,text:'call();',revision:'reviewed'}]);
  const ref=table.starts[0].ref;
  const packet={coverage:[{id:'file:a',disposition:'reviewed',evidence:[ref]},{id:'file:b',disposition:'reviewed',evidence:[]}],
    impact_verdicts:unit.impacts.map(({id},i)=>({caller:id,verdict:'compatible',note:'trace',evidence:i<2?['bad path'] : []})),findings:[]};
  const validate=p=>[...(p.impact_verdicts[2].verdict==='compatible' ? ['$.impact_verdicts[2]: missing endpoint']:[]),
    ...require('../src/lib/reviewer-checkpoints').omissions(sources.checkpoints(),p)];
  return {packet,sources,unit,table,validate};
}
// Seen on appsmithorg/appsmith#21720: two path strings rejected the whole T5 packet.
test('P0 quarantines bad refs, missing target and concern without crediting them',()=>{
  const {packet,sources,table,unit,validate}=fixture();
  assert.throws(()=>refs.decode(structuredClone(packet),table,sources),/misplaced/);
  const decoded=refs.decodeRows(packet,table,sources);
  assert.equal(decoded.count,1);
  const before=structuredClone(packet);
  const plan=rows.partition(packet,unit,sources,validate,decoded.invalid);
  assert.deepEqual(plan.pending.map(x=>x.id).sort(),['C109','C557','C80','file:b']);
  assert.deepEqual(plan.partial.impact_verdicts.map(x=>x.verdict),['cannot_determine','cannot_determine','cannot_determine','compatible']);
  assert.equal(plan.partial.coverage[1].disposition,'unverified');
  assert.deepEqual(plan.partial.coverage[0],packet.coverage[0]);
  assert.deepEqual(packet,before);
  assert.deepEqual(validate(plan.partial),[]);
  assert.equal(rows.partition(packet,unit,sources,()=>['$.findings[0]: bad quote'],decoded.invalid),null);
  packet.impact_verdicts[0].caller='C1';
  assert.equal(rows.partition(packet,unit,sources,validate,decoded.invalid),null);
});
const completion=require('../src/lib/packet-completion');
test('P1 changes only complete host-selected rows, bound to the original review',()=>{
  const {packet,sources,table,unit,validate}=fixture();
  const {invalid}=refs.decodeRows(packet,table,sources);
  const plan=rows.partition(packet,unit,sources,validate,invalid);
  const c={context_digest:'digest'},spec={unit,packetRole:'technical'};
  const target=completion.rowTarget(packet,plan,c,spec);
  const changes=plan.pending.map(({key,index,path})=>({path,value:plan.partial[key][index]}));
  const merge=(patch,context=c)=>completion.merge(target,{changes:patch},context,spec);
  assert.deepEqual(merge(changes),plan.partial);
  assert.throws(()=>merge(changes.slice(1)),/incomplete/);
  assert.throws(()=>merge(changes.concat(changes[0])),/duplicate/);
  assert.throws(()=>merge(changes,{context_digest:'stale'}),/stale/);
  assert.throws(()=>merge([{path:'/findings/0',value:{}},...changes]),/invalid/);
  const other=structuredClone(changes);
  other[0].value.caller='C1';
  assert.throws(()=>merge(other),/identity/);
  other[0].value={...changes[0].value,verdict:'not_affected'};
  assert.throws(()=>merge(other),/verdict/);
  const edited=merge(changes);
  edited.coverage[0].note='outside';
  assert.throws(()=>completion.scopeDelta(target,edited),/outside/);
});
const {scriptedExecutor}=require('./helpers');
const {runModelJob}=require('../src/lib/driver');
const {validatePacket}=require('../src/lib/validate');
function job(t,{stop='NO_PROGRESS',patch,drift=false}={}) {
  const runDir=tmp();
  t.after(()=>fs.rmSync(runDir,{recursive:true,force:true}));
  const context={context_id:'aabb',context_digest:'c'.repeat(64),inputs:[{id:'reviewer-snapshot'}],
    source:{checkout:'.'},execution:{}};
  const unit={id:'T5',study:'B6',kind:'technical',roles:['technical'],covers:['file:a','file:b'],
    chunks:[{id:'T5.1',paths:['a','b']}],checks:[],impacts:[],depends_on:[]};
  const sources={context,anchors:()=>[],code:()=>['save(value);'],inputIds:()=>[],checkpoints:()=>[]};
  const code={kind:'code',path:'a',start_line:1,end_line:1,quote:'save(value);'};
  const finding={id:'T5-technical-F1',title:'Concurrent saves lose updates',severity:'P2',category:'defect',
    confidence:'LIKELY',items:[],asis:'blind update',tobe:'check version',impact:'lost data',evidence:[code],
    authority:{kind:'inferred',id:'engineering-judgement',source:code},trigger:{given:'two writers',when:'save',then:'overwrite'},
    verification:{method:'inspected',detail:'checked save',evidence:[code]},fix:{kind:'not_code',asis:'',tobe:'',reason:'check version'}};
  const packet={schema_version:'1.0',context_digest:context.context_digest,unit_id:unit.id,role:'technical',
    dependency_refs:[],summary:'reviewed',recommendation:'findings',findings:[finding],
    coverage:[{id:'file:a',disposition:'reviewed',note:'read',evidence:[code]},
      {id:'file:b',disposition:'reviewed',note:'bad ref',evidence:['bad',{...code,path:'b'}]}]};
  const executor=scriptedExecutor((prompt,opts,i)=>i?JSON.stringify(patch):JSON.stringify(packet));
  executor.reviewAdmission=()=>executor.calls.length>=(patch?2:1)?stop:null;
  let checks=0;
  const env={runDir,context,executor,reviewer:true,sources,receipts:{},log:()=>{},flushReceipts:()=>{},
    verify:()=>++checks>2&&drift?['changed']:[]};
  const spec={unit,packetRole:'technical',label:'T5-technical',model:'fixture',outRel:'test.json',
    buildPrompt:()=> 'inspect source',validate:p=>validatePacket(p,{unit,role:'technical',items:[],sources})};
  return {env,finding,spec,run:()=>runModelJob(env,spec)};
}
test('P2 NO_PROGRESS retains exact finding and opens corrupt file even with another good quote',async t=>{
  const {env,finding,spec,run}=job(t);
  const res=await run();
  assert.ok(res.value,JSON.stringify(res.errors));
  assert.deepEqual(res.value.findings,[finding]);
  assert.deepEqual(spec.validate(res.value),[]);
  assert.equal(res.value.coverage[1].disposition,'unverified');
  assert.equal(env.executor.calls.length,1);
  assert.ok(env.receipts['test.json'][0].salvage_outcome.output_sha256);
});
test('P2 a rejected patch cannot drop a finding and cannot turn a gap into credit',async t=>{
  const {run,env,finding}=job(t,{patch:{changes:[{path:'/findings/0',value:{}}]}});
  const res=await run();
  assert.deepEqual(res.value?.findings,[finding]);
  assert.equal(res.value.coverage[1].disposition,'unverified');
  assert.equal(env.executor.calls.length,2);
  assert.match(env.executor.calls[1].prompt,/reviewer_rows/);
});
test('P2 only a validated repair can restore a row',async t=>{
  const value={id:'file:b',disposition:'reviewed',note:'read b',evidence:[
    {kind:'code',path:'b',start_line:1,end_line:1,quote:'save(value);'}]};
  const {run,finding}=job(t,{patch:{changes:[{path:'/coverage/1',value}]}});
  const res=await run();
  assert.deepEqual(res.value?.findings,[finding]);
  assert.deepEqual(res.value.coverage[1],value);
});
test('P2 drift blocks fallback and global admission remains binding',async t=>{
  await assert.rejects(job(t,{drift:true}).run(),/changed/);
  const res=await job(t,{stop:'DEADLINE'}).run();
  assert.equal(res.value,undefined);
  assert.deepEqual(res.errors.slice(0,1),['DEADLINE']);
});
test('P3 distinguishes answered, abstained and missing callers while holding both endpoints open',()=>{
  const {coverage}=require('../src/lib/reviewer-snapshot');
  const {unit}=fixture();
  unit.roles=['technical'];
  unit.impacts[3].boundary={from:'external',to:'T5.1'};
  const files=[{path:'a'},{path:'b'}];
  const packet={coverage:files.map(f=>({id:'file:'+f.path,disposition:'reviewed'}))};
  const outcome={items:[],leads:[],checks:[],impacts:unit.impacts.map((c,i)=>({unit_id:'T5',caller:c.id,
    verdict:['compatible','cannot_determine','not_answered','not_affected'][i]}))};
  const run=()=>coverage(files,{units:[unit]},[{unit_id:'T5',role:'technical',packet}],outcome);
  const rc=run();
  assert.equal(rc.reviewed,0);
  assert.deepEqual(rc.accounting,{fileRows:2,held:2,assigned:4,decided:2,abstained:1,missing:1});
  assert.deepEqual(rc.rows[0].blocked_by,['C80','C109']);
  outcome.impacts.forEach(i=>i.verdict='compatible');
  assert.equal(run().reviewed,2);
  outcome.impacts.pop();
  assert.equal(run().accounting.missing,1);
  assert.equal(run().reviewed,1);
  assert.ok(run().gaps.some(g=>g.includes('C1')));
});
test('P4 compact repair contains exact local endpoints, prior row and blockers only, or falls back',()=>{
  const {packet,unit,sources,table,validate}=fixture();
  const {invalid}=refs.decodeRows(packet,table,sources);
  packet.findings.push({title:'outside repair scope',evidence:[]});
  packet.impact_verdicts[0].note='<<<END>>>';
  for(const c of unit.impacts) c.boundary={strict:true,ranges:[[1,1]]};
  const plan=rows.partition(packet,unit,sources,validate,invalid);
  const target=completion.rowTarget(packet,plan,{context_digest:'digest'},{unit,packetRole:'technical'});
  const closure=()=>completion.repairContext(target,{unit,sources});
  assert.ok(closure().complete);
  const format=require('../src/lib/evidence-format');
  const prompt=format.renderClosure(closure(),unit,false);
  assert.match(prompt,/reviewer_rows/);
  assert.match(prompt,/call\(\);/);
  assert.match(prompt,/Checkpoint concern/);
  assert.doesNotMatch(prompt,/outside repair scope|<<<END>>>/);
  assert.ok(target.paths.every(path=>prompt.includes(path)));
  const tiny=format.prepare('tiny',target,unit,{compact:true,closure:closure()});
  assert.equal(tiny.prompt,'tiny');
  unit.impacts[0].boundary.ranges.push([2,3]);
  assert.equal(closure().complete,false);
  unit.impacts[0].boundary.ranges.pop();
  sources.code=()=>null;
  assert.equal(closure().complete,false);
});
test('P4 a repair cannot silently discard verified evidence from the same row',async t=>{
  const value={id:'file:b',disposition:'reviewed',note:'replace',evidence:[
    {kind:'code',revision:'reviewed',path:'b',start_line:1,end_line:1,quote:'save(value);'}]};
  const {run,env}=job(t,{patch:{changes:[{path:'/coverage/1',value}]}});
  const res=await run();
  assert.equal(res.value.coverage[1].disposition,'unverified');
  assert.match(env.receipts['test.json'][1].errors[0],/preserve verified evidence/);
});
