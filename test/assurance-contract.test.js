'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { buildHandoff, consumeHandoff } = require('../src/lib/implementation-handoff');
const { project } = require('../src/lib/assurance');
const { sha256Value } = require('../src/lib/util');
const { tokenStop,runMatrix } = require('../src/lib/eval');
const { runLooseJob } = require('../src/lib/loose-job');
const { tmpDir } = require('./helpers');
const { evaluate } = require('../scripts/requirement-benchmark');
const { outputSchema } = require('../src/lib/schema');

test('fixtures retain their split and all labelled risk obligations',async()=>{
  const {scores}=await evaluate();
  assert.equal(scores.dev.total,30);
  assert.equal(scores.held.total,20);
  for (const s of Object.values(scores)) assert.deepEqual(s.failures,[]);
  assert.ok(!JSON.stringify(outputSchema('requirements','modelItems')).includes('risk_dimensions'));
});

function input() {
  const ticket='QA-10';
  const requirements={ticket,items:[{id:'AC1',risk:'normal',kind:'acceptance',evidence:{quote:'Draft becomes final'}}]};
  const items=[{id:'I1',acs:['AC1'],text:'Draft becomes final',expected:'final',label:'CONFIRMED'}];
  const spec={ticket,review_items:items,requirements_sha256:sha256Value(requirements),clean:true};
  const analysis={ticket,items:[{item:'I1',status:'matches',label:'CONFIRMED',evidence:['src/a:1']}],
    acceptance_tests:[{item:'I1',test:'check final'}]};
  return {ticket,approved:true,requirements,items,spec,analysis,sourceRevision:'a'.repeat(40)};
}

test('handoff never authorizes execution, rejects changed source, tests, schema or references',()=>{
  const i=input(), h=buildHandoff(i);
  assert.equal(h.readiness,'READY_FOR_PLANNING');
  assert.equal(h.oracle.obligations[0].transition.to,'final');
  assert.equal(consumeHandoff(h,i).implementation_authorized,false);
  for (const patch of [{implementation_authorized:true},{schema_version:'2.0'},{command:'run'}])
    assert.throws(()=>consumeHandoff({...h,...patch},i));
  assert.throws(()=>consumeHandoff(h,{...i,sourceRevision:'b'.repeat(40)}),/Stale/);
  i.analysis.acceptance_tests[0].test='modified';
  assert.throws(()=>consumeHandoff(h,i),/Stale/);
  i.items[0].acs=['AC2'];
  assert.throws(()=>buildHandoff(i),/reference/);
});

test('unapproved, stale or incomplete inputs cannot become ready for planning',()=>{
  const i=input();
  assert.equal(buildHandoff({...i,approved:false}).readiness,'NEEDS_CLARIFICATION');
  assert.equal(buildHandoff({...i,sourceRevision:null}).readiness,'NEEDS_EVIDENCE');
  i.requirements.items[0].risk='security';
  const stale=buildHandoff(i);
  assert.equal(stale.readiness,'STALE');
  assert.throws(()=>consumeHandoff(stale,i),/Stale/);
});

test('diff-only coverage marks unknown intent and tracks mandatory unanswered security checks',()=>{
  const context={source:{head_sha:'b',base_sha:'a',changed_files:[{path:'foo.unknown'}]},inputs:[]};
  const graph={revision:'b',base:'a',nodes:[]};
  const data={context,graph,units:[{id:'B1',covers:['file:foo.unknown','I1'],checks:['CK-SC-1']}],
    validation:{},findings:new Map()};
  const a=project(data);
  assert.equal(a.changes[0].scope,'INTENT_UNKNOWN');
  assert.equal(a.escalation.length,1);
  assert.equal(a.security.assessment,'NOT_RUN');
  assert.equal(a.capabilities.behavior,'UNKNOWN');
  assert.equal(a.capabilities.access,'UNKNOWN');
  assert.equal(a.capabilities.execution,'NOT_ASSESSED');
  assert.deepEqual(a.capabilities.unsupported,['foo.unknown']);
  assert.deepEqual(a.capabilities.revision,{base:'a',head:'b'});
  assert.deepEqual(a.capabilities.missing,['SYMBOL','CALL_PATH','SEMANTIC_CHANGE','EFFECT']);
  const i=input();
  const b=project({...data,requirements:i.requirements.items,items:i.items});
  assert.equal(b.items[0].authority,'UNCONFIRMED');
  assert.deepEqual(b.items[0].candidate_paths,['foo.unknown']);
  assert.deepEqual(b.changes[0].candidate_items,['I1']);
  assert.throws(()=>project({...data,graph:{...graph,revision:'wrong'}}),/revision/);
});

test('campaign token caps count cached input once, stop on unknown usage or invalid limits',async()=>{
  const card={cases:[{usage_complete:true,cost:{input_tokens:10,cached_input_tokens:8,output_tokens:2}}]};
  assert.equal(tokenStop([card],{input:11}),null);
  assert.match(tokenStop([card,card],{input:20}),/20 input/);
  assert.match(tokenStop([card],{output:2}),/2 output/);
  assert.match(tokenStop([{cases:[{}]}],{input:20}),/incomplete/);
  await assert.rejects(runMatrix({cells:[],budget:{input:-2}}),/positive/);
});

test('ticket admission checks shared receipts across stages and resumes',async t=>{
  const old=process.env.ARW_TICKET_MAX_CALLS;
  t.after(()=>{if(old===undefined)delete process.env.ARW_TICKET_MAX_CALLS;else process.env.ARW_TICKET_MAX_CALLS=old;});
  process.env.ARW_TICKET_MAX_CALLS='1';
  let calls=0;
  const workDir=tmpDir('arw-ticket-budget-');
  const job={workDir,buildPrompt:()=>'prompt',validate:()=>[],executor:async()=>{
    calls++;
    return {ok:true,output:'{}',usage:{input_tokens:10}};
  }};
  assert.ok((await runLooseJob({...job,label:'requirements'})).ok);
  const result=await runLooseJob({...job,label:'spec'});
  assert.ok(result.blocked);
  assert.equal(calls,1);
});

test('additional review is limited to unresolved critical checks without an existing vote',()=>{
  const { independentTarget }=require('../src/lib/assurance');
  const units=['B1','B2'].map((id,i)=>({id,risk:i,kind:'business',covers:['file:example'],checks:['CK-SC-1']}));
  const packets=units.map(u=>({unit_id:u.id,packet:{viewpoint_verdicts:[{viewpoint:'CK-SC-1',verdict:'cannot_determine'}]}}));
  assert.equal(independentTarget(units,packets,[]).unit.id,'B2');
  assert.equal(independentTarget(units,packets,[{unit_id:'B2_vote'}]).unit.id,'B1');
  assert.equal(independentTarget(units,packets,[{assurance_reason:'CK-SC-1'}]),null);
  for(const p of packets) p.packet.viewpoint_verdicts[0].verdict='pass';
  assert.equal(independentTarget(units,packets,[]),null);
});
