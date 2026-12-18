'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'b71-'));
Object.assign(process.env,{ARW_RUNS_DIR:root,ARW_EXECUTOR:'codex',CODEX_OUTPUT_SCHEMA:'0',ARW_GRAPH_MCP:'on'});
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
const lib=n=>require('../src/lib/'+n);
const work=lib('reviewer-work');
function fixture() {
  const paths=['a.ts','b.ts'];
  const unit={id:'T1',study:'B7.1',kind:'technical',roles:['technical'],covers:paths.map(k=>'file:'+k),
    chunks:[{id:'T1.1',paths,lines:2}],impacts:[],checks:[],leads:[],depends_on:[]};
  const context={context_id:'abc',context_digest:'a'.repeat(64),source:{base_sha:'abc',head_sha:'def'},inputs:[]};
  const sources={context,code:()=>['export const price = 2;'],anchors:()=>[],policyText:()=>'',checkpoints:()=>[]};
  const env={context,runDir:root,sources,mcpServer:true};
  const dir=fs.mkdtempSync(path.join(root,'task-'));
  const open=(owner=work.plan(unit)[0])=>lib('reviewer-records').open(dir,owner,unit,sources);
  return {unit,env,open,dir};
}
test('P0 profile must never change the scheduler partition or its owners',()=>{
  const {unit}=fixture();
  const old=work.plan({...unit,study:'B7'});
  assert.deepEqual(work.plan(unit),old);
  assert.deepEqual(old.flatMap(o=>o.keys),['file:a.ts','file:b.ts','flow']);
});
// Seen on the Appsmith #21720 B7 prompt. H3 and packet IDs are rejected by record ingestion.
test('P1 B7.1 grants no packet-only evidence or ID shortcuts',()=>{
  const {unit,env,open}=fixture();
  const db=open(),p=work.prompt(env,unit,db,[],null);
  assert.doesNotMatch(p,/DIFF ANCHORS|COVERAGE IDS|numbered from 1/);
  assert.match(p,/No anchors/);
  assert.match(p,/T1-technical-F1001/);
  assert.match(p,/HYPOTHESIS cannot be P1/);
  const old=work.prompt(env,{...unit,study:'B7'},db,[],null);
  assert.match(old,/DIFF ANCHORS/);
  assert.equal(work.expand([{kind:'w1',role:'technical',unit}])[0].part.type,'file');
  assert.ok(db.submit([{kind:'file',value:{id:'file:a.ts',disposition:'reviewed',note:'Reviewed the price change.',
    evidence:[{kind:'code',anchor:'H3',path:'-',start_line:0,end_line:0,quote:'-'}]}}]).errors.length);
});
test('P1 B7.1 is an explicit diff-only study, preserving B7 and earlier profiles',()=>{
  const session=lib('reviewer-session');
  const opts={study:'B7.1',repo:'org/shop',pr:1,requestId:session.newId()};
  assert.equal(session.request(opts).study,'B7.1');
  assert.throws(()=>session.request({...opts,ticket:'AC-23'}),/diff-only/);
  assert.equal(session.request({...opts,study:'B7.2'}).study,'B7.2');
  assert.equal(session.request({...opts,study:'B7.4'}).study,'B7.4');
  assert.equal(session.request({...opts,study:'B7.5'}).study,'B7.5');
  assert.throws(()=>session.request({...opts,study:'B7.6'}));
});
function definitions(kinds=Object.keys(lib('reviewer-records').defs)) {
  const defs={};
  for(const kind of kinds) Object.assign(defs,lib('schema').prunedSchema('review',lib('reviewer-records').defs[kind][0]).$defs);
  return defs;
}
test('P2 round-trip through the actual wire text preserves constraints including minimum',()=>{
  const codec=lib('reviewer-schema');
  for(const kinds of [['finding','caller'],['file','finding'],['check','lead','hypothesis','finding'],undefined]) {
    const defs=definitions(kinds),text=codec.render(defs);
    assert.ok(text.startsWith('Shapes '));
    assert.deepEqual(codec.decode(text),defs);
    assert.ok(Buffer.byteLength(text)<=0.65*Buffer.byteLength(JSON.stringify({$defs:defs})));
  }
  const d=codec.decode(codec.render(definitions()));
  assert.equal(d.hypothesisVerdict.properties.checks.items.properties.evidence_indices.items.minimum,0);
});
test('P2 unsupported schema constructs return the entire original schema',()=>{
  const codec=lib('reviewer-schema');
  for(const extra of [{type:'object',additionalProperties:true},{anyOf:[{type:'string'}]},
    {type:'array',items:{type:'string'},uniqueItems:true},{type:'string',format:'date'}]) {
    const defs={...definitions(),extra};
    assert.deepEqual(JSON.parse(codec.render(defs)),{$defs:defs});
  }
});
test('P3 only active record kinds plus findings, full policy on uncertain language or charter drift',()=>{
  const {unit,env,open}=fixture();
  const render=()=>work.prompt(env,unit,lib('reviewer-records').open(
    fs.mkdtempSync(path.join(root,'scope-')),work.plan(unit).at(-1),unit,env.sources),[],null);
  const text=render();
  assert.match(text,/"finding":"finding"/);
  assert.doesNotMatch(text,/hypothesisVerdict|leadVerdict|viewpointVerdict/);
  unit.leads=[{id:'L1'}];unit.obligations=[{id:'O1'}];unit.checks=['CK-BZ-1'];
  assert.match(render(),/hypothesisVerdict.*leadVerdict|leadVerdict.*hypothesisVerdict/s);
  assert.match(render(),/viewpointVerdict/);
  const charter=fs.readFileSync(path.resolve('agents/technical-reviewer.md'),'utf8');
  const changed_files=[{path:'a.ts'},{path:'b.ts'}];
  const src={changed_files,reviewable:['a.ts','b.ts']};
  const policy=(patch={},body=charter,u=unit)=>work.charter(body,{source:{...src,...patch}},u);
  const edited=policy();
  assert.doesNotMatch(edited,/Python notes|Java\/Maven/);
  assert.match(edited,/40\| ## Severity/);
  for(const patch of [{related:[{}]},{reviewable:[]},{changed_files:null},{changed_files:[...changed_files,{path:'old.java'}]},
    {changed_files:[{path:'a.ts',old_path:'a.py'}]}, {reviewable:['a.ts','x.xyz']}]) assert.match(policy(patch),/Java\/Maven/);
  assert.match(policy({},charter.replace('Python notes','Other notes')),/Java\/Maven/);
  assert.match(policy({},charter,{...unit,impacts:[{from:{path:'a.py'},to:{path:'a.ts'}}]}),/Python notes/);
});
test('P4 static prefix includes common finding shape and task schema before assignment data',()=>{
  const {unit,env,open}=fixture();
  const file=work.prompt(env,unit,open(),[],null);
  const another=work.prompt(env,{...unit,id:'T2'},open(),[],null);
  const prefix=text=>text.split('B7 ASSIGNMENT: ')[0];
  assert.equal(prefix(file),prefix(another));
  assert.match(prefix(file),/Shapes \(values only\)/);
  assert.ok(prefix(file).indexOf('"finding"')<prefix(file).indexOf('"coverage"'));
  assert.doesNotMatch(prefix(file),/file:a.ts|T1-technical-F/);
  assert.notEqual(file,another);
});
const fileRecord=(id,quote='export const price = 2;')=>({kind:'file',value:{
  id,disposition:'reviewed',note:'Checked the price export and its consumers.',
  evidence:[{kind:'code',path:id.slice(5),revision:'reviewed',start_line:1,end_line:1,quote}]}});
function relay(db) {
  const handler=lib('mcp-graph-server').createHandler({reviewer_records:db.manifest()});
  const invoke=(method,params={})=>handler({id:1,method,params}).result;
  const call=(name,args={})=>invoke('tools/call',{name,arguments:args});
  return {call,list:()=>invoke('tools/list').tools.map(t=>t.name)};
}
test('P5 mixed validity batch is read only until host completion and survives restart',()=>{
  const {open,unit}=fixture(),db=open(),api=lib('reviewer-records');
  const {call,list}=relay(db);
  const tool='arw_submit_records';
  assert.ok(list().includes(tool));
  const a=fileRecord('file:a.ts'),b=fileRecord('file:b.ts','wrong');
  const args={records:[a,b]};
  assert.ok(call(tool,{records:Array(5).fill(a)}).isError);
  assert.ok(call(tool,{records:[{kind:'finding',value:{}}]}).isError);
  const result=call(tool,args);
  assert.match(result.content[0].text,/relay/i);
  assert.equal(db.records().length,0);
  const ev={type:'item.completed',item:{server:'arw_graph',tool,type:'mcp_tool_call',status:'completed',arguments:args,result}};
  assert.equal(api.event({...ev,item:{...ev.item,result:{isError:true}}}),undefined);
  assert.equal(api.event({...ev,type:'item.started'}),undefined);
  const status=db.submit(api.event(ev));
  assert.equal(status.accepted,1);
  assert.equal(status.errors.length,1);
  assert.deepEqual(open().records(),[a]);
  assert.deepEqual(JSON.parse(call('arw_get_pending').content[0].text).pending,['file:b.ts']);
  assert.equal(db.submit([a]).accepted,0);
  const other=fixture();other.unit.study='B7';
  const old=relay(other.open());
  assert.ok(!old.list().includes(tool));
  assert.ok(old.call(tool,args).isError);
});
test('P6 R0 accepts exact fences or a sole record only after validating every line',()=>{
  const {open}=fixture(),db=open();
  const [a,b]=db.pending().map(k=>fileRecord(k));
  const fence=value=>'\x60\x60\x60json\n'+JSON.stringify(value,null,2)+'\n\x60\x60\x60';
  assert.ok(db.finish(fence({records:[fileRecord('file:a.ts','wrong')]})).length);
  assert.equal(db.progress(),0);
  assert.ok(db.finish(fence({records:[a]})).length);
  assert.deepEqual(db.pending(),['file:b.ts']);
  assert.deepEqual(db.finish(JSON.stringify(b)),[]);
  assert.deepEqual(open().records(),[a,b]);
  const other=fixture();
  other.unit.study='B7';
  const legacy=other.open();
  assert.ok(legacy.finish(fence({records:[a,b]})).length);
  assert.equal(legacy.progress(),0);
});
test('P6 R1 pending-only file data, R2 rechecks disputed evidence, unknown input keeps all context',()=>{
  const {unit,open,env}=fixture(),db=open();
  unit.hotspots=[{path:'a.ts',fixes:7},{path:'b.ts',fixes:4}];
  const a=fileRecord('file:a.ts');
  const errors=db.finish(JSON.stringify({records:[a]}));
  const render=errors=>work.prompt(env,unit,db,[],{errors,previous:'UNTRUSTED_RAW_CANDIDATE'});
  const delta=render(errors);
  assert.match(delta,/R1/);
  assert.doesNotMatch(delta,/a\.ts|UNTRUSTED_RAW_CANDIDATE/);
  assert.match(delta,/b\.ts/);
  assert.match(delta,/No anchors/);
  const evidence=render(['Caller and declaration evidence required']);
  assert.match(evidence,/R2/);
  assert.match(evidence,/a\.ts/);
  assert.match(render(['unclassified']),/Full context/);
  assert.equal(db.submit([fileRecord('file:a.ts','wrong')]).accepted,0);
  assert.deepEqual(db.records(),[a]);
});
test('P6 integration repair keeps flow context and drops completed check data on R1',()=>{
  const {unit,env,open}=fixture();
  unit.checks=['CK-TS-1','CK-ER-1'];
  unit.check_sites={'CK-TS-1':[{path:'a.ts',line:1}],'CK-ER-1':[{path:'b.ts',line:1}]};
  const db=open(work.plan(unit).at(-1));
  const row={kind:'check',value:{viewpoint:'CK-TS-1',verdict:'cannot_determine',note:'Missing evidence.',evidence:[]}};
  const errors=db.finish(JSON.stringify({records:[row]}));
  const text=work.prompt(env,unit,db,[],{errors});
  const data=JSON.parse(text.match(/^<<<UNTRUSTED review data .*\n(.+)$/m)[1]);
  assert.deepEqual(data.checks,['CK-ER-1']);
  assert.deepEqual(Object.keys(data.sites),['CK-ER-1']);
  assert.deepEqual(data.files,unit.covers);
});
test('P7 CLI B7.1 uses the batch relay and repairs an invalid quote before sealing',()=>{
  const f=require('./fixtures/reviewer-repo').fixture();
  Object.assign(f.env,{ARW_LARGE_PR_LINES:'1',ARW_GRAPH_MCP:'on',ARW_TEST_REPLY:'b71-repair'});
  const run=f.start('--study','B7.1','--unbounded','--workers','4');
  assert.equal(run.status,0,(run.stdout+run.stderr).slice(-850));
  const json=name=>lib('util').readJson(path.join(f.attempt,name+'.json'));
  // Inspect under the same isolated executor manifest used by the child.
  const verified=require('node:child_process').execFileSync(process.execPath,['-e',
    "console.log(JSON.stringify(require('./src/lib/reviewer-proof').inspect(process.argv[1],true).result))",
    f.attempt],{encoding:'utf8',env:f.env,windowsHide:true});
  const result=JSON.parse(verified);
  assert.equal(result.status,'completed');
  assert.equal(result.measurements.study,'B7.1');
  assert.equal(result.progress.verified,1);
  assert.equal(json('session').workers,4);
  const rev='review/revisions/'+json('review/context').context_id;
  const v=json(rev+'/validation');
  assert.deepEqual(v.reviewer_coverage.gaps,[]);
  const calls=json('ledger').calls.filter(c=>c.label==='T1-b7-1');
  assert.deepEqual(calls.map(c=>c.recordProgress),[0,0]);
  const record=json(rev+'/b7/T1.1');
  assert.deepEqual(record.pending,[]);
  assert.equal(record.records.length,1);
  assert.equal(record.records[0].value.evidence[0].quote,'export const price = 2;');
});
test('P7 a broken use keeps its blocking finding, authority, evidence and trace in both profiles',()=>{
  const packets=[];
  for(const study of ['B7','B7.1']) {
    const {unit,env,open}=fixture();
    unit.study=study;
    const source={'a.ts':'export const price = 2;','b.ts':'export const bill = price();'};
    env.sources.code=(p,rev)=>[rev==='base'&&p==='a.ts'?'export const price = () => 2;':source[p]];
    unit.impacts=[{id:'C1',confidence:'resolved',from:{path:'b.ts',line:1,symbol:'bill'},
      to:{path:'a.ts',symbol:'price'},boundary:{from:'T1.1',to:'T1.1',strict:true,ranges:[[1,1]]}}];
    const [files,calls,flow]=work.plan(unit);
    const fileRows=files.keys.map(id=>fileRecord(id,source[id.slice(5)]));
    const [decl,site]=fileRows.map(r=>r.value.evidence[0]);
    const finding={kind:'finding',value:{id:'T1-technical-F2001',title:'The bill initializer calls a number',
      severity:'P2',confidence:'LIKELY',category:'defect',items:[],evidence:[site,decl],
      asis:'price is numeric.',tobe:'Keep the callable price export.',
      authority:{kind:'inferred',id:'engineering-judgement',source:site},
      trigger:{given:'Price module exports the number 2.',when:'Import the bill module.',then:'price() throws.'},
      impact:'Bill cannot initialize.',verification:{method:'inspected',detail:'Compared declaration and use.',evidence:[site]},
      fix:{kind:'code_change',asis:source['a.ts'],tobe:'export const price = () => 2;',reason:'Restore the callable API.'}}};
    const caller={kind:'caller',trace:['price','inspect_diff','no arguments','numeric result','throws','bill fails'],
      value:{caller:'C1',verdict:'broken',note:'bill calls the numeric price binding.',evidence:['@call','@target']}};
    const filesDb=open(files),db=open(calls);
    assert.deepEqual(filesDb.submit(fileRows).errors,[]);
    assert.deepEqual(db.submit([finding]).errors,[]);
    const bad=structuredClone(caller);
    bad.trace[1]='identical_file';
    assert.ok(db.submit([bad]).errors.length);
    assert.deepEqual(open(calls).records(),[finding]);
    const item={server:'arw_graph',type:'mcp_tool_call',status:'completed',
      tool:study==='B7'?'arw_submit_callers':'arw_submit_records',arguments:study==='B7'?
        {rows:[{...caller.value,trace:caller.trace}]}:{records:[caller]}};
    assert.deepEqual(db.submit(lib('reviewer-records').event({type:'item.completed',item})).errors,[]);
    assert.deepEqual(db.finish('{"done":true}'),[]);
    const integration=open(flow);
    assert.deepEqual(integration.submit([{kind:'flow',value:{summary:'The new export breaks the invoice import.',evidence:[site]}}]).errors,[]);
    const {errors,packet}=lib('reviewer-assemble').assemble(unit,env.sources,
      [files,calls,flow].flatMap(o=>open(o).records()));
    assert.deepEqual(errors,[]);
    assert.deepEqual(packet.findings,[finding.value]);
    assert.equal(packet.impact_verdicts[0].verdict,'broken');
    assert.deepEqual(packet.impact_verdicts[0].evidence,[site,decl]);
    packets.push(packet);
  }
  assert.deepEqual(packets[0],packets[1]);
});
