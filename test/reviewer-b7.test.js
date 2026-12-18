'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs'),os=require('node:os');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'arw-b7-'));
Object.assign(process.env,{ARW_RUNS_DIR:root,ARW_EXECUTOR:'codex',CODEX_OUTPUT_SCHEMA:'0',ARW_PACKET_COMPLETION:'targeted'});
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
const lib=name=>require('../src/lib/'+name);
const semantic=lib('reviewer-semantics');
function fixture() {
  const head={'message.ts':['export const REFRESH = () => "refresh";'],
    'use.ts':['import { Actions } from "./actions";','import { REFRESH } from "./message";','show(REFRESH());','send(Actions.REFRESH);']};
  const base={'message.ts':['// previously empty']};
  const context={context_id:'abc',context_digest:'a'.repeat(64),inputs:[{id:'reviewer-snapshot'}],source:{checkout:'.'},execution:{}};
  const sources={context,code:(file,rev)=>rev==='base'?base[file]:head[file],checkpoints:()=>[],anchors:()=>[],policyText:()=>''};
  const quote=(file,n)=>({kind:'code',path:file,start_line:n,end_line:n,quote:head[file][n-1]});
  const edges=[2,3,4].map((line,i)=>({id:'C'+(107+i),from:{path:'use.ts',line},to:{path:'message.ts',symbol:'REFRESH'},
    confidence:'resolved',boundary:{strict:true,ranges:[[1,1]],from:'external',to:'T5.1'}}));
  const row=i=>({caller:edges[i].id,verdict:'compatible',note:'The imported REFRESH factory returns text for display.',evidence:[quote('use.ts',i+2),quote('message.ts',1)]});
  const unit={id:'T5',study:'B7',kind:'technical',roles:['technical'],covers:['file:message.ts'],impacts:edges,checks:[],depends_on:[],
    chunks:[{id:'T5.1',paths:['message.ts'],callers:edges.map(x=>x.id),lines:1}]};
  return {unit,edges,sources,row,quote,head,base,context};
}
// Appsmith #21720. A message export was added while B6 described it as unchanged.
// Its namesake in an action object is a different binding.
test('P1 distinguishes import, use and qualified action. No verdict inferred from a matching word',()=>{
  const {edges,sources,row,quote}=fixture();
  assert.deepEqual(semantic.errors(edges[0],row(0),sources),[]);
  assert.deepEqual(semantic.errors(edges[1],row(1),sources),[]);
  assert.match(semantic.errors(edges[0],{...row(0),note:'Unchanged message declaration.'},sources).join(),/contradiction/);
  assert.match(semantic.errors(edges[2],row(2),sources).join(),/binding/);
  const excluded={...row(2),verdict:'not_affected',note:'Actions.REFRESH dispatches the action, not the message export.'};
  assert.ok(semantic.errors(edges[2],excluded,sources).length);
  excluded.evidence.push(quote('use.ts',1));
  assert.deepEqual(semantic.errors(edges[2],excluded,sources),[]);
  assert.ok(semantic.errors(edges[0],{...row(0),note:'...'},sources).length);
});
test('P1 repetitive generic reasons and contradictory explicit defects cannot clear callers',()=>{
  const {unit,sources,row}=fixture();
  const packet={findings:[],impact_verdicts:[0,1].map(i=>({...row(i),note:'Binding and argument/return use remain compatible.'}))};
  assert.equal(semantic.audit(unit,packet,sources).length,2);
  packet.impact_verdicts=[row(0)];
  packet.findings=[{title:'Broken caller C107',category:'defect',evidence:row(0).evidence}];
  assert.match(semantic.audit(unit,packet,sources)[0].errors.join(),/conflict/);
});
test('P2 lossless contracts bind revision, unit, declaration and caller identity',()=>{
  const {unit,sources,edges,context,head,base}=fixture();
  const api=lib('reviewer-contracts');
  const data=api.index(unit,sources);
  assert.equal(data.targets.length,1);
  assert.equal(data.targets[0].delta,'added_declaration');
  assert.deepEqual(api.expand(data,unit,sources).map(x=>x.edge),edges);
  const proof=api.evidence(data,unit,sources,'C107');
  assert.equal(proof[0].quote,head['use.ts'][1]);
  assert.equal(proof[1].quote,head['message.ts'][0]);
  assert.throws(()=>api.evidence(data,unit,sources,'C999'));
  assert.throws(()=>api.expand(data,{...unit,id:'T2'},sources));
  context.context_digest='b'.repeat(64);
  assert.throws(()=>api.expand(data,unit,sources));
  context.context_digest='a'.repeat(64);
  base['message.ts']=['',...head['message.ts']];
  assert.equal(api.index(unit,sources).targets[0].delta,'blank_lines_only');
  head['use.ts'][1]='changed';
  assert.throws(()=>api.expand(data,unit,sources));
  edges[0].boundary.ranges.push([3,5]);
  assert.equal(api.index(unit,sources).targets[0].delta,'unknown');
});
function task(u) {
  return {id:'T5.1',unit:u.id,keys:[...u.covers,...u.impacts.map(x=>x.id),'flow'],slot:1};
}
const record=(kind,value)=>({kind,value});
const traced=(row)=>({...record('caller',row),trace:['import','added_declaration','no parameters','text','no throw','none']});
test('P3 host persists exact records, rejects foreign, altered, stale or conflicting submissions',()=>{
  const {unit,sources,row,quote}=fixture();
  const api=lib('reviewer-records');
  const dir=fs.mkdtempSync(path.join(root,'task-')),owner=task(unit);
  const open=()=>api.open(dir,owner,unit,sources);
  const store=open(), r=traced(row(0));
  r.value.evidence=['@call','@target'];
  assert.deepEqual(store.submit([r,r]).errors,[]);
  assert.equal(open().records().length,1);
  assert.equal(open().records()[0].value.evidence[0].quote,quote('use.ts',2).quote);
  assert.ok(store.submit([traced({...row(0),note:'Changed REFRESH rationale after acceptance'})]).errors.length);
  const bad=traced(row(1));bad.value.evidence[0].quote='false';
  assert.ok(store.submit([bad]).errors.length);
  assert.ok(store.submit([traced({...row(1),caller:'C999'})]).errors.length);
  assert.equal(store.records().length,1);
  const file=record('file',{id:'file:message.ts',disposition:'reviewed',note:'New export',evidence:[quote('message.ts',1)]});
  assert.deepEqual(store.submit([file]).errors,[]);
  assert.throws(()=>api.open(dir,{...owner,keys:[]},unit,sources));
  const snapshot=JSON.parse(fs.readFileSync(store.file));
  snapshot.records[0].value.note='tamper';
  fs.writeFileSync(store.file,JSON.stringify(snapshot));
  assert.throws(open,/integrity/);
});
test('P3 MCP only relays completed records. Host status returns work, never acceptance by the model',()=>{
  const api=lib('reviewer-records');
  const {unit,sources,row}=fixture(),dir=fs.mkdtempSync(path.join(root,'relay-'));
  const db=api.open(dir,task(unit),unit,sources);
  const handler=lib('mcp-graph-server').createHandler({reviewer_records:db.manifest()});
  const call=(name,args={})=>handler({id:1,method:'tools/call',params:{name,arguments:args}}).result;
  const args={rows:[{...row(0),trace:traced(row(0)).trace}]};
  assert.match(call('arw_submit_callers',args).content[0].text,/relay/i);
  assert.equal(db.records().length,0);
  const ev={type:'item.completed',item:{server:'arw_graph',tool:'arw_submit_callers',type:'mcp_tool_call',status:'completed',arguments:args}};
  assert.equal(api.event({...ev,type:'item.started'}),undefined);
  assert.equal(api.event({...ev,item:{...ev.item,error:'failure'}}),undefined);
  assert.equal(db.submit(api.event(ev)).errors.length,0);
  assert.ok(!JSON.parse(call('arw_get_pending').content[0].text).pending.includes('C107'));
  assert.ok(call('arw_get_contract',{caller:'C999'}).isError);
  assert.match(call('arw_get_contract',{caller:'C107'}).content[0].text,/REFRESH/);
});
function finished() {
  const x=fixture();
  const {row,quote,unit}=x;
  const a=row(0),b=row(1),c=row(2);
  c.verdict='not_affected';c.note='Actions.REFRESH refers to a Redux action from the other import.';
  c.evidence.push(quote('use.ts',1));
  const records=[traced(a),traced(b),traced(c),
    record('file',{id:unit.covers[0],disposition:'reviewed',note:'Exported REFRESH for display.',evidence:[quote('message.ts',1)]}),
    record('flow',{summary:'Checked the new message and separate action binding.',evidence:[quote('message.ts',1)]})];
  return {...x,records};
}
test('P4 host assembles in assignment order, never invents credit, checks whole packet again',()=>{
  const {unit,records,sources}=finished();
  const {assemble}=lib('reviewer-assemble');
  const full=assemble(unit,sources,[...records].reverse());
  assert.deepEqual(full.errors,[]);
  assert.deepEqual(full.packet.impact_verdicts.map(x=>x.caller),['C107','C108','C109']);
  assert.equal(full.packet.context_digest,sources.context.context_digest);
  const partial=assemble(unit,sources,records.slice(1));
  assert.deepEqual(partial.missing,['C107']);
  assert.equal(partial.packet.impact_verdicts[0].verdict,'cannot_determine');
  assert.equal(partial.packet.recommendation,'needs_investigation');
  assert.ok(assemble(unit,sources,records.slice(0,-1)).errors.length);
  assert.throws(()=>assemble(unit,sources,[...records,records[0]]),/Duplicate/);
  records[0].value.evidence[0].quote='fake';
  assert.ok(assemble(unit,sources,records).errors.length);
});
test('P4 broken verdict cannot be rescued without its defect',()=>{
  const {unit,records,sources}=finished();
  records[1].value.verdict='broken';
  assert.match(lib('reviewer-assemble').assemble(unit,sources,records).errors.join(),/needs a finding/);
});
test('P5 B7 schedules one owner per obligation, integration after siblings, keeps hunt and vote',async()=>{
  const {unit}=finished();
  const work=lib('reviewer-work');
  const primary={unit,role:'technical',kind:'w1'};
  const keep=['vote','hunt'].map(k=>({...primary,unit:{...unit,[k]:true}}));
  const tasks=work.expand([primary,...keep]);
  assert.deepEqual(tasks.filter(x=>!x.part),keep);
  const done=[],parts=tasks.filter(t=>t.part);
  assert.equal(parts.length,2);
  await lib('driver').runDynamicPool(tasks,4,async(task,enqueue)=>{
    if(task.part) {
      await new Promise(r=>setImmediate(r));
      done.push(task.part.type);
      work.settle(task,enqueue);
    } else if(task.group) {
      assert.equal(done.length,2);
      done.push(task.group.final.type);
    }
  },true);
  assert.equal(done[2],'integration');
  assert.deepEqual(work.plan(unit).flatMap(x=>x.keys).sort(),['C107','C108','C109','file:message.ts','flow']);
  assert.throws(()=>work.plan({...unit,checks:['C107']}),/Duplicate/);
  assert.deepEqual(work.expand([{...primary,unit:{...unit,study:'B6'}}]).map(t=>t.part),[undefined]);
});
test('P6 truncated batch keeps good rows, retries only unanswered keys and rejects a lost finding',()=>{
  const {unit,sources,records}=finished();
  const api=lib('reviewer-records');
  const open=()=>api.open(dir,task(unit),unit,sources);
  const dir=fs.mkdtempSync(path.join(root,'repair-'));
  const db=open();
  const partial=records.slice(0,2).map(r=>JSON.stringify(r)).join('\n')+'\n{"kind":';
  assert.ok(db.finish(partial).length);
  assert.deepEqual(open().pending(),['file:message.ts','C109','flow']);
  const bad=record('finding',{id:'T5-technical-F1001'});
  assert.ok(db.submit([bad]).errors.length);
  assert.ok(db.finish(JSON.stringify({records:records.slice(2)})).length);
  assert.match(open().finish('{"done":true}').join(),/F1001/);
  assert.equal(db.records().length,5);
  assert.ok(db.finish('{"done":true,"records":[]}').length);
});
test('P6 accepts an exact retry without duplicating records and shrinks the caller table',()=>{
  const {unit,sources,records}=finished();
  const api=lib('reviewer-records');
  const db=api.open(fs.mkdtempSync(path.join(root,'retry-')),task(unit),unit,sources);
  assert.ok(db.finish(JSON.stringify({records:[records[0]]})).length);
  assert.deepEqual(db.remaining().calls.map(c=>c.edge.id),['C108','C109']);
  assert.deepEqual(db.finish(JSON.stringify({records})),[]);
  assert.deepEqual(db.finish('{"done":true}'),[]);
  assert.equal(db.records().length,5);
  assert.equal(db.remaining().targets.length,0);
});
test('P6 whole-packet rejection reopens only the unsupported caller',()=>{
  const {unit,sources,records}=finished();
  const db=lib('reviewer-records').open(fs.mkdtempSync(path.join(root,'packet-')),task(unit),unit,sources);
  const wrong=structuredClone(records);
  wrong[1].value.verdict='broken';
  assert.match(db.finish(JSON.stringify({records:wrong})).join(),/needs a finding/);
  assert.deepEqual(db.pending(),['C108']);
  assert.deepEqual(db.finish(JSON.stringify({records:[records[1]]})),[]);
  assert.deepEqual(db.records().length,5);
});
test('P7 CLI dispatches through the host, validates and seals a B7 packet with four workers',()=>{
  const f=require('./fixtures/reviewer-repo').fixture();
  Object.assign(f.env,{ARW_LARGE_PR_LINES:'1',ARW_GRAPH_MCP:'on',ARW_TEST_REPLY:'b7'});
  const run=f.start('--study','B7','--unbounded','--workers','4');
  assert.equal(run.status,0,(run.stdout+run.stderr).slice(-1200));
  const json=name=>lib('util').readJson(path.join(f.attempt,name+'.json'));
  const result=json('result');
  assert.equal(result.status,'completed',JSON.stringify([f.attempt,result.reason]));
  assert.equal(result.measurements.study,'B7');
  const dir='review/revisions/'+json('review/context').context_id;
  const files=fs.readdirSync(path.join(f.attempt,dir,'b7')).filter(f=>f.endsWith('.manifest.json'));
  assert.ok(files.length>=2);
  for(const name of files) {
    const manifest=json(dir+'/b7/'+name.slice(0,-5));
    const ledger=lib('util').readJson(manifest.reviewer_records.file);
    assert.deepEqual(ledger.pending,[]);
    assert.equal(ledger.scope,manifest.reviewer_records.scope);
  }
  const v=json(dir+'/validation');
  assert.equal(v.reviewer_coverage.reviewed,1);
  assert.deepEqual(v.reviewer_coverage.gaps,[]);
  assert.equal(json('session').workers,4);
  assert.ok(json('ledger').calls.some(c=>c.recordProgress===0));
  assert.equal(result.progress.verified,1);
  assert.deepEqual(result.progress.pending,[]);
  assert.equal(result.progress.tasks,files.length);
  const proof=lib('reviewer-proof');
  assert.equal(proof.inspect(f.attempt).result.status,'completed');
  const file=json(dir+'/b7/'+files[0].slice(0,-5)).reviewer_records.file;
  fs.appendFileSync(file,' ');
  assert.throws(()=>proof.inspect(f.attempt),/progress changed/);
});
