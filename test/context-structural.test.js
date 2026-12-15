'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {comparePairs}=require('../scripts/context-structural');
const {partition,layout}=require('../src/lib/context-shadow');
const {supports,assertPairs}=require('../src/lib/context-seams');

test('batching preserves every pair and edge and rejects lost or repeated pairs',()=>{
  for(const n of [2,4,8,16]) {
    const {before,after,units}=comparePairs(n);
    assert.equal(before,n*(n-1)/2);
    assert.equal(after,Math.ceil(before/3));
    assert.throws(()=>assertPairs(units.slice(0,-1)),/Missing/);
    assert.throws(()=>assertPairs([...units,units.at(-1)]),/duplicate/);
  }
});
test('paired evidence must overlap the assigned hunk on the correct revision',()=>{
  const side={files:['a'],hunks:[{path:'a',start:2,end:5,revision:'reviewed'}]};
  const cite={kind:'code',path:'a',start_line:2,end_line:2};
  assert.ok(supports(side,[cite]));
  for(const override of [{revision:'base'},{repo:'other'},{path:'b'},{start_line:6,end_line:7}])
    assert.ok(!supports(side,[{...cite,...override}]));
});
test('shadow retains unknown facts and writes and stable layout keeps repair last',()=>{
  const facts=['WRITE','UNKNOWN','READ'].map(kind=>({kind,file:'a',id:kind,line:8}));
  const out=partition({java_review:{semantic:facts}},[{path:'a',start:1,end:4}]);
  assert.equal(out.critical.length,2);
  assert.equal(out.exploratory.length,1);
  const parts=['global','run','policy','role','job','repair'];
  assert.equal(layout(parts,false),parts.join('\n\n'));
  assert.equal(layout(parts,true),['global','policy','role','run','job','repair'].join('\n\n'));
});

test('shadow rejects policy, assignment, neighbor and revision changes',()=>{
  const {sameAssignment,reuseContract}=require('../src/lib/carry-over');
  const c={inputs:[{id:'policy',kind:'policy',sha256:'a'}],source:{},tool_sha256:'a',execution:{}};
  assert.notEqual(reuseContract(c),reuseContract({...c,inputs:[]}));
  const unit={covers:['file:a'],depends_on:['b']},graph=new Map([['a',new Set(['c'])]]);
  const changed={head:new Set(),base:new Set()};
  assert.ok(sameAssignment(unit,unit,changed,graph,graph));
  assert.ok(!sameAssignment(unit,{...unit,depends_on:[]},changed,graph,graph));
  assert.ok(!sameAssignment(unit,unit,changed,graph,new Map()));
  for(const file of ['a','c']) for(const rev of ['base','head'])
    assert.ok(!sameAssignment(unit,unit,{...changed,[rev]:new Set([file])},graph,graph));
});
