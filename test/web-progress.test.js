'use strict';
// What the dashboard shows while a review runs: one state per pipeline step,
// read from run.json and the driver log of the latest batch; and logs that
// stay readable (with stack traces) after a job ends.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-progress-runs-');

const { reviewSteps } = require('../src/web/insights');

const line = (msg, t = '10:00:00') => `2026-10-17T${t}.000Z pid=1 ${msg}`;
const state = (steps) => Object.fromEntries(steps.map((s) => [s.id, s.state]));

test('driver failures keep the whole label and a later attempt supersedes them', () => {
  const { parseDriverLog } = require('../src/web/insights');
  const start = line('start P0-technical attempt=1 mode=full');
  for (const [msg, detail] of [
    ['invalid JSON P0-technical', 'invalid JSON'],
    ['process failure P0-technical: code: 1', 'code: 1'],
    ['blocked P0-technical: quota', 'quota'],
    ['stopped P0-technical before dispatch: budget', 'before dispatch: budget'],
  ]) {
    const log = start+'\n'+line(msg);
    const failed = parseDriverLog(log).jobs;
    assert.equal(failed.length, 1);
    assert.equal(failed[0].label, 'P0-technical');
    assert.equal(failed[0].state, 'failed');
    assert.equal(failed[0].error, detail);
    const [{state,attempt,error}] = parseDriverLog(log+'\n'+line('start P0-technical attempt=2 mode=repair')+'\n'+line('accepted P0-technical')).jobs;
    assert.deepEqual([state,attempt,error], ['accepted',2,undefined]);
  }
});

test('an accepted plain draft does not mark a failed technical pass green', () => {
  const run = {phases:{batch:{status:'EXECUTED_FAIL'}}};
  const driverLog = ['batch start context=abc workers=1','W1 1 job(s)','start P0-plain attempt=1 mode=full',
    'accepted P0-plain','start P0-technical attempt=4 mode=fresh','invalid JSON P0-technical',
    'W2 0 seam, 0 flow job(s)','batch done'].map(s=>line(s)).join('\n');
  const w1=reviewSteps({run,driverLog}).find(s=>s.id==='W1');
  assert.equal(w1.state,'warn');
  assert.match(w1.detail,/Draft: 1 accepted/);
  assert.match(w1.detail,/Packets: 1 failed/);
  assert.equal(require('../src/web/insights').parseDriverLog(
    [line('start T1-technical attempt=1 mode=full'),line('batch done')].join('\n')).jobs[0].state,'unfinished');
});

test('standard progress counts cached input across all review attempts only when complete', () => {
  const { prProgress } = require('../src/web/insights');
  const id='acme__demo__4824', dir=path.join(process.env.ARW_RUNS_DIR,'prs',id,'review');
  const rev=path.join(dir,'revisions','abc');
  fs.mkdirSync(rev,{recursive:true});
  fs.writeFileSync(path.join(dir,'context.json'),JSON.stringify({context_id:'abc'}));
  const row=(input_tokens,cached_input_tokens)=>({usage:{input_tokens,cached_input_tokens,output_tokens:0}});
  function cached(...rows) {
    fs.writeFileSync(path.join(rev,'receipts.json'),JSON.stringify({packet:rows}));
    return prProgress(id,{active:true}).cached_input;
  }
  assert.equal(cached(row(80,40),{...row(20,20),mode:'repair'}),60);
  assert.equal(cached(row(1,0)),0);
  assert.equal(cached(row(0,0)),0);
  assert.equal(cached(),null);
  for (const r of [row(3),row(3,4),row(1,-1),row(2,0.5),row(null,0),
    {...row(3,1),missing_usage:['cached_input_tokens']},{...row(3,0),turns:0},
    row(Number.MAX_SAFE_INTEGER,0)]) assert.equal(cached(row(10,1),r),null);
});

test('standard progress counts incomplete receipts once and keeps known fields independently', () => {
  const { prProgress } = require('../src/web/insights');
  const id='acme__demo__4823', dir=path.join(process.env.ARW_RUNS_DIR,'prs',id,'review');
  const rev=path.join(dir,'revisions','abc');
  fs.mkdirSync(rev,{recursive:true});
  fs.writeFileSync(path.join(dir,'context.json'),JSON.stringify({context_id:'abc'}));
  const row=(input_tokens,output_tokens,extra={})=>({usage:{input_tokens,output_tokens},...extra});
  function check(rows, expected) {
    fs.writeFileSync(path.join(rev,'receipts.json'),JSON.stringify({packet:rows}));
    const r=prProgress(id,{active:true});
    assert.deepEqual([r.calls,r.tokens_in,r.tokens_out,r.missing_usage,r.missing_input,r.missing_output],expected);
  }
  check([], [0,0,0,0,0,0]);
  check([row(0,0)], [1,0,0,0,0,0]);
  check([{},row(30,9,{turns:0})], [2,0,0,2,2,2]);
  check([row(10,2),row(null,1),row(0,null)], [3,10,3,2,1,1]);
  check([row(20,2,{missing_usage:['input_tokens']}),row(1,9,{missing_usage:['output_tokens']})], [2,1,2,2,1,1]);
  check([row(-1,2),row(0,0.5),row(3,1,{missingInput:true})], [3,0,3,3,2,1]);
  check([row(3,2,{usage_events:{started:2,completed:1,reported:1}})], [1,0,2,1,1,0]);
  check([row(Number.MAX_SAFE_INTEGER,1),row(1,0)], [2,null,1,0,0,0]);
});

test('a finished CLI batch cannot still be repairing or have a remaining time estimate', () => {
  const { prProgress } = require('../src/web/insights');
  const id='acme__demo__962395', dir=path.join(process.env.ARW_RUNS_DIR,'prs',id,'review');
  const rev=path.join(dir,'revisions','abc');
  fs.mkdirSync(rev,{recursive:true});
  const save=(file,value)=>fs.writeFileSync(file,JSON.stringify(value));
  save(path.join(dir,'..','run.json'),{phases:{batch:{status:'EXECUTED_FAIL'}},
    review:{units:[{id:'P0',roles:['technical']},{id:'T2',roles:['business']}]}});
  save(path.join(dir,'context.json'),{context_id:'abc'});
  save(path.join(rev,'receipts.json'),{'packets/technical/P0.json':[{elapsed_ms:44000}]});
  save(path.join(rev,'jobs.json'),{'P0/technical':{status:'EXECUTED_FAIL',at:'2026-10-17T10:00:01.000Z',errors:['invalid JSON at position 696']}});
  const log=path.join(dir,'driver.log');
  fs.writeFileSync(log,['batch start context=abc workers=1','W1 2 job(s)',
    'start P0-technical attempt=4 mode=fresh','invalid JSON P0-technical',
    'start T2-business attempt=1 mode=full','rejected T2-business: bad packet','batch done'].map(s=>line(s)).join('\n'));
  const p=prProgress(id);
  assert.equal(p.eta_ms,null);
  assert.deepEqual(p.units.map(u=>u.live),['failed','failed']);
  assert.equal(p.units[0].error,'invalid JSON at position 696');
  assert.doesNotMatch(p.steps.find(s=>s.id==='W1').detail,/running|being repaired/);
  fs.appendFileSync(log,'\n'+line('batch start context=abc workers=1')+'\n'+line('start P0-technical attempt=5 mode=repair'));
  const q=prProgress(id,{active:true});
  assert.equal(q.units[0].live,'running');
  assert.ok(q.eta_ms>0);
});

test('steps of a review that is in W1, with an older batch in the same log', () => {
  const run = { phases: { prepare: { status: 'EXECUTED_PASS' }, ticket: { status: 'EXECUTED_PASS', ticket: 'PRSHOP-7', intent: 'unconfirmed', items: 9 }, plan: { status: 'EXECUTED_PASS', units: 4 }, freeze: { status: 'EXECUTED_PASS' }, batch: { status: 'RUNNING' } } };
  const log = [
    line('batch start context=old workers=4', '09:00:00'), line('W1 2 job(s)'), line('W2 0 seam job(s)'), line('W3 1 cluster(s) need a rebuttal'), line('start synthesis attempt=1 mode=full'), line('accepted synthesis'), line('batch done'),
    line('batch start context=new workers=4'), line('W1 6 job(s) (0 already valid)'),
    line('start B1-business attempt=1 mode=full'), line('accepted B1-business'), line('start B1-technical attempt=1 mode=full'), line('rejected B1-technical: $.findings[0]: bad quote'),
  ].join('\n');
  const steps = reviewSteps({ run, driverLog: log, active: true });
  assert.deepEqual(steps.map((s) => s.id), ['prepare', 'intent', 'plan', 'freeze', 'W1', 'W2', 'W3', 'W4', 'validate', 'report']);
  assert.deepEqual(state(steps), { prepare: 'done', intent: 'warn', plan: 'done', freeze: 'done', W1: 'running', W2: 'pending', W3: 'pending', W4: 'pending', validate: 'pending', report: 'pending' }, 'only the latest batch counts');
  const w1 = steps.find((s) => s.id === 'W1');
  assert.match(w1.detail, /6 job\(s\)/);
  assert.match(w1.detail, /1 accepted · 1 being repaired/);
  assert.match(steps.find((s) => s.id === 'intent').detail, /PRSHOP-7 · not confirmed · 9 items/);
});

test('steps of a finished review: skipped waves, a report', () => {
  const run = { phases: { prepare: { status: 'EXECUTED_PASS' }, ticket: { status: 'SKIPPED' }, plan: { status: 'EXECUTED_PASS' }, freeze: { status: 'EXECUTED_PASS' }, batch: { status: 'EXECUTED_PASS' } } };
  const log = [line('batch start context=c workers=4'), line('W1 4 job(s) (0 already valid)'), line('W2 0 seam job(s)'), line('batch done')].join('\n');
  const steps = reviewSteps({ run, driverLog: log, active: false, hasReport: true });
  assert.deepEqual(state(steps), { prepare: 'done', intent: 'skipped', plan: 'done', freeze: 'done', W1: 'done', W2: 'skipped', W3: 'skipped', W4: 'skipped', validate: 'done', report: 'done' });
});

test('a job that died marks the step it was in as failed; a review waiting for its intent says so', () => {
  const run = { phases: { prepare: { status: 'EXECUTED_PASS' }, ticket: { status: 'EXECUTED_PASS' }, plan: { status: 'EXECUTED_PASS' }, freeze: { status: 'EXECUTED_PASS' }, batch: { status: 'RUNNING' } } };
  const log = [line('batch start context=c workers=4'), line('W1 4 job(s) (0 already valid)'), line('W2 1 seam job(s)')].join('\n');
  const died = reviewSteps({ run, driverLog: log, active: false, jobStatus: 'failed' });
  assert.deepEqual([state(died).W1, state(died).W2, state(died).W3], ['done', 'failed', 'pending']);
  const waiting = reviewSteps({ run: { phases: { prepare: { status: 'EXECUTED_PASS' }, ticket: { status: 'AWAITING_INTENT', ticket: 'PRSHOP-8' } } }, driverLog: '', active: false });
  assert.equal(state(waiting).intent, 'waiting');
  assert.equal(state(waiting).plan, 'pending');
  const deriving = reviewSteps({ run: { phases: { prepare: { status: 'EXECUTED_PASS' }, ticket: { status: 'RUNNING', step: 'deriving the intent from the PR' } } }, driverLog: '', active: true });
  assert.deepEqual([state(deriving).intent, deriving.find((s) => s.id === 'intent').detail], ['running', 'deriving the intent from the PR']);
});

test('the driver log of a run can be read from the dashboard, the tail of it', () => {
  const data = require('../src/web/data');
  const { prDir } = require('../src/lib/runs');
  const dir = prDir('acme/shop', 3);
  fs.mkdirSync(path.join(dir, 'review'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ identity: { repo: 'acme/shop', pr: 3 }, phases: {} }));
  fs.writeFileSync(path.join(dir, 'review', 'driver.log'), `${'x'.repeat(300000)}\n${line('batch start context=c workers=4')}\n`);
  const log = data.prDriverLog('acme__shop__3');
  assert.ok(log.text.endsWith('batch start context=c workers=4\n'));
  assert.ok(log.text.length <= 200 * 1024 + 200, 'only the tail');
  assert.equal(log.truncated, true);
});

test('a job that exits 3 (AWAITING_INTENT) is awaiting, not failed', () => {
  const { JobQueue } = require('../src/web/jobs');
  const queue = new JobQueue();
  const job = { id: 'awaiting-1', status: 'running', args: ['review'] };
  queue.jobs.push(job);
  queue.finish(job, 3);
  assert.equal(job.status, 'awaiting');
  assert.equal(job.exit_code, 3);
  const failed = { id: 'failed-1', status: 'running', args: ['review'] };
  queue.jobs.push(failed);
  queue.finish(failed, 1);
  assert.equal(failed.status, 'failed');
});

test('a dashboard job that fails leaves its stack trace in the job log', async () => {
  const { JobQueue } = require('../src/web/jobs');
  const queue = new JobQueue();
  const job = queue.enqueue({ kind: 'validate', title: 'missing run', args: ['validate', '--repo', 'nobody/nothing', '--pr', '1'], target: null });
  const deadline = Date.now() + 60000;
  while (['queued', 'running'].includes(queue.get(job.id).status) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.equal(queue.get(job.id).status, 'failed');
  const text = queue.readLog(job.id, 0).text;
  assert.match(text, /^error: /m);
  assert.match(text, /^\s+at /m, 'ARW_DEBUG is on for dashboard jobs');
});

test('a cancelled or interrupted review never leaves a phantom running step', () => {
  const run = { phases: { batch: { status: 'RUNNING' } } };
  for (const jobStatus of ['cancelled','interrupted']) {
    for (const msg of ['', 'W1 3 job(s)', 'W3 1 cluster(s) need a rebuttal', 'start synthesis attempt=1 mode=full']) {
      const driverLog = [line('batch start context=c workers=4'), line(msg)].join('\n');
      const steps = reviewSteps({ run, driverLog, jobStatus });
      assert.ok(!steps.some(s=>s.state==='running'));
      assert.match(steps.find(s=>s.state==='failed')?.detail || '', new RegExp(jobStatus));
      if (msg) assert.ok(reviewSteps({run, driverLog, jobStatus, active:true}).some(s=>s.state==='running'));
    }
  }
  assert.equal(run.phases.batch.status,'RUNNING');
});

test('only reviews of this PR contribute to review progress', () => {
  const {reviewActivity} = require('../src/web/insights');
  const review = {kind:'review',status:'cancelled',target:{type:'pr',id:'p'},queued_at:'1'};
  const jobs = [review,...['publish','validate'].map(kind=>({...review,kind,status:'running',queued_at:'2'}))];
  assert.equal(reviewActivity(jobs,'p').jobStatus,'cancelled');
  assert.equal(reviewActivity(jobs,'p').active,false);
  assert.equal(reviewActivity([...jobs,{...review,queued_at:'3',status:'running'}],'p').active,true);
  assert.equal(reviewActivity(jobs,'q').jobStatus,undefined);
});

test('the dashboard progress indicator works without CSP-blocked inline styles', () => {
  const source = fs.readFileSync(path.join(__dirname,'../src/web/public/app.js'),'utf8');
  assert.match(source, /h\('progress', \{ class: 'prog-bar', value: pct, max: 100/);
});

test('a running CLI batch follows progress without a dashboard job or a cancel control', async () => {
  const source = fs.readFileSync(path.join(__dirname,'../src/web/public/app.js'),'utf8');
  const snippet = source.match(/function cliReviewPanel\(id, initial\) \{[\s\S]*?\n\}/);
  assert.ok(snippet);
  const timers = [];
  const progress = {phases:{batch:{status:'RUNNING',at:new Date(Date.now()-60000).toISOString()}}, steps:[{state:'running'}]};
  let start, poll, stopped, rendered, snapshot;
  const requests = [];
  const polling = source.match(/function pollVisible\([\s\S]*?\n\}/)[0];
  const panel = require('node:vm').runInNewContext(polling+'\n('+snippet[0]+')', {
    document:{hidden:false,addEventListener(){},removeEventListener(){}},
    h:()=>({isConnected:true}), state:{timers}, setInterval:fn=>{poll=fn;return 1;},
    clearInterval:id=>{stopped=id;}, queueMicrotask:fn=>{start=fn;}, render:()=>{rendered=true;},
    api:async(method,url)=>{
      requests.push([method,url]);
      return url.endsWith('/log') ? {text:'started'} : {...progress,phases:{batch:{status:'EXECUTED_PASS'}}};
    },
    prProgressView:async(id,p)=>{snapshot=p;return [];}, stepsView:()=>[], putProgress:()=>{},
  });
  assert.equal(panel('p',{...progress,steps:[{state:'failed'}]}),null);
  assert.equal(panel('p',{...progress,phases:{batch:{status:'EXECUTED_PASS'}}}),null);
  assert.equal(timers.length,0);
  assert.ok(panel('p',progress));
  assert.equal(timers.length,1);
  await start();
  assert.ok(snapshot.elapsed_ms>=60000);
  await poll();
  assert.deepEqual(requests,[['GET','/api/prs/p/log'],['GET','/api/prs/p/progress']]);
  assert.equal(stopped,1);
  assert.equal(rendered,true);
});
