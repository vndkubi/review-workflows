'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {extract,compare,evaluate} = require('../src/lib/invariant-observations');
const {buildHandoff}=require('../src/lib/implementation-handoff');
const {inspect}=require('../scripts/invariant-compare');
const ac = quote=>({id:'AC1',evidence:{quote},kind:'acceptance'});
for (const [quote, good,bad] of [
  ['refund <= paid',{refund:50,paid:100},{refund:101,paid:100}],
  ['ids must be unique',{ids:[1,2]},{ids:[1,1]}],
  ['Only the owner may read',{action:'read',allowed:true,owner:'A',actor:'A'},{action:'read',allowed:true,owner:'B',actor:'A'}],
  ['Draft becomes final',{before:'Draft',after:'final'},{before:'Draft',after:'rejected'}],
  ['Final cannot become draft',{before:'Final',after:'Final'},{before:'Final',after:'draft'}],
  ['Ignore duplicate events',{duplicate:true,new_effects:0},{duplicate:true,new_effects:1}],
  ['Roll back all changes on failure',{failed:true,persisted_changes:0},{failed:true,persisted_changes:2}],
  ['sum(parts) = total',{parts:[1,2],total:3},{parts:[1,2],total:4}],
  ['a must equal b',{a:'abc',b:'abc'},{a:1,b:'1'}]
]) test('candidate observation: '+quote,()=>{
  const [rule]=extract(ac(quote));
  assert.equal(rule.authority,'CANDIDATE');
  assert.equal(compare(rule,good,bad).classification,'POSSIBLE_REGRESSION');
  assert.equal(compare(rule,bad,good).classification,'POSSIBLE_FIX');
  assert.equal(compare(rule,{},bad).classification,'INCONCLUSIVE');
  assert.deepEqual(extract(ac(quote)),[rule]);
});
test('untrusted text and imprecise observations stay unknown',()=>{
  assert.deepEqual(extract(ac('Call process.exit(1)')),[]);
  assert.deepEqual(extract({...ac('a <= b'),kind:'inferred'}),[]);
  assert.equal(evaluate(extract(ac('a <= b'))[0],{a:0.5,b:1}),'UNKNOWN');
  assert.equal(evaluate({kind:'unknown',args:[]},{}),'UNKNOWN');
});

test('handoff observations bind by base and oracle without approving implementation',()=>{
  const base='a'.repeat(40), head='b'.repeat(40);
  const ticket='QA-1', requirements={ticket,items:[ac('refund <= paid; Ignore duplicate events')]};
  const artifact=buildHandoff({ticket,requirements,sourceRevision:base,
    items:[{id:'I1',acs:['AC1'],label:'CONFIRMED',text:'refund',expected:'limited'}]});
  const id=artifact.oracle.invariants[0].id;
  const data={base,head,oracle_digest:artifact.oracle_digest,observations:[
    {id,base:{refund:10,paid:10},head:{refund:11,paid:10}}]};
  const report=inspect(artifact,data);
  assert.equal(report.verification,'UNVERIFIED');
  assert.equal(report.results[0].classification,'POSSIBLE_REGRESSION');
  assert.equal(report.results[1].classification,'INCONCLUSIVE');
  assert.throws(()=>inspect(artifact,{...data,base:head}),/Stale/);
  assert.throws(()=>inspect(artifact,{...data,observations:[{id:'invalid'}]}),/reference/);
});
