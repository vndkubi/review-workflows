'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'arw-finding-'));
process.env.ARW_RUNS_DIR=root;
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
const lib=n=>require('../src/lib/'+n),api=lib('reviewer-records'),work=lib('reviewer-work');
function fixture() {
  const unit={id:'T1',kind:'technical',study:'B7.1',roles:['technical'],impacts:[],checks:[],leads:[],
    covers:['file:a.ts'],chunks:[{id:'T1.1',paths:['a.ts'],lines:1}],evidence_contract:{mode:'required',refs:[]}};
  const context={context_id:'abc',context_digest:'a'.repeat(64),source:{head_sha:'abc',base_sha:'def'},inputs:[]};
  const code='export const price = 2;';
  const sources={context,code:()=>[code],anchors:()=>[],policyText:()=>'',checkpoints:()=>[]};
  const site={kind:'code',path:'a.ts',start_line:1,end_line:1,quote:code};
  const value={id:'T1-technical-F1001',title:'The bill initializer calls a number',
    severity:'P2',confidence:'LIKELY',category:'defect',items:[],evidence:[site],
    evidence_links:{sources:[{evidence_index:0,role:'trigger'}],graph_status:'UNAVAILABLE',
      supports:[],counter_evidence:[],limitations:['No call graph for this initializer.']},
    asis:'price is numeric.',tobe:'Keep the callable price export.',
    authority:{kind:'inferred',id:'engineering-judgement',source:site},
    trigger:{given:'Price module exports the number 2.',when:'Import the bill module.',then:'price() throws.'},
    impact:'Bill cannot initialize.',verification:{method:'inspected',detail:'Compared declaration and use.',evidence:[site]},
    fix:{kind:'code_change',asis:code,tobe:'export const price = () => 2;',reason:'Restore the callable API.'}};
  const file={kind:'file',value:{id:'file:a.ts',disposition:'reviewed',evidence:[site],note:'Read the price export.'}};
  const flow={kind:'flow',value:{summary:'Price is used by the bill initializer.',evidence:[site]}};
  const finding={kind:'finding',value};
  const [owner,last]=work.plan(unit);
  const dir=fs.mkdtempSync(path.join(root,'job-'));
  const open=(part=owner)=>api.open(dir,part,unit,sources);
  return {unit,context,sources,open,file,flow,finding,value,dir,last};
}

// Seen on appsmithorg/appsmith#21720 B7.1. The empty coverage probe masked every finding error.
test('finding ingestion and packet assembly enforce the same semantics without dummy coverage',()=>{
  for(const [pattern,change] of [
    [/MISSING_SOURCE_LINK/,f=>delete f.evidence_links],
    [/UNKNOWN_EVIDENCE_ID/,f=>f.evidence_links.supports.push('EG-does-not-exist')],
    [/INVALID_EVIDENCE_INDEX/,f=>f.evidence_links.sources[0].evidence_index=1],
    [/HYPOTHESIS/,f=>f.confidence='HYPOTHESIS'],
    [/inferred authority/,f=>f.severity='P1'],
    [/review item/,f=>f.items=['I1']],
    [/asis/,f=>f.fix.asis='price = 33'],
    [/replacement code/,f=>f.fix.tobe='Please replace the bad value with something callable'],
    [/artifact/,f=>f.verification.method='executed'],
  ]) {
    const {unit,open,file,flow,finding,sources}=fixture();
    const bad=structuredClone(finding);
    change(bad.value);
    const packet=lib('reviewer-assemble').assemble(unit,sources,[file,flow,bad]);
    assert.match(packet.errors.join(),pattern);
    const db=open();
    assert.match(db.submit([bad]).errors[0]?.message||'',pattern);
    assert.deepEqual(open().records(),[]);
    assert.deepEqual(open().submit([finding]).errors,[]);
  }
});

// Seen on appsmithorg/appsmith#21720. Windows denied five atomic replacements in T1.4.
test('B7.3 retries only the atomic rename and preserves the corrected draft exactly once',()=>{
  const {unit,open,value}=fixture();
  unit.study='B7.3';
  const db=open(),bad=structuredClone(value);
  bad.fix.tobe=bad.fix.asis;
  bad.evidence[0]={...bad.evidence[0],quote:'missing'};
  const issue=db.submit(relay(bad)).errors[0];
  const rename=fs.renameSync,seen=[];
  fs.renameSync=(src,dst)=>{
    if(dst===db.file) {
      seen.push(src);
      if(seen.length===1) throw Object.assign(Error('sharing violation'),{code:'EPERM'});
    }
    return rename(src,dst);
  };
  try {
    db.submit(delta(issue,{replace_evidence:[{index:0,value:value.evidence[0]}]}));
  } finally {fs.renameSync=rename;}
  assert.equal(seen.length,2);
  assert.equal(new Set(seen).size,1);
  assert.deepEqual(open().diagnostics()[0].verified,[0]);
  assert.equal(open().rejected().length,1);
});
test('B7.3 fails closed on a lost checkpoint even after all other obligations were saved',()=>{
  const {unit,open,file,value}=fixture();
  unit.study='B7.3';
  const db=open();
  db.submit([file]);
  const rename=fs.renameSync;
  fs.renameSync=(src,dst)=>{
    if(dst===db.file) throw Object.assign(Error('disk full'),{code:'ENOSPC'});
    return rename(src,dst);
  };
  try {assert.throws(()=>db.submit(relay(value)),/disk full/);}
  finally {fs.renameSync=rename;}
  assert.deepEqual(db.records(),[file]);
  assert.match(db.finish('{"done":true}').join(),/checkpoint/i);
  assert.deepEqual(db.submit(relay(value)).errors,[]);
  assert.deepEqual(db.finish('{"done":true}'),[]);
});

test('B7.3 distinguishes a missing test from the behavior defect on the same lines (#21720 T3.8)',()=>{
  const {value}=fixture(),repair=lib('reviewer-finding-repair');
  const rows=['Auto-layout resize path is selected for fixed nested widgets',
    'New auto-layout resize geometry has no regression coverage'].map((title,i)=>({kind:'finding',value:{...value,id:'F'+i,title}}));
  assert.deepEqual(repair.possibleDuplicates(rows,[]),[]);
});

// Seen on appsmithorg/appsmith#21720 F4001 and F4004. A second ID did not retire the first draft.
test('B7.3 warns on overlapping draft and accepted claims, with no automatic suppression or approval',()=>{
  const {unit,open,value,file}=fixture();
  unit.study='B7.3';
  const bad=structuredClone(value);
  bad.fix.tobe=bad.fix.asis;
  const second={...value,id:'T1-technical-F1002'};
  const first=open().submit([file,...relay(bad)]).errors[0];
  assert.deepEqual(open().submit(relay(second)).errors,[]);
  const pending=()=>JSON.parse(api.handle(open().manifest(),'arw_get_pending',{}).text);
  assert.equal(pending().possibleDuplicates.length,1);
  assert.equal(pending().possibleDuplicates[0].draft,true);
  assert.match(open().finish('{"done":true}').join(),/Unresolved/);
  assert.deepEqual(open().submit(delta(first,{fix:{tobe:value.fix.tobe}})).errors,[]);
  const pair=pending().possibleDuplicates[0];
  assert.deepEqual(pair.ids,[value.id,second.id]);
  assert.equal(pair.draft,false);
  assert.deepEqual(open().finish('{"done":true}'),[]);
  assert.equal(pending().acceptedFindings.length,2);
  const other={...value,id:'T1-technical-F1003',evidence:[{...value.evidence[0],path:'elsewhere.ts'}]};
  assert.deepEqual(open().submit(relay(other)).errors,[]);
  assert.equal(pending().possibleDuplicates.length,1);
  assert.equal(open().records().length,4);
});

// Seen on appsmithorg/appsmith#21720 T1.4. A fix-only retry discarded the corrected source.
test('B7.3 checkpoints valid fields across restart, invalidates stale patches and never publishes partial work',()=>{
  const {unit,open,value,file}=fixture();
  unit.study='B7.3';
  const bad=structuredClone(value);
  bad.evidence[0]={...bad.evidence[0],quote:'missing source'};
  bad.fix.asis='no such line';
  bad.fix.tobe='explain this change in words';
  const initial=open().submit([file,...relay(bad)]).errors[0];
  const changes={replace_evidence:[{index:0,value:value.evidence[0]}],fix:{asis:value.fix.asis,tobe:'still only prose here'}};
  const next=open().submit(delta(initial,changes)).errors[0];
  assert.notEqual(next.base_hash,initial.base_hash);
  assert.equal(next.retry,initial.retry);
  assert.deepEqual(next.verified,[0]);
  assert.deepEqual(open().records(),[file]);
  const read=()=>JSON.parse(api.handle(open().manifest(),'arw_get_finding',{retry:initial.retry}).text);
  assert.equal(read().row.fix.asis,value.fix.asis);
  assert.equal(read().row.fix.tobe,bad.fix.tobe);
  assert.equal(read().base_hash,next.base_hash);
  assert.match(open().finish('{"done":true}').join(),/Unresolved/);
  assert.match(open().submit(delta(initial,changes)).errors[0].message,/stale/);
  assert.ok(open().submit(delta(next,{replace_evidence:changes.replace_evidence})).errors.length);
  assert.equal(read().base_hash,next.base_hash);
  assert.deepEqual(open().submit(delta(next,{fix:{tobe:value.fix.tobe}})).errors,[]);
  assert.deepEqual(open().records()[1].value,value);
  assert.deepEqual(open().rejectedKeys(),[]);
});
test('B7.3 persists a valid fix while an invalid quote waits, preserving original counters and claim',()=>{
  const {unit,open,value}=fixture();
  unit.study='B7.3';
  const bad=structuredClone(value);
  bad.evidence.push({...bad.evidence[0],quote:'bad quote',path:'other.ts'});
  bad.evidence_links.sources[0].role='counter';
  bad.fix.tobe=bad.fix.asis;
  const first=open().submit(relay(bad)).errors[0];
  const issue=open().submit(delta(first,{fix:{tobe:value.fix.tobe},evidence_links:value.evidence_links})).errors[0];
  const saved=open().rejected()[0].draft;
  assert.equal(saved.fix.tobe,value.fix.tobe);
  assert.equal(saved.evidence_links.sources[0].role,'counter');
  assert.equal(open().diagnostics()[0].original,undefined);
  assert.ok(open().submit(relay({...value,title:'new claim'},first.retry)).errors.length);
  assert.ok(open().submit(relay(value,first.retry)).errors.length);
  assert.deepEqual(open().submit(delta(issue,{replace_evidence:[{index:1,value:{...value.evidence[0],path:'other.ts'}}]})).errors,[]);
  assert.equal(open().records()[0].value.evidence_links.sources[0].role,'counter');
});

function relay(row,retry) {
  return api.event({type:'item.completed',item:{type:'mcp_tool_call',server:'arw_graph',status:'completed',
    tool:'arw_submit_finding',arguments:{row,...(retry?{retry}:{})}}});
}
test('B7.1 unwraps one redundant finding envelope and expands only the current slot',()=>{
  const {open,value,finding,file}=fixture();
  const db=open();
  assert.deepEqual(db.submit(relay({kind:'finding',value:{...value,id:'F1001'}})).errors,[]);
  assert.deepEqual(db.submit(relay({kind:'finding',...value})).errors,[]);
  assert.deepEqual(open().records(),[finding]);
  for(const bad of [{...value,id:'F2001'},{...value,id:'T2-technical-F1001'},
    {...value,id:'F1000'},{...finding,id:'T1-technical-F1002'},{...finding,unexpected:true},file])
    assert.ok(db.submit(relay(bad)).errors.length);
  assert.deepEqual(open().records(),[finding]);
});
test('B7 claim history is scoped to the checkpoint, accepted packet and final disposition',()=>{
  const {unit,open,sources,dir,value,finding,last}=fixture();
  const bad=structuredClone(value);
  delete bad.evidence_links;
  const first=open().submit(relay(bad)).errors[0];
  const wrong=open().submit(relay({...value,id:'bad',title:'Other claim'})).errors[0];
  const audit=(findings=[],packets=[],aliases=[])=>lib('claim-history').collect({dir,sources,units:[unit],findings,packets,aliases});
  assert.deepEqual(audit().map(r=>r.status),['PENDING','PENDING','MISSING']);
  open(last);
  assert.deepEqual(open().submit(relay(value,first.retry)).errors,[]);
  const packets=[{unit_id:unit.id,role:'technical',packet:{context_digest:sources.context.context_digest,findings:[value]}}];
  const meta={id:value.id,unit_id:unit.id,role:'technical',state:'stands',severity:'P2'};
  const row=(m={},a=[])=>audit([{...meta,...m}],packets,a).find(r=>r.claim===first.retry);
  assert.equal(row().status,'RETAINED');
  assert.deepEqual(row().events,['REJECTED','REPAIRED','PACKET','RETAINED']);
  assert.equal(row({state:'withdrawn'}).status,'WITHDRAWN');
  assert.equal(row({severity:'P3'}).status,'DOWNGRADED');
  assert.equal(row({state:'unverified'}).status,'PENDING');
  const other={...meta,id:'V0-technical-F1',unit_id:'V0'};
  const merged=audit([meta,other],packets,[{id:value.id,duplicate_of:other.id}]);
  assert.equal(merged.find(r=>r.claim===first.retry).status,'MERGED');
  assert.equal(merged.find(r=>r.claim===wrong.retry).status,'PENDING');
  assert.ok(audit([meta]).every(r=>r.status==='PENDING'));
  assert.deepEqual(open().records(),[finding]);
  sources.context.source.head_sha='changed';
  assert.equal(audit([meta],packets)[0].status,'STALE');
});
test('unrelated corrections and same-id collisions cannot clear a rejected finding',()=>{
  const {open,value,finding,file}=fixture();
  const db=open();
  const other={...value,title:'A separate defect at the same site'};
  const first=db.submit(relay({...value,id:'bad'})).errors[0];
  const second=db.submit(relay({...other,id:'bad'})).errors[0];
  assert.ok(first.retry&&second.retry&&first.retry!==second.retry);
  const resume=open();
  assert.equal(resume.diagnostics().length,2);
  assert.ok(resume.submit(relay(other,first.retry)).errors.length);
  assert.deepEqual(resume.records(),[]);
  assert.deepEqual(resume.submit(relay(value,first.retry)).errors,[]);
  assert.deepEqual(resume.submit([file]).errors,[]);
  assert.match(resume.finish('{"done":true}').join(),/Unresolved finding/);
  const conflict=resume.submit(relay(other,second.retry));
  assert.match(conflict.errors[0].message,/Conflicting/);
  assert.deepEqual(open().records(),[finding,file]);
  assert.deepEqual(resume.submit(relay({...other,id:'T1-technical-F1002'},second.retry)).errors,[]);
  assert.deepEqual(open().finish('{"done":true}'),[]);
  assert.ok(open().submit(relay(value,first.retry)).errors.length);
});
test('accepted finding cannot be overwritten or replayed to erase another claim with the same id',()=>{
  const {value,open,file,finding}=fixture(),db=open();
  db.submit([file,finding]);
  const other={...value,title:'Another caller also fails to initialize'};
  const bad=db.submit(relay(other)).errors[0];
  db.submit([finding]);
  assert.match(db.finish('{"done":true}').join(),/Unresolved finding/);
  assert.deepEqual(db.finish(JSON.stringify({records:[{kind:'finding',retry:bad.retry,
    value:{...other,id:'T1-technical-F1002'}}]})),[]);
  assert.equal(open().records().length,3);
});
test('repair keeps good file rows, binds retries to the task and rechecks a corrected quote',()=>{
  const {open,file,finding,value,last}=fixture(),db=open();
  const bad={...finding,value:{...value,evidence:[{...value.evidence[0],quote:'wrong'}]}};
  const issue=db.submit([file,bad]).errors[0];
  assert.deepEqual(open().records(),[file]);
  assert.ok(open(last).submit(relay({...value,id:'T1-technical-F2001'},issue.retry)).errors.length);
  assert.deepEqual(open(last).records(),[]);
  assert.deepEqual(open().submit(relay(value)).errors,[]);
  assert.deepEqual(open().finish('{"done":true}'),[]);
});

test('source links remain mandatory, only unambiguous misplaced prose is retained as limitations',()=>{
  const {open,value}=fixture();
  const prose='This quote supports the failure while the export remains numeric.';
  const counter='Legacy behavior might have allowed a callable alternative.';
  const row=structuredClone(value);
  row.evidence_links.counter_evidence=[counter];
  row.evidence_links.supports=[prose];
  const db=open();
  assert.deepEqual(db.submit(relay(row)).errors,[]);
  const saved=open().records()[0].value;
  assert.deepEqual(saved.evidence_links.sources,value.evidence_links.sources);
  assert.deepEqual(saved.evidence_links.limitations,[...value.evidence_links.limitations,
    'Unlinked supports: '+prose,'Unlinked counter_evidence: '+counter]);
  assert.deepEqual(row.evidence_links.supports,[prose]);
  row.evidence_links.supports=['EG-unknown'];
  assert.match(db.submit(relay(row)).errors[0].message,/UNKNOWN_EVIDENCE_ID/);
});

test('a rejected draft survives restart, is scoped to its assignment and can be repaired via MCP',()=>{
  const {open,file,flow,last,value,sources,unit,context}=fixture(),db=open();
  const bad=structuredClone(value);
  delete bad.evidence_links;
  const issue=db.submit([...relay(bad),file]).errors[0];
  const resume=open();
  const handler=lib('mcp-graph-server').createHandler({reviewer_records:resume.manifest()});
  const call=(name,args={})=>handler({id:1,method:'tools/call',params:{name,arguments:args}}).result;
  const pending=JSON.parse(call('arw_get_pending').content[0].text);
  assert.equal(pending.diagnostics[0].retry,issue.retry);
  assert.deepEqual(pending.pending,[]);
  const draft=JSON.parse(call('arw_get_finding',{retry:issue.retry}).content[0].text);
  assert.deepEqual(draft.row,bad);
  assert.ok(api.handle(open(last).manifest(),'arw_get_finding',{retry:issue.retry}).error);
  const prompt=work.prompt({runDir:root,context,sources,mcpServer:true},unit,resume,[],{errors:[]});
  assert.match(prompt,/arw_get_finding/);
  assert.match(prompt,/evidence_links/);
  assert.match(prompt,/zero-based/);
  const args={row:{...draft.row,evidence_links:value.evidence_links},retry:issue.retry};
  const result=call('arw_submit_finding',args);
  assert.equal(resume.records().length,1);
  assert.deepEqual(resume.submit(api.event({type:'item.completed',item:{type:'mcp_tool_call',server:'arw_graph',
    status:'completed',tool:'arw_submit_finding',arguments:args,result}})).errors,[]);
  assert.deepEqual(open().finish('{"done":true}'),[]);
  assert.ok(call('arw_get_finding',{retry:issue.retry}).isError);
  assert.deepEqual(lib('reviewer-assemble').assemble(unit,sources,[...open().records(),flow]).errors,[]);
});

test('a retry cannot lose a valid counter role or a verified quote across a failed correction',()=>{
  const {open,value}=fixture(),db=open();
  const bad=structuredClone(value);
  bad.evidence.push({...bad.evidence[0],path:'counter.ts'});
  bad.evidence_links.sources.push({role:'counter',evidence_index:1});
  bad.evidence_links.supports=['EG-no-such-ref'];
  const first=db.submit(relay(bad)).errors[0];
  assert.match(first.message,/UNKNOWN_EVIDENCE_ID/);
  const emptied=structuredClone(bad);
  emptied.evidence_links.supports=[];
  emptied.evidence_links.sources.pop();
  assert.match(db.submit(relay(emptied,first.retry)).errors[0].message,/verified source roles/);
  assert.match(open().submit(relay(value,first.retry)).errors[0].message,/verified code/);
  bad.evidence_links.supports=[];
  assert.deepEqual(open().submit(relay(bad,first.retry)).errors,[]);
  assert.deepEqual(open().records()[0].value,bad);
});

test('malformed MCP input cannot crash a later valid batch or supply another owner ID',()=>{
  const {open,file}=fixture(),db=open();
  for(const val of [null,{},'bad',[],{kind:'finding',value:null},JSON.parse('{"__proto__":{}}')])
    assert.ok(db.submit(relay(val)).errors.length);
  assert.deepEqual(db.submit([file]).errors,[]);
  assert.deepEqual(open().records(),[file]);
  assert.ok(open().finish('{"done":true}').length);
});

function delta(issue,changes) {
  return api.event({type:'item.completed',item:{type:'mcp_tool_call',server:'arw_graph',status:'completed',
    tool:'arw_repair_finding',arguments:{retry:issue.retry,base_hash:issue.base_hash,changes}}});
}
test('B7.2 repairs a single field against a scoped immutable draft, without accepting via MCP',()=>{
  const {unit,open,last,value,file,flow,sources,context}=fixture();
  assert.ok(!api.toolsFor(open().manifest()).some(t=>t.name==='arw_repair_finding'));
  unit.study='B7.2';
  const db=open(),bad=structuredClone(value);
  bad.fix.tobe=bad.fix.asis;
  const issue=db.submit([file,...relay(bad)]).errors[0];
  assert.match(issue.base_hash,/^[a-f0-9]{64}$/);
  assert.deepEqual(issue.verified,[0]);
  assert.deepEqual(open().rejectedKeys(),[issue.retry]);
  assert.deepEqual(issue.invalid,[]);
  assert.ok(api.toolsFor(db.manifest()).some(t=>t.name==='arw_repair_finding'));
  const get=()=>JSON.parse(api.handle(db.manifest(),'arw_get_finding',{retry:issue.retry}).text);
  assert.equal(get().base_hash,issue.base_hash);
  assert.match(work.prompt({runDir:root,context,sources,mcpServer:true},unit,db,[],{errors:[]}),/arw_repair_finding/);
  const changes={fix:{tobe:value.fix.tobe}},patch=delta(issue,changes);
  for(const change of [{},{severity:'P4'}, {fix:{kind:'test'}},{fix:{...changes.fix,reason:0}},
      {replace_evidence:[{index:0,value:{...value.evidence[0],path:'b.ts'}}]},
      JSON.parse('{"__proto__":{}}')])
    assert.ok(open().submit(delta(issue,change)).errors.length);
  assert.ok(open().submit(delta({...issue,base_hash:'b'.repeat(64)},changes)).errors.length);
  assert.ok(open(last).submit(patch).errors.length);
  assert.deepEqual(get().row,bad);
  assert.deepEqual(open().records(),[file]);
  assert.deepEqual(open().submit(patch).errors,[]);
  assert.deepEqual(open().rejectedKeys(),[]);
  assert.deepEqual(open().finish('{"done":true}'),[]);
  assert.deepEqual(open().records()[1].value,value);
  assert.deepEqual(lib('reviewer-assemble').assemble(unit,sources,[...open().records(),flow]).errors,[]);
  assert.ok(open().submit(patch).errors.length);
});
test('B7.2 allows indexed corrections, protects counter roles and never clears an invalid patch',()=>{
  const {unit,open,value}=fixture();
  unit.study='B7.2';
  const bad=structuredClone(value);
  bad.evidence.push({...bad.evidence[0],path:'counter.ts'});
  bad.evidence_links.sources.push({role:'counter',evidence_index:1});
  bad.evidence[0]={...bad.evidence[0],quote:'incorrect'};
  const issue=open().submit(relay(bad)).errors[0];
  assert.deepEqual(issue.invalid,[0]);
  const change={replace_evidence:[{index:0,value:value.evidence[0]}]};
  assert.ok(open().submit(delta(issue,{...change,evidence_links:value.evidence_links})).errors.length);
  assert.equal(open().rejected().length,1);
  assert.deepEqual(open().submit(delta(issue,change)).errors,[]);
  assert.equal(open().records()[0].value.evidence_links.sources[1].role,'counter');
});

test('B7.2 restores unique verbatim evidence in the given range only and records provenance',()=>{
  const {unit,open,value,sources}=fixture();
  unit.study='B7.2';
  const full=value.evidence[0].quote;
  sources.code=(_,rev)=>rev==='base'?['old']: [full,'  return price;','}'];
  const row={...value,evidence:[{...value.evidence[0],end_line:3,quote:full+'\n  return price;'}]};
  const db=open();
  assert.deepEqual(db.submit(relay(row)).errors,[]);
  assert.equal(open().records()[0].value.evidence[0].quote,full+'\n  return price;\n}');
  assert.equal(row.evidence[0].end_line,3);
  const audit=JSON.parse(fs.readFileSync(db.file)).recoveries;
  assert.deepEqual(audit.map(x=>[x.id,x.index]),[[value.id,0]]);
  assert.notEqual(audit[0].before,audit[0].after);
});
test('B7.2 never relocates evidence or invents a different expression',()=>{
  for(const change of [{quote:'price'},{quote:'price = 2;'},{quote:'export const price = 3;'},
    {end_line:2},{revision:'base'},{end_line:6},{quote:' '}]) {
    const {unit,open,value,sources}=fixture();
    unit.study='B7.2';
    const full=value.evidence[0].quote;
    sources.code=(_,rev)=>rev==='base'?['old']: [full,full,'a','b','c','d'];
    assert.ok(open().submit(relay({...value,evidence:[{...value.evidence[0],...change}]})).errors.length);
    assert.deepEqual(open().records(),[]);
  }
});
