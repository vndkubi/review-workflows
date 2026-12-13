'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {fixture,commit}=require('./fixtures/skb');

test('graph preserves routes, legacy Java EE, schema, side effects and ambiguous calls', t=>{
  const {root,server,repos}=fixture(t);
  process.env.ARW_RUNS_DIR=path.join(root,'runs');
  const {registry}=require('../src/lib/skb/store');
  const {command}=require('../src/lib/skb/scan');
  commit(server.dir,{
    'Events.java':'class Events {\n @KafkaListener(topics="refund.done")\n public void receive() { Class.forName("Test"); }\n}',
    'Status.java':'enum Status { PAID, UNPAID }',
    'web.xml':'<servlet-class>shop.Checkout</servlet-class>',
    'Other.java':'class Other implements Billing {\n public void refund() { execute(); }\n}',
    'Order.java':'class Order {\n @JsonProperty("paidAmount")\n private BigDecimal amount;\n}',
    'openapi.json':JSON.stringify({openapi:'3.0.0', paths:{'/health':{get:{operationId:'health'}}}}),
  });
  let control;
  for(const backend of ['pack','auto']){
    registry('init',backend,{backend},repos);
    registry('add-source',backend,{repo:'example/server',role:'backend'},repos);
    command('scan',backend,{},repos);
    const graph=command('graph',backend,{},repos);
    if(control) assert.deepEqual(graph,control);
    control=graph;
    const has=(kind,name)=>graph.nodes.some(n=>n.kind===kind && n.name===name);
    for (const route of ['POST /refund','GET /legacy','GET /api/cart/total/{id}']) assert.ok(has('endpoint',route),route);
    assert.ok(has('contract','GET /health'));
    assert.ok(has('table','orders'));
    assert.ok(has('column','orders.amount'));
    assert.ok(has('binding','shop.Checkout'));
    assert.ok(has('enum_value','Status.PAID'));
    assert.ok(has('gap','DYNAMIC_DISPATCH'));
    assert.ok(graph.edges.some(e=>e.kind==='SUBSCRIBES' && e.status==='CANDIDATE'));
    assert.ok(has('field','paidAmount'));
    assert.ok(has('publisher','refund.done'));
    assert.ok(has('listener','onMessage'));
    assert.ok(graph.edges.some(e=>e.kind==='WRITES'));
    assert.ok(graph.edges.some(e=>e.kind==='IMPLEMENTS'));
    assert.ok(graph.edges.some(e=>e.kind==='CALLS' && e.name==='refund' && e.status==='AMBIGUOUS'));
    const group=graph.edges.find(e=>e.kind==='CALLS' && e.name==='refund').to;
    assert.ok(graph.ambiguities[group].length>=2);
    assert.ok(graph.ambiguities[group].every(id=>graph.reverse[id].includes(group)));
    assert.ok(graph.nodes.every(n=>n.line>0 && n.blob && n.sha && n.path));
    for (const e of graph.edges) assert.ok(graph.reverse[e.to].includes(e.from));
  }
});
