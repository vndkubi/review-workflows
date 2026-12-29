'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');
process.env.ARW_RUNS_DIR = tmpDir('rv-web-');
process.env.ARW_REPOS_FILE = path.join(process.env.ARW_RUNS_DIR, 'repos.json');
process.env.ARW_ENV_FILE = path.join(process.env.ARW_RUNS_DIR, 'none.env');
fs.writeFileSync(process.env.ARW_REPOS_FILE, JSON.stringify({ repos: { 'acme/shop': { checkout: process.env.ARW_RUNS_DIR } } }));
const { createServer } = require('../src/web/server');
const { prDir } = require('../src/lib/runs');
const { writeJsonAtomic, sha256File } = require('../src/lib/util');

test('AT30–31: only explicit single Start, no automatic job and no remote mutation', async t => {
  const jobs = [];
  const token = 'q'.repeat(48);
  const queue = { list: () => jobs, enqueue: job => { jobs.push(job); return job; } };
  let mutations = 0;
  const server = createServer({ port: 0, token, queue, githubApi: () => { mutations++; } });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/api/';
  const post = (route, payload) => fetch(url + route, { method:'POST', headers:{ 'x-arw-token':token, 'Content-Type':'application/json' }, body:JSON.stringify(payload) });
  const body = { reviewer:true, repo:'acme/shop', pr:7, requestId:'b'.repeat(32), minutes:15, maxCalls:21 };
  assert.equal((await post('reviews/batch', { ...body, prs:'7,8' })).status,400);
  for (const invalid of [{ pr:'7,8' },{ skipSeams:true },{ refresh:true },{ maxCalls:0 },{ inputBudget:0 },{ inputBudget:1.1 },{ requestId:'../' }])
    assert.equal((await post('reviews', { ...body, ...invalid })).status,400);
  assert.equal(jobs.length,0);
  assert.equal((await post('reviews', body)).status,200);
  assert.equal((await post('reviews', body)).status,200);
  assert.equal((await post('reviews', { ...body, minutes:20 })).status,409);
  assert.equal(jobs.length,1);
  assert.deepEqual(jobs[0].args, ['review','--repo','acme/shop','--pr','7','--reviewer','--request-id',body.requestId,'--workers','2','--max-calls','21','--minutes','15']);
  const id = jobs[0].target.id;
  for (const op of ['publish','validate','feedback','findings/one/reject'])
    assert.equal((await post('prs/' + id + '/' + op, {})).status,409);
  assert.equal((await fetch(url + 'prs/' + id + '/publish-preview')).status,409);
  assert.equal(jobs.length,1);
  assert.equal(mutations,0);
  assert.equal((await post('reviews',{...body, inputBudget:1000})).status,409);
  assert.equal((await post('reviews',{...body, pr:8, requestId:'d'.repeat(32), inputBudget:1000})).status,200);
  assert.deepEqual(jobs[1].args.slice(-2),['--input-budget','1000']);
  const next={...body,requestId:'e'.repeat(32),continueFrom:body.requestId,inputBudget:25000};
  for(const inputBudget of [0,1.1,100000001])
    assert.equal((await post('reviews',{...next,inputBudget})).status,400);
  assert.equal((await post('reviews',{...next,minutes:undefined})).status,400);
  assert.equal((await post('reviews',next)).status,200);
  assert.deepEqual(jobs[2].args.slice(-4),['--continue-from',body.requestId,'--input-budget','25000']);
  const study={reviewer:true,repo:'acme/shop',pr:9,requestId:'f'.repeat(32),study:'B7.1',workers:4};
  for(const patch of [{study:'B7.6'},{unbounded:true,maxCalls:32},{ticket:'ABC-1'},{unbounded:true,study:undefined}])
    assert.equal((await post('reviews',{...study,...patch})).status,400);
  assert.equal((await post('reviews',{...study,unbounded:true})).status,200);
  assert.deepEqual(jobs[3].args.slice(-5),['--workers','4','--study','B7.1','--unbounded']);
  assert.ok(!jobs[3].args.includes('--minutes'));
  assert.equal((await post('reviews',{...study,pr:10,requestId:'c'.repeat(32)})).status,200);
  assert.deepEqual(jobs[4].args.slice(-6),['--study','B7.1','--max-calls','32','--minutes','30']);
  assert.equal((await post('reviews',{...study,pr:11,requestId:'1'.repeat(32),study:'B7.2',unbounded:true})).status,200);
  assert.deepEqual(jobs[5].args.slice(-5),['--workers','4','--study','B7.2','--unbounded']);
  assert.equal((await post('reviews',{...study,pr:12,requestId:'2'.repeat(32),study:'B7.3',unbounded:true})).status,200);
  assert.deepEqual(jobs[6].args.slice(-5),['--workers','4','--study','B7.3','--unbounded']);
  assert.equal((await post('reviews',{...study,pr:13,requestId:'3'.repeat(32),study:'B7.4',unbounded:true})).status,200);
  assert.deepEqual(jobs[7].args.slice(-5),['--workers','4','--study','B7.4','--unbounded']);
  assert.equal((await post('reviews',{...study,pr:14,requestId:'4'.repeat(32),study:'B7.5',unbounded:true})).status,200);
  assert.deepEqual(jobs[8].args.slice(-5),['--workers','4','--study','B7.5','--unbounded']);
  assert.equal((await post('reviews',{...study,pr:15,requestId:'5'.repeat(32),study:'B7.5.1',unbounded:true})).status,200);
  assert.deepEqual(jobs[9].args.slice(-5),['--workers','4','--study','B7.5.1','--unbounded']);
});

test('AT32: unbound historical data remains readable and cannot be approved as a new report', () => {
  const dir = prDir('acme/shop', 42);
  const id = 'a'.repeat(16);
  const v = { context_id:id, context_digest:'b'.repeat(64), status:'EXECUTED_PASS', complete:true, findings:[], jobs:[], items:[], gaps:[] };
  const file = path.join(dir,'review','revisions',id,'validation.json');
  writeJsonAtomic(file,v);
  writeJsonAtomic(path.join(dir,'review','context.json'), { context_id:id, context_digest:v.context_digest });
  writeJsonAtomic(path.join(dir,'run.json'), { identity:{ repo:'acme/shop', pr:42, title:'History' }, phases:{} });
  const before = sha256File(file);
  const detail = require('../src/web/data').prDetail('acme__shop__42');
  assert.equal(detail.legacyUnbound,true);
  const { recordGate } = require('../src/lib/runs');
  assert.throws(() => recordGate(dir,'REVIEW','approved',{ expected:detail.gate.version }), /unbound/);
  assert.equal(fs.existsSync(path.join(dir,'gates','REVIEW.json')),false);
  assert.equal(sha256File(file),before);
});

test('an unfinished partial session only exposes matching packet receipts as preliminary', async () => {
  const repo='acme/shop', pr=73, requestId='e'.repeat(32);
  const s=require('../src/lib/reviewer-session');
  const id='acme__shop__73~'+requestId;
  const data=require('../src/web/data');
  const {dir}=await s.start({repo,pr,requestId},{},async (session,dir)=>{
    const ctx={context_id:'d'.repeat(16),context_digest:'d'.repeat(64)};
    writeJsonAtomic(path.join(dir,'review/context.json'),ctx);
    const rev=path.join(dir,'review/revisions',ctx.context_id);
    const packet='packets/technical/T1.json';
    writeJsonAtomic(path.join(rev,packet),{unit_id:'T1',role:'technical',context_digest:ctx.context_digest,
      findings:[{id:'T1-technical-F1',severity:'P3',title:'provisional'}]});
    writeJsonAtomic(path.join(rev,'receipts.json'),{[packet]:[{output_sha256:sha256File(path.join(rev,packet))}]});
    return {status:'partial',reason:'INPUT_BUDGET'};
  });
  const read=()=>data.prDetail(id,'findings');
  const d=read();
  assert.equal(d.validation,null);
  assert.equal(d.reviewer.writable,false);
  assert.equal(d.preliminary.findings[0].state,'preliminary');
  const file=path.join(dir,'review/revisions','d'.repeat(16),'packets/technical/T1.json');
  fs.appendFileSync(file,' ');
  assert.equal(read().preliminary.findings.length,0);
  assert.equal(data.prLiveFindings(id).packets,0);
});
test('record study progress counts checkpoints and active labels separately from validated jobs',()=>{
  const id='acme__shop__815~'+'c'.repeat(32);
  const {dir}=require('../src/web/data').prDirFromId(id);
  const ctx={context_id:'d'.repeat(16),context_digest:require('../src/lib/util').sha256Value({})};
  const rev=path.join(dir,'review/revisions',ctx.context_id);
  const write=(name,body)=>writeJsonAtomic(path.join(dir,name+'.json'),body);
  const unit={id:'T1',kind:'technical',roles:['technical'],study:'B7.1',chunks:[{paths:['a.ts'],lines:1}],
    covers:['file:a.ts'],checks:['CK-TS-1'],impacts:[]};
  write('run',{reviewer:{study:'B7.1'},review:{units:[unit]}});
  write('session',{study:'B7.1',unbounded:true,maxCalls:null,workers:4,started:new Date().toISOString()});
  write('ledger',{calls:[{label:'T1-b7-2',status:'reserved'}]});
  write('review/context',ctx);
  writeJsonAtomic(path.join(rev,'context.json'),ctx);
  writeJsonAtomic(path.join(rev,'b7/T1.1.json'),{records:[{kind:'file',value:{id:'file:a.ts',disposition:'unverified'}}],pending:[],rejected:[]});
  const p=require('../src/web/insights').prProgress(id,{active:true});
  assert.equal(p.done_units,0);
  assert.deepEqual(p.recordWork,{saved:1,total:2,files:1,callers:0,checks:1,counts:{file:1}});
  assert.deepEqual(p.runningLabels,['T1-b7-2']);
  assert.equal(p.study,'B7.1');
});

test('B7.5 is selectable for both workflows and unresolved checks surface before approval',()=>{
  const ui=fs.readFileSync(path.resolve(__dirname,'../src/web/public/app.js'),'utf8');
  assert.equal(ui.match(/value:'B7\.5'/g)?.length,2);
  assert.equal(ui.match(/value:'B7\.5\.1'/g)?.length,2);
  assert.match(ui,/Unresolved checks/);
  assert.match(ui,/d\.unresolvedChecks/);
});

test('continuation confirms a fresh input limit and preserves the previous default',async()=>{
  const ui=fs.readFileSync(path.resolve(__dirname,'../src/web/public/app.js'),'utf8');
  const formCode=ui.slice(ui.indexOf('function continuationForm('),ui.indexOf('function reviewerStatus('));
  const requests=[],questions=[];
  let accept=false,submit,fields;
  const render=require('node:vm').runInNewContext(formCode+'\ncontinuationForm',{
    isDemoMode:()=>false,crypto:require('node:crypto'),
    confirm:q=>{ questions.push(q); return accept; },
    startJob:async()=>{},api:(verb,url,data)=>requests.push(data),
    h(tag,props){
      if(tag==='form') submit=props.onsubmit;
      if(tag==='input') return fields[props['aria-label']]={value:'',...props};
      return {};
    }
  });
  const data={identity:{repo:'acme/shop',pr:7},reviewer:{progress:{},at:'now',id:'a'.repeat(32),status:'partial'}};
  const event={preventDefault(){}};
  for(const [prior,chosen] of [[20000,25000],[20000,20000],[undefined,undefined],[undefined,25000]]){
    fields={};
    render({...data,reviewUsage:{inputBudget:prior}});
    const input=fields['Input token budget'];
    assert.ok(input);
    assert.equal(String(input.value),String(prior??''));
    assert.equal(Boolean(input.required),prior!=null);
    assert.equal(input.max,100000000);
    fields['New call limit'].value='100';
    fields['New minutes'].value='120';
    input.value=String(chosen??'');
    accept=false;
    await submit(event);
    assert.equal(requests.length,0);
    assert.ok(questions.at(-1).includes(chosen ? String(chosen) : 'no input token limit'));
    accept=true;
    await submit(event);
    assert.equal(requests.length,1);
    const req=requests.pop();
    assert.equal(req.inputBudget,chosen);
    assert.equal(req.continueFrom,data.reviewer.id);
    assert.equal(req.maxCalls,100);
    assert.equal(req.minutes,120);
  }
  assert.equal(render({...data,reviewer:{...data.reviewer,historical:true}}),null);
});

test('a Reviewer session distinguishes zero cached input from an unreported cache counter', () => {
  const {reviewerMetrics}=require('../src/web/reviewer-metrics');
  const dir=tmpDir('rv-cache-');
  writeJsonAtomic(path.join(dir,'session.json'),{started:'2026-01-01T00:00:00Z'});
  const ledger = (calls, active=false) => {
    writeJsonAtomic(path.join(dir,'ledger.json'),{calls});
    return reviewerMetrics(dir,active);
  };
  const full={input_tokens:20,output_tokens:3,cached_input_tokens:0};
  assert.equal(ledger([{usage:full}]).cacheKnown,true);
  const hit={usage:{...full,cached_input_tokens:15}};
  assert.equal(ledger([hit,{usage:full}]).cached,15);
  for(const bad of [{missingInput:true,usage:full},{usage:full,missing_usage:['cached_input_tokens']},
    {usage:full,turns:0},{usage:full,usage_events:{started:2,completed:1,reported:1}},
    {usage:{input_tokens:20,output_tokens:3}},{usage:{...full,cached_input_tokens:21}},
    {usage:{...full,cached_input_tokens:-1}},{usage:{...full,input_tokens:'20'}},
    {usage:{...full,input_tokens:Number.MAX_SAFE_INTEGER}},{status:'reserved'}]) {
    assert.equal(ledger([hit,bad],true).cacheKnown,false);
  }
});
