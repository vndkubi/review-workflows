'use strict';
const {prepare}=require('../scripts/assurance-matrix');
const test=require('node:test');
const assert=require('node:assert/strict');
test('the offline plan alternates order without changing any other model setting',()=>{
  const args={ids:['a','b'],effort:'high',rounds:2};
  const a=prepare(args);
  assert.deepEqual(a,prepare(args));
  assert.deepEqual(a.plan.map(b=>b.cells[0].env.ARW_ASSURANCE),['shadow','review','review','shadow']);
  for(const b of a.plan) {
    const [x,y]=b.cells.map(c=>c.env);
    assert.deepEqual({...x,ARW_ASSURANCE:y.ARW_ASSURANCE},y);
    assert.equal(x.CODEX_MODEL,'gpt-6-luna');
  }
  assert.throws(()=>prepare({...args,ids:['a','a']}));
});
