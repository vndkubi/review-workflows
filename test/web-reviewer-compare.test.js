'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {compare} = require('../src/web/reviewer-compare');
const finding = (id,opts={})=>({id,role:'technical',unit_id:'T1',canonical:true,severity:'P2',state:'stands',
  title:'Flex children bypass widget error boundary',asis:'BaseWidget skips ErrorBoundary during render.',
  evidence:[{kind:'code',path:'a.ts',start_line:10,end_line:13}],...opts});
const row = (id,findings,opts={})=>({id,repo:'a/b',pr:1,head:'head',base:'base',patch:'patch',scope:'same',
  usage:{tokens:10},tasks:[{unit_id:'T1',role:'technical',status:'EXECUTED_PASS'}],findings,...opts});

test('one shared location with a shared symbol can find a paraphrase across roles',()=>{
  const a=row('a',[finding('old')]),b=row('b',[finding('new',{title:'Rendering flex children bypasses the widget error boundary',
    role:'vote',evidence:[{kind:'code',path:'a.ts',revision:'reviewed',start_line:13,end_line:18}]})]);
  assert.deepEqual(compare(a,b).counts,{Repeated:1});
  b.findings[0].severity='P3';
  assert.deepEqual(compare(a,b).rows[0].changed,['severity']);
  b.findings[0].state='withdrawn';
  assert.deepEqual(compare(a,b).counts,{Uncertain:2});
});

test('never force one-to-many, unrelated claims or a cross-revision match',()=>{
  const a=row('a',[finding('1')]),b=row('b',[finding('2'),finding('3')]);
  assert.deepEqual(compare(a,b).counts,{Uncertain:3});
  b.findings.pop();
  b.findings[0].title='Unrelated crash';
  assert.deepEqual(compare(a,b).counts,{Uncertain:2});
  b.findings[0].evidence[0].revision='base';
  assert.deepEqual(compare(a,b).counts,{Missing:1,New:1});
  assert.equal(compare(a,b).pairs.length,0);
  b.findings[0].evidence[0].revision='head';
  b.findings[0].evidence[0].repo='related/repo';
  assert.equal(compare(a,b).pairs.length,0);
});

test('unaccepted tasks are gaps in either direction, unrelated quoted file gaps stay separate',()=>{
  const a=row('a',[finding('1')]),b=row('b',[],{fileGaps:['a.ts'],usage:{tokens:null}});
  assert.deepEqual(compare(a,b).counts,{Missing:1});
  b.tasks[0].status='INCONCLUSIVE';
  assert.deepEqual(compare(a,b).counts,{'Coverage gap':1});
  assert.deepEqual(compare(b,a).counts,{'Coverage gap':1});
  assert.equal(compare(a,b).incompleteUsage,true);
});

test('mismatched snapshots keep both findings unpaired, PR and attempt IDs are checked',()=>{
  const a=row('a',[finding('1')]),b=row('b',[finding('2')]);
  for(const key of ['head','base','patch']) {
    const result=compare(a,{...b,[key]:'other'});
    assert.equal(result.examined,0);
    assert.deepEqual(result.counts,{Uncertain:2});
  }
  const result=compare(a,{...b,target:'moved',tool:'changed'});
  assert.deepEqual(result.changes,['target','tool']);
  assert.equal(result.examined,1);
  assert.throws(()=>compare(a,a));
  assert.throws(()=>compare(a,{...b,pr:2}));
  assert.throws(()=>compare(a,{...b,repo:'c/d'}));
});
