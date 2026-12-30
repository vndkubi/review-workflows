'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {tmpDir} = require('./helpers');
const root = process.env.ARW_RUNS_DIR = tmpDir('arw-attempts-');
const {writeJsonAtomic: save} = require('../src/lib/util');
const {prDir,ticketDir} = require('../src/lib/runs');
const {prCalls,ticketCalls} = require('../src/web/insights');
const {attribution} = require('../src/lib/token-attribution');
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));

const call = (at, label, input) => ({
  at, label, attempt:1, mode:'full', usage:{input_tokens:input,cached_input_tokens:0,output_tokens:1}
});
function log(base, label) {
  const event={type:'item.completed',item:{type:'mcp_tool_call',server:'arw_graph',tool:'arw_read_lines',
    arguments:{path:'a.js',start:1,end:2},result:{content:[{type:'text',text:'ok'}]}}};
  const dir = path.join(base,'attempts',label+'-1');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'events.jsonl'),JSON.stringify(event)+'\n');
}
test('repairs use only the previous recorded error in a single unambiguous attempt chain',()=>{
  const dir=prDir('owner/repo',91), rev=path.join(dir,'review/revisions/abc');
  save(path.join(dir,'review/context.json'),{context_id:'abc'});
  const quote='$.coverage[0].evidence[0]: quote not found at lines 1-2 of code "private"';
  const link='$.findings[0].evidence_links: UNKNOWN_EVIDENCE_ID private';
  const first={...call('2026-01-01T00:00:01Z','T1',1),errors:[quote],validation_errors:1};
  const next={...call('2026-01-01T00:00:02Z','T1',2),mode:'repair',attempt:2,errors:[link],validation_errors:1};
  function reasons(packet,other=[]) {
    save(path.join(rev,'receipts.json'),{packet,other});
    const stats=prCalls('owner__repo__91',[]).stats;
    assert.doesNotMatch(JSON.stringify(stats),/private/);
    return stats.calls.filter(c=>c.mode==='repair').map(c=>c.repair_after);
  }
  const last={...next,attempt:3,at:'2026-01-01T00:00:03Z'};
  assert.deepEqual(reasons([first,next,last]),['Quote mismatch','Evidence links']);
  assert.deepEqual(reasons([{...first,errors:[quote,link],validation_errors:2},next]),['Mixed errors']);
  assert.deepEqual(reasons([{...first,validation_errors:4},next]),['Incomplete list']);
  assert.deepEqual(reasons([{...first,errors:[],validation_errors:0,repair_reason:'syntax'},next]),['JSON syntax']);
  assert.deepEqual(reasons([next],[first]),['Unpaired']);
  assert.deepEqual(reasons([{...first, errors:[link+' quote not found at lines']},next]),['Evidence links']);
  assert.deepEqual(reasons([first,{...first,label:'T2',at:'2026-01-01T00:00:01.500Z'},next]),['Unpaired']);
  for(const patch of [{at:next.at},{label:'T2'},{execution_generation:4},{transport_retry:true},{attempt:5},{mode:'resume'}])
    assert.deepEqual(reasons([{...first,...patch},next]),['Unpaired']);
  assert.deepEqual(reasons([first,first,next]),['Unpaired']);
  assert.deepEqual(reasons([first,{...next,transport_retry:true}]),[undefined]);
});

test('shared attempt files never identify either PR call or inflate observed tool use',()=>{
  const id='owner__repo__7', dir=prDir('owner/repo',7);
  const rev=path.join(dir,'review/revisions/abc'), plan=path.join(dir,'plan-work');
  save(path.join(dir,'review/context.json'),{context_id:'abc'});
  save(path.join(plan,'receipts.json'),{plan:[call('02','T1',2)]});
  save(path.join(rev,'receipts.json'),{packet:[
    {...call('04','T1',4),attempt_dir:'attempts/T1-1',mcp_calls:7},
    call('01','T1',1),call('03','T2',3)
  ]});
  log(plan,'T1');log(rev,'T1');log(rev,'T2');
  const {rows,stats}=prCalls(id,[]);
  assert.deepEqual(rows.map(r=>r.files.length),[0,1,1,0]);
  assert.deepEqual(rows.map(r=>!!r.ambiguous),[true,false,false,true]);
  assert.deepEqual(prCalls(id),rows);
  assert.deepEqual(rows.map(r=>r.tokens_in),[1,2,3,4]);
  for(const report of [stats, attribution(dir,rev)]) {
    assert.equal(report.total.calls,4);
    assert.equal(report.total.input,10);
    assert.equal(report.incomplete_logs,2);
    assert.deepEqual(report.calls.map(c=>c.tools),[null,1,1,7]);
    assert.equal(report.calls[3].toolsFromReceipt,true);
    assert.equal(report.tools[0].calls,2);
  }
});

test('ticket fallback resolves before detecting shared attempt files',()=>{
  const key='ABC-42',work=path.join(ticketDir(key),'work');
  save(path.join(work,'receipts.json'),{spec:[call('01','old',1),call('02','new',2)],other:[call('03','other',3)]});
  log(work,'spec');log(work,'other');
  const rows=ticketCalls(key);
  assert.deepEqual(rows.map(r=>r.files.length),[0,0,1]);
  assert.deepEqual(rows.map(r=>!!r.ambiguous),[true,true,false]);
});

test('preflight receipts with no attempt or directory do not share a synthetic folder',()=>{
  const dir=prDir('owner/repo',8);
  const preflight={label:'preflight',usage:{input_tokens:12,output_tokens:1}};
  save(path.join(dir,'plan-work','receipts.json'),{preflight:[preflight,preflight]});
  const {rows,stats}=prCalls('owner__repo__8',[]);
  assert.equal(rows.length,2);
  assert.ok(rows.every(row=>!row.ambiguous && !row.files.length));
  assert.equal(stats.total.input,24);
  assert.equal(stats.incomplete_logs,0);
});

test('folder costs require an exact frozen unit, role and packet destination',()=>{
  const dir=prDir('owner/repo',92), rev=path.join(dir,'review/revisions/abc');
  const plan={units:[{id:'T1',roles:['technical'],covers:['file:lib/a/X.java','file:lib/a/Y.java','file:other/B.java']}]};
  const body={plan_sha256:require('../src/lib/freeze').planDigest(plan),
    source:{reviewable:['lib/a/X.java','lib/a/Y.java','other/B.java']}};
  const pointer={context_id:'abc',context_digest:require('../src/lib/util').sha256Value(body)};
  save(path.join(dir,'review/context.json'),pointer);
  save(path.join(rev,'context.json'),{...pointer,...body});
  save(path.join(rev,'units.json'),plan);
  const r=call('2026-12-10T10:00:00Z','T1-technical',5);
  save(path.join(rev,'receipts.json'),{'packets/technical/T1.json':[r,{...r,label:'T1-business',attempt:2}],other:[r]});
  save(path.join(dir,'plan-work/receipts.json'),{'packets/technical/T1.json':[r]});
  const get=()=>prCalls('owner__repo__92',[]).stats;
  const stats=get();
  assert.deepEqual(stats.assignmentFolders,[['lib/a','other']]);
  assert.deepEqual(stats.calls.map(c=>c.assignment).filter(n=>n!=null),[0]);
  assert.equal(stats.calls.length,4);
  plan.units[0].covers=['file:other/B.java'];
  save(path.join(rev,'units.json'),plan);
  assert.equal(get().assignmentFolders,undefined);
  assert.equal(get().calls.length,4);
});

test('Calls hides an unsupported cache count without dropping its receipt', () => {
  const dir=prDir('owner/repo',149);
  const file=path.join(dir,'plan-work/receipts.json');
  const receipt=call('2026-10-17T08:00Z','planner',10);
  const testRow=change=>{
    save(file,{plan:[{...receipt,...change}]});
    const {rows,stats}=prCalls('owner__repo__149',[]);
    assert.equal(rows.length,1);
    assert.equal(stats.total.calls,1);
    return [rows[0].tokens_cached,stats.total.cached];
  };
  assert.deepEqual(testRow({}),[0,0]);
  assert.deepEqual(testRow({usage:{...receipt.usage,cached_input_tokens:7}}),[7,7]);
  for(const bad of [{usage:{input_tokens:10,output_tokens:1}}, {missingInput:true},
    {missing_usage:['cached_input_tokens']}, {turns:0}, {usage_events:{started:2,completed:1,reported:1}},
    {usage:{...receipt.usage,cached_input_tokens:11}}]) {
    assert.deepEqual(testRow(bad),[null,null]);
  }
});

test('PR calls expose only valid MCP counts from each receipt, even when logs are shared',()=>{
  const dir=prDir('owner/repo',164);
  save(path.join(dir,'review/context.json'),{context_id:'abc'});
  const counts=[103,94,0,null,-1,'12',1.5,Number.MAX_SAFE_INTEGER+1];
  save(path.join(dir,'review/revisions/abc/receipts.json'),{packet:counts.map((n,i)=>({
    ...call(String(i),'T1',10),attempt_dir:'attempts/T1-1',commands:0,mcp_calls:n
  }))});
  const {rows}=prCalls('owner__repo__164',[]);
  assert.deepEqual(rows.map(r=>r.mcp_calls),[103,94,0,null,null,null,null,null]);
  assert.ok(rows.every(r=>r.ambiguous&&!r.files.length));
});

test('repeated repairs require an entire unambiguous sequence starting with a full call',()=>{
  const dir=prDir('owner/repo',97),rev=path.join(dir,'review/revisions/abc');
  save(path.join(dir,'review/context.json'),{context_id:'abc'});
  const packet=[1,2,3].map(n=>({...call('2026-01-01T00:00:0'+n+'Z','T1',n),
    attempt:n,mode:n===1?'full':'repair',attempt_dir:'attempts/T1-'+n}));
  function groups(rows,other=[]){
    save(path.join(rev,'receipts.json'),{packet:rows,other});
    return prCalls('owner__repo__97',[]).stats.calls.map(c=>c.repair_chain);
  }
  assert.deepEqual(groups(packet),[1,1,1]);
  assert.deepEqual(groups(packet.slice(0,2)),[undefined,undefined]);
  assert.deepEqual(groups(packet.slice(1)),[undefined,undefined]);
  for(const patch of [{attempt:1},{attempt:4},{at:packet[0].at},{label:'T2'},
    {mode:'fresh'},{execution_generation:1},{transport_retry:true}]){
    assert.ok(groups([packet[0],{...packet[1],...patch},packet[2]]).every(x=>x===undefined));
  }
  assert.ok(groups(packet,[packet[1]]).every(x=>x===undefined));
});
