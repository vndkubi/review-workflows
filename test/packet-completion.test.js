'use strict';
// Incident: BYOK returned coverage "x" repeatedly, and a missing field
// hid independent coverage errors until after a full rewrite.
const test = require('node:test');
const assert = require('node:assert/strict');
const {tmpDir,scriptedExecutor,coverageIdsOf} = require('./helpers');
process.env.ARW_RUNS_DIR = tmpDir('arw-completion-');
process.env.ARW_EXECUTOR = 'codex';
process.env.CODEX_OUTPUT_SCHEMA = '1';
process.env.CODEX_OUTPUT_SCHEMA_OFF_FOR = 'flash';
delete process.env.ARW_PACKET_COMPLETION;
process.env.ARW_REPAIR_ATTEMPTS = '2';
const {runModelJob} = require('../src/lib/driver');
const {validatePacket} = require('../src/lib/validate');
const {outputSchema} = require('../src/lib/schema');
const unit = {id:'V0',hunt:true,kind:'viewpoint',covers:['viewpoint:V0','file:x.js'],roles:['technical'],checks:[],impacts:[],depends_on:[]};
const context = {context_id:'c0ffee',context_digest:'a'.repeat(64),source:{checkout:'.'}};
const sources = {context,code:()=>['return total;'],inputIds:()=>[],policyText:()=>''};
const row = {id:'viewpoint:V0',disposition:'reviewed',note:'read return',evidence:[{kind:'code',path:'x.js',start_line:1,end_line:1,quote:'return total;'}]};
const packet = {schema_version:'1.0',context_digest:context.context_digest,unit_id:'V0',role:'technical',dependency_refs:[],coverage:[row],summary:'checked',item_verdicts:[],viewpoint_verdicts:[],impact_verdicts:[],findings:[],recommendation:'no_findings'};
function job(fn) {
  const executor = scriptedExecutor(fn);
  const env = {runDir:tmpDir('arw-target-'),context,executor,log:()=>{},receipts:{},flushReceipts:()=>{},sources,verify:()=>[]};
  const spec = {unit,packetRole:'technical',model:'flash',label:'V0-technical',outRel:'v.json',outputSchema:outputSchema('review','packet'),
    buildPrompt:(repair,opts)=>JSON.stringify({repair,opts}),validate:p=>validatePacket(p,{sources,unit,role:'technical',items:[],expectedDependencyRefs:[]})};
  return {env,spec,executor,run:()=>runModelJob(env,spec)};
}
test('missing summary is completed with one restricted change, without regenerating coverage', async () => {
  const j = job((prompt,opts,i)=>{
    assert.equal(opts.outputSchema,undefined);
    if (!i) return JSON.stringify({...packet,summary:undefined,item_verdicts:undefined,coverage:[{...row,id:undefined}]});
    assert.match(prompt,/\/summary/);
    return JSON.stringify({changes:[{path:'/summary',value:'checked'}]});
  });
  assert.deepEqual((await j.run()).value,packet);
  assert.equal(j.executor.calls.length,2);
  assert.equal(j.env.receipts['v.json'][1].completion_mode,'targeted');
});
test('two ungrounded placeholder responses end the job as inconclusive', async () => {
  const j = job(()=>JSON.stringify({...packet,summary:undefined,coverage:[{id:'x',disposition:'reviewed',evidence:[]}]}));
  assert.equal((await j.run()).status,'INCONCLUSIVE');
  assert.equal(j.executor.calls.length,2);
  const errors=j.env.receipts['v.json'][0].errors.join('\n');
  for (const part of ['summary','note','not a coverage id','needs evidence','missing a row']) assert.ok(errors.includes(part),errors);
});

const completion = require('../src/lib/packet-completion');
// Offline reproduction at 74eed60: a missing summary widened COVERAGE IDS
// to include an already reviewed file, contradicting the repair template.
test('mixed repairs scope the real packet prompt to missing rows even on retry', async () => {
  const {repairCase} = require('./fixtures/coverage-repair');
  for (const invalid of [null,'existing','outside','quote']) {
    const {result,expected,calls,receipts} = await repairCase(tmpDir(),2,1,true,invalid);
    assert.deepEqual(result.value,expected,result.errors?.join('\n'));
    assert.equal(calls.length,invalid ? 3 : 2);
    assert.deepEqual(coverageIdsOf(calls[0].prompt),['file:f0.js','file:f1.js']);
    for (const {prompt} of calls.slice(1)) {
      assert.deepEqual(coverageIdsOf(prompt),['file:f1.js']);
      const template = JSON.parse(prompt.split('\n').at(-1));
      assert.deepEqual(template.coverage.map(r=>r.id),['file:f1.js']);
      assert.deepEqual(template.changes,[{path:'/summary',value:null}]);
    }
    if (invalid) assert.ok(receipts[1].errors.length);
  }
});
test('runtime fills only unambiguous fields and never manufactures a review', () => {
  for (const id of [undefined,'V0','V','x','viewpoint:V1']) {
    const p = JSON.parse(JSON.stringify({coverage:[{id}]}));
    completion.fillDraft(p,unit,'technical');
    assert.equal(p.coverage[0].id, !id || id==='V0' ? 'viewpoint:V0' : id);
    assert.equal(p.findings,undefined);
    assert.equal(p.recommendation,undefined);
    assert.equal(p.coverage[0].disposition,undefined);
    assert.deepEqual(p.item_verdicts,[]);
  }
  const p = {coverage:[{}]};
  completion.fillDraft(p,{...unit,hunt:false,covers:[...unit.covers,'I1'],checks:['CK-1'],impacts:[{id:'C1'}]},'technical');
  assert.deepEqual(p,{coverage:[{}]});
  assert.ok(completion.template(unit,'technical').$defs.packet.required.includes('findings'));
  assert.ok(require('../src/lib/schema').loadSchema('review').$defs.packet.required.includes('item_verdicts'));
});
test('only missing values can be completed, with no loss or mutation of sibling findings', () => {
  const p = {...packet,findings:[{id:'F1',impact:'preserve'},{id:'F2'}]};
  const spec = job().spec;
  const t = completion.target(p,['$.findings[1]: missing required field "impact"'],context,spec);
  const patch = {changes:[{path:'/findings/1/impact',value:'new'}]};
  const next = completion.merge(t,patch,context,spec);
  assert.equal(next.findings[1].impact,'new');
  assert.deepEqual(next.findings[0],p.findings[0]);
  assert.equal(p.findings[1].impact,undefined);
  assert.throws(()=>completion.merge(t,patch,{...context,context_digest:'other'},spec));
  assert.throws(()=>completion.merge(t,patch,context,{...spec,unit:{id:'V1'}}));
  for (const path of ['/role','/findings','/findings/0','/findings/0/impact','/__proto__/test','/constructor/prototype/x']) {
    assert.throws(()=>completion.merge(t,{changes:[{path,value:'x'}]},context,spec));
  }
  assert.throws(()=>completion.merge(t,{changes:[...patch.changes,...patch.changes]},context,spec));
  assert.throws(()=>completion.merge(t,{changes:[{path:patch.changes[0].path,value:JSON.parse('{"__proto__":{"x":1}}')}]},context,spec));
  assert.throws(()=>completion.merge(t,{changes:[]},context,spec));
});
test('lost evidence and malformed objects stay invalid, a valid packet needs no shell', async () => {
  for (const bad of [{...packet,coverage:'x'},{...packet,coverage:[{...row,evidence:[{}]}]},
    {...packet,findings:undefined},{...packet,coverage:[{...row,evidence:[]}]}]) {
    const j = job(()=>JSON.stringify(bad));
    assert.notEqual((await j.run()).status,'EXECUTED_PASS');
    assert.equal(j.executor.calls.length,4);
  }
  const j = job(()=>JSON.stringify(packet));
  assert.equal((await j.run()).status,'EXECUTED_PASS');
  assert.equal(j.executor.calls.length,1);
});
test('bad JSON and forbidden completion fall back within the existing budget', async () => {
  const j = job((prompt,opts,i)=>i===0?'{"bad"':JSON.stringify(i===1?{...packet,summary:undefined}:i===2?{changes:[{path:'/role',value:'business'}]}:packet));
  assert.equal((await j.run()).status,'EXECUTED_PASS');
  assert.equal(j.env.receipts['v.json'][0].repair_reason,'syntax');
  assert.equal(j.env.receipts['v.json'][2].repair_reason,'invalid_patch');
  assert.equal(j.executor.calls.length,4);
});
test('two distinct placeholder jobs stop dispatch only on the same profile', async () => {
  const j = job(()=>JSON.stringify({...packet,coverage:[{id:'x',evidence:[],disposition:'reviewed',note:'x'}]}));
  for (const id of ['a','b','c']) {
    j.spec.outRel = id+'.json';
    assert.equal((await j.run()).status,'INCONCLUSIVE');
  }
  assert.equal(j.executor.calls.length,4);
  j.spec.effort = 'high';
  await j.run();
  assert.equal(j.executor.calls.length,6);
});
test('inline loose jobs and packet prompts use a local model decision',async()=>{
  const {runLooseJob} = require('../src/lib/loose-job');
  const {promptScope} = require('../src/lib/output-policy');
  const results = await Promise.all(['flash','other'].map(model=>runLooseJob({
    model,label:'probe',workDir:tmpDir('arw-loose-'),cwd:'.',outputSchema:{type:'object'},
    buildPrompt:()=>String(promptScope.getStore().native),
    executor:scriptedExecutor((prompt,opts)=>{
      assert.equal(prompt,String(model==='other'));
      assert.equal(!!opts.outputSchema,model==='other');
      return '{}';
    }),validate:()=>[]
  })));
  assert.ok(results.every(r=>r.ok));
});

test('nested reasoning stays mandatory and a patch cannot remove an accepted sibling',async()=>{
  const evidence = row.evidence;
  function finding(n) {
    return {id:'V0-technical-F'+n,severity:'P2',confidence:'LIKELY',title:'Incorrect amount '+n,
      asis:'Amount returned',tobe:'Discount applied',impact:'Overcharge',
      authority:{kind:'inferred',id:'engineering-judgement',source:evidence[0]},items:[],
      trigger:{given:'member',when:'checkout',then:'full price'},evidence,
      verification:{method:'inspected',detail:'read the calculation',evidence:[]},
      fix:{kind:'not_code',asis:'',tobe:'',reason:'policy decision'}};
  }
  const original = {...packet,findings:[finding(1),finding(2)],recommendation:'findings'};
  const draft = structuredClone(original);
  delete draft.findings[1].trigger.when;
  delete draft.findings[1].impact;
  delete draft.findings[1].verification;
  const changes = [
    {path:'/findings/1/trigger/when',value:'checkout'},
    {path:'/findings/1/impact',value:'Overcharge'},
    {path:'/findings/1/verification',value:original.findings[1].verification},
  ];
  const j = job((prompt,opts,i)=>JSON.stringify(i ? {changes} : draft));
  const result = await j.run();
  assert.deepEqual(result.value,original,result.errors?.join('\n'));
  const [first,second] = j.env.receipts['v.json'];
  assert.equal(first.missing_fields.length,3);
  assert.equal(second.preserved_findings,2);
  assert.ok(second.repair_output_bytes < Buffer.byteLength(JSON.stringify(original))/2);
});
test('a completion with a fabricated source quote fails full validation',async()=>{
  const j = job((prompt,opts,i)=>JSON.stringify(i===0 ?
    {...packet,coverage:[{...row,evidence:undefined}]} :
    {...packet,coverage:[{...row,evidence:[{...row.evidence[0],quote:'not in the file'}]}]}));
  assert.notEqual((await j.run()).status,'EXECUTED_PASS');
  assert.match(j.env.receipts['v.json'][1].errors.join('\n'),/quote/);
});
test('native schema retries keep the full packet contract for mixed omissions', async () => {
  const j = job((prompt,opts,i)=>JSON.stringify(i ? packet : {...packet,summary:undefined,coverage:[]}));
  j.spec.model = 'other';
  assert.deepEqual((await j.run()).value,packet);
  assert.equal(j.executor.calls.length,2);
  assert.ok(j.env.receipts['v.json'].every(r=>r.schema_mode==='native' && r.completion_mode==='legacy'));
  assert.ok(j.executor.calls[1].prompt.includes('previous'));
});

test('retry under the legacy strategy keeps the complete packet contract',async()=>{
  const old=process.env.ARW_PACKET_COMPLETION;
  try {
    process.env.ARW_PACKET_COMPLETION='legacy';
    const j=job((prompt,opts,i)=>JSON.stringify(i?packet:{...packet,summary:undefined}));
    assert.equal((await j.run()).status,'EXECUTED_PASS');
    assert.ok(j.env.receipts['v.json'].every(r=>r.completion_mode==='legacy'));
    assert.ok(j.executor.calls[1].prompt.includes('previous'));
  } finally {
    if (old === undefined) delete process.env.ARW_PACKET_COMPLETION;
    else process.env.ARW_PACKET_COMPLETION=old;
  }
});

// Incident: without native schema, missing coverage rows were the dominant
// rejection and a full rewrite could omit previously supplied evidence.
test('default completion asks for only missing coverage, including an absent or empty array', async () => {
  for (const coverage of [undefined, []]) {
    const j = job((prompt, opts, i) => {
      if (!i) return JSON.stringify({...packet,coverage});
      const template = JSON.parse(prompt.split('\n').at(-1));
      assert.deepEqual(template, {coverage:[{id:row.id,disposition:null,evidence:null,note:null}]});
      return JSON.stringify({coverage:[row]});
    });
    assert.deepEqual((await j.run()).value, packet);
    assert.equal(j.executor.calls.length, 2);
    assert.equal(j.env.receipts['v.json'][1].completion_mode,'targeted');
  }
});

test('coverage verdict is an alias only for an unambiguous disposition', async () => {
  const j = job(()=>JSON.stringify({...packet,coverage:[{...row,disposition:undefined,verdict:'reviewed'}]}));
  assert.deepEqual((await j.run()).value,packet);
  assert.equal(j.executor.calls.length,1);
  for (const extra of [{verdict:'pass'}, {verdict:'reviewed',disposition:'unverified'}]) {
    const p = {coverage:[{id:row.id,...extra}]};
    completion.fillDraft(p,unit,'technical');
    assert.deepEqual(p.coverage[0],{id:row.id,...extra});
  }
});

test('business technical repairs preserve reviewed rows, reject substitution and check new evidence', async () => {
  const business = {...unit,id:'B1',kind:'business',hunt:false,covers:['file:x.js','file:y.js','file:z.js']};
  const rows = business.covers.map(id=>({...row,id,evidence:[{...row.evidence[0],path:id.slice(5)}]}));
  const draft = {...packet,unit_id:'B1',coverage:[rows[0]]};
  const spec = {unit:business,packetRole:'technical'};
  const env = {unit:business,role:'technical',sources};
  const t = completion.target(draft,validatePacket(draft,env),context,spec);
  assert.ok(t);
  const valid = {coverage:[rows[2],rows[1]]};
  const merged = completion.merge(t,valid,context,spec);
  assert.deepEqual(merged.coverage,rows);
  assert.deepEqual(validatePacket(merged,env),[]);
  assert.equal(draft.coverage.length,1);
  for (const invalid of [{coverage:[rows[1]]},{coverage:[rows[1],rows[1]]},
    {coverage:[rows[0],rows[1]]},{...valid,findings:[]},{...valid,changes:[]}]) {
    assert.throws(()=>completion.merge(t,invalid,context,spec));
  }
  const bad = structuredClone(valid);
  bad.coverage[0].evidence[0].quote='fabricated';
  const j = job((prompt,opts,i)=>JSON.stringify(i?bad:draft));
  j.spec.unit = business;
  j.spec.validate = p=>validatePacket(p,env);
  assert.notEqual((await j.run()).status,'EXECUTED_PASS');
  assert.match(j.env.receipts['v.json'][1].errors.join(' '),/quote/);
  assert.equal(j.executor.calls.length,3);
  assert.equal(j.env.receipts['v.json'][2].completion_mode,'targeted');
});

test('a wrong coverage ID retries only missing rows, and missing fields can share the repair', async () => {
  const j = job((prompt, opts, i) => {
    if (!i) return JSON.stringify({...packet,coverage:[],summary:undefined});
    const template = JSON.parse(prompt.split('\n').at(-1));
    assert.deepEqual(template.changes,[{path:'/summary',value:null}]);
    assert.equal(template.coverage[0].id, row.id);
    return JSON.stringify({changes:[{path:'/summary',value:'checked'}],coverage:[i===1?{...row,id:'x'}:row]});
  });
  assert.deepEqual((await j.run()).value,packet);
  assert.equal(j.executor.calls.length,3);
});
