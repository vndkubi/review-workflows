'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, sh, write } = require('./helpers');

const base = tmpDir('arw-web-repository-');
process.env.ARW_RUNS_DIR = path.join(base,'runs');
process.env.ARW_REPOS_FILE = path.join(base,'repos.json');
process.env.ARW_ENV_FILE = path.join(base,'unused');
process.env.ARW_EXECUTOR_MODULE = require.resolve('./fixtures/fake-repository-executor');
const { createServer } = require('../src/web/server');
const { JobQueue } = require('../src/web/jobs');
const store = require('../src/lib/repository-store');

test('repository UI requires a mapped preview, binds a paid request to it once and displays partial and resumed results', async t => {
  const root = path.join(base,'app');
  write(root,'src/main.go','writeTwice("<marker>")\n');
  write(root,'vendor/file','never send this');
  sh(root,['init','-q']);
  sh(root,['add','--','src','vendor']);
  sh(root,['commit','-qm','first']);
  write(base,'repos.json',JSON.stringify({repos:{'test/app':{checkout:root}}}));
  const token = 't'.repeat(48);
  const queue = new JobQueue();
  const getPort = createServer({port:0,token,queue});
  await new Promise(resolve=>getPort.listen(0,'127.0.0.1',resolve));
  const port = getPort.address().port;
  await new Promise(resolve=>getPort.close(resolve));
  const server = createServer({port,token,queue});
  await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    fs.rmSync(base,{recursive:true,force:true});
  });
  const request = async (suffix,body,expected=200,key=token) => {
    const res = await fetch('http://127.0.0.1:'+port+'/api/repository-reviews'+suffix,{
      method:body?'POST':'GET', headers:{'X-ARW-Token':key,'Content-Type':'application/json'},body:JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status,expected, JSON.stringify(data).slice(0,240));
    return data;
  };
  const finish = async (job,status) => {
    const until = Date.now()+30000;
    while (['running','queued'].includes(queue.get(job.id).status) && Date.now()<until) {
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.equal(queue.get(job.id).status,status, queue.readLog(job.id,0).text);
  };
  const preview = { repo:'test/app', head:'HEAD', exclude:['vendor'] };
  await request('/preview',preview,403,'');
  for (const body of [{dir:root}, {repo:'unlisted/app'}, {...preview,local:root}, {...preview,head:'--help'},
    {...preview,exclude:['../file']}, {...preview,exclude:['--dry-run']},
    {...preview,evidenceMode:'guess'},{...preview,evidenceMode:['id']}]) await request('/preview',body,400);
  await request('',{repo:'test/app', workers:2},400);
  await request('',{previewId:store.newId(),workers:1},404);
  assert.equal(queue.list().length,0);
  const previewJob = await request('/preview',preview);
  assert.equal(previewJob.kind,'repository-preview');
  assert.ok(previewJob.args.includes('--dry-run'));
  await finish(previewJob,'succeeded');
  const p = await request('/preview/'+previewJob.target.id);
  assert.equal(p.coverage.eligible,1);
  assert.doesNotMatch(JSON.stringify(p),/writeTwice|never send/);
  const body = {previewId:p.id, workers:1, maxCalls:1};
  await request('',{...body, head:'main'},400);
  await request('',{...body, maxCalls:0},400);
  const started = await request('',body);
  assert.equal((await request('',body)).id,started.id);
  assert.ok(started.args.includes(p.scope_digest));
  assert.equal(started.args.includes('--dry-run'),false);
  await finish(started,'partial');
  const id = started.target.id;
  const r = await request('/'+id);
  assert.equal(r.status,'BUDGET_EXCEEDED');
  assert.equal(r.findings.length,1);
  assert.equal(r.findings[0].assessment,null);
  const resumed = await request('',{continueFrom:id,workers:1,maxCalls:1});
  await finish(resumed,'succeeded');
  const final = await request('/'+id);
  assert.equal(final.status,'EXECUTED_PASS');
  assert.equal(final.findings[0].assessment.verdict,'supported');
  assert.equal(final.usage.calls,2);
  const history = await request('');
  assert.equal(history.length,1);
  assert.equal(history[0].id,id);
  assert.doesNotMatch(JSON.stringify(history),/writeTwice/);
  await request('',{continueFrom:id,workers:1},409);
  fs.writeFileSync(path.join(store.repositoryDir(id),'invalidated.json'),'{}');
  await request('/'+id,undefined,409);
  assert.equal((await request(''))[0].status,'INVALIDATED');
  const byId = await request('/preview',{...preview,evidenceMode:'id'});
  await finish(byId,'succeeded');
  const next = await request('/preview/'+byId.target.id);
  assert.equal(next.evidence_mode,'id');
  assert.equal(next.scope_digest,p.scope_digest);
  await request('',{previewId:next.id,evidenceMode:'literal'},400);
  const review = await request('',{previewId:next.id,maxCalls:1});
  await finish(review,'partial');
  assert.equal((await request('/'+next.id)).evidence_mode,'id');
  const decision = await request('',{continueFrom:next.id});
  await finish(decision,'succeeded');
  const result = await request('/'+next.id);
  assert.equal(result.usage.calls,2);
  assert.equal(result.findings[0].assessment.evidence[0].quote,'writeTwice("<marker>")');
  assert.equal(result.evidence_mode,'id');
  assert.equal((await request('')).find(row=>row.id===next.id).evidence_mode,'id');
});
