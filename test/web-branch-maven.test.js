'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {tmpDir} = require('./helpers');

test('missing, unlinked, ambiguous and non-regular POMs never inherit an outer group',()=>{
  const {classify} = require('../src/web/branch-maven');
  const poms = new Map([
    ['pom.xml',new Map([['lost',[]],['link',[]],['lib',['qa']],['lib/a',[]]])],
    ['link/pom.xml',null],['unlinked/pom.xml',new Map()],
    ['lib/pom.xml',new Map([['a',[]],['b',[]]])],
    ['lib/a/pom.xml',new Map()],['lib/b/pom.xml',new Map()],
  ]);
  const rows = classify(['lost/X','link/X','unlinked/X','lib/a/X','lib/b/X','lib2/X','a/'.repeat(66)+'X'],poms);
  assert.deepEqual(rows,[null,null,null,null,{key:'lib/b/pom.xml',kind:'conditional'},{key:'pom.xml',kind:'root'},null]);
});

test('Maven preview is opt-in and preserves folder totals even without a root POM',async()=>{
  const {branchScope} = require('../src/web/branch-scope');
  const dir = tmpDir('branch-maven-');
  const git = (...args)=>execFileSync('git',args,{cwd:dir,windowsHide:true});
  git('init','-q','-b','main');
  git('commit','--allow-empty','-qm','base');
  git('checkout','-qb','feature');
  fs.writeFileSync(path.join(dir,'change.txt'),'update\n');
  git('add','--','change.txt');
  git('commit','-qm','change');
  const ordinary = await branchScope(dir,'main');
  assert.equal(ordinary.maven,undefined);
  const {maven,...same} = await branchScope(dir,'main',null,true);
  assert.deepEqual(same,ordinary);
  assert.ok(maven.gap || maven.unknown===1);
});

test('optional Maven work returns a gap without starting a worker after its deadline or path limit',async()=>{
  const {preview} = require('../src/web/branch-maven');
  assert.ok((await preview('',{},[],Date.now()-1)).gap);
  assert.ok((await preview('',{},Array(50001),Date.now()+10000)).gap);
});
