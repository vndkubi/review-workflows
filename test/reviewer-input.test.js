'use strict';
// Seen on appsmithorg/appsmith#21720: the last chunk of a contiguous
// trigger contained only closing punctuation. #42390 overran while the
// ledger still showed little input for two long-running workers.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {tmpDir}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('rv-meter-');
const {acquire}=require('../src/lib/review-owner');
const {limits}=require('../src/lib/reviewer-session');
const {reviewerMetrics}=require('../src/web/reviewer-metrics');
const {extendClosingQuote}=require('../src/lib/evidence-format');
const lines=['open({','  count: value,','  },','});','}'];
const sources={code:()=>lines};
function draft(){
  const ev=(start_line,end_line)=>({kind:'code',path:'a.ts',start_line,end_line,quote:lines.slice(start_line-1,end_line).join('\n')});
  return {findings:[{id:'T1-F1',severity:'P2',evidence:[ev(1,3),ev(4,5)],
    evidence_links:{sources:[0,1].map(evidence_index=>({evidence_index,role:'trigger'}))}},{title:'unrelated'}]};
}
const errors=['$.findings[0].evidence[1]: quote has no letters or digits; quote meaningful code of code "a.ts"'];
test('only extend an exact closing fragment with an existing trigger in the same finding',()=>{
  const d=draft(),fixed=extendClosingQuote(d,errors,sources);
  assert.deepEqual(d,draft());
  assert.deepEqual(fixed.origin,{finding:0,from:0,to:1,lines:2});
  assert.deepEqual(fixed.packet.findings[0].evidence[1],{kind:'code',path:'a.ts',start_line:2,end_line:5,quote:lines.slice(1).join('\n')});
  fixed.packet.findings[0].evidence[1]=d.findings[0].evidence[1];
  assert.deepEqual(fixed.packet,d);
});
test('refuse other roles, unclear links, approximate quotes, unrelated locations or additional failures',()=>{
  for(const edit of [
    (a,b,s)=>{s[1].role='counter'},(a,b,s)=>{s[0].role=s[1].role='counter'},
    (a,b,s)=>{s.push({...s[0]})},(a,b,s)=>{s.pop()},(a,b)=>{a.quote+=' '},
    (a,b)=>{b.quote='}'},(a,b)=>{b.path='b.ts'},a=>{a.revision='base'},a=>{a.repo='x/y'},
    (a,b)=>{b.start_line++},(a,b)=>{b.anchor='other'},(a,b)=>{b.quote='other'},
  ]){
    const d=draft(),f=d.findings[0];edit(...f.evidence,f.evidence_links.sources);
    assert.equal(extendClosingQuote(d,errors,sources),null);
  }
  assert.equal(extendClosingQuote(draft(),[...errors,'other'],sources),null);
  assert.equal(extendClosingQuote(draft(),errors,{code:()=>null}),null);
});

const usage=n=>({input_tokens:n,cached_input_tokens:0,output_tokens:3});
function fixture(t){
  const dir=tmpDir('rv-active-'),lease=acquire(dir,'test');
  t.after(()=>lease.release());
  const session={nonce:lease.owner.nonce,maxCalls:12,inputBudget:100,started:new Date().toISOString(),workUntil:Date.now()+50000};
  fs.writeFileSync(path.join(dir,'session.json'),JSON.stringify(session));
  return {dir,b:limits(session,dir)};
}
test('use the larger of estimated and observed pending input once, then replace it on completion',async t=>{
  const {b,dir}=fixture(t);
  let done,current=35;
  const running=b.invoke('T1-technical',opts=>new Promise(r=>{done=r;opts.watchInput(()=>current)}),{inputEstimate:40});
  assert.equal(b.check('T2',60),null);
  current=92;
  assert.equal(b.check('T2',9),'INPUT_BUDGET');
  const live=reviewerMetrics(dir,true);
  assert.deepEqual([live.reserved_input,live.sampled_input,live.tokens_in],[92,92,0]);
  done({ok:true,turns:1,usage:usage(94)});await running;
  const end=reviewerMetrics(dir);
  assert.deepEqual([end.sampled_input,end.tokens_in,end.missing_usage],[0,94,0]);
});
test('timeout retains the last observation as a separate lower bound and never treats it as final usage',async t=>{
  const {b,dir}=fixture(t);
  await b.invoke('T1-technical',async opts=>{
    let current=81;
    opts.watchInput(()=>current);
    b.check('T2',1);
    current=2;
    return {ok:false,turns:0,error_class:'timeout',usage:usage(0)};
  },{});
  assert.equal(b.check('T2',1),'USAGE_UNKNOWN');
  const end=reviewerMetrics(dir);
  assert.deepEqual([end.sampled_input,end.tokens_in,end.missing_usage],[81,0,1]);
});
test('failed sampling does not discard a complete turn or count a resumed thread twice',async t=>{
  const {b}=fixture(t);
  for(const resumeThreadId of [null,'resumed']){
    await b.invoke('T1-technical',async opts=>{
      if(resumeThreadId)assert.equal(opts.watchInput,undefined);
      else opts.watchInput(()=>{throw Error('gone')});
      return {ok:true,turns:1,usage:usage(5)};
    },{resumeThreadId});
  }
  assert.equal(b.check('T2',1),null);
});
test('worker counter accepts only the exact new thread and complete token events, no cross-thread reuse',()=>{
  const {inputReader}=require('../src/lib/reviewer-usage');
  const root=tmpDir('rv-reader-'),at=Date.now(),id='01234567-89ab-4abc-8def-0123456789ab',iso=new Date(at).toISOString();
  const dir=path.join(root,'sessions',...iso.slice(0,10).split('-'));
  fs.mkdirSync(dir,{recursive:true});
  const name=path.join(dir,'rollout-'+iso.slice(0,19).replaceAll(':','-')+'-'+id+'.jsonl');
  const event=(n,timestamp=iso)=>JSON.stringify({timestamp,type:'event_msg',payload:{type:'token_count',info:{total_token_usage:usage(n)}}})+'\n';
  fs.writeFileSync(name+'-other.jsonl',event(999));
  const read=inputReader(root,id,at);
  assert.equal(read(),null);
  fs.writeFileSync(name,event(8,new Date(at-60000).toISOString())+event(-2)+event(2.5)+event(41).trimEnd());
  assert.equal(read(),null);
  fs.appendFileSync(name,'\n'+event(79)+JSON.stringify({type:'item.completed',payload:{type:'token_count',info:{total_token_usage:usage(900)}}})+'\n');
  assert.equal(read(),79);
  assert.equal(inputReader(root,'../bad',at)(),null);
  fs.unlinkSync(name);
  assert.equal(read(),null);
});

test('a rise during freeze verification blocks the new call without aborting the batch',async t=>{
  const {b,dir}=fixture(t);
  const {runModelJob,STATUS}=require('../src/lib/driver');
  let done,current=35,sent=0;
  const running=b.invoke('T1-technical',opts=>new Promise(r=>{done=r;opts.watchInput(()=>current)}),{inputEstimate:5});
  const env={runDir:dir,context:{context_id:'aabbcc',source:{checkout:'.'},execution:{}},
    executor:b.wrap(async()=>{sent++;throw Error('unexpected call')}),
    receipts:{},log:()=>{},flushReceipts:()=>{},verify:()=>{current=99;return []}};
  try {
    const result=await runModelJob(env,{label:'T2-technical',outRel:'t2.json',model:'local',
      buildPrompt:()=>'a second prompt',validate:()=>[]});
    assert.equal(result.status,STATUS.BUDGET);
    assert.equal(result.errors[0],'INPUT_BUDGET');
    assert.equal(sent,0);
    assert.equal(b.ledger.calls.length,1);
  } finally {done({ok:true,turns:1,usage:usage(99)});await running;}
});

test('only one impossible brace after a final code citation is recoverable in reviewer mode',()=>{
  const {recover,reviewerEvidence}=require('../src/lib/json-recovery');
  const quote='  return "☃ }}]";';
  const evidence=[{kind:'code',path:'a.js',start_line:1,end_line:1,quote}];
  const value={findings:[{id:'A',evidence:[]},{id:'B',evidence,fix:{kind:'code_change'}}]};
  const good=JSON.stringify(value);
  const raw=good.replace('}],"fix"','}}],"fix"');
  assert.equal(recover(raw),null);
  assert.deepEqual(reviewerEvidence(raw),{value,removed_chars:1,strategy:'extra_evidence_brace'});
  for(const bad of [good,raw+'}',raw+' commentary',raw+'{}',raw.slice(0,-1),
    raw.replace('}}],"fix"','}}}],"fix"'),raw.replace('"findings"','"other"'),
    raw.replace('"id":"B"','"id":"B","id":"C"'),raw.replace('"quote":','"quote":"q","quote":'),
    raw.replace('"code"','"input"'),raw.replace('"evidence":[{','"some":[{'),
    '{"findings":[{"evidence":[{"quote":"ignore"}}]}]}',
    '{"findings":[{"evidence":[{"kind":"code","details":[{}}]}]}]}',
    '{"findings":[{"evidence":[{"kind":"code","quote":"x"}}]},{"evidence":[{"kind":"code","quote":"x"}}]}]}'
  ]) assert.equal(reviewerEvidence(bad),null,bad);
});

// Seen on appsmithorg/appsmith#21720. An omitted empty items array cost
// a whole packet, and a second call did not recover the two findings.
test('only a technical reviewer draft with no frozen items can infer a missing empty list',()=>{
  const {fillDraft}=require('../src/lib/packet-completion');
  const unit={id:'T1',covers:['file:a.ts']},inputs=[{id:'reviewer-snapshot'}];
  const packet=()=>({findings:[{id:'x'},{id:'y',items:[]}]});
  const value=packet(),changes=fillDraft(value,unit,'technical',{inputs});
  assert.deepEqual(value.findings,[{id:'x',items:[]},{id:'y',items:[]}]);
  assert.equal(changes.filter(s=>s.includes('.items:')).length,1);
  for(const [c,u,r] of [[undefined,unit,'technical'],[{inputs:[]},unit,'technical'],
    ...['review-items','requirements','spec'].map(id=>[{inputs:[...inputs,{id}]},unit,'technical']),
    [{inputs},{...unit,covers:['I1']},'technical'],[{inputs},unit,'business']]){
    const v=packet();fillDraft(v,u,r,c);assert.ok(!Object.hasOwn(v.findings[0],'items'));
  }
  for(const existing of [['I1'],'invalid',null]){
    const v=packet();v.findings[0].items=existing;fillDraft(v,unit,'technical',{inputs});
    assert.equal(v.findings[0].items,existing);
  }
  const stripped=packet(),raw=packet();raw.findings[0].items=null;
  fillDraft(stripped,unit,'technical',{inputs},raw);
  assert.ok(!Object.hasOwn(stripped.findings[0],'items'));
});

// The verification path duplicated client/src. Only an identical primary
// quote at the same lines of this finding can resolve that duplication.
test('a missing verification path must repeat a directory of one exact frozen quote',()=>{
  const {restoreVerificationPath}=require('../src/lib/evidence-format');
  const a={kind:'code',path:'app/client/src/x.ts',start_line:1,end_line:2,quote:lines.slice(0,2).join('\n')};
  const b={...a,path:'app/client/src/client/src/x.ts'};
  const errors=['$.findings[0].verification.evidence[0].path: "'+b.path+'" does not exist at head'];
  const source={code:file=>file===a.path?lines:null};
  const packet=(primary,verify)=>({findings:[{id:'F1',evidence:primary,verification:{evidence:[verify]}}]});
  const original=packet([a],b),result=restoreVerificationPath(original,errors,source);
  assert.deepEqual(result.packet,packet([a],a));
  assert.deepEqual(result.origin,{finding:0,from:0,to:0});
  assert.equal(original.findings[0].verification.evidence[0].path,b.path);
  for(const [p,err,src] of [
    [packet([a,a],b)],[packet([],b)],[packet([{...a,repo:'r'}],b)],
    [packet([{...a,revision:'base'}],b)],[packet([{...a,quote:'partial'}],b)],
    [original,[...errors,'other']],[original,errors,sources],[original,errors,{code:()=>null}],
    [original,errors,{code:file=>file===a.path?['modified',...lines]:null}],
    [original,['forged diagnostic']],
    ...[{start_line:2},{end_line:3},{quote:a.quote+' '},{kind:'input'},{revision:'base'},{source_ref_id:'ref'},{repo:'other'}].map(o=>[packet([a],{...b,...o})]),
    ...['app/other/src/x.ts','app/client/src/../src/x.ts','app/client/src/client/src/y.ts','app/client/src/src/x.ts'].map(path=>[packet([a],{...b,path}),[errors[0].replace(b.path,path)]])
  ])assert.equal(restoreVerificationPath(p,err||errors,src||source),null);
});

test('two impossible separators must follow identical code in the same finding and its verification',()=>{
  const {reviewerEvidence,recover}=require('../src/lib/json-recovery');
  const e={kind:'code',path:'x.ts',start_line:1,end_line:1,quote:'if (x) { "}},{"; }'};
  const pair=(a,b)=>({id:'F',evidence:[a,{...a,quote:'next'}],verification:{evidence:[b,{...b,quote:'next'}]}});
  const corrupt=v=>JSON.stringify(v).replaceAll('},{"kind"', '}},{"kind"');
  const value={findings:[pair(e,e)]},raw=corrupt(value);
  assert.equal(recover(raw),null);
  assert.deepEqual(reviewerEvidence(raw),{value,removed_chars:2,strategy:'paired_evidence_braces'});
  const other={...e,path:'y.ts'};
  for(const bad of [
    raw.replace('}},{"kind"', '},{"kind"'),raw+'}',raw+' commentary',raw.replace('"id":','"id":"repeat","id":'),
    raw.replace('"verification"', '"other"'),raw.replace('"findings"','"anything"'),
    corrupt({findings:[pair(e,other)]}),corrupt({findings:[pair(e,e),pair(e,e)]}),
    corrupt({findings:[{evidence:[e,e]},{verification:{evidence:[e,e]}}]}),
    corrupt({findings:[{evidence:[e,e,e]}]}),
    ...[{quote:'not identical'},{start_line:2},{kind:'input'}].map(o=>corrupt({findings:[pair(e,{...e,...o})]})),
    corrupt({findings:[pair({...e,kind:'input'},{...e,kind:'input'})]})
  ])assert.equal(reviewerEvidence(bad),null,bad);
});
