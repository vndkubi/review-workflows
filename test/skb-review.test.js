'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {fixture}=require('./fixtures/skb');
test('off and shadow leave review untouched, review freezes obligations and reports unverified checks',async t=>{
  const {root,repos,server}=fixture(t);
  Object.assign(process.env,{ARW_RUNS_DIR:path.join(root,'runs'),ARW_REPOS_FILE:path.join(root,'repos.json'),
    ARW_SKB_SYSTEM:'a',ARW_JAVA_AST:'off',ARW_SMALL_PR:'off',ARW_PLAIN_REVIEW:'off',ARW_SPEC_MODE:'formal'});
  fs.writeFileSync(process.env.ARW_REPOS_FILE,JSON.stringify({repos}));
  const {registry}=require('../src/lib/skb/store');
  const {reviewPr}=require('../src/lib/pr-review');
  const {prDir}=require('../src/lib/runs');
  const {loadContext,readInput}=require('../src/lib/freeze');
  registry('init','a',{},repos);
  registry('add-source','a',{repo:'example/server',role:'backend'},repos);
  registry('add-source','a',{repo:'example/client',role:'web',refs:'v1'},repos);
  const fake=require('./fixtures/fake-review-executor');
  const repo='example/server';
  const prepared={checkout:server.dir,base:server.base,head:server.head,info:{title:'Cart total',body:'',headRefName:'change',baseRefName:'master'}};
  let pr=0;
  for(const mode of ['off','shadow','review']){
    process.env.ARW_SKB_MODE=mode;
    const prompts=[];
    const result=await reviewPr({repo,pr:++pr,prepared,prIntent:false,executor:opts=>{prompts.push(opts.prompt);return fake(opts);},
      skipSynthesis:true,skipRebuttals:true,skipSeams:true,singleRole:true,workers:1});
    const dir=prDir(repo,pr), ctx=loadContext(dir);
    assert.ok(result.validation.jobs.every(j=>j.status==='EXECUTED_PASS'));
    assert.equal(result.validation.status,mode==='review'?'EXECUTED_FAIL':'EXECUTED_PASS');
    assert.equal(!!readInput(dir,ctx,'system-knowledge'),mode==='review');
    assert.equal(prompts.some(p=>p.includes('SKB OBLIGATIONS')),mode==='review');
    if(mode==='shadow') assert.ok(fs.existsSync(path.join(dir,'skb-shadow.json')));
    if(mode==='review'){
      const prompt=prompts.find(p=>p.includes('SKB OBLIGATIONS'));
      assert.match(prompt,/Exactly one coverage row per ID in COVERAGE IDS, including "skb:/);
      assert.doesNotMatch(prompt,/and "viewpoint:.*and no other rows/);
      assert.ok(result.validation.gaps.some(g=>g.includes('skb:')));
      assert.ok(result.validation.gaps.some(g=>g.includes('unverified') && g.includes('skb:BF-')));
      assert.equal(ctx.source.related[0].source_refs.length,2);
      assert.ok(readInput(dir,ctx,'system-knowledge').includes('Old.swift'));
    }
  }
});
