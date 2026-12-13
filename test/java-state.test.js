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
 const writes=diff.changes.filter(c=>c.method.includes('#run(')&&c.field);
 assert.equal(writes.length,2);
 assert.match(writes[0].object_key,/param:0$/);
 assert.match(writes[1].object_key,/param:1$/);
 assert.equal(writes[1].origin,'SETTER');
 assert.ok(writes[1].head.setter);
 const b=analyze({analysis:after,semantic:diff,boundary:{facts:[],prior:[],links:[]}}, {});
 assert.ok(b.readers.some(r=>r.binding==='EXACT'&&r.method.includes('#read(')));
 assert.deepEqual(compare(after,index('\n\n'+source(true).replaceAll('=',' = ' ).replace('+ =','+=')),files).changes,[]);
});
