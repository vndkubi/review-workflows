'use strict';
const {targetedTriples}=require('../src/lib/spec');
const test=require('node:test');
const assert=require('node:assert/strict');

test('critical rule triples preserve the fourth axis and expose incomplete expansion',()=>{
  const variables=['a','b','c','d'].map(id=>({id}));
  const conditions=variables.slice(0,3).map(v=>({variable:v.id,classes:['yes','no']}));
  const feature={variables,rules:[{id:'R1',acs:['AC1'],conditions}]};
  const requirements={items:[{id:'AC1',risk:'security'}]};
  const first=new Map([['R1',['no','no','no','unchanged']]]);
  const rows=[first.get('R1')];
  assert.deepEqual(targetedTriples(feature,requirements,first,rows),{added:7,complete:true});
  assert.ok(rows.every(r=>r[3]==='unchanged'));
  assert.equal(targetedTriples(feature,requirements,first,rows).added,0);
  assert.equal(targetedTriples(feature,requirements,first,[],1).complete,false);
  assert.equal(targetedTriples(feature,{items:[]},first,[]).added,0);
});
