'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {roots,precision,metrics,simulate,replan,matchKey}=require('../scripts/quality/analysis');
const {verifyQuote,adjudicate}=require('../scripts/quality/audit');
const labels=[{id:'a',found:true,by:['f']},{id:'b',found:true,by:['f']},{id:'c',found:false,by:[]}];

test('same hit suggests a group but cannot establish a root',()=>{
  const r=roots(labels,{});
  assert.equal(r.labels.hits,2);
  assert.equal(r.confirmed.recall,null);
  assert.equal(r.candidate.total,2);
  assert.equal(roots(labels,{a:'x',b:'y'}).candidate.total,3);
  assert.equal(roots(labels,{a:'x',b:'x'}).confirmed.hits,1);
  assert.equal(roots([{...labels[0],by:['f']},{...labels[1],by:['g']}],{}).candidate.total,2);
});
test('unlabelled, invalid and conflicting evidence never count as TP or FP',()=>{
  assert.equal(precision(['UNLABELLED']).value,null);
  assert.deepEqual(precision(['CONFIRMED_TP','CONFIRMED_FP','UNLABELLED']).range,[1/3,2/3]);
  assert.equal(adjudicate('EVIDENCE_INVALID','tp'),'UNLABELLED');
  assert.equal(adjudicate('VERIFIED','tp'),'CONFIRMED_TP');
  assert.equal(adjudicate('VERIFIED',null),'UNLABELLED');
  const e={kind:'code',path:'a',start_line:1,end_line:1,quote:'let x=1'};
  assert.equal(verifyQuote(e,()=>['let x=1']),'VERIFIED');
  assert.equal(verifyQuote(e,()=>['let y=1']),'EVIDENCE_INVALID');
  assert.equal(verifyQuote(e,()=>null),'INSUFFICIENT_CONTEXT');
  assert.equal(verifyQuote({...e,path:'../a'},()=>['let x=1']),'EVIDENCE_INVALID');
});
test('usage unknown stays null, including missing cached input',()=>{
  assert.equal(metrics([{usage:{}}]).input_tokens,null);
  assert.equal(metrics([{usage:{input_tokens:6}}]).uncached_input_tokens,null);
  assert.equal(metrics([{usage:{input_tokens:6,cached_input_tokens:4}}]).uncached_input_tokens,2);
});
test('replanning never assumes that V0 is free on a large PR',()=>{
  const files=Array.from({length:30},(_,i)=>'f'+i);
  const r=replan(files,{ARW_HUNT_LENSES:'1',ARW_VIEWPOINT_FILES:'25',ARW_HUNT_SCOPE:'top-risk'});
  assert.equal(r.extra_v0,1);
  assert.equal(r.uncovered,0);
  assert.equal(replan(files,{ARW_HUNT_LENSES:'0'}).uncovered,30);
});
test('incompatible revisions and incomplete cases cannot enter paired results',()=>{
  const r={status:'ELIGIBLE',case_id:'demo',repeat:1,tool:'a',base:'b',head:'h',labels_hash:'l',
    diff:'d',model:'m',effort:'high',workload:'diff',corpus:'main',executor:'e'};
  assert.ok(matchKey(r));
  assert.equal(matchKey({...r,status:'INCOMPLETE'}),null);
  assert.equal(matchKey({...r,diff:null}),null);
  for(const key of ['tool','base','head','repeat','labels_hash','diff','model','effort','workload','executor'])
    assert.notEqual(matchKey(r),matchKey({...r,[key]:'changed'}));
});

const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {gate,decisions,stageSummary}=require('../scripts/quality/analysis');
const {inspectRun}=require('../scripts/quality/audit');
const {retrieval}=require('../scripts/quality/retrieval');
const {options,mainFolder}=require('../scripts/review-quality');
const {build,writeReports}=require('../scripts/quality/report');
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'arw-review-quality-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('stage attribution credits a root once and separates business reviewer roles',()=>{
  const findings=[{id:'f',visible:true,stage:'business/technical',decision:'UNLABELLED'},
    {id:'g',visible:true,stage:'business/business',decision:'UNLABELLED'}];
  const s=stageSummary([],findings,[...labels,{id:'d',found:true,by:['f','g']}],{a:'x',b:'x',d:'y'});
  assert.deepEqual(s['business/technical'].unique,['x']);
  assert.deepEqual(s['business/business'].unique,[]);
  assert.equal(s['business/technical'].precision.unknown,1);
});
test('gates reject losing a unique label and never pass unknown costs',()=>{
  const proposal={qualified:true,input:100,saved:25};
  assert.equal(gate([proposal],.25),'SHADOW_ELIGIBLE');
  assert.equal(gate([{...proposal,lost:true}],.25),'REJECTED');
  assert.equal(gate([{...proposal,saved:null}],.25),'INCONCLUSIVE');
  assert.equal(gate([{...proposal,qualified:false}],.25),'INCONCLUSIVE');
  const row={stages:{plain:{exclusive:['D1'],unique:['r1'],input_tokens:90}},accounting:'MATCHED',
    risk:[],findings:[],replan:{uncovered:0,extra_v0:0},roots:roots(labels,{}),
    cost:{calls:2,input_tokens:100},coverage:{unassigned:0},labels:[],reuse:{}};
  const sim=simulate(row);
  assert.equal(decisions([sim]).find(x=>x.id==='S1').status,'REJECTED');
  assert.equal(decisions([sim]).find(x=>x.id==='S2').status,'REJECTED');
  assert.equal(simulate({...row,risk:['dependency']}).S2.proposal,'KEEP_OR_REQUEST_P0');
  assert.equal(simulate({...row,replan:{extra_v0:1}}).S2.direct_input_at_stake,null);
});
test('scope options refuse unsupported commands, path traversal and in-repo output',()=>{
  assert.throws(()=>options(['apply']));
  assert.throws(()=>options(['audit','--runs','../x']));
  assert.throws(()=>mainFolder(path.resolve('runs/forbidden'),'id'));
  assert.deepEqual(options(['roots','--runs','abc,def']).ids,['abc','def']);
});
test('retrieval counts exact repeats within an attempt, not across jobs or revisions',async t=>{
  const folder=temp(t),rel='job';
  fs.mkdirSync(path.join(folder,rel));
  const event=revision=>JSON.stringify({type:'item.completed',item:{type:'mcp_tool_call',
    tool:'arw_read_lines',arguments:{path:'file',revision},result:{content:[{text:'1| original line'}]}}});
  fs.writeFileSync(path.join(folder,rel,'events.jsonl'),[event('base'),event('head'),event('head')].join('\n'));
  const job={folder,rel,count:3};
  const r=await retrieval([job,job]);
  assert.equal(r.lines,6);
  assert.equal(r.within,2);
  assert.equal((await retrieval([{...job,count:1}])).status,'UNKNOWN');
});
test('missing and tampered artifacts cannot enter pair scores',t=>{
  const dir=temp(t),card={id:'case'},entry={c:{base:'x',head:'y'},info:{}};
  const row={id:'c',run_dir:'case',status:'EXECUTED_PASS'};
  assert.equal(inspectRun(dir,card,row,entry,'main').status,'MISSING_ARTIFACT');
  fs.mkdirSync(path.join(dir,'case'));
  fs.writeFileSync(path.join(dir,'case/raw-review.json'),JSON.stringify({status:row.status,prompt_sha256:'wrong'}));
  fs.writeFileSync(path.join(dir,'case/prompt.txt'),'prompt');
  assert.equal(inspectRun(dir,card,row,entry,'main').status,'INVALID');
});


test('blind export separates identity, hides model and does not leak quotes to reports',t=>{
  const out=temp(t),blind=temp(t);
  const record={id:'T1-technical-F1',severity:'P3',decision:'UNLABELLED',evidence:'VERIFIED',stage:'technical',visible:true};
  Object.defineProperty(record,'blind',{value:{title:'Example',evidence:[{quote:'LOCAL SOURCE ONLY'}]}});
  const entry={corpus:'main',id:'fixture',confirmed:{},labels:[],diff:'d',labels_hash:'sha'};
  const r={case_id:'fixture',run:'private-run',model:'private-model',corpus:'main',config:'raw-prompt',
    labels:[],status:'ELIGIBLE',findings:[record],issues:[],accounting:'MATCHED'};
  const input={entries:[entry],rows:[r],manifest:{cards:[],problems:[],id:'test'}};
  const result=build(input);
  writeReports(out,blind,'all',input,result);
  assert.match(fs.readFileSync(path.join(blind,'key.json'),'utf8'),/private-run/);
  const items=fs.readFileSync(path.join(blind,'blind.json'),'utf8');
  assert.match(items,/LOCAL SOURCE ONLY/);
  assert.doesNotMatch(items,/private-run|private-model|T1-technical-F1/);
  for(const file of fs.readdirSync(out)) assert.doesNotMatch(fs.readFileSync(path.join(out,file),'utf8'),/LOCAL SOURCE ONLY/);
  assert.throws(()=>writeReports(out,blind,'all',input,result),/EEXIST/);
});


test('root grouping keeps Appsmith E2 and E3 unconfirmed even with repeated matches',()=>{
  const {suggest}=require('../scripts/quality/report');
  const group=suggest({corpus:'main',id:'appsmith-4f8e9918',labels:[{id:'E2',path:'a'},{id:'E3',path:'a'}],
    fix:'fix',confirmed:{}},[{labels:['E2','E3'].map(id=>({id,by:['F1']}))}]);
  assert.equal(group.candidates.length,1);
  assert.equal(group.candidates[0].status,'REVIEW_REQUIRED');
  assert.equal(group.candidates[0].observations,1);
});
test('Sentry and Mindustry unique P0 labels defeat global removal regardless of severity',()=>{
  for(const id of ['M1','E2','E3','E4']) {
    const stages=stageSummary([], [{id:'P0-technical-F1',stage:'plain',severity:'P3',visible:true}],
      [{id,found:true,by:['P0-technical-F1']}],{});
    assert.deepEqual(stages.plain.exclusive,[id]);
  }
});
test('an isolated synthetic case validates frozen bindings and rejects a changed packet',t=>{
  const dir=temp(t),base=path.join(dir,'case');
  const {sha256Value,sha256}=require('../src/lib/util');
  const {planDigest}=require('../src/lib/freeze');
  const {validationDigest}=require('../src/lib/artifacts');
  const source={base_sha:'x',head_sha:'y',patch_sha256:sha256(''),reviewable:[]};
  const units={units:[{id:'T1',kind:'technical',roles:['technical'],covers:[]}]};
  const body={source,tool_sha256:'abc',plan_sha256:planDigest(units),inputs:[]};
  const context_digest=sha256Value(body),context_id=context_digest.slice(0,16);
  const ptr={context_id,context_digest},rev=path.join(base,'review/revisions',context_id);
  const put=(file,json)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(json));};
  put(path.join(base,'review/context.json'),ptr);
  put(path.join(rev,'context.json'),{...body,...ptr});
  put(path.join(rev,'units.json'),units);
  fs.writeFileSync(path.join(rev,'review.patch'),'');
  const packetPath='packets/technical/T1.json',identity={unit_id:'T1',role:'technical'};
  const packet={...identity,context_digest,findings:[]};
  put(path.join(rev,packetPath),packet);
  put(path.join(rev,'receipts.json'),{[packetPath]:[{usage:{input_tokens:2,cached_input_tokens:1,output_tokens:1}}]});
  const status='EXECUTED_PASS';
  const v={...ptr,status,complete:true,findings:[],jobs:[{...identity,status}],
    artifacts:{packets:[{...identity,path:packetPath,sha256:sha256(JSON.stringify(packet))}]}};
  put(path.join(rev,'validation.json'),v);
  put(path.join(base,'run.json'),{validation_sha256:validationDigest(v)});
  const card={id:'run',model:'m',executor:'e',effort:'high',tool_sha256:'abc'};
  const row={id:'a',status,complete:true,run_dir:'case',details:{findings:[]},cost:{calls:1,input_tokens:2,output_tokens:1,cached_input_tokens:1}};
  const entry={c:{base:'x',head:'y',expected:[]},info:{diff:sha256(''),confirmed:{}},cache:new Map()};
  const inspect=()=>inspectRun(dir,card,row,entry,'main');
  assert.equal(inspect().status,'ELIGIBLE');
  row.cost.calls=3;
  assert.equal(inspect().accounting,'MISMATCH');
  fs.appendFileSync(path.join(rev,packetPath),' ');
  assert.equal(inspect().status,'INVALID');
  fs.unlinkSync(path.join(rev,packetPath));
  assert.equal(inspect().status,'MISSING_ARTIFACT');
});


test('P1, conflicting verdicts, and same-cluster evidence cannot earn cross-cluster savings',()=>{
  const {overlaps}=require('../scripts/quality/audit');
  const quote='the identical text';
  const source={path:'src/file',kind:'code',start_line:3,end_line:3,quote};
  const meta=['f','g'].map(id=>({id,cluster_id:id,state:'stands',severity:'P2'}));
  const jobs=meta.map(m=>({stage:'red team',job:'rebuttals/'+m.id+'.json',attempt_dir:'dir'}));
  const found=new Map(meta.map(m=>[m.id,{...m,evidence:[source]}]));
  const measure=()=>overlaps(jobs,meta,found,'dir',()=>Buffer.from(quote)).shared_bytes;
  assert.equal(measure(),Buffer.byteLength(quote));
  meta[1].severity='P1';
  assert.equal(measure(),0);
  meta[1].severity='P2';
  meta[1].state='withdrawn';
  assert.equal(measure(),0);
  meta[1].cluster_id='f';
  meta[1].state='stands';
  assert.equal(measure(),0);
});
test('partition and comparison keep repeats together and SPEC separate',()=>{
  const {partition,compare}=require('../scripts/quality/report');
  assert.equal(partition({id:'appsmith-817d146c',repeat:1}),'development');
  assert.equal(partition({id:'appsmith-817d146c',repeat:2,corpus:'java'}),'development');
  const row={status:'ELIGIBLE',case_id:'id',repeat:1,workload:'spec',grading:'g',tool:'tool',model:'model',
    effort:'high',executor:'codex',corpus:'main',base:'a',head:'b',labels_hash:'hash',diff:'diff',
    config:'raw-prompt',run:'a',labels:[]};
  const candidate={...row,config:'multi-agent',run:'b'};
  assert.equal(compare([row,candidate]).length,1);
  for(const override of [{workload:'diff'},{grading:'different'},{repeat:2},{status:'INCOMPLETE'}])
    assert.equal(compare([row,{...candidate,...override}]).length,0);
});
