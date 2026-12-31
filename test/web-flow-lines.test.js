'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');
process.env.ARW_RUNS_DIR = tmpDir('arw-flow-lines-');
process.env.ARW_PAYMENT_DATA = 'auto';
const { sha256, sha256Value } = require('../src/lib/util');
const { planDigest } = require('../src/lib/freeze');
const { packetHashes, validationDigest } = require('../src/lib/artifacts');
const { prDetail } = require('../src/web/data');

const id = 'team__app__42', repo = 'team/app', base = 'a'.repeat(40), head = 'b'.repeat(40);
const status = 'EXECUTED_PASS';
const patch = [
  'diff --git a/a.ts b/a.ts','--- a/a.ts','+++ b/a.ts','@@ -1,3 +1,4 @@',
  '-old','+private','+second',' same','-previous','+next',
  'diff --git a/b.ts b/b.ts','--- a/b.ts','+++ b/b.ts','@@ -1 +1,0 @@','-deleted',
  'diff --git a/c.ts b/c.ts','--- a/c.ts','+++ b/c.ts','@@ -0,0 +1 @@',
  '+private','\\ No newline at end of file',''
].join('\n');

function snapshot({frozen,identity,validation,run} = {}) {
  const dir = path.join(process.env.ARW_RUNS_DIR,'prs',id);
  const reviewable = ['c.ts','a.ts','b.ts'];
  const review = {units:[{id:'V0',roles:['technical'],required:true,covers:reviewable.map(name=>'file:'+name)}]};
  const body = {project:repo,execution:{payment_data:'auto'},plan_sha256:planDigest(review),
    source:{base_sha:base,head_sha:head,patch_sha256:sha256(patch),reviewable},...frozen};
  const context = sha256Value(body);
  const pointer = {context_id:context.slice(0,16),context_digest:context};
  review.context_id = pointer.context_id;
  const rev = path.join(dir,'review','revisions',pointer.context_id);
  fs.mkdirSync(path.join(rev,'packets','technical'),{recursive:true});
  const save = (name,doc)=>fs.writeFileSync(path.join(rev,name),JSON.stringify(doc));
  save('../../context.json',pointer);
  save('context.json',{...body,...pointer});
  fs.writeFileSync(path.join(rev,'review.patch'),patch);
  const job = {unit_id:'V0',role:'technical',required:true,status};
  save('packets/technical/V0.json',{...job,context_digest:context});
  const v = {...pointer,status,complete:true,jobs:[job],gaps:[],drift:[],findings:[],
    artifacts:{packets:packetHashes(dir,pointer.context_id,[job])},...validation};
  save('validation.json',v);
  const digest = validationDigest(v);
  save('../../../run.json',{kind:'pr-review',review,identity:{repo,pr:42,base_sha:base,head_sha:head,...identity},
    phases:{batch:{status}},validation_sha256:digest,...run});
  return {rev,save,context,digest};
}

const read = async (key = id)=>prDetail(key,'flow-lines');
const denied = {status:409};

test('the dashboard worker returns only pinned file paths and added line ranges, preserving missing indices',async t=>{
  const {context,digest} = snapshot();
  const server = require('../src/web/server').createServer({port:0});
  t.after(()=>server.close());
  server.listen(0,'127.0.0.1');
  await require('node:events').once(server,'listening');
  const url = 'http://127.0.0.1:'+server.address().port+'/api/prs/'+id+'?view=flow-lines';
  const response = await fetch(url);
  assert.equal(response.status,200);
  const expected = {id,repo,base,head,context,validation:digest,files:[
    {path:'c.ts',added:null},{path:'a.ts',added:[[1,2],[4,4]]},{path:'b.ts',added:[]}]};
  assert.deepEqual(await response.json(),expected);
  for (const mode of ['branch','range']) {
    snapshot({identity:{local:{mode}}});
    assert.deepEqual(await read(),expected);
  }
  snapshot({frozen:{execution:{payment_data:'restricted'}}});
  const error = await fetch(url);
  assert.equal(error.status,409);
  assert.doesNotMatch(await error.text(),/a\.ts|private|payment_data|context_digest/);
});

test('cross-report lookup requires explicit project, standard execution and current verified review',async()=>{
  for (const overrides of [
    {frozen:{project:'team/other'}},{frozen:{project:null}},{frozen:{execution:{}}},
    {frozen:{execution:{payment_data:'restricted'}}},{run:{payment_data:'restricted'}},
    {identity:{reviewer:'attempt'}},{run:{reviewer:{}}},{identity:{local:{mode:'staged'}}},
    {identity:{repo:'other/app'}},{identity:{head_sha:base}},{run:{phases:{}}},
    {validation:{drift:['changed']}},{validation:{gaps:['gap']}},{validation:{complete:false}},
    {frozen:{plan_sha256:'stale'}},{run:{validation_sha256:null}}
  ]) {
    snapshot(overrides);
    await assert.rejects(read(),denied,JSON.stringify(overrides));
  }
  snapshot();
  await assert.rejects(read(id+'~'+'f'.repeat(32)),denied);
  process.env.ARW_PAYMENT_DATA = 'restricted';
  try { await assert.rejects(read(),denied); }
  finally { process.env.ARW_PAYMENT_DATA = 'auto'; }
});

test('a changed patch, packet or review during the lookup invalidates the coordinates',async()=>{
  const {rev,save} = snapshot();
  fs.appendFileSync(path.join(rev,'review.patch'),'\n');
  await assert.rejects(read(),denied);
  snapshot();
  save('packets/technical/V0.json',{changed:true});
  await assert.rejects(read(),denied);
  snapshot();
  const pending = read();
  snapshot({run:{payment_data:'restricted'}});
  await assert.rejects(pending,denied);
});
