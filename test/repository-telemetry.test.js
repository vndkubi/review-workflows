'use strict';
// Seen on the two APScheduler repository pilots: nine stalled calls had
// initialized zero totals, no completed turn and "0 calls with missing usage".
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const assert=require('node:assert/strict');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'arw-repo-meter-'));
process.env.ARW_RUNS_DIR=path.join(root,'runs');
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
const {write,sh,scriptedExecutor}=require('./helpers');
const {answer}=require('./fixtures/fake-repository-executor');
const {reviewRepository}=require('../src/lib/repository-review');
const {summarizeEvents}=require('../src/lib/codex');
const {validateRepositoryPacket}=require('../src/lib/validate');
const {repositoryUsage}=require('../src/lib/repository-report');
const zero={input_tokens:0,cached_input_tokens:0,output_tokens:0,reasoning_output_tokens:0};
const start={type:'turn.started'};
const end=usage=>({type:'turn.completed',usage});
const meter=(...events)=>summarizeEvents(events.map(e=>JSON.stringify(e)).join('\n'),{usageEvents:true});
const dir=path.join(root,'app');
test.before(()=>{
  write(dir,'a.js','writeTwice(order)\n');
  sh(dir,['init','-q']); sh(dir,['add','--','a.js']); sh(dir,['commit','-qm','Fixture']);
});

test('historical display verifies just the pinned prefix, never changes a report and flags unverified usage',async()=>{
  const {readReport,readDisplayReport,saveReport}=require('../src/lib/repository-store');
  const {sha256Value}=require('../src/lib/util');
  const r=await reviewRepository({...opts,executor:scriptedExecutor(p=>JSON.stringify(answer(p)))});
  const file=path.join(r.dir,'review','revisions',r.context_id,'receipts.json');
  const receipts=JSON.parse(fs.readFileSync(file));
  const list=receipts['repository/U1.json'];
  list[0].turns=0;
  list[0].usage=zero;
  r.receipts_sha256=sha256Value(receipts);
  delete r.usage.by_status;
  r.usage.missing=0;
  saveReport(r);
  list.push({...list[0],receipt_id:'future'});
  fs.writeFileSync(file,JSON.stringify(receipts));
  const shown=readDisplayReport(r.id);
  assert.equal(shown.usage_source,'verified_receipts');
  assert.equal(shown.usage.missing,1);
  assert.equal(shown.usage.calls,2);
  assert.equal(readReport(r.id).usage.missing,0);
  list[0].usage={...zero,output_tokens:99};
  fs.writeFileSync(file,JSON.stringify(receipts));
  assert.equal(readDisplayReport(r.id).usage.missing,null);
});

test('multi-turn calls without usage are flagged and no token is invented when a call never ran',()=>{
  const u=repositoryUsage({old:[{turns:0,usage:zero}],new:[meter(start,end(undefined),start,end({...zero,input_tokens:3}))]},['old','new','missing']);
  assert.equal(u.calls,2);
  assert.equal(u.not_dispatched,1);
  assert.equal(u.input_tokens,3);
  assert.equal(u.missing,2);
  assert.deepEqual(u.by_status,{complete:0,no_turn:1,partial:1,no_usage:0});
});
const opts={dir,model:'gpt-6-luna',workers:1};

test('a stalled dispatch is missing even if its initialized token counters are integers',async()=>{
  const executor=async req=>{
    const reply=await require('./fixtures/fake-repository-executor')(req);
    fs.mkdirSync(req.attemptDir,{recursive:true});
    return {...reply,ok:false,output:null,error_class:'stall',usage:zero,turns:0};
  };
  const r=await reviewRepository({...opts,executor,maxCalls:1});
  assert.equal(r.usage.calls,1);
  assert.equal(r.usage.missing,1);
  assert.equal(r.usage.by_status.no_turn,1);
  assert.equal(r.usage.input_tokens,0);
  assert.notEqual(r.status,'EXECUTED_PASS');
  assert.match(fs.readFileSync(path.join(r.dir,'report.md'),'utf8'),/lower bound/i);
});

test('zero, missing usage, partial fields, incomplete last turn and multiple completed turns are distinct',()=>{
  const partials=Object.keys(zero).map(name=>{
    const u={...zero}; delete u[name];
    return meter(start,end(u));
  });
  const incomplete=meter(start,end({...zero,input_tokens:23}),start);
  const many=meter(start,end({...zero,input_tokens:4}),start,end({...zero,output_tokens:9}));
  const missing=meter(start,end(undefined));
  assert.deepEqual(missing.usage_events,{started:1,completed:1,reported:0});
  assert.deepEqual(many.usage_events,{started:2,completed:2,reported:2});
  const rec=[meter(start,end(zero)),many,incomplete,missing,meter(start),...partials];
  const use=repositoryUsage({a:rec.slice(0,3),b:rec.slice(3)});
  assert.equal(use.calls,9);
  assert.equal(use.missing,7);
  assert.equal(use.by_status.complete,2);
  assert.equal(use.by_status.no_usage,1);
  assert.equal(use.by_status.partial,5);
  assert.equal(use.by_status.no_turn,1);
  assert.equal(use.input_tokens,27);
  assert.equal(use.output_tokens,9);
  assert.equal(use.completed_turns,9);
  assert.equal(use.reported_turns,8);
});

test('invalid telemetry does not subtract tokens or count strings as observed usage',()=>{
  const sample=meter(start,end({...zero,input_tokens:50}),start,end({...zero,input_tokens:-7,output_tokens:'42'}));
  assert.equal(sample.usage.input_tokens,50);
  assert.equal(sample.usage.output_tokens,0);
  assert.deepEqual(new Set(sample.missing_usage),new Set(['input_tokens','output_tokens']));
});

test('cancelling before dispatch leaves work open and uses zero calls',async()=>{
  let calls=0;
  const controller=new AbortController();
  controller.abort();
  const r=await reviewRepository({...opts,signal:controller.signal,executor:scriptedExecutor(p=>{
    calls++;return JSON.stringify(answer(p));
  })});
  assert.equal(calls,0);
  assert.equal(r.usage.calls,0);
  assert.equal(r.usage.not_dispatched,1);
  assert.equal(r.usage.missing,0);
  assert.notEqual(r.status,'EXECUTED_PASS');
  assert.equal(r.checks[0].verdict,'not_answered');
});

test('diagnostics distinguish coordinates, ambiguity, content and unresolved rows without retaining source text',()=>{
  const lines=['  private-marker','duplicate','duplicate','other'];
  const job={unit:'U1',ranges:[{id:'R1',start:40,end:43,lines}]};
  const row={id:'R1',verdict:'reviewed',note:'reviewed',line:43,quote:lines[0]};
  for (const [delta,code] of [
    [{},'LINE_UNIQUE'], [{quote:'duplicate'},'LINE_AMBIGUOUS'], [{quote:'private-marker'},'QUOTE_WHITESPACE'],
    [{quote:'foreign text'},'QUOTE_TEXT'], [{quote:''},'EVIDENCE_EMPTY'], [{id:'R2'},'EVIDENCE_RANGE']
  ]) {
    const issues=[];
    const errors=validateRepositoryPacket({unit:'U1',rows:[{...row,...delta}],findings:[]},job,issues);
    assert.ok(errors.length);
    assert.ok(issues.some(q=>q.code===code && q.at==='rows[0]'),code);
    assert.doesNotMatch(JSON.stringify(issues),/private-marker/);
  }
  const issues=[];
  assert.deepEqual(validateRepositoryPacket({unit:'U1',rows:[{...row,verdict:'cannot_determine',line:0,quote:''}],findings:[]},job,issues),[]);
  assert.ok(issues.some(d=>d.code==='CONTEXT_GAP'));
});

test('provider, syntax and location diagnostics survive a resumed job without billing a missing assessment',async()=>{
  const executor=scriptedExecutor((prompt,req,i)=>{
    if (i===0) return '{';
    const packet=answer(prompt);
    if(i===1) packet.rows[0].line=2;
    return JSON.stringify(packet);
  });
  const first=await reviewRepository({...opts,executor,maxCalls:3});
  assert.equal(first.usage.calls,3);
  assert.equal(first.usage.not_dispatched,1);
  const resumed=await reviewRepository({...opts,executor,continueFrom:first.id,maxCalls:1});
  assert.equal(resumed.usage.calls,4);
  assert.equal(resumed.usage.not_dispatched,0);
  assert.equal(resumed.usage.missing,0);
  const rec=JSON.parse(fs.readFileSync(path.join(resumed.dir,'review','revisions',resumed.context_id,'receipts.json')));
  const [syntax,line]=rec['repository/U1.json'];
  assert.equal(syntax.repository_issues[0].code,'JSON_SYNTAX');
  assert.deepEqual(line.repository_issues[0],{at:'rows[0]',code:'LINE_UNIQUE',in_range:false});
});
