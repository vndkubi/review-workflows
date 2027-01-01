'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {branchScope} = require('../src/web/branch-scope');
const {sameDirectory} = require('../src/web/branch-maven');

test('an unchanged consumer needs a matching directory object on both sides',()=>{
  const a=new Map([['lib','a'.repeat(40)],['other','b'.repeat(40)]]);
  const b=new Map([['lib','a'.repeat(40)],['other','c'.repeat(40)]]);
  assert.equal(sameDirectory('lib/pom.xml',a,b),true);
  for (const file of ['pom.xml','other/pom.xml','missing/pom.xml','lib/nested/pom.xml'])
    assert.equal(sameDirectory(file,a,b),false);
});

test('dependency lookup stays off outside Maven and the base identity check still rejects drift',async()=>{
  const sha='a'.repeat(40);
  let branch='a';
  async function read(args) {
    if (args.includes('diff')) return {stdout:'',stderr:''};
    return {stdout:args.includes('symbolic-ref')?'refs/heads/'+branch:sha,stderr:''};
  }
  const result=await branchScope('', 'main', read, false, true);
  assert.equal(result.references,undefined);
  assert.equal(result.maven,undefined);
  await assert.rejects(branchScope('', 'main', async args=>{
    const value=await read(args);
    if(args.includes('diff'))branch='b';
    return value;
  },true,true),/Branch changed/);
});
