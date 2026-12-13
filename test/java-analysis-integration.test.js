'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {tmpDir,sh,write}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('java-ir-runs-');
const {javaVersion,javaCallGraph}=require('../src/lib/java-ast');
const {buildEvidencePack}=require('../src/lib/evidence-pack');
const business=require('../src/lib/java-business');
const git=require('../src/lib/git');
const {parsePatch}=require('../src/lib/patch');
const {snapshot}=require('../src/lib/java-diff');
const {query}=require('../src/lib/java-analysis');
const env={ARW_JAVA_CAPABILITIES:'on',ARW_JAVA_BUSINESS_CHECKS:'on',ARW_JAVA_SEMANTIC_GRAPH:'on',
  ARW_JAVA_AST:'on',ARW_IMPACT:'on',ARW_JAVA_ANALYSIS_LEVEL:'diff',ARW_JAVA_SEMANTIC_CONTEXT:'off'};

// Keycloak clean PRs change API metadata. An annotation attribute is not a write.
test('annotation attributes never produce runtime writes',{skip:javaVersion()<11},()=>{
  const cwd=tmpDir('java-annotation-');
  write(cwd,'Meta.java','@interface Info { int id(); } class Meta { @Info(id=3) int f(){return 1;} }');
  const g=javaCallGraph(cwd,['Meta.java'],{env:{...process.env,...env}});
  assert.deepEqual(g.analysis.facts.filter(f=>f.kind==='WRITE'),[]);
});

test('real evidence pack compares pinned boundaries and scopes context to the owning file',{skip:javaVersion()<11},()=>{
  Object.assign(process.env,env);
  const cwd=tmpDir('java-boundary-'),file='p/Order.java';
  sh(cwd,['init','-q']);
  const s='package p; class Order { boolean check(int amount,int limit){\n if(amount>limit) return false;\n return true;\n} }\n';
  write(cwd,file,s);
  sh(cwd,['add',file]);sh(cwd,['commit','-qm','base']);
  const base=git.revParse(cwd,'HEAD');
  write(cwd,file,s.replace('>','>='));
  sh(cwd,['commit','-qam','head']);
  const head=git.revParse(cwd,'HEAD');
  const args={cwd,base,head,parsed:parsePatch(git.diffPatch(cwd,base,head)),changed:git.changedFiles(cwd,base,head)};
  const pack=buildEvidencePack(args);
  const data=pack.java_evidence;
  assert.deepEqual(data.semantic.gaps,[]);
  assert.equal(data.semantic.changes.length,1);
  assert.equal(data.semantic.changes[0].category,'BOUNDARY_CHANGE');
  const units=[{covers:['file:'+file]},{covers:['file:Other.java']}];
  business.attach(units,data);
  assert.doesNotMatch(business.prompt(units[0]),/BOUNDARY_CHANGE/);
  process.env.ARW_JAVA_SEMANTIC_CONTEXT='on';
  const active=buildEvidencePack(args);
  business.attach(units,active.java_evidence);
  assert.match(business.prompt(units[0]),/BOUNDARY_CHANGE/);
  assert.doesNotMatch(business.prompt(units[1]),/BOUNDARY_CHANGE/);
  assert.equal(git.revParse(cwd,'HEAD'),head);
  assert.equal(git.dirtyFiles(cwd).size,0);
  for(const bad of ['../outside.java','a/../../b.java','X:\\evil.java','a\nb.java','/absolute.java','a/.git/../b.java'])
    assert.throws(()=>snapshot(cwd,head,[bad],()=>{}),/Invalid Java snapshot/);
});

test('ambiguous aliases, recursion, unresolved calls and exceptional exits remain explicit',{skip:javaVersion()<11},()=>{
  const cwd=tmpDir('java-flow-');
  write(cwd,'Flow.java',`import java.util.*;
class Flow {
 void walk(List<String> a){ if(a.size()>2) walk(a); a.clear(); }
 void run(boolean choose){
   List<String> x=new ArrayList<>(), y=new ArrayList<>();
   List<String> z=x;
   if(choose) z=y;
   z.add("x");
   try { walk(x); if(choose) throw new RuntimeException(); }
   catch(RuntimeException e){ y.clear(); }
   finally { x.clear(); }
   Missing.foo();
 }
}`);
  const g=javaCallGraph(cwd,['Flow.java'],{env:{...process.env,...env}});
  assert.equal(g.error,undefined);
  const a=g.analysis;
  const f=a.facts.find(f=>f.kind==='MUTATION'&&f.operation==='add');
  assert.equal(f.resolution,'CANDIDATE');
  assert.equal(f.objects.length,2);
  assert.ok(a.gaps.some(s=>s.includes('UNRESOLVED')));
  const q=query(a);
  assert.ok(q.originsOf(f.id).length>=2);
  assert.ok(q.pathsBetween(q.originsOf(f.id)[0].id,f.id).length>=2);
  assert.ok(q.mutationsOf(f.objects[0]).includes(f));
  assert.ok(q.consumersOf(f.objects[0]).length);
  assert.ok(q.effectsOf(f.method).includes(f));
  assert.ok(q.callersOf(a.summaries.find(m=>m.method.includes('#walk')).method).length>=2);
  assert.ok(a.summaries.some(m=>m.cfg.some(e=>e.kind==='CATCH')));
  assert.ok(a.summaries.some(m=>m.cfg.some(e=>e.kind==='THROW'&&e.to!==null)));
});
