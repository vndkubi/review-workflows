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
