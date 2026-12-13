'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {tmpDir}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir();
const {evaluate}=require('../scripts/observable-fixtures');
test('state writes reach observable outcomes only on a supported path',{skip:!require('../src/lib/java-ast').enabled()},()=>{
  const {rows}=evaluate();
  assert.equal(rows.filter(r=>r.split==='holdout').length,30);
  assert.deepEqual(rows.filter(r=>!r.matches).map(r=>r.id+':'+r.status),[]);
});
