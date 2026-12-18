'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {tmpDir,scriptedExecutor,makeRepo}=require('./helpers');
const fs=require('node:fs'),path=require('node:path');
process.env.ARW_RUNS_DIR=tmpDir('arw-b75-');
process.env.ARW_PACKET_COMPLETION='targeted';
process.env.CODEX_OUTPUT_SCHEMA='0';
process.env.ARW_EXECUTOR='codex';
const {runModelJob}=require('../src/lib/driver');
const context={context_id:'face',context_digest:'a'.repeat(64),inputs:[],source:{checkout:'.'},execution:{json_recovery:'off'}};
function setup(answer,study='B7.5'){
  return {runDir:tmpDir('arw-b75-'),context,reviewer:true,study,
    log:()=>{},verify:()=>[],receipts:{},flushReceipts:()=>{},sources:{context,code:()=>null},
    executor:scriptedExecutor(answer)};
}
const server=manifest=>require('../src/lib/mcp-graph-server').createHandler(manifest);
const call=(h,name,args)=>h({method:'tools/call',id:1,params:{name,arguments:args}}).result;
// Seen on apache/camel#32135. Broad searches filled the reply with unrelated catalog entries.
test('B7.5 gives paths for a scoped first search while retaining broader searches',async()=>{
  for(const profile of ['B7.4','B7.5','B7.5.1']){
    const env=setup(()=> '{}',profile);
    const unit={id:'T1',covers:['file:src/code/F.java'],impacts:[{from:{path:'other/A.java'},to:{path:'lib/B.java'}}]};
    const spec={label:'T1',unit,outRel:'a.json',buildPrompt:()=> 'review',validate:()=>[]};
    const out=await runModelJob({...env,mcpServer:{args:[]}},spec);
    assert.equal(out.status,'EXECUTED_PASS');
    const p=env.executor.calls[0].prompt;
    for(const hint of ['path_prefix','src/code/F.java','other/A.java','lib/B.java','repository-wide'])
      assert.equal(p.includes(hint),profile!=='B7.4',hint);
  }
});

// Seen on apache/camel#32135. Repeated paths before a truncated line went ungrouped.
test('grouped prefixes preserve the partial row and explicit truncation marker',()=>{
  const c=require('../src/lib/mcp-compaction'),tool='arw_scoped_grep';
  const raw='src/long/package/Class.java:14:alpha\n--\nsrc/long/package/Class.java-16- beta\nsrc/long/pa\n... (truncated at 12288 chars)';
  const sent=c.transform(tool,raw,'grep',false,true);
  assert.equal(sent.format,'grouped-prefix');
  assert.equal(c.decode(sent),raw);
  assert.ok(sent.text.endsWith('src/long/pa\n... (truncated at 12288 chars)'));
  assert.equal(c.transform(tool,raw,'grep').reason,'truncated');
  for(const s of [raw.replace('Class.java:14','foo-1-a:14'),raw.replace('14:alpha','14:alpha\r'),raw.replace('14:alpha','14:alpha\0')])
    assert.equal(c.transform(tool,s,'grep',false,true).text,s);
  assert.equal(c.transform(tool,raw,'grep',true,true).text,raw);
});

// Seen on apache/camel#32135. Read history belongs only to one MCP handler.
test('history tracks delivered lines only, supports full rereads and isolates revisions and workers',()=>{
  const {dir,base,head}=makeRepo(),manifest={reviewer_study:'B7.5',checkout:dir,head_sha:head,base_sha:base};
  const h=server(manifest),file='billing/fees.py',args={path:file,start:1,end:5};
  const history=(handler,query=args)=>JSON.parse(call(handler,'arw_read_history',query).content[0].text);
  assert.deepEqual(history(h).missing,[[1,5]]);
  const a=call(h,'arw_read_lines',{...args,end:2});
  call(h,'arw_read_batch',{requests:[{...args,start:4,end:4},{...args,path:'missing'}]});
  assert.deepEqual(history(h).missing,[[3,3],[5,5]]);
  assert.deepEqual(history(h).read,[[1,2],[4,4]]);
  assert.deepEqual(history(h,{...args,revision:'base'}).read,[]);
  assert.deepEqual(history(server(manifest)).read,[]);
  assert.deepEqual(call(h,'arw_read_lines',{...args,end:2}),a);
  assert.ok(call(h,'arw_read_history',{...args,start:0}).isError);
  assert.ok(call(server({...manifest,reviewer_study:'B7.4'}),'arw_read_history',args).isError);
  assert.ok(call(h,'arw_scoped_grep',{pattern:'class'}).content[0].text.includes('OrderService'));
});

// Seen on apache/camel#32135 T3 and T1_vote. Never discard a valid counter to repair a status.
test('B7.5 narrows isolated graph errors, protects source roles, claims and valid counterevidence',()=>{
  const c=require('../src/lib/packet-completion'),graph=require('../src/lib/evidence-graph');
  const unit={id:'T3',covers:[],study:'B7.5',evidence_contract:{mode:'required',repo:'a/b',refs:[
    {id:'EG-1',path:'x.js',line:2},{id:'EG-2',path:'y.js',line:2}]}};
  const ctx={...context,inputs:[{id:'reviewer-snapshot'}]},spec={unit,packetRole:'technical'};
  const links={sources:[{evidence_index:0,role:'counter'}],supports:[],counter_evidence:['EG-1'],graph_status:'UNAVAILABLE',limitations:['No execution']};
  const f={id:'T3-technical-F1',title:'Claim',evidence:[{kind:'code',path:'x.js',start_line:2,end_line:2,quote:'ok'}],evidence_links:links};
  const packet={unit_id:unit.id,role:'technical',context_digest:ctx.context_digest,findings:[f]};
  const errors=()=>graph.validate(f,unit).map(e=>'$.findings[0].evidence_links: '+e);
  const target=()=>c.target(packet,errors(),ctx,spec);
  const t=target();
  assert.deepEqual(t?.paths,['/findings/0/evidence_links']);
  const fix=(value,p=t.paths[0])=>c.merge(t,{changes:[{path:p,value}]},ctx,spec);
  assert.throws(()=>fix({...links,counter_evidence:[]}));
  assert.throws(()=>fix({...links,sources:[]}));
  assert.throws(()=>fix('Rewrite','/findings/0/title'));
  const next=fix({...links,graph_status:'PARTIAL'});
  assert.deepEqual(graph.validate(next.findings[0],unit),[]);
  assert.deepEqual(next.findings[0].evidence,f.evidence);
  assert.equal(c.target(packet,[...errors(),'another issue'],ctx,spec),null);
  unit.study='B7.4';
  assert.equal(target(),null);
  unit.study='B7.5';
  f.evidence_links={...links,graph_status:'PARTIAL',supports:['EG-2']};
  assert.ok(target()?.evidence);
  assert.throws(()=>fix(links),/stale/);
});

// Seen on apache/camel#32135. T2 rewrote every note after a successful check.
test('only a clean same-attempt check can supply an unchanged caller verdict and note',()=>{
  const r=require('../src/lib/reviewer-repair'),s=require('../src/lib/reviewer-semantics');
  const edges=[{id:'C1',from:{},to:{}}],rows=[{caller:'C1',note:'Passes the integer count as decimal text.',verdict:'compatible'}];
  const args={rows},check=JSON.parse(s.checkNotes(edges,args,'here').text);
  assert.match(check.checked_notes,/^[a-f0-9]{64}$/);
  const item={type:'mcp_tool_call',server:'arw_graph',tool:s.tool.name,status:'completed',arguments:args,
    result:{content:[{text:JSON.stringify(check)}]}};
  const events=[{type:'item.completed',item}];
  const make=(patch={})=>({checked_notes:check.checked_notes,impact_verdicts:[{caller:'C1',verdict:'compatible',note:'@checked',evidence:[],...patch}]});
  const packet=make();
  assert.equal(r.resolveNotes(packet,edges,'here',events),1);
  assert.deepEqual(packet.impact_verdicts,[{...rows[0],evidence:[]}]);
  assert.ok(!Object.hasOwn(packet,'checked_notes'));
  for(const p of [make({caller:'C9'}),make({verdict:'broken'}),{...make(),checked_notes:'fake'}])
    assert.throws(()=>r.resolveNotes(p,edges,'here',events));
  assert.throws(()=>r.resolveNotes(make(),edges,'elsewhere',events));
  assert.throws(()=>r.resolveNotes(make(),edges,'here',[]));
  assert.equal(JSON.parse(s.checkNotes(edges,{rows:[{...rows[0],note:'...'}]},'here').text).checked_notes,undefined);
  assert.equal(JSON.parse(s.checkNotes(edges,args).text).checked_notes,undefined);
});
function noteSubmission(){
  const base=path.join(tmpDir('arw-graph-'),'manifest.json');
  fs.writeFileSync(base,JSON.stringify({reviewer_study:'B7.5'}));
  const ctx={...context,inputs:[{id:'reviewer-snapshot'}]};
  const sources={context:ctx,code:()=>['return value();'],inputIds:()=>[],policyText:()=>''};
  const unit={id:'T2',study:'B7.5',kind:'technical',roles:['technical'],checks:[],depends_on:[],covers:['file:F.java'],
    impacts:[{id:'C9',from:{path:'F.java',line:1,symbol:'caller'},to:{path:'Api.java',symbol:'Api.value'},confidence:'typed'}]};
  const evidence=[{kind:'code',path:'F.java',start_line:1,end_line:1,quote:'return value();'}];
  const rows=[{caller:'C9',note:'The caller forwards value() without passing any arguments.',verdict:'compatible'}];
  const packet={schema_version:'1.0',context_digest:ctx.context_digest,unit_id:unit.id,role:'technical',dependency_refs:[],
    summary:'Compatibility',findings:[],recommendation:'no_findings',item_verdicts:[],viewpoint_verdicts:[],lead_verdicts:[],
    coverage:[{id:'file:F.java',disposition:'reviewed',note:'checked',evidence}],impact_verdicts:[{...rows[0],evidence}]};
  const validate=p=>require('../src/lib/validate').validatePacket(p,{sources,unit,role:'technical',items:[],requirements:[],expectedDependencyRefs:[]});
  const spec={unit,packetRole:'technical',model:'flash',outRel:'T2.json',label:'T2-technical',validate,
    buildPrompt:()=>JSON.stringify(require('../src/lib/output-policy').promptScope.getStore().packetSchema)};
  const env=setup((prompt,opts)=>{
    assert.match(prompt,/@checked/);
    assert.match(prompt,/"checked_notes":/);
    const h=server(JSON.parse(fs.readFileSync(opts.mcpServer.args[1],'utf8')));
    const tool='arw_check_caller_notes',result=call(h,tool,{rows});
    const item={type:'mcp_tool_call',server:'arw_graph',status:'completed',tool,result,arguments:{rows}};
    fs.writeFileSync(path.join(opts.attemptDir,'events.jsonl'),JSON.stringify({type:'item.completed',item}));
    return JSON.stringify({...packet,checked_notes:JSON.parse(result.content[0].text).checked_notes,
      impact_verdicts:[{...rows[0],note:'@checked',evidence}]});
  });
  return {env:{...env,context:ctx,sources,mcpServer:{args:['script',base]}},spec,packet,validate};
}
test('a scripted technical submission restores notes before validation and requires exact quotes',async()=>{
  const {env,spec,packet,validate}=noteSubmission();
  const out=await runModelJob(env,spec);
  assert.equal(out.status,'EXECUTED_PASS',JSON.stringify(out.errors));
  assert.equal(env.receipts['T2.json'][0].notes_resolved,1);
  assert.equal(require('../src/lib/reviewer-study').repairMetrics(env.receipts).reusedNotes,1);
  const bad=structuredClone(packet);
  bad.impact_verdicts[0].evidence[0].quote='invented';
  assert.ok(validate(bad).length);
});

// Camel #32135: the check was in the first transcript, the answer in its resume.
test('only a continuous resume of the same attempt can reuse the last caller check',async()=>{
  for(const scenario of ['same','changed','missing','newer']) {
    const {env,spec}=noteSubmission(),initial=env.executor;
    let first,calls=0;
    env.executor=async opts=>{
      calls++;
      const file=path.join(opts.attemptDir,'events.jsonl');
      if(!first) {
        first=await initial(opts);
        return {...first,ok:false,output:null,thread_id:'thread1',error_class:'timeout'};
      }
      assert.equal(opts.resumeThreadId,'thread1');
      if(scenario!=='missing') fs.writeFileSync(file,JSON.stringify(scenario==='newer'?
        {type:'item.completed',item:{tool:'arw_check_caller_notes',server:'arw_graph',status:'failed'}}:
        {type:'turn.completed'}));
      return {...first,thread_id:scenario==='changed'?'thread2':'thread1'};
    };
    env.executor.reviewAdmission=()=>calls>=2?'NO_PROGRESS':null;
    const out=await runModelJob(env,spec);
    const last=env.receipts['T2.json'].at(-1);
    if(scenario==='same') {
      assert.equal(out.status,'EXECUTED_PASS',JSON.stringify(out.errors));
      assert.equal(last.notes_resolved,1);
    } else {
      assert.equal(out.status,'INCONCLUSIVE');
      assert.equal(last.repair_reason,'caller_notes');
      assert.doesNotMatch(last.errors[0],/not one JSON/);
    }
  }
});

// Seen on apache/camel#32135. An empty digest in a blind rebuttal conflicted with the trusted identity.
test('the short rebuttal schema asks only for judgement and evidence, leaving stored schema intact',()=>{
  const schema=require('../src/lib/schema'),fields=['verdict','defense_attempted','reason','evidence'];
  for(const native of [false,true]){
    const s=schema.rebuttalDraft(native);
    const root=native?s:s.$defs.rebuttal;
    assert.deepEqual(Object.keys(root.properties).sort(),fields.slice().sort());
    assert.deepEqual(root.required.slice().sort(),fields.slice().sort());
    assert.ok(!JSON.stringify(s).includes('finding_sha256'));
    assert.equal(root.additionalProperties,false);
    assert.ok(schema.loadSchema('review').$defs.rebuttal.required.includes('finding_sha256'));
  }
});
test('well-formed contradictory identity cannot be filled over in B7.5',async()=>{
  const identity={schema_version:'1.0',context_digest:context.context_digest,finding_id:'F1',role:'red-team'};
  const answer={verdict:'UNRESOLVED',reason:'No relevant source',defense_attempted:'Unknown',evidence:[]};
  const env=setup((p,o,i)=>JSON.stringify(i?answer:{...answer,finding_sha256:''}));
  const spec={label:'rebuttal-F1',outRel:'r.json',rebuttalIdentity:identity,rebuttalHash:'b'.repeat(64),
    buildPrompt:()=> 'review',fill:p=>{Object.assign(p,identity,{finding_sha256:'b'.repeat(64)});return [];},
    validate:p=>p.finding_id==='F1'&&p.verdict==='UNRESOLVED'?[]:['invalid']};
  assert.equal((await runModelJob(env,spec)).status,'EXECUTED_PASS');
  assert.equal(env.executor.calls.length,2);
});
