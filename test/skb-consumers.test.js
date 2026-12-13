'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {fixture,cartConsumers}=require('./fixtures/skb');

test('consumer graph matches verb, expanded prefix and every supported version',t=>{
  const {root,repos}=fixture(t);
  process.env.ARW_RUNS_DIR=path.join(root,'runs');
  const {registry}=require('../src/lib/skb/store');
  const {command}=require('../src/lib/skb/scan');
  registry('init','shop',{},repos);
  registry('add-source','shop',{repo:'example/server',role:'backend'},repos);
  registry('add-source','shop',{repo:'example/client',role:'web',ref:'HEAD',refs:'v1'},repos);
  command('scan','shop',{},repos);
  const g=command('graph','shop',{},repos);
  const nodes=new Map(g.nodes.map(n=>[n.id,n]));
  const actual=g.edges.filter(e=>e.kind==='CONSUMES' && nodes.get(e.to)?.name==='GET /api/cart/total/{id}').map(e=>nodes.get(e.from));
  for(const ref of ['HEAD','v1']) assert.deepEqual(actual.filter(n=>n.ref===ref).map(n=>n.path).sort(),
    [...cartConsumers,...(ref==='HEAD'?[]:['Old.swift'])].sort());
  assert.ok(g.edges.some(e=>e.kind==='CONSUMES' && nodes.get(e.to)?.name==='POST /refund'));
});

test('multi-version evidence cannot fall back to another SHA',t=>{
  const {root,client}=fixture(t);
  const {makeSources,validateEvidence}=require('../src/lib/validate');
  const {freezeRelated}=require('../src/lib/related');
  const related=freezeRelated([{name:'example/client',dir:client.dir,sha:client.head,resolved_refs:[
    {ref:'HEAD',sha:client.head},{ref:'v1',sha:client.base}]}]);
  const sources=makeSources(root,{context_id:'test',source:{related}});
  const ev={kind:'code',repo:'example/client',path:'Old.swift',start_line:1,end_line:1,
    quote:'let url = URL(string: "/api/cart/total/1")!'};
  assert.ok(validateEvidence(ev,sources,'e').length);
  assert.ok(validateEvidence({...ev,source_ref_id:client.head},sources,'e').length);
  assert.ok(validateEvidence({...ev,source_ref_id:'a'.repeat(40)},sources,'e').length);
  assert.deepEqual(validateEvidence({...ev,source_ref_id:client.base},sources,'e'),[]);
  const schema=require('../src/lib/schema');
  for(const def of ['evidence','verdictEvidence']) {
    assert.deepEqual(schema.validateAgainst('review',{...ev,source_ref_id:client.base},def),[]);
    assert.ok(schema.validateAgainst('review',{...ev,source_ref_id:'v1'},def).length);
    assert.ok(schema.strictSchema(schema.prunedSchema('review',def)));
  }
  const single=makeSources(root,{context_id:'single',source:{related:freezeRelated([{name:ev.repo,dir:client.dir,sha:client.base}])}});
  assert.deepEqual(validateEvidence(ev,single,'e'),[]);
});
