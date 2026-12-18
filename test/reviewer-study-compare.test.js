'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {compare}=require('../scripts/reviewer-study');
function sample(id) {
  return {id,scopeHash:'x',conditions:'y',status:'completed',workers:4,study:'A1',
    usage:{total_tokens:250,wall_ms:100},findings:[{id:'f',hash:'claim'}]};
}
test('study comparison never infers quality or savings from incomplete work',()=>{
  const a=sample('a'),b=sample('b');
  b.study='B6';
  b.usage.total_tokens=220;
  assert.equal(compare(a,b).change.tokens,-30);
  assert.equal(compare(a,b).status,'HUMAN_REVIEW_REQUIRED');
  for(const changed of [{scopeHash:'z'},{conditions:'z'},{workers:6},{id:a.id}])
    assert.throws(()=>compare(a,{...b,...changed}));
  for(const changed of [{status:'partial'},{usage:{wall_ms:40,total_tokens:null}}]) {
    const result=compare(a,{...b,...changed});
    assert.equal(result.status,'HOLD');
    assert.equal(result.change,null);
  }
  b.findings[0].hash='changed';
  assert.equal(compare(a,b).status,'HOLD');
});
