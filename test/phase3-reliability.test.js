'use strict';
// Mindustry #12594 had three trailing ]} suffixes and a repair dropping
// nine prose references. Camel #31818 had an extra } on a rebuttal.
const test=require('node:test');
const assert=require('node:assert/strict');
const {tmpDir,scriptedExecutor}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('arw-reliability-');
const {runModelJob}=require('../src/lib/driver');
const {parseModelJson}=require('../src/lib/util');
const context={context_digest:'a'.repeat(64),context_id:'aabbcc',source:{checkout:'.'}};
const example={text:'a \\" {]} ☃',arr:[{quote:'x'}]};
const raw=JSON.stringify(example);
function job(mode,answer){
  const executor=scriptedExecutor((prompt,opts,i)=>i?raw:answer);
  const env={context:{...context,execution:{json_recovery:mode}},executor,receipts:{},log:()=>{},flushReceipts:()=>{},runDir:tmpDir('arw-suffix-'),verify:()=>[]};
  return {env,run:()=>runModelJob(env,{label:'rebuttal-F1',outRel:'f.json',model:'local',buildPrompt:()=>'test',validate:o=>o.text===example.text?[]:['invalid evidence']})};
}
test('one object with extra closing delimiters, strings and fences preserved',()=>{
  const {recover}=require('../src/lib/json-recovery');
  for(const suffix of ['}',']}',' ] \n }','}}}}}}}}']){
    const s=raw+suffix;
    assert.throws(()=>parseModelJson(s));
    assert.deepEqual(recover(s).value,example);
    assert.deepEqual(recover('\uFEFF'+'```json\n'+s+'\n```').value,example);
  }
  for(const s of [raw,raw+'}}}}}}}}}',raw+raw,raw+'text}',raw.slice(0,-1),'[{}]]','prefix'+raw+']',
    '{"a":1,"a":2}}','{"a":1,"\\u0061":2}}','{"x":[{"y":1,"y":2}]}}','{"x":"abc}}','{"x":1,}}','{"x":1]}','{"x":1} null }'])assert.equal(recover(s),null,s);
});
test('only ON consumes the recovered object, always validate and retain raw',async()=>{
  for(const mode of ['off','shadow','on']){
    const j=job(mode,raw+']}'), result=await j.run();
    assert.deepEqual(result.value,example);
    assert.equal(j.env.executor.calls.length,mode==='on'?1:2);
    const r=j.env.receipts['f.json'][0];
    if(mode==='off')assert.equal(r.json_recovery,undefined);
    else {
      assert.equal(r.json_recovery.validation_passed,true);
      assert.equal(r.json_recovery.model_retry_avoided,mode==='on');
      assert.equal(r.json_recovery.removed_chars,2);
    }
  }
  const j=job('on','{"text":"invalid"}}');
  await j.run();
  assert.equal(j.env.executor.calls.length,2);
  assert.equal(j.env.receipts['f.json'][0].json_recovery.validation_passed,false);
  const ordinary=job('on',raw);
  await ordinary.run();
  assert.equal(ordinary.env.receipts['f.json'][0].json_recovery,undefined);
});
test('graph warnings distinguish no candidate from unused matches without dropping findings',()=>{
  const {integrity}=require('../src/lib/packet-completion');
  const unit={evidence_contract:{mode:'required',refs:[{id:'EG-1',path:'a',line:2}]}};
  const f={id:'F1',evidence:[{kind:'code',path:'a',start_line:1,end_line:2}],evidence_links:{sources:[{evidence_index:0}],supports:['description'],counter_evidence:[],graph_status:'PARTIAL',limitations:['no execution']}};
  const next=structuredClone(f);
  next.evidence_links.supports=[];
  const compare=()=>integrity([f],[next],unit)[0];
  assert.equal(compare().warning,'NO_GRAPH_SUPPORT');
  assert.equal(compare().candidates,1);
  assert.equal(compare().invalid_removed,1);
  next.evidence[0].end_line=1;
  assert.equal(compare().candidates,0);
  next.evidence_links.graph_status='NOT_APPLICABLE';
  assert.ok(!compare()?.warning);
  unit.evidence_contract.mode='off';
  assert.deepEqual(integrity([f],[next],unit),[]);
});
test('tool summaries separate exact reads, range overlap, revisions and missing bytes',()=>{
  const {toolSummary,eventStats}=require('../src/lib/token-attribution');
  const read=(start,revision='reviewed')=>JSON.stringify({type:'item.completed',item:{type:'mcp_tool_call',
    tool:'arw_read_lines',arguments:{path:'private',start,end:5,revision}}});
  const {tools,partial}=eventStats([read(1),read(1),read(2),read(2,'base'),'{'].join('\n'));
  assert.equal(partial,true);
  assert.ok(!JSON.stringify(tools).includes('private'));
  const s=toolSummary([{stage:'Technical',tools:tools.slice(0,1)},{stage:'Free review',tools:tools.slice(1)}]);
  assert.equal(s.cross_reads,1);
  assert.equal(s.tools[0].repeated,1);
  assert.equal(s.tools[0].overlap,1);
  assert.equal(s.tools[0].unknown_bytes,4);
});
test('stage and attempt are independent, incomplete usage is unknown',()=>{
  const {summarize}=require('../src/lib/token-attribution');
  const r={label:'rebuttal-T1-F1',usage:{input_tokens:100,cached_input_tokens:80,output_tokens:12,reasoning_output_tokens:2}};
  const s=summarize([{...r,mode:'full'},{...r,mode:'repair',completion_mode:'targeted'}]);
  assert.equal(s.total.input,200);
  assert.equal(s.total.uncached,40);
  assert.equal(s.total.output,24);
  assert.equal(s.stages.Rebuttal.input,200);
  assert.equal(s.attempts.Targeted.input,100);
  assert.equal(s.retry_input,100);
  assert.equal(summarize([r,{label:'other'}]).total.input,null);
  assert.equal(summarize([{...r,usage:{input_tokens:123}}]).total.uncached,null);
});
