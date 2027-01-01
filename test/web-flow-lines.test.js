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

function snapshot({frozen,identity,validation,run,java} = {}) {
  const dir = path.join(process.env.ARW_RUNS_DIR,'prs',id);
  const reviewable = java ? ['a.ts','src/Order.java'] : ['c.ts','a.ts','b.ts'];
  const saved = java || patch;
  const review = {units:[{id:'V0',roles:['technical'],required:true,covers:reviewable.map(name=>'file:'+name)}]};
  const body = {project:repo,execution:{payment_data:'auto'},plan_sha256:planDigest(review),
    source:{base_sha:base,head_sha:head,patch_sha256:sha256(saved),reviewable},...frozen};
  const context = sha256Value(body);
  const pointer = {context_id:context.slice(0,16),context_digest:context};
  review.context_id = pointer.context_id;
  const rev = path.join(dir,'review','revisions',pointer.context_id);
  fs.mkdirSync(path.join(rev,'packets','technical'),{recursive:true});
  const save = (name,doc)=>fs.writeFileSync(path.join(rev,name),JSON.stringify(doc));
  save('../../context.json',pointer);
  save('context.json',{...body,...pointer});
  fs.writeFileSync(path.join(rev,'review.patch'),saved);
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

const java = [
  'diff --git a/src/Order.java b/src/Order.java','--- a/src/Order.java','+++ b/src/Order.java',
  '@@ -1,2 +1,5 @@','-old','+  save();  ','+\t// Đơn <b>1</b>\r',' unrelated','++third','+last',''
].join('\n');

test('a flow excerpt opens only the selected additions in the saved patch without a checkout',async t=>{
  const {context,digest:validation} = snapshot({java});
  const server = require('../src/web/server').createServer({port:0});
  t.after(()=>server.close());
  server.listen(0,'127.0.0.1');
  await require('node:events').once(server,'listening');
  const endpoint = 'http://127.0.0.1:'+server.address().port+'/api/prs/'+id+'/flow-excerpt?';
  const pin = {repo,base,head,context,validation,file:'src/Order.java'};
  const get = (args,suffix='')=>fetch(endpoint+new URLSearchParams(args)+suffix);
  const one = {...pin,start:1,end:2};
  const expected = ['  save();  ','\t// Đơn <b>1</b>\r'];
  const requests = [one,{...pin,start:4,end:4},{...pin,start:5,end:5},one];
  const replies = await Promise.all(requests.map(args=>get(args)));
  for (const [i,response] of replies.entries()) {
    assert.equal(response.status,200);
    const lines = [expected,['+third'],['last'],expected][i];
    assert.deepEqual(await response.json(),{id,...requests[i],lines});
  }
  assert.deepEqual((await read()).files[1],{path:pin.file,added:[[1,2],[4,5]]});
  for (const changes of [{repo:'other/app'},{head:base},{base:head},{context:context.slice(0,16)},
    {validation:''},{file:'other.java'},{start:0},{start:2.1},{start:3,end:4},{end:3},{end:41},{start:'1e0'}]) {
    const response = await get({...one,...changes});
    assert.equal(response.status,409,JSON.stringify(changes));
    assert.doesNotMatch(await response.text(),/save\(|unrelated|Order\.java|third|payment_data/);
  }
  assert.equal((await get(one,'&start=2')).status,409);
});

test('flow excerpts refuse changed or restricted evidence even while a read is in flight',async()=>{
  const {context,digest:validation,rev,save} = snapshot({java});
  const query = {kind:'flow-excerpt',repo,base,head,context,validation,file:'src/Order.java',start:1,end:1};
  const open = (key=id)=>prDetail(key,query);
  assert.deepEqual((await open()).lines,['  save();  ']);
  fs.appendFileSync(path.join(rev,'review.patch'),' ');
  await assert.rejects(open(),denied);
  snapshot({java});
  save('packets/technical/V0.json',{changed:true});
  await assert.rejects(open(),denied);
  snapshot({java});
  const pending = open();
  snapshot({java,run:{payment_data:'restricted'}});
  await assert.rejects(pending,denied);
  await assert.rejects(open(),denied);
  snapshot({java});
  await assert.rejects(open(id+'~'+'f'.repeat(32)),denied);
  process.env.ARW_PAYMENT_DATA = 'restricted';
  try { await assert.rejects(open(),denied); }
  finally { process.env.ARW_PAYMENT_DATA = 'auto'; }
});

test('a Java excerpt cannot silently truncate, combine duplicate paths or convert ambiguous source',()=>{
  const {addedLines} = require('../src/web/flow-excerpt');
  const file = 'src/Order.java';
  const invalid = (text,start=1,end=1,name=file)=>assert.throws(()=>addedLines(Buffer.from(text),name,start,end));
  invalid(java+java);
  invalid(java.replace('+++ b/src/Order.java','+++ b/src/Other.java\n+++ b/src/Order.java'));
  invalid(java+java.slice(0,java.indexOf('@@')));
  invalid(java.replace('diff --git a/src/Order.java b/src/Order.java','diff --git a/src/Order.java b/src/Other.java'));
  invalid(java+'\\ No newline at end of file\n');
  invalid(java.replace('save','\uFFFD'));
  invalid(java.replace('save','\0'));
  invalid(java.replace('save','x'.repeat(16384)));
  invalid(java.replace('@@ -1,2 +1,5 @@','@@ -1,2 +1,6 @@'));
  invalid(java+'@@ -1 +1 @@\n-old\n+other\n');
  invalid(java,2,4);
  invalid(java,1,1,'../src/Order.java');
  invalid(java,1,1,'src/Order.java.bak');
  assert.deepEqual(addedLines(Buffer.from(java),file,4,5),['+third','last']);
});
