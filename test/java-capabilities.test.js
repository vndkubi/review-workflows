'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, write, sh } = require('./helpers');
const { features, descriptor, analyze } = require('../src/lib/java-capabilities');
const { javaCallGraph, javaVersion } = require('../src/lib/java-ast');

test('Java features are opt-in and dependencies cannot be bypassed', () => {
  assert.equal(features({}).enabled, false);
  assert.throws(() => features({ ARW_JAVA_SEMANTIC_GRAPH: 'on' }), /CAPABILITIES/);
  assert.throws(() => features({ ARW_JAVA_BUSINESS_CHECKS: 'on' }), /SEMANTIC_GRAPH/);
});
test('descriptors are inert, comments ignored and entity input rejected', () => {
  assert.equal(descriptor('web.xml', '<!-- <servlet-class>X</servlet-class> -->').facts.length, 0);
  assert.ok(descriptor('web.xml', '<!DOCTYPE x SYSTEM "file:///x"><web-app/>').gap);
  assert.ok(descriptor('web.xml', '<web-app><servlet-class>p.A</servlet-class></web-app>').facts.some(f => f.value === 'p.A'));
});
test('javac attributes declarations, observer parameters and event dispatch with a separate cache', {skip: javaVersion() < 11}, () => {
  const dir = tmpDir('arw-java-cap-');
  sh(dir, ['init', '-q']);
  write(dir, 'A.java', [
    'import jakarta.ejb.Stateless;',
    'import jakarta.enterprise.event.Observes;',
    'import jakarta.enterprise.event.Event;',
    'import jakarta.inject.Inject;',
    '@Stateless class A {',
    ' @Inject Event<String> bus;',
    ' void submit() { bus.fire("event"); }',
    ' void listen(@Observes String event) {}',
    '}',
  ].join('\n'));
  sh(dir, ['add', 'A.java']);
  sh(dir, ['commit', '-qm', 'example']);
  const env = { ...process.env, ARW_JAVA_CAPABILITIES: 'on', ARW_INDEX_CACHE: 'on', ARW_RUNS_DIR: tmpDir('arw-java-cache-') };
  const read = () => javaCallGraph(dir, ['A.java'], {env});
  const graph = read();
  assert.ok(graph.facts.some(x => x.name === 'jakarta.enterprise.event.Observes' && x.method === 'listen'));
  assert.ok(graph.facts.some(x => x.name === 'fire' && x.receiver === 'bus'));
  const cached = read();
  assert.equal(cached.cached, true);
  assert.deepEqual(cached.facts, graph.facts);
  assert.equal(javaCallGraph(dir, ['A.java'], {env:{...env, ARW_JAVA_CAPABILITIES:'off'}}).facts?.length || 0, 0);
  const result = analyze({cwd:dir, head:'HEAD', changed:['A.java'], ast:graph, env});
  assert.ok(result.facts.some(f => f.kind === 'event'));
  assert.ok(result.facts.some(f => f.kind === 'ejb'));
});
