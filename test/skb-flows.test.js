'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {fixture,commit}=require('./fixtures/skb');

test('entrypoints include user actions, scheduled jobs and listeners, with orphan writes explicitly accounted', t=>{
  const {root,repos,server}=fixture(t);
  process.env.ARW_RUNS_DIR=path.join(root,'runs');
  const {registry}=require('../src/lib/skb/store');
  const {sync,snapshot}=require('../src/lib/skb/sync');
  const {discover}=require('../src/lib/skb/flows');
  commit(server.dir,{
    'Expiry.java':'class Expiry {\n @Scheduled(fixedDelay=5000)\n public void expire() { orders.delete(order); }\n}',
    'Orphan.java':'class Orphan {\n public void unseen() { store.persist(event); }\n}',
    'Retry.java':'class Retry {\n @KafkaListener(topics="refund.done")\n public void receive() { history.save(event); }\n}',
  });
  registry('init','a',{},repos);
  for(const [repo,role] of [['example/server','backend'],['example/client','web']])
    registry('add-source','a',{repo,role},repos);
  sync('a',repos);
  const graph=snapshot('a').graph;
  const data=discover(graph);
  const nodes=new Map(graph.nodes.map(n=>[n.id,n]));
  assert.ok(data.flows.some(f=>f.name==='POST /refund' && f.effects.some(id=>nodes.get(id).name==='save')));
  assert.ok(data.flows.some(f=>f.name==='Scheduled' && f.effects.some(id=>nodes.get(id).name==='delete')));
  assert.ok(data.flows.some(f=>f.name==='refund.done' && f.effects.some(id=>nodes.get(id).name==='save')));
  assert.ok(data.flows.some(f=>f.entry && nodes.get(f.entry).path==='Web.ts'));
  assert.ok(data.gaps.some(g=>g.reason==='UNEXPLAINED_EFFECT' && nodes.get(g.node).path==='Orphan.java'));
  assert.equal(data.flows.length,data.coverage.entries);
  assert.equal(data.coverage.effects,data.coverage.mapped_effects+data.coverage.orphan_effects);
});

test('cyclic graphs preserve alternate entries and backlog on bounded traversal',()=>{
  const {discover}=require('../src/lib/skb/flows');
  const graph={
    nodes:['endpoint','endpoint','method','method','write'].map((kind,i)=>({id:String(i),kind,name:kind+i})),
    edges:[[0,2],[1,3],[2,3],[3,2],[3,4]].map(([a,b])=>({from:String(a),to:String(b),status:'RESOLVED'}))
  };
  const full=discover(graph);
  assert.equal(full.flows.length,2);
  assert.ok(full.flows.every(f=>f.effects.includes('4')));
  const limited=discover(graph,{maxVisits:1});
  assert.ok(limited.gaps.some(g=>g.reason==='TRAVERSAL_PENDING' && g.frontier.length));
});
