'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {tmpDir, write, sh} = require('./helpers');
const ast = require('../src/lib/java-ast');
const cap = require('../src/lib/java-capabilities');
const env = {...process.env, ARW_RUNS_DIR:tmpDir('analysis-runs-'), ARW_JAVA_CAPABILITIES:'on',
  ARW_JAVA_ANALYSIS_LEVEL:'control', ARW_JAVA_SEMANTIC_GRAPH:'on', ARW_JAVA_BUSINESS_CHECKS:'on'};

// Seen on appsmithorg/appsmith#39971. A shared write and a downstream read
// are separate questions. A method named flatMap is not proof of Reactor.
test('compiler facts preserve identity, overloads and cross-file writes', {skip:ast.javaVersion()<11}, () => {
  const cwd=tmpDir('analysis-');
  write(cwd,'Helper.java',`import java.util.*;
class Helper {
 static void put(List<String> a, String x){ a.add(x); }
 static void put(Set<String> a, String x){ a.add(x); }
 static void forward(List<String> a){ put(a,"x"); }
}`);
  write(cwd,'Demo.java',`import java.util.*;
import java.util.function.*;
class Demo {
 void flatMap(Consumer<String> c,int n){c.accept("x");}
 void use(Object a){}
 void run(List<String> input){
  final int ONE=1;
  List<String> a=new ArrayList<>();
  List<String> b=a;
  flatMap(b::add,ONE);
  b.addAll(input);
  Helper.forward(b);
  use(a.size());
  b=new ArrayList<>(a);
  b.clear();
  if(input==null) return;
  input.clear();
 }
}`);
  sh(cwd,['init','-q']);
  sh(cwd,['add','Demo.java','Helper.java']);
  sh(cwd,['commit','-qm','fixture']);
  const files=['Demo.java','Helper.java'];
  const graph=ast.javaCallGraph(cwd,files,{env});
  assert.equal(graph.error,undefined);
  assert.ok(graph.analysis,'missing semantic analysis');
  const {facts,edges}=graph.analysis;
  const find=(kind,line)=>facts.find(f=>f.file==='Demo.java'&&f.kind===kind&&f.line===line);
  const custom=facts.find(f=>f.kind==='CALL'&&f.operation==='flatMap');
  assert.equal(custom.owner,'Demo');
  assert.deepEqual(custom.guards,[]);
  assert.equal(custom.constants[1],1);
  const obj=find('ALLOCATION',8).objects;
  assert.deepEqual(find('ALIAS',9).objects,obj);
  for (const n of [10,11,12]) assert.deepEqual(find('MUTATION',n).objects,obj);
  assert.deepEqual(find('READ',13).objects,obj);
  assert.notDeepEqual(find('MUTATION',15).objects,obj);
  assert.ok(find('GUARD',16));
  assert.ok(edges.some(e=>e.kind==='PASSES_TO'));
  assert.ok(edges.some(e=>e.kind==='MUTATES'));
  assert.equal(graph.analysis.summaries.filter(s=>s.method.includes('Helper#put(')).length,2);
  const cached=ast.javaCallGraph(cwd,files.reverse(),{env});
  assert.equal(cached.cached,true);
  assert.deepEqual(cached.analysis,graph.analysis);
  assert.equal(ast.javaCallGraph(cwd,files,{env:{...env,ARW_JAVA_ANALYSIS_LEVEL:'legacy'}}).analysis,undefined);
});

test('semantic analysis and prompt activation are independently configurable',()=>{
  assert.equal(cap.features({}).level,'diff');
  assert.throws(()=>cap.features({ARW_JAVA_ANALYSIS_LEVEL:'bad'}));
  assert.throws(()=>cap.features({ARW_JAVA_CAPABILITIES:'off',ARW_JAVA_ANALYSIS_LEVEL:'symbols'}));
  assert.throws(()=>cap.features({ARW_JAVA_ANALYSIS_LEVEL:'legacy',ARW_JAVA_SEMANTIC_CONTEXT:'on'}));
  assert.equal(cap.features(env).context,false);
});
