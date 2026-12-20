'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, sh, write, scriptedExecutor } = require('./helpers');
const { answer } = require('./fixtures/fake-repository-executor');
const { reviewRepository } = require('../src/lib/repository-review');
const { codexArgs } = require('../src/lib/codex');

function fixture(t, files = { 'main.js':'writeTwice(input)\n', 'lib/order.go':'package order\n' }) {
  const root = tmpDir('arw-repo-');
  t.after(()=>fs.rmSync(root, { recursive:true, force:true }));
  const dir = path.join(root, 'app');
  for (const [name,body] of Object.entries(files)) write(dir,name,body);
  sh(dir,['init','-q']);
  sh(dir,['add','--', ...Object.keys(files)]);
  sh(dir,['commit','-qm','First commit']);
  return { dir, runs:path.join(root,'runs'), workers:1, model:'gpt-6-luna',effort:'max' };
}

test('frozen all-source review goes through the driver and a separate evidence check, keeping all findings visible', async t => {
  const opts=fixture(t);
  const exec=scriptedExecutor((prompt, request, i)=>{
    assert.equal(request.model,opts.model);
    assert.equal(request.effort,'max');
    assert.equal(request.promptOnly,true);
    assert.equal(request.sandbox,'read-only');
    assert.ok(!request.mcpServer);
    assert.notEqual(request.cwd, opts.dir);
    assert.deepEqual(fs.readdirSync(request.cwd),[]);
    const obj=answer(prompt);
    if (i===0) obj.rows.pop();
    if (i===1) assert.match(prompt,/Missing IDs/);
    if (i===2) obj.assessments[0].verdict='disputed';
    return JSON.stringify(obj);
  });
  const r=await reviewRepository({...opts,executor:exec});
  assert.equal(r.status,'EXECUTED_PASS');
  assert.equal(r.usage.calls,3);
  assert.equal(r.usage.repair_calls,1);
  assert.equal(r.coverage.reviewed,2);
  assert.equal(r.findings[0].assessment.verdict,'disputed');
  assert.equal(r.findings[0].evidence[0].path,'main.js');
  assert.equal(r.human_gate,'NOT_RECORDED');
  assert.match(fs.readFileSync(path.join(r.dir,'report.md'),'utf8'),/Duplicate order/);
  assert.equal(fs.existsSync(path.join(opts.runs,'prs')),false);
});

test('a protected file and a missing dependency are explicit coverage gaps, with no untracked or protected content in the prompt', async t=>{
  const opts=fixture(t, {'.env.production':'marker_private', 'a.txt':'read()'});
  write(opts.dir,'unstaged.txt','marker_untracked');
  const executor=scriptedExecutor(prompt=>{
    assert.doesNotMatch(prompt,/marker_private|marker_untracked|env\.production/);
    const obj=answer(prompt);
    obj.rows[0].verdict='cannot_determine';
    obj.rows[0].note='Missing external contract';
    return JSON.stringify(obj);
  });
  const r=await reviewRepository({...opts,executor});
  assert.equal(r.status,'INCONCLUSIVE');
  assert.equal(r.coverage.reviewed,0);
  assert.equal(r.coverage.tracked,2);
  assert.ok(r.gaps.some(x=>x.reason==='protected_path'));
  assert.ok(r.gaps.some(x=>x.reason==='Missing external contract'));
});

test('the request limit covers every repair and assessment, resume checks accepted evidence before reuse', async t=>{
  const opts=fixture(t);
  const executor=scriptedExecutor(prompt=>JSON.stringify(answer(prompt)));
  const r=await reviewRepository({...opts,executor,maxCalls:1});
  assert.equal(r.status,'BUDGET_EXCEEDED');
  assert.equal(r.findings.length,1);
  assert.equal(r.findings[0].assessment,null);
  const again=await reviewRepository({...opts,executor,continueFrom:r.id,maxCalls:1});
  assert.equal(again.status,'EXECUTED_PASS');
  assert.equal(again.usage.calls,2);
  assert.equal(executor.calls.length,2);
  assert.match(executor.calls[1].prompt,/^REPOSITORY ASSESSMENT/);
  const output=path.join(r.dir,'review','revisions',r.context_id,'repository','U1.json');
  fs.appendFileSync(output,' ');
  await assert.rejects(reviewRepository({...opts,executor,continueFrom:r.id}),/changed|integrity/i);
  assert.equal(executor.calls.length,2);
  assert.equal(fs.existsSync(path.join(r.dir,'invalidated.json')),true);
  assert.throws(()=>require('../src/lib/repository-store').readReport(r.id,opts.runs),/invalidated/i);
});

test('a new grant cannot silently discard an identifiable finding from a rejected packet',async t=>{
  const opts=fixture(t);
  const executor=scriptedExecutor((prompt,request,i)=>{
    const obj=answer(prompt);
    if (i===0) obj.rows.pop();
    if (i===1) obj.findings=[];
    return JSON.stringify(obj);
  });
  const first=await reviewRepository({...opts,executor,maxCalls:1});
  const second=await reviewRepository({...opts,executor,maxCalls:1,continueFrom:first.id});
  assert.equal(second.status,'BUDGET_EXCEEDED');
  assert.equal(second.coverage.reviewed,0);
  assert.match(executor.calls[1].prompt,/Duplicate order/);
  assert.equal(first.pending_claims,1);
  assert.equal(second.pending_claims,1);
  const last=await reviewRepository({...opts,executor,continueFrom:first.id});
  assert.equal(last.status,'EXECUTED_PASS');
  assert.equal(last.findings.length,1);
  assert.equal(last.usage.calls,4);
  assert.equal(last.pending_claims,0);
});

test('a modified usage record is rejected on continuation before sending any more source',async t=>{
  const opts=fixture(t);
  const executor=scriptedExecutor(p=>JSON.stringify(answer(p)));
  const r=await reviewRepository({...opts,executor,maxCalls:1});
  const file=path.join(r.dir,'review','revisions',r.context_id,'receipts.json');
  const receipts=JSON.parse(fs.readFileSync(file,'utf8'));
  receipts['repository/U1.json'][0].usage.input_tokens=0;
  fs.writeFileSync(file,JSON.stringify(receipts));
  await assert.rejects(reviewRepository({...opts,executor,continueFrom:r.id}),/receipts|integrity/i);
  assert.equal(executor.calls.length,1);
});

test('eight concurrent workers respect a shared limit and report the exact unfinished ranges',async t=>{
  const opts=fixture(t, Object.fromEntries(Array.from({length:27},(_,i)=>[i+'.js','process('+i+')'])));
  const executor=scriptedExecutor(async prompt=>{
    await new Promise(done=>setTimeout(done,50));
    return JSON.stringify(answer(prompt));
  });
  const r=await reviewRepository({...opts,executor,maxCalls:2,workers:8});
  assert.equal(r.status,'BUDGET_EXCEEDED');
  assert.equal(r.usage.calls,2);
  assert.equal(r.coverage.units,4);
  assert.equal(r.coverage.reviewed,16);
  assert.equal(r.gaps.length,11);
  assert.equal(r.checks.filter(c=>c.verdict==='not_answered').length,11);
  const again=await reviewRepository({...opts,executor,maxCalls:2,workers:8,continueFrom:r.id});
  assert.equal(again.status,'EXECUTED_PASS');
  assert.equal(again.usage.calls,4);
  assert.equal(again.coverage.reviewed,27);
});

test('coverage cannot turn green by dropping an identifiable finding during repair',async t=>{
  const opts=fixture(t);
  const executor=scriptedExecutor((prompt,request,i)=>{
    const obj=answer(prompt);
    if (!i) obj.rows.pop();
    else obj.findings=[];
    return JSON.stringify(obj);
  });
  const r=await reviewRepository({...opts,executor,maxCalls:3});
  assert.notEqual(r.status,'EXECUTED_PASS');
  assert.equal(r.coverage.reviewed,0);
  assert.equal(executor.calls.length,3);
});

test('moving the requested ref invalidates the result before the first answer can be adopted', async t=>{
  const opts=fixture(t);
  const executor=scriptedExecutor(prompt=>{
    write(opts.dir,'main.js','rewrite()\n');
    sh(opts.dir,['commit','-qam','Second commit']);
    return JSON.stringify(answer(prompt));
  });
  await assert.rejects(reviewRepository({...opts,executor}),/drift|moved/i);
  assert.equal(executor.calls.length,1);
});

test('an empty scope makes zero calls and cannot be reported as success', async t=>{
  const opts=fixture(t, {'empty.js':'','asset.bin':Buffer.from([0,1])});
  const executor=scriptedExecutor(()=>{throw Error('unexpected dispatch')});
  const r=await reviewRepository({...opts,executor});
  assert.equal(r.status,'INCONCLUSIVE');
  assert.equal(r.usage.calls,0);
  assert.equal(r.coverage.eligible,0);
});

test('repository workers stop on an unexpected command or tool event and adopt no answer', async t=>{
  const opts=fixture(t);
  let calls=0;
  const executor=async req=>{calls++;return {...await require('./fixtures/fake-repository-executor')(req), commands:1};};
  const r=await reviewRepository({...opts,executor});
  assert.equal(r.status,'ENVIRONMENT_BLOCKED');
  assert.equal(calls,1);
  assert.equal(r.coverage.reviewed,0);
  assert.deepEqual(r.findings,[]);
});

test('Codex repository sessions are ephemeral and request no shell, web, MCP or project configuration',()=>{
  const flags=codexArgs({cwd:'other',outFile:'out',sandbox:'read-only',promptOnly:true});
  for(const key of ['--ephemeral','--ignore-user-config','features.shell_tool=false','features.view_image=false','features.hooks=false','approval_policy="never"','web_search="disabled"','mcp_servers={}'])
    assert.ok(flags.includes(key),key);
  assert.ok(!codexArgs({cwd:'other',outFile:'out',sandbox:'read-only'}).includes('features.shell_tool=false'));
});
