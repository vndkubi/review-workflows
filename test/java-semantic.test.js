'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { connect } = require('../src/lib/java-semantic');

function eventFacts(ns, qualifiers = '', observer = 'Observes') {
  return [
    { file:'A.java', line:1, source:'annotation', name:ns+'.inject.Inject', owner:'A', variable:'bus', type:ns+'.enterprise.event.Event', param:'p.Created', annotations:ns+'.inject.Inject '+qualifiers, kind:'injection' },
    { file:'A.java', line:3, source:'invocation', name:'fire', receiver:'bus', owner:'A', method:'send', kind:'event' },
    { file:'B.java', line:4, source:'annotation', name:ns+'.enterprise.event.'+observer, owner:'B', method:'onCreated', type:'p.Created', annotations:ns+'.enterprise.event.'+observer, kind:'event',args:'during = TransactionPhase.AFTER_SUCCESS' },
  ];
}
const link = (facts, types = []) => connect(facts, { types: new Map(types), calls:new Map(), ambiguous:new Set() }, ['A.java']);
test('Spring event listeners and literal JMS destinations are scoped candidates', () => {
  const base = {file:'A.java',owner:'A',line:1,source:'invocation'};
  const consumer = {file:'B.java',owner:'B',line:2,source:'annotation'};
  const graph = link([
    {...base,name:'publishEvent',kind:'event',args:'p.Created'},
    {...consumer,name:'org.springframework.context.event.EventListener',kind:'event',type:'p.Created'},
    {...base,name:'send',kind:'messaging',args:'orders'},
    {...consumer,name:'org.springframework.jms.annotation.JmsListener',kind:'messaging',args:'destination = "orders"'},
    {...consumer,name:'org.springframework.jms.annotation.JmsListener',kind:'messaging',args:'destination = "other"'},
  ]);
  assert.deepEqual(graph.edges.map(e=>e.kind), ['spring-event','messaging']);
  assert.ok(graph.edges.every(e=>e.confidence==='CANDIDATE'));
});
for (const ns of ['javax', 'jakarta']) {
  test(ns + ' CDI uses the receiver type, phase and notification mode', () => {
    const facts = eventFacts(ns);
    const result = link(facts);
    assert.ok(result.edges.some(e => e.to.file === 'B.java' && e.phase === 'AFTER_SUCCESS' && e.confidence === 'CANDIDATE'));
    for (const override of [{ type:'q.Created' }, { name:ns+'.enterprise.event.ObservesAsync' }]) {
      assert.ok(!link([...facts.slice(0,2), {...facts[2], ...override}]).edges.some(e => e.to?.file === 'B.java'));
    }
    const async = eventFacts(ns,'','ObservesAsync');
    async[1].name = 'fireAsync';
    assert.equal(link(async).edges[0].to.file,'B.java');
  });
  test(ns + ' custom qualifiers never produce a certain link', () => {
    const result = link(eventFacts(ns,'p.Important'));
    assert.ok(result.gaps.some(g => /qualifier/.test(g)));
    assert.ok(!result.edges.some(e => e.confidence === 'RESOLVED'));
  });
}
test('ambiguous injection retains both implementations without inflating confirmed callers', () => {
  const facts = [{source:'annotation',name:'jakarta.inject.Inject',kind:'injection',file:'A.java',line:3,owner:'A',type:'p.I',variable:'i'}];
  const result = link(facts, ['B','C'].map(x=>['p.'+x,{file:x+'.java',line:1,supers:['p.I']}]));
  assert.equal(result.edges.length, 2);
  assert.ok(result.edges.every(e=>e.confidence==='CANDIDATE'));
  assert.ok(result.gaps.length);
});
