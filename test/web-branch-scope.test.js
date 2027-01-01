'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {tmpDir} = require('./helpers');
process.env.ARW_RUNS_DIR = tmpDir('scope-runs-');
const dir = tmpDir('scope-repo-');
const git = (...args)=>execFileSync('git',['-c','core.autocrlf=false',...args],{cwd:dir,encoding:'utf8'}).trim();
const save = (file,text)=>fs.writeFileSync(path.join(dir,file),text);
git('init','-q','-b','main');
save('gone.js','old\n');
save('move.txt','unchanged\n');
git('add','--','gone.js','move.txt');
git('commit','-qm','base');
const base = git('rev-parse','HEAD');
git('checkout','-qb','feature');
fs.mkdirSync(path.join(dir,'src'));
git('mv','move.txt','src/moved.txt');
git('rm','-q','gone.js');
save('src/Đơn hàng.java','first\nsecond\n');
save('picture.png',Buffer.from([0,1,2]));
git('add','--','src','picture.png');
git('commit','-qm','feature');
const head = git('rev-parse','HEAD');
save('gone.js','untracked\n');
save('src/moved.txt','staged\n');
git('add','--','src/moved.txt');
save('src/moved.txt','working copy\n');

test('branch preview reads only commits, counts a rename once and keeps binary separate',async t=>{
  const token = 'sample-token';
  const server = require('../src/web/server').createServer({port:0,token,queue:{list:()=>[],enqueue:assert.fail}});
  t.after(()=>server.close());
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url = 'http://127.0.0.1:'+server.address().port+'/api/reviews/local/scope';
  const post = (body,key=token)=>fetch(url,{method:'POST',body:JSON.stringify(body),
    headers:{'x-arw-token':key,'content-type':'application/json'}});
  const input = {dir,base:'main',mode:'branch'};
  const before = git('status','--porcelain');
  const response = await post(input);
  assert.equal(response.status,200);
  const data = await response.json();
  assert.deepEqual([data.head,data.merge,data.baseTip,data.branch],[head,base,base,'feature']);
  assert.deepEqual([data.files,data.added,data.deleted,data.binary,data.renamed],[4,2,1,1,1]);
  assert.deepEqual([data.skipped,data.removed,data.remaining],[1,1,2]);
  assert.deepEqual(data.groups.map(x=>[x.name,x.files,x.lines]),[['src',2,2],[null,2,1]]);
  assert.doesNotMatch(JSON.stringify(data),/gone.js|moved.txt|Đơn hàng|working copy/);
  assert.equal((await post(input,'wrong')).status,403);
  for (const bad of [{mode:'staged'},{mode:'worktree'},{dir:'relative'},{base:'--help'}]) {
    assert.equal((await post({...input,...bad})).status,400);
  }
  assert.equal((await post({...input,base:'missing'})).status,409);
  assert.equal(git('status','--porcelain'),before);
});

test('branch preview checks both ref identities and the resolved base, even with an unchanged fork',async()=>{
  const {branchScope} = require('../src/web/branch-scope');
  const gitRead = async args=>({stdout:execFileSync('git',args,{cwd:dir,encoding:'utf8'}),stderr:''});
  for (const change of ['branch','base','tip']) {
    let changed = false;
    await assert.rejects(branchScope(dir,'main',async args=>{
      const reply = await gitRead(args);
      if (args.includes('diff')) changed = true;
      if (changed && args.includes('symbolic-ref') && change==='branch') reply.stdout='refs/heads/other\n';
      if (changed && args.includes('rev-parse')) {
        if (change==='base' && args.some(x=>x.startsWith('main'))) reply.stdout=reply.stdout.replace(base,head);
        if (change==='tip' && args.some(x=>x.startsWith('HEAD'))) reply.stdout=reply.stdout.replace(head,base);
      }
      return reply;
    }),/changed/,change);
    assert.ok(changed);
  }
});

test('branch preview handles empty scope and origin fallback, rejecting ambiguous and detached refs',async()=>{
  const {branchScope} = require('../src/web/branch-scope');
  assert.equal((await branchScope(dir,'feature')).files,0);
  git('update-ref','refs/remotes/origin/remoteOnly',base);
  assert.equal((await branchScope(dir,'remoteOnly')).baseRef,'origin/remoteOnly');
  git('tag','main',head);
  await assert.rejects(branchScope(dir,'main'));
  git('update-ref','--no-deref','HEAD',head);
  await assert.rejects(branchScope(dir,'feature'));
});

test('branch metadata preserves tabs, flags Git diagnostics and rejects incomplete evidence',()=>{
  const {summarize} = require('../src/web/branch-scope');
  const raw = ':100644 100644 a123456 b123456 M\0src/a\tb\0';
  const row = '4\t2\tsrc/a\tb\0';
  const limited = summarize(raw+row,'warning: exhaustive rename detection was skipped due to too many files.');
  assert.equal(limited.renameLimited,true);
  assert.equal(limited.groups[0].lines,6);
  for (const broken of [raw,raw+row.slice(0,-1),raw+row.replace('src','other'),raw+row.replace('4','-'),
    raw+row.replace('4','99999999999999999999'),raw+row+row,raw+row.replace('b','\uFFFD')]) {
    assert.throws(()=>summarize(broken,''));
  }
});
