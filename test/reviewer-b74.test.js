'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {tmpDir,scriptedExecutor}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('arw-b74-');
process.env.ARW_EXECUTOR='codex';
process.env.CODEX_OUTPUT_SCHEMA='0';
process.env.ARW_PACKET_COMPLETION='targeted';
const {runModelJob}=require('../src/lib/driver');
const study=require('../src/lib/reviewer-study');
const context={context_id:'cafe',context_digest:'a'.repeat(64),inputs:[],source:{checkout:'.'},execution:{json_recovery:'off'}};
function setup(answer,profile='B7.4') {
  return {runDir:tmpDir('arw-b74-'),context,reviewer:true,study:profile,
    log:()=>{},verify:()=>[],receipts:{},flushReceipts:()=>{},sources:{context,code:()=>null},
    executor:scriptedExecutor(answer)};
}
// Seen on apache/camel#32135. A duplicate closing pair wasted the blind rebuttal.
test('B7.4 recovers a trailing pair in the driver without weakening validation or changing B7.3',async()=>{
  const spec={label:'rebuttal-F1',outRel:'r.json',buildPrompt:()=> 'review',
    validate:v=>v.answer==='supported'?[]:['invalid evidence']};
  for(const [profile,raw,n] of [['B7.4','{"answer":"supported"}]}',1],
    ['B7.3','{"answer":"supported"}]}',2],['B7.4','{"answer":"bad"}]}',2],
    ['B7.4','{"answer":"bad","answer":"supported"}}',2],['B7.4','{"answer":"supported"}{}',2]]){
    const env=setup((p,o,i)=>i?'{"answer":"supported"}':raw,profile);
    const out=await runModelJob(env,spec);
    assert.equal(out.status,'EXECUTED_PASS');
    assert.equal(env.executor.calls.length,n);
    if(n===1)assert.equal(env.receipts['r.json'][0].json_recovery.validation_passed,true);
  }
  assert.ok(study.compact('B7.4'));
});
test('a premature close before trusted rebuttal metadata may only join an exact identity',()=>{
  const {rebuttal}=require('../src/lib/json-recovery');
  const known={schema_version:'1.0',context_digest:'abc',finding_id:'F1',role:'red-team'};
  const raw='{"evidence":[{"kind":"code","quote":"}"}]},"schema_version":"1.0","context_digest":"abc","finding_id":"F1","role":"red-team"}';
  assert.equal(rebuttal(raw,known).value.evidence[0].quote,'}');
  for(const s of [raw.replace('F1','F9'),raw.replace(',"role"',',"new":1,"role"'),
    raw.replace('{"evidence"','{"role":"red-team","evidence"'),raw+'}',raw+'{}'])
    assert.equal(rebuttal(s,known),null);
});

// Seen on apache/camel#32135. The judge copied an extra directory before the test path.
test('only a unique, successfully read, exact local head range can repair a rebuttal path',()=>{
  const {restorePath}=require('../src/lib/reviewer-repair');
  const bad='a/core/main/core/test/T.java',good='a/core/test/T.java';
  const sources={code:p=>p===bad?null:['x','return 1;']};
  const ev={kind:'code',path:bad,start_line:2,end_line:2,quote:'return 1;'};
  const item={type:'mcp_tool_call',tool:'arw_read_lines',server:'arw_graph',status:'completed',
    arguments:{path:good},result:{content:[{type:'text',text:good+' (head) lines 2-2 of 2:\n2| return 1;'}]}};
  const error=['$.evidence[0].path: "'+bad+'" does not exist at head'];
  const check=(edits={},items=[item])=>restorePath({evidence:[{...ev,...edits}]},error,sources,
    items.map(item=>({type:'item.completed',item})));
  assert.equal(check().evidence[0].path,good);
  for(const p of [{quote:'return 2;'},{end_line:3},{revision:'base'},{repo:'other'},{source_ref_id:'x'}])
    assert.equal(check(p),null);
  for(const i of [[],[{...item,error:true}],[{...item,status:'failed'}],[{...item,server:'other'}],
    [{...item,result:{content:[{text:good+' (base) lines 2-2 of 2:\n2| return 1;'}]}}],
    [item,JSON.parse(JSON.stringify(item).replaceAll(good,'a/core/main/core/T.java'))]])
    assert.equal(check({},i),null);
});

test('B7.4 reads the successful batch in the same attempt and revalidates before accepting',async()=>{
  const good='a/core/test/T.java',bad='a/core/main/core/test/T.java';
  const env=setup((p,o)=>{
    const result={content:[{text:JSON.stringify({results:[{index:0,status:'OK',text:good+' (head) lines 1-1 of 1:\n1| return 1;'}]})}]};
    const item={type:'mcp_tool_call',server:'arw_graph',tool:'arw_read_batch',status:'completed',arguments:{requests:[{path:good}]},result};
    require('node:fs').writeFileSync(require('node:path').join(o.attemptDir,'events.jsonl'),JSON.stringify({type:'item.completed',item}));
    return JSON.stringify({evidence:[{kind:'code',path:bad,start_line:1,end_line:1,quote:'return 1;'}]});
  });
  env.sources.code=p=>p===good?['return 1;']:null;
  let n=0;
  const out=await runModelJob(env,{label:'r',outRel:'r.json',rebuttalIdentity:{},buildPrompt:()=> 'review',
    validate(c){n++;return c.evidence[0].path===good?[]:['$.evidence[0].path: "'+bad+'" does not exist at head'];}});
  assert.equal(out.status,'EXECUTED_PASS');
  assert.equal(env.executor.calls.length,1);
  assert.ok(n>=2);
  assert.equal(env.receipts['r.json'][0].reviewer_path_recovered,true);
});

const completion=require('../src/lib/packet-completion');
function sample() {
  const impacts=['C9','C10','C11'].map((id,i)=>({id,from:{path:'F'+i+'.java',line:1,symbol:'call'+i},
    to:{path:'Api.java',symbol:'Api.value'},confidence:'typed'}));
  const unit={id:'T2',study:'B7.4',kind:'technical',roles:['technical'],checks:[],impacts,depends_on:[],covers:['file:F0.java']};
  const evidence=i=>[{kind:'code',path:impacts[i].from.path,start_line:1,end_line:1,quote:'return value();'}];
  const packet={schema_version:'1.0',context_digest:context.context_digest,unit_id:unit.id,role:'technical',dependency_refs:[],
    summary:'Compatibility',findings:[],recommendation:'no_findings',item_verdicts:[],viewpoint_verdicts:[],lead_verdicts:[],
    coverage:[{id:'file:F0.java',disposition:'reviewed',note:'checked',evidence:evidence(0)}],
    impact_verdicts:impacts.map((c,i)=>({caller:c.id,verdict:'compatible',note:i===2?'Original valid caller text':'Repeated generic explanation',evidence:evidence(i)}))};
  const ctx={...context,inputs:[{id:'reviewer-snapshot'}]},sources={context:ctx,code:()=>['return value();'],inputIds:()=>[],policyText:()=>''};
  const spec={unit,packetRole:'technical',model:'flash',outRel:'T2.json',label:'T2-technical',
    validate:p=>require('../src/lib/validate').validatePacket(p,{sources,unit,role:'technical',items:[],requirements:[],expectedDependencyRefs:[]}),
    buildPrompt:()=> 'review '.repeat(2200)};
  return {ctx,unit,packet,sources,spec};
}
const notes=[{caller:'C9',note:'call0 passes zero arguments, as required by value.'},
  {caller:'C10',note:'call1 returns the unchanged result of value directly.'}];
// Seen on apache/camel#32135. Two generic explanations caused a 25-caller rewrite.
test('B7.4 repairs only invalid caller notes, bound to the packet and context',()=>{
  const {ctx,packet,sources,spec}=sample(),errors=spec.validate(packet);
  assert.equal(errors.length,2,JSON.stringify(errors));
  const t=completion.target(packet,errors,ctx,spec,sources);
  assert.equal(t?.scoped.kind,'caller_notes');
  const patch={base_hash:t.hash,changes:notes};
  const fixed=completion.merge(t,patch,ctx,spec);
  assert.deepEqual(spec.validate(fixed),[]);
  assert.deepEqual(fixed.impact_verdicts[2],packet.impact_verdicts[2]);
  for(const bad of [{base_hash:'bad'},{changes:notes.slice(1)},{changes:[notes[0],notes[0]]},
    {changes:[notes[0],{...notes[1],caller:'C11'}]},{changes:[notes[0],{...notes[1],verdict:'broken'}]},
    {findings:[]},{changes:[notes[0],{...notes[1],note:7}]}])
    assert.throws(()=>completion.merge(t,{...patch,...bad},ctx,spec));
  assert.throws(()=>completion.merge(t,patch,{...ctx,context_digest:'stale'},spec));
  assert.ok(!completion.target(packet,[...errors,'unrelated failure'],ctx,spec,sources)?.scoped?.notes);
  spec.unit.study='B7.3';
  assert.ok(!completion.target(packet,errors,ctx,spec,sources)?.scoped?.notes);
});
test('B7.4 sends only affected callers to Luna and validates the merged draft',async()=>{
  const {ctx,packet,sources,spec}=sample();
  const env=setup((prompt,opts,i)=>{
    if(!i) return JSON.stringify(packet);
    assert.ok(prompt.includes('caller_notes')&&!prompt.includes('Original valid caller text'));
    const base_hash=prompt.match(/"base_hash":"([0-9a-f]{64})"/)[1];
    return JSON.stringify({base_hash,changes:notes});
  });
  const result=await runModelJob({...env,context:ctx,sources},spec);
  assert.equal(result.status,'EXECUTED_PASS');
  assert.equal(env.executor.calls.length,2);
  assert.equal(env.receipts['T2.json'][1].scoped_repair.kind,'caller_notes');
});

test('B7.4 checks assigned caller notes within the same tool session without accepting a packet',async()=>{
  const {createHandler}=require('../src/lib/mcp-graph-server');
  const {ctx,packet,sources,spec,unit}=sample();
  const fs=require('node:fs'),path=require('node:path');
  const server=manifest=>createHandler(manifest);
  const tools=h=>h({method:'tools/list',id:1}).result.tools.map(t=>t.name);
  const name='arw_check_caller_notes';
  assert.ok(!tools(server({})).includes(name));
  const env=setup((prompt,opts)=>{
    assert.ok(prompt.includes(name));
    const handler=server(JSON.parse(fs.readFileSync(opts.mcpServer.args[1],'utf8')));
    assert.ok(tools(handler).includes(name));
    const call=rows=>handler({id:2,method:'tools/call',params:{name,arguments:{rows}}}).result;
    const rows=packet.impact_verdicts.map(({caller,note,verdict})=>({caller,note,verdict}));
    assert.equal(call([{...rows[0],caller:'C999'}]).isError,true);
    assert.equal(call([rows[0],rows[0]]).isError,true);
    assert.equal(call([{...rows[0],note:null}]).isError,true);
    assert.deepEqual(JSON.parse(call(rows).content[0].text).issues.map(r=>r.caller),['C9','C10']);
    const item={type:'mcp_tool_call',server:'arw_graph',tool:name,status:'completed',result:call(rows)};
    fs.writeFileSync(path.join(opts.attemptDir,'events.jsonl'),JSON.stringify({type:'item.completed',item}));
    assert.equal(spec.validate(packet).length,2);
    for(const [i,n] of notes.entries())packet.impact_verdicts[i].note=n.note;
    return JSON.stringify(packet);
  });
  const base=path.join(env.runDir,'manifest.json');
  fs.writeFileSync(base,'{}');
  const out=await runModelJob({...env,context:ctx,sources,mcpServer:{args:['script',base]}},spec);
  assert.equal(out.status,'EXECUTED_PASS');
  assert.equal(env.executor.calls.length,1);
  assert.equal(fs.readFileSync(base,'utf8'),'{}');
  assert.deepEqual(env.receipts['T2.json'][0].caller_precheck,{calls:1,issues:2,errors:0});
});

test('the frozen B7.4 study selects only grep grouping and leaves older profiles untouched',()=>{
  const {options}=study;
  const before={json_recovery:'off',mcp_compaction:'off'};
  assert.deepEqual(options('B7.4',before),{json_recovery:'on',mcp_compaction:'grep'});
  assert.deepEqual(options('B7.3',before),before);
  assert.deepEqual(options(null,{json_recovery:'shadow',mcp_compaction:'both'}),{json_recovery:'shadow',mcp_compaction:'both'});
  const api=require('../src/lib/mcp-compaction');
  const raw='java/very/long/Example.java:100:  x  \njava/very/long/Example.java-101-\t y';
  const compact=api.transform('arw_scoped_grep',raw,options('B7.4',before).mcp_compaction);
  assert.equal(compact.format,'grouped');
  assert.equal(api.decode(compact),raw);
  assert.equal(api.transform('arw_read_lines',raw,'grep').text,raw);
});

test('repair cost follows the prior rejection, excludes transport and never credits a rejected recovery',()=>{
  const rows={job:[{label:'T2',logical_mode:'full',repair_reason:'semantic',validation_errors:2,caller_precheck:{calls:1,issues:2}},
    {label:'T2',logical_mode:'repair',elapsed_ms:11,usage:{input_tokens:10,cached_input_tokens:4,output_tokens:3},
      output_sha256:'ok',validation_errors:0,scoped_repair:{kind:'caller_notes'}}],
    r:[{label:'R',logical_mode:'full',json_recovery:{mode:'on',validation_passed:true},output_sha256:'ok'}],
    failed:[{label:'S',logical_mode:'full',json_recovery:{mode:'on',validation_passed:false},validation_errors:1}],
    x:[{label:'X',logical_mode:'full',transport_retry:true}]};
  const m=study.repairMetrics(rows);
  assert.deepEqual([m.calls,m.fresh_input,m.tokens,m.accepted,m.recovered,m.notes,m.checks,m.issues,m.failures],[1,6,13,1,1,1,1,2,2]);
  assert.equal(m.reasons[0].reason,'semantic');
  assert.equal(study.repairMetrics(rows,'R').calls,0);
  assert.equal(study.repairMetrics(null),null);
  rows.job[1].missing_usage=['input_tokens'];
  assert.equal(study.repairMetrics(rows).tokens,null);
  assert.equal(study.repairMetrics(rows).fresh_input,null);
});
test('web client offers B7.4 in both review and task views and shows repair stats',()=>{
  const s=require('node:fs').readFileSync(require.resolve('../src/web/public/app.js'),'utf8');
  assert.equal(s.match(/value:'B7\.4'/g)?.length,2);
  assert.match(s,/repairSummary\(u\.repairs\)/);
  assert.match(s,/repairSummary\(p\.repairs\)/);
});

test('B7.4 never recovers contradictory rebuttal identity even if normal fill would overwrite it',async()=>{
  const env=setup((p,o,i)=>i?'{"finding_id":"F1"}':'{"finding_id":"other"}}');
  const result=await runModelJob(env,{label:'rebuttal-F1',outRel:'r.json',rebuttalIdentity:{finding_id:'F1'},
    buildPrompt:()=> 'review',fill:c=>{c.finding_id='F1';return [];},validate:()=>[]});
  assert.equal(result.status,'EXECUTED_PASS');
  assert.equal(env.executor.calls.length,2);
});
