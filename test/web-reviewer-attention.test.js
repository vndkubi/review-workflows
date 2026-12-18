'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {attention}=require('../src/web/reviewer-gaps');
const task=(unit_id,role='technical')=>({unit_id,role,status:'INCONCLUSIVE',error:'NO_PROGRESS'});
const row={status:'partial',decision:'NOT_RECORDED',tasks:[task('T1_vote')],
  gaps:['Unresolved obligation: T1/CK-CP-4/cannot_determine'],
  unresolved:[{unit_id:'T1',viewpoint:'CK-CP-4',note:'external callers',evidence:[{quote:'source'}]}]};

test('an inconclusive vote outside the gap list remains visible alongside external evidence',()=>{
  const before=structuredClone(row);
  const {groups,attention:a}=attention(row);
  assert.equal(groups.length,1);
  assert.match(groups[0].action,/downstream/);
  assert.deepEqual(a.standalone,[0]);
  assert.deepEqual(a.pending.map(t=>[t.index,t.groups]),[[0,[]]]);
  assert.match(a.pending[0].action,/retry/i);
  assert.deepEqual(row,before);
});

test('attach each gap once and never attribute an ambiguous check to a different role',()=>{
  const raw=['T1/technical is INCONCLUSIVE','T1/domain is INCONCLUSIVE',
    'Missing job T1/domain',...row.gaps,'unassigned','unassigned'];
  const {groups,attention:a}=attention({...row,tasks:[task('T1'),task('T1','domain')],gaps:raw});
  assert.deepEqual(a.pending.map(t=>t.groups.map(i=>groups[i].items)),[[[raw[0]]],[[raw[1],raw[2]]]]);
  assert.deepEqual(a.standalone.map(i=>groups[i].items),[row.gaps,['unassigned','unassigned']]);
  assert.deepEqual([...a.pending.flatMap(t=>t.groups),...a.standalone].sort(),groups.map((_,i)=>i));
  assert.equal(groups[a.standalone[0]].note,'external callers');
});

test('unknown task coverage, completed reviews and stale snapshots never infer a decision',()=>{
  for (const tasks of [undefined,[]]) {
    const {attention:a}=attention({...row,tasks});
    assert.equal(a.taskCount,null);
    assert.deepEqual(a.standalone,[0]);
  }
  const pass={...task('A'),status:'EXECUTED_PASS'};
  const {attention:a,groups}=attention({tasks:[pass],status:'completed',gaps:[]});
  assert.deepEqual(a,{taskCount:1,pending:[],standalone:[]});
  assert.deepEqual(groups,[]);
  assert.equal(attention({...row,gaps:['stale snapshot']}).groups[0].category,'Stale snapshot');
});
