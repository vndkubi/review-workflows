'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {tmpDir,write}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir();
const ast=require('../src/lib/java-ast');
const {compare}=require('../src/lib/java-diff');
const {analyze}=require('../src/lib/behavior');
const names=['tank','ship','mech','air'];
function source(after){
  return `class Base { boolean configurable=true; int size; }
final class Blocks {
  static Base tank,ship,mech,air;
  static int n;
  static {n=${after?4:2};}
  int field=${after?3:2};
  {field+=${after?2:1};}
  Blocks(){this(3);}
  Blocks(int x){this.field=${after?'x':'2'};}
  void setField(int x){this.field=x;}
  boolean read(){return tank.configurable;}
  static void load(){
    ${names.map(k=>k+'=new Base(){{size=3;'+(after?'configurable=false;':'')+'size=4;}};').join('\n')}
  }
  void run(Blocks a, Blocks b){
    Blocks alias=a;
    alias.field=${after?5:6};
    alias=b;
    alias.setField(${after?9:8});
    int field=1;
    field++;
  }
}`;
}
function index(text){
 const dir=tmpDir();write(dir,'Blocks.java',text);
 const g=ast.javaCallGraph(dir,['Blocks.java'],{env:{...process.env,ARW_INDEX_CACHE:'off',ARW_JAVA_ANALYSIS_LEVEL:'diff'}});
 assert.ok(g.analysis,g.error);assert.deepEqual(g.parseErrors,[]);
 assert.ok(!g.analysis.gaps.some(x=>x.includes('analysis failed')),g.analysis.gaps.join('\n'));
 return g.analysis;
}
// Mindustry ec2bc543 added four independent assignments inside anonymous classes.
test('anonymous initialization and receiver changes stay distinct',{skip:!ast.enabled()},()=>{
 const before=index(source(false)),after=index(source(true));
 const files=new Set(['Blocks.java']);
 const diff=compare(before,after,files);
 const init=diff.changes.filter(c=>c.context_kind==='ANONYMOUS_INITIALIZER');
 assert.equal(init.length,4);
 assert.equal(new Set(init.map(c=>c.object_key)).size,4);
 for(const name of names)assert.ok(init.some(c=>c.object_key.endsWith('.'+name)&&c.field==='Base.configurable'&&c.category==='STATE_ADDED'&&c.head.expression==='BOOLEAN_LITERAL:false'));
 for(const kind of ['STATIC_INITIALIZER','INSTANCE_INITIALIZER','FIELD_INITIALIZER','CONSTRUCTOR'])
   assert.equal(diff.changes.filter(c=>c.context_kind===kind).length,1,kind);
 assert.ok(after.facts.some(f=>f.kind==='MUTATION'&&f.operation==='Blocks.field'&&f.method.includes('#run(')), 'retain mutation on a parameter receiver');
 const writes=diff.changes.filter(c=>c.method.includes('#run(')&&c.field);
 assert.equal(writes.length,2);
 assert.match(writes[0].object_key,/param:0$/);
 assert.match(writes[1].object_key,/param:1$/);
 assert.equal(writes[1].origin,'SETTER');
 assert.ok(writes[1].head.setter);
 assert.ok(after.edges.some(e=>e.kind==='DELEGATES_TO'));
 assert.ok(after.edges.some(e=>e.kind==='INITIALIZES'));
 const b=analyze({analysis:after,semantic:diff,boundary:{facts:[],prior:[],links:[]}}, {});
 assert.ok(b.readers.some(r=>r.binding==='EXACT'&&r.method.includes('#read(')));
 const evidence=require('../src/lib/evidence-graph');
 const pack={java_evidence:{semantic:diff}};
 const graph=evidence.build(pack,{repo:'demo',head_sha:'a'},[],b);
 const ref=graph.nodes.find(n=>n.kind==='SEMANTIC_CHANGE'&&n.origin==='SETTER');
 assert.equal(graph.edges.filter(e=>e.from===ref.id&&e.kind==='SUPPORTED_BY').length,4);
 assert.ok(graph.edges.some(e=>e.kind==='READS'));
 assert.ok(!evidence.build(pack,{repo:'demo',head_sha:'a'}).edges.some(e=>e.kind==='READS'));
 assert.deepEqual(compare(after,index('\n\n'+source(true).replaceAll('=',' = ' ).replace('+ =','+=')),files).changes,[]);
});

test('repeated writes align within one receiver and renamed file',()=>{
 const w=(value,i)=>({file:'Old.java',method:'A#f()',kind:'WRITE',field:'A.x',symbol:'A.x',object_key:'A#this',
   line:i+1,expression:String(value),context_kind:'METHOD',origin:'DIRECT'});
 const graph=(values,rename=false)=>({summaries:[],facts:values.map((v,i)=>({...w(v,i),file:rename?'New.java':'Old.java'}))});
 const run=(a,b)=>compare(graph(a),graph(b,true),new Set(['New.java']),new Map([['Old.java','New.java']]));
 assert.deepEqual(run([1,2,3],[1,4,2,3]).changes.map(c=>c.category),['STATE_ADDED']);
 const removed=run([1,4,2,3],[1,2,3]).changes;
 assert.equal(removed.length,1);
 assert.equal(removed[0].category,'STATE_REMOVED');
 assert.equal(removed[0].base.file,'Old.java');
 assert.deepEqual(run([1,2],[2,1]).changes.map(c=>c.category),['STATE_REORDERED','STATE_REORDERED']);
 assert.ok(run(Array(300).fill(1),Array(300).fill(2)).gaps.some(x=>x.includes('STATE_ALIGNMENT_LIMIT')));
});
test('ambiguous setters and merged aliases cannot be resolved as exact writes',{skip:!ast.enabled()},()=>{
 const g=index(`class Blocks {
   int n;
   void setN(int x){this.n=x;}
   final void setMaybe(int x){if(x>0)this.n=x;}
   void run(Blocks a,Blocks b,boolean choice){
    a.setN(3);
    b.setMaybe(3);
    Blocks x=choice?a:b;
    x.n=9;
    b.n++;
    --a.n;
    Blocks local=new Blocks();
    local.setN(42);
   }
   {n=1;}
   {n=2;}
 }`);
 assert.deepEqual(g.facts.filter(f=>f.origin==='SETTER').map(f=>f.expression),['INT_LITERAL:42']);
 assert.equal(g.gaps.filter(x=>x.includes('UNVERIFIED_SETTER')).length,2);
 assert.ok(g.gaps.some(x=>x.includes('AMBIGUOUS_INITIALIZER_MAPPING')));
 const writes=g.facts.filter(f=>f.kind==='WRITE'&&f.method.includes('#run'));
 assert.equal(writes[0].resolution,'CANDIDATE');
 assert.deepEqual(writes.slice(1,3).map(f=>f.operation),['POSTFIX_INCREMENT','PREFIX_DECREMENT']);
});

test('nested anonymous identifiers grow linearly in nesting depth',{skip:!ast.enabled()},()=>{
 const nested=depth=>depth?'new Blocks(){{ use('+nested(depth-1)+'); }}':'new Blocks()';
 const g=index('class Blocks { static void use(Blocks x){} void run(){ Blocks x='+nested(8)+'; }}');
 const contexts=g.summaries.filter(s=>s.context_kind==='ANONYMOUS_INITIALIZER');
 assert.equal(contexts.length,8);
 const sizes=contexts.map(s=>s.method.length);
 assert.ok(Math.max(...sizes)<1024,JSON.stringify(sizes));
 assert.ok(g.gaps.some(x=>x.includes('AMBIGUOUS_INITIALIZER_MAPPING')));
});
