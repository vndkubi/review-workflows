'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {computeOutcome} = require('../src/lib/outcome');
const header = ['diff --git a/private.js b/private.js','--- a/private.js','+++ b/private.js'];
const run = lines => computeOutcome({packets:[],jobs:[],clusters:[],rebuttals:[],items:[],
  patch:[...header,...lines].join('\n')});
for (const [name,lines,base,head] of [
  ['added',['@@ -0,0 +1,2 @@','+safe','+cvv: "PRIVATE"'],[],[[2,2]]],
  ['deleted',['@@ -32 +0,0 @@','-cvv: "PRIVATE"'],[[32,32]],[]],
  ['context',['@@ -9,2 +20,2 @@',' // cvv=000','-old','+new'],[[9,9]],[[20,20]]],
  ['joined',['@@ -1 +5,3 @@','-safe','+cardholder_name: "PRIVATE"','++ "PRIVATE"','+safe'],[],[[5,6]]],
  ['disjoint',['@@ -7 +8,3 @@','-cvv: "PRIVATE"','+cvv: "PRIVATE"','+safe','+expiry: "PRIVATE"'],[[7,7]],[[8,8],[10,10]]],
  ['prior marker',['@@ -1 +1 @@','-old','+// [REDACTED:payment]'],[],[[1,1]]],
]) test('local payment review locations for '+name,()=>{
  const r=run(lines);
  assert.equal(r.complete,false);
  assert.equal(r.recommendation,'needs_investigation');
  assert.deepEqual(r.gaps,['Payment masking limits coverage in review.patch file 1, hunk 1. Check this hunk locally.']);
  assert.deepEqual(r.payment_review,[{file:1,hunk:1,base,head}]);
});
test('clean files and hunks count toward ordinals without adding warnings',()=>{
  const clean=['@@ -1 +1 @@','-old','+safe'];
  assert.equal(run(clean).payment_review,undefined);
  const result=run([...clean,...header,...clean,'@@ -80 +84 @@','-expired','+// cvv=000']);
  assert.deepEqual(result.payment_review,[{file:2,hunk:2,base:[],head:[[84,84]]}]);
});
