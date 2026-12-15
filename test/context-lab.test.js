'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
process.env.ARW_RUNS_DIR=require('./helpers').tmpDir('arw-lab-');
const {runCoverage}=require('../scripts/context-lab');
test('unverified child or seam remains a gap even with accepted packets',()=>{
  for(const mode of ['off','shadow']) assert.deepEqual(runCoverage(mode).map(x=>x.complete),[true,true,true,false]);
  assert.deepEqual(runCoverage('enforce').map(x=>x.complete),[true,false,false,false]);
});
test('session telemetry never treats cumulative usage as peak',()=>{
  const observe=require('../src/lib/context-experiments').telemetry;
  assert.equal(observe({usage:{input_tokens:4000000}}).peak_context_tokens,null);
  assert.equal(observe({context_samples:[123,88]}).peak_context_tokens,123);
});

test('required verdicts are role-local, justified not_applicable remains valid',()=>{
  const {ledger,apply}=require('../src/lib/coverage-ledger');
  const unit={id:'B1',roles:['business'],covers:['I1'],checks:['CK-A-1'],impacts:[{id:'x'}]};
  const child={...unit,id:'B1_c1',context_parent:'B1'};
  const review={units:[child],context_roots:[unit],context_data:{anchors:[]}};
  const packet={item_verdicts:[{item:'I1',verdict:'not_applicable',note:'requirements explicitly exclude this'}],
    viewpoint_verdicts:[{viewpoint:'CK-A-1',verdict:'not_applicable',note:'no applicable paths'}],
    impact_verdicts:[{caller:'x',verdict:'compatible',evidence:[{kind:'code'}]}]};
  const check=()=>ledger(review,[{packet,role:'business',unit_id:child.id}],'enforce');
  assert.equal(check()[0].verified,3);
  packet.item_verdicts[0].note='';
  packet.impact_verdicts[0].verdict='cannot_determine';
  assert.equal(check()[0].unresolved,2);
  const result=apply({gaps:[],findings:[{id:'F1'}],recommendation:'no_blocking_findings'},check());
  assert.equal(result.complete,false);
  assert.equal(result.recommendation,'needs_investigation');
  assert.equal(result.findings.length,1);
});
test('Codex turn count stays separate from peak and rejects noise',t=>{
  const old=process.env.ARW_CONTEXT_TELEMETRY;
  t.after(()=>{if(old===undefined)delete process.env.ARW_CONTEXT_TELEMETRY;else process.env.ARW_CONTEXT_TELEMETRY=old;});
  process.env.ARW_CONTEXT_TELEMETRY='observe';
  const summary=require('../src/lib/codex').summarizeEvents([10,20,5].map(n=>
    JSON.stringify({type:'turn.completed',usage:{input_tokens:n}})).join('\n'));
  const info=require('../src/lib/context-experiments').telemetry(summary);
  assert.equal(info.max_turn_input,20);
  assert.equal(info.cumulative_input,35);
  assert.equal(info.peak_context_tokens,null);
});
