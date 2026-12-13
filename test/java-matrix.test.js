'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { prepare, cells, summarize } = require('../scripts/java-review-matrix');
const families = ['core','javax','jakarta','spring'];
function sample() {
  return families.flatMap(family => Array.from({ length:10 }, (_,i) => ({
    id:family+i, repo:family+(i%2), head:family+i, base:'base', errors:[],
    expected:i<6?[{id:'A'}]:[], clean:i>=6, source:{pr:i+1},
    java_eval:{family,split:i%2?'holdout':'development',verified:true},
  })));
}
test('pilot is balanced, holdout is isolated and E0 through E4 stay on Luna', () => {
  const cases = sample();
  assert.equal(prepare(cases,'pilot').length,8);
  assert.equal(prepare(cases,'holdout').length,20);
  assert.equal(prepare(cases,'development').length,20);
  assert.deepEqual(cells('holdout').map(c=>c.name),['E0','E4']);
  assert.deepEqual(cells('development').map(c=>c.name),['E0','E1','E2','E3']);
  assert.ok(cells('pilot').every(c=>c.env.CODEX_REVIEW_MODEL==='gpt-6-luna'));
  for(const phase of ['pilot','fast-causal','fast-write','development','holdout']) {
    assert.ok(cells(phase).every(c=>c.env.ARW_JAVA_ANALYSIS_LEVEL==='legacy'&&c.env.ARW_JAVA_SEMANTIC_CONTEXT==='off'));
  }
  cases[1].repo=cases[0].repo;
  assert.throws(()=>prepare(cases,'holdout'), /leakage/);
  assert.throws(()=>prepare([], 'pilot'),/core/);
  assert.throws(()=>prepare(sample().slice(1),'holdout'),/core/);
});

test('family summaries retain exclusions and measure the same paired inputs', () => {
  const rows=prepare(sample(),'pilot');
  const ev = require('../src/lib/eval');
  const api = {
    ...ev,
    scoredNow: () => ({cases:rows.map(r=>({...r,expected:r.clean?0:1,found:0,status:'EXECUTED_PASS',wall_ms:42,cost:{input_tokens:9}}))}),
    compare: () => ({rows:rows.map((r,i)=>({id:r.id,excluded:i===0?'revision mismatch':null,newly_missed:[]}))}),
  };
  const report=summarize(api,rows,'a','b',1);
  assert.equal(report.groups.overall.baseline.completed,7);
  assert.equal(report.groups.core.paired.cases,1);
  assert.equal(report.groups.javax.candidate.p95_ms,42);
  assert.equal(report.groups.spring.candidate.tokens_per_completed,9);
  assert.equal(report.exclusions.length,1);
});
