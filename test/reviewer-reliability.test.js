'use strict';
// Seen on appsmithorg/appsmith#21720 and #42390: text in ID arrays,
// a third attempt stopped unrelated work, and W3 queue closed W1 early.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {tmpDir} = require('./helpers');
process.env.ARW_RUNS_DIR = tmpDir('isolated-review-');
const {limits} = require('../src/lib/reviewer-session');
const {acquire} = require('../src/lib/review-owner');
const {normalizeReviewerLinks} = require('../src/lib/evidence-format');
const {reviewSteps,prProgress} = require('../src/web/insights');
const {writeJsonAtomic} = require('../src/lib/util');

const unit={evidence_contract:{mode:'required',refs:[{id:'EG-abc',path:'a.js',line:5}]}};
const prose='A resize is reverted on the next frame';
function packet(){
  return {findings:[{id:'T1-technical-F1',title:'Keep this claim',evidence:[{kind:'code',path:'a.js',start_line:1,end_line:1,quote:'x'}],
    evidence_links:{graph_status:'PARTIAL',supports:[prose],counter_evidence:['The previous branch already had a guard'],
      sources:[{evidence_index:0,role:'counter'}],limitations:['No matching graph location']}}]};
}
test('preserve prose by original channel only when graph has no candidate',()=>{
  const a=packet(),b=packet();
  assert.equal(normalizeReviewerLinks(a,unit).length,1);
  const links=a.findings[0].evidence_links;
  assert.deepEqual(links.supports,[]);
  assert.deepEqual(links.counter_evidence,[]);
  assert.deepEqual(links.limitations,['No matching graph location','Unlinked supports: '+prose,'Unlinked counter_evidence: The previous branch already had a guard']);
  assert.deepEqual(links.sources,b.findings[0].evidence_links.sources);
  a.findings[0].evidence_links=b.findings[0].evidence_links;
  assert.deepEqual(a,b);
});
test('no invented support, silent deletion of IDs or weakening of conflicting evidence',()=>{
  for(const edit of [f=>f.evidence[0].start_line=f.evidence[0].end_line=5,
    ...['EG-abc','EG-wrong','@8','not-an-id','See EG-abc at the relevant line'].map(id=>f=>f.evidence_links.supports.push(id)),
    f=>f.evidence_links.graph_status='LINKED',f=>f.evidence_links.limitations=[]]){
    const a=packet();edit(a.findings[0]);const before=structuredClone(a);
    assert.deepEqual(normalizeReviewerLinks(a,unit),[]);
    assert.deepEqual(a,before);
  }
});

test('ledger tolerates a transient Windows rename conflict and persists a stop once', async t => {
  const fs = require('node:fs');
  const dir=tmpDir('rv-rename-'), lease=acquire(dir,'test');
  const b=limits({nonce:lease.owner.nonce,maxCalls:1,workUntil:Date.now()+50000},dir);
  const rename=fs.renameSync;
  let writes=0, blocked=0;
  t.mock.method(fs,'renameSync',(from,to)=>{
    if (to===path.join(dir,'ledger.json')) {
      if (!blocked++) throw Object.assign(Error('sharing violation'),{code:'EPERM'});
      writes++;
    }
    return rename(from,to);
  });
  try {
    await b.invoke('T1',async()=>({ok:true,usage:{input_tokens:7}}),{});
    assert.equal(b.check('T2'),'BUDGET_EXHAUSTED');
    const before=writes;
    assert.equal(b.check('T3'),'BUDGET_EXHAUSTED');
    assert.equal(writes,before);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,'ledger.json'),'utf8')),JSON.parse(JSON.stringify(b.ledger)));
    assert.equal(fs.readdirSync(dir).filter(x=>x.endsWith('.tmp')).length,0);
  } finally {lease.release()}
});

test('persistent ledger failure prevents dispatch, never consumes a second model attempt', async t => {
  const fs=require('node:fs');
  const dir=tmpDir('rv-locked-'),lease=acquire(dir,'test');
  const b=limits({nonce:lease.owner.nonce,maxCalls:2,workUntil:Date.now()+50000},dir);
  let sent=0;
  const rename=fs.renameSync;
  t.mock.method(fs,'renameSync',(from,to)=>{
    if(to===path.join(dir,'ledger.json')) throw Object.assign(Error('permanent lock'),{code:'EPERM'});
    return rename(from,to);
  });
  try {
    await assert.rejects(b.invoke('T1',async()=>{sent++},{}),/permanent lock/);
    assert.equal(sent,0);
    assert.equal(fs.readdirSync(dir).filter(x=>x.endsWith('.tmp')).length,0);
  } finally {lease.release()}
});
test('a spent repair is local and only the global budget prevents a new job',async()=>{
  const dir=tmpDir('rv-local-'),lease=acquire(dir,'test');
  const b=limits({nonce:lease.owner.nonce,maxCalls:3,workUntil:Date.now()+50000},dir);
  const send=label=>b.invoke(label,async()=>({ok:true,usage:{input_tokens:7}}),{});
  try {
    await send('T2');await send('T2');
    await assert.rejects(send('T2'),/NO_PROGRESS/);
    assert.equal(b.ledger.stop,null);
    await send('T3');await assert.rejects(send('T4'),/BUDGET_EXHAUSTED/);
    assert.deepEqual(b.ledger.calls.map(c=>c.label),['T2','T2','T3']);
  }finally{lease.release()}
});
test('token admission includes preflight and outstanding reservations, unknown usage stops dispatch',async()=>{
  for(const amount of [null,75]){
    const dir=tmpDir('rv-input-'),lease=acquire(dir,'test');
    const b=limits({nonce:lease.owner.nonce,maxCalls:12,inputBudget:100,workUntil:Date.now()+50000},dir);
    try{
      await b.invoke('preflight',async()=>({ok:true,usage:amount==null?null:{input_tokens:amount}}),{});
      let done;
      if(amount) {
        const inFlight=b.invoke('A',()=>new Promise(r=>{done=r}),{prompt:'x'.repeat(48)});
        assert.equal(b.check('B',13),'INPUT_BUDGET');
        done({ok:true,usage:{input_tokens:28}});await inFlight;
      }
      assert.equal(b.check('C',1),amount?'INPUT_BUDGET':'USAGE_UNKNOWN');
    }finally{lease.release()}
  }
});
test('streaming a rebuttal does not finish W1, terminal UI counts no running workers',()=>{
  const run={phases:{batch:{status:'RUNNING'}}};
  const driverLog=['batch start context=a workers=2','W1 2 job(s)','start T1-technical attempt=1 mode=full',
    'accepted T1-technical','start T2-technical attempt=1 mode=full','W3 stream queued rebuttal-T1-technical-F1']
    .map(m=>'2026-12-17T00:00:00Z pid=1 '+m).join('\n');
  const steps=active=>reviewSteps({run,driverLog,active,jobStatus:active?'running':'failed'});
  assert.equal(steps(true).find(s=>s.id==='W1').state,'running');
  assert.equal(steps(false).find(s=>s.id==='W1').state,'failed');
  assert.ok(!steps(false).some(s=>s.state==='running'||s.detail.includes('1 running')));
});
test('reviewer progress counts preflight and running reservations and stops the clock at receipt',()=>{
  const id='b'.repeat(32),dir=path.join(process.env.ARW_RUNS_DIR,'prs','acme__shop__7','reviewer','attempts',id);
  const save=(name,x)=>writeJsonAtomic(path.join(dir,name+'.json'),x);
  save('session',{id,started:'2026-12-17T00:00:00Z',maxCalls:32,inputBudget:8000});
  save('run',{phases:{batch:{status:'RUNNING',at:'2026-12-17T00:01:40Z'}}});
  save('ledger',{calls:[{label:'preflight',status:'returned',usage:{input_tokens:40,output_tokens:4}},{label:'T1',status:'reserved'}]});
  const read=active=>prProgress('acme__shop__7~'+id,{active,jobStatus:active?'running':'failed',finishedAt:active?undefined:'2026-12-17T00:02:00Z'});
  const live=read(true);assert.deepEqual([live.calls,live.tokens_in,live.tokens_out,live.inflight],[2,40,4,1]);
  const end=read(false);assert.equal(end.inflight,0);assert.equal(end.elapsed_ms,120000);assert.equal(end.missing_usage,1);
});

test('admission uses observed first-pass usage and rejects incomplete provider counts', async () => {
  for (const missing of [false,true]) {
    const dir=tmpDir('rv-estimate-'),lease=acquire(dir,'test');
    const b=limits({nonce:lease.owner.nonce,maxCalls:12,inputBudget:100,workUntil:Date.now()+50000},dir);
    try {
      await b.invoke('T1-technical',async()=>({ok:true,usage:{input_tokens:60},missing_usage:missing?['input_tokens']:[]}),{});
      if (!missing) assert.equal(b.check('T1-technical',5),null);
      assert.equal(b.check('T2-technical',5),missing?'USAGE_UNKNOWN':'INPUT_BUDGET');
    } finally {lease.release()}
  }
});
