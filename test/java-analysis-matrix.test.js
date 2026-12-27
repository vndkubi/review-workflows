'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {tmpDir,write}=require('./helpers');
const {javaCallGraph,javaVersion}=require('../src/lib/java-ast');
const {adapter}=require('../src/lib/java-analysis');
const {compare}=require('../src/lib/java-diff');
const {features}=require('../src/lib/java-capabilities');

// Compile related scenarios once, assert each independently.
test('compiler matrix', {skip:javaVersion()<11},async t=>{
  const cases=[];
  const add=(label,body,check)=>cases.push({label,body,check});
  for(const type of ['byte','short','int','long','float','double','boolean','char','String','Object','Integer','Long'])
    add('overload '+type,'sink(('+type+')'+(type==='boolean'?'false':/^[A-Z]/.test(type)?'null':'1')+');',
      facts=>assert.ok(facts.some(f=>f.target==='Matrix#sink('+(/^[A-Z]/.test(type)?'java.lang.':'')+type+')')));
  for(const [value,expected] of [['1',1],['2',2],['1+2',3],['-1',-1],['0x10',16],['1<<3',8],['2*3',6],['1|2',3]])
    add('constant '+value,'final int n='+value+'; sink(n);',facts=>assert.equal(facts.find(f=>f.kind==='CALL').constants[0],expected));
  for(const type of ['ArrayList','LinkedList','Vector','HashSet']) for(const mode of ['alias','copy','rebind','join']) {
    const body='Collection<String> a=new '+type+'<>(); Collection<String> b='+(mode==='copy'?'new '+type+'<>(a)':'a')+'; '+
      (mode==='join'?'if(flag)b=new '+type+'<>();':mode==='rebind'?'b=new '+type+'<>();':'')+'b.clear();';
    add(type+' '+mode,body,facts=>{
      const a=facts.find(f=>f.kind==='ALLOCATION'),m=facts.find(f=>f.kind==='MUTATION');
      assert.equal(m.objects.includes(a.objects[0]),['alias','join'].includes(mode));
      assert.equal(m.objects.length,mode==='join'?2:1);
      if(mode==='join') assert.equal(m.resolution,'CANDIDATE');
    });
  }
  for(const op of ['add("a")','addAll(x)','remove("a")','clear()','retainAll(x)','removeAll(x)','set(0,"a")','sort(null)','replaceAll(s->s)','removeIf(s->false)','size()','contains("a")'])
    add('list '+op,'List<String> x=new ArrayList<>(); x.'+op+';',facts=>
      assert.equal(facts.some(f=>f.kind==='MUTATION'),!/^size|^contains/.test(op)));
  for(const [i,op] of ['add("v")','clear()','addAll(x)','remove("v")','retainAll(x)','removeAll(x)','sort(null)','set(0,"v")'].entries()) {
    for(const alias of [false,true]) {
      const body='List<String> x=new ArrayList<>(); '+(alias?'List<String> y=x; ':'')+'Ops.m'+i+'('+(alias?'y':'x')+');';
      add('helper '+op+' alias='+alias,body,facts=>{
        const m=facts.find(f=>f.kind==='MUTATION');
        assert.equal(m.operation,op.split('(')[0]);
        assert.ok(m.source);
      });
      add('flow '+op+' alias='+alias,body.replace('Ops.m','Ops.forward'),(facts,edges)=>{
        const m=facts.find(f=>f.kind==='MUTATION');
        assert.ok(edges.some(e=>e.from===m.source&&e.to===m.id));
        assert.ok(edges.some(e=>e.kind==='PASSES_TO'&&facts.some(f=>f.id===e.to)));
      });
    }
  }
  for(const [condition,edge] of [
    ['if(flag)return;','TRUE'],['if(!flag)return;else sink(1);','FALSE'],
    ['while(flag)break;','BREAK'],['while(flag)continue;','CONTINUE'],
    ['for(int i=0;i<2;i++)sink(i);','LOOP'],['do{sink(1);}while(flag);','LOOP'],
    ['for(String s:new String[0])sink(s);','EXIT'],['if(flag&&flag)return;','SHORT_CIRCUIT'],
    ['if(flag||flag)return;','SHORT_CIRCUIT'],['switch((int)1){case 1:break;}','CASE'],
    ['throw new RuntimeException();','THROW'],['return;','RETURN'],
    ['synchronized(this){sink(0);}','SYNCHRONIZED'],['try{sink(1);}finally{sink(2);}','TRY'],
    ['try{sink(1);}catch(Exception e){sink(2);}','CATCH'],['if(flag){if(!flag)return;}','TRUE'],
    ['while(flag){if(!flag)break;}','BREAK'],['if(flag)throw new RuntimeException();','THROW'],
    ['if(flag)return; sink(1);','NEXT'],['try{throw new RuntimeException();}catch(Exception e){}','POSSIBLE_EXCEPTION']
  ]) add('flow '+condition,condition,(_f,_e,cfg)=>assert.ok(cfg.some(e=>e.kind===edge)));
  const dir=tmpDir('arw-jmatrix-');
  const overloads=['byte','short','int','long','float','double','boolean','char','String','Object','Integer','Long'];
  write(dir,'Matrix.java','import java.util.*; class Matrix {\n'+overloads.map(x=>'void sink('+x+' x){}').join('\n')+'\n'+
    cases.map((x,i)=>'void example'+i+'(boolean flag){'+x.body+'}').join('\n')+'\n}');
  write(dir,'Ops.java','import java.util.*; class Ops {\n'+
    ['add("v")','clear()','addAll(x)','remove("v")','retainAll(x)','removeAll(x)','sort(null)','set(0,"v")'].map((op,i)=>
      'static void m'+i+'(List<String> x){ x.'+op+'; } static void forward'+i+'(List<String> a){m'+i+'(a);}').join('\n')+'}');
  const g=javaCallGraph(dir,['Matrix.java','Ops.java'],{env:{...process.env,ARW_JAVA_ANALYSIS_LEVEL:'control',ARW_JAVA_CAPABILITIES:'on'}});
  assert.equal(g.error,undefined);
  assert.deepEqual(g.parseErrors,[]);
  assert.deepEqual(g.analysis.gaps,[]);
  for(const [i,c] of cases.entries()) await t.test(c.label,()=>{
    const m='Matrix#example'+i+'(boolean)';
    c.check(g.analysis.facts.filter(f=>f.method===m),g.analysis.edges,g.analysis.summaries.find(s=>s.method===m).cfg);
  });
});

for(const owner of ['reactor.core.publisher.Flux','reactor.core.publisher.Mono','java.util.stream.Stream','java.util.Optional','custom.Flux'])
  for(const limit of [1,2,null,0]) test('flatMap '+owner+' limit='+limit,()=>{
    const result=adapter({owner,name:'flatMap',target:owner+'#flatMap(java.util.function.Function,int)',constants:[null,limit]});
    assert.equal(result.guards.includes('concurrency=1'),owner==='reactor.core.publisher.Flux'&&limit===1);
    assert.equal(!!result.effect,owner==='reactor.core.publisher.Flux');
  });

for(const [owner,name,effect] of [
  ['java.lang.Thread','join','ASYNC_BOUNDARY'],['java.lang.Thread','start','ASYNC_BOUNDARY'],
  ['java.util.concurrent.Future','get','ASYNC_BOUNDARY'],['java.util.concurrent.CompletableFuture','join','ASYNC_BOUNDARY'],
  ['jakarta.persistence.EntityManager','flush','PERSISTENCE'],['javax.persistence.EntityManager','persist','PERSISTENCE'],
  ['org.springframework.data.repository.CrudRepository','save','PERSISTENCE'],
  ['org.springframework.context.ApplicationEventPublisher','publishEvent','EVENT_PUBLICATION'],
  ['javax.enterprise.event.Event','fire','EVENT_PUBLICATION'],['jakarta.enterprise.event.Event','fireAsync','EVENT_PUBLICATION'],
  ['javax.jms.MessageProducer','send','EVENT_PUBLICATION'],['jakarta.jms.JMSProducer','send','EVENT_PUBLICATION'],
  ['app.Repository','save'],['app.Thread','start'],['app.Event','fire'],['app.Mock','join']
]) test('adapter '+owner+' '+name,()=>assert.equal(adapter({owner,name}).effect,effect));

for(const kind of ['GUARD','RETURN_FLOW','WRITE','SIDE_EFFECT','ASYNC_BOUNDARY','THROW']) {
  for(const mode of ['added','removed','changed','renamed']) test('diff '+kind+' '+mode,()=>{
    const old={file:'A.java',line:4,method:'Example#run()',kind,operation:'before'};
    const after={...old,file:'B.java',line:7,operation:mode==='changed'?'after':'before'};
    const a={facts:mode==='added'?[]:[old],summaries:[]}, b={facts:mode==='removed'?[]:[after],summaries:[]};
    const r=compare(a,b,new Set(['B.java']),new Map([['A.java','B.java']]));
    assert.equal(r.changes.length,mode==='renamed'?0:1);
    if(r.changes.length) assert.equal(r.changes[0].intent,'UNKNOWN');
  });
}
for(const level of ['symbols','aliases','effects','flow','control','diff']) {
  test('reject disabled capabilities '+level,()=>assert.throws(()=>features({ARW_JAVA_CAPABILITIES:'off',ARW_JAVA_ANALYSIS_LEVEL:level})));
  test('reject context without business checks '+level,()=>assert.throws(()=>features({
    ARW_JAVA_ANALYSIS_LEVEL:level,ARW_JAVA_SEMANTIC_CONTEXT:'on',ARW_JAVA_CAPABILITIES:'on',ARW_JAVA_BUSINESS_CHECKS:'off'})));
}

// A real reviewer reported that 90 <= score rejected 90 after the semantic
// diff called the rewrite of score >= 90 a contract change.
test('return comparisons preserve boundaries when the integer literal moves',()=>{
  const id='IDENTIFIER:score', n='INT_LITERAL:90';
  const fact=(operation,left,right)=>({
    kind:'RETURN_FLOW',resolution:'RESOLVED',file:'Exam.java',method:'Exam#distinction(int)',
    line:7,end:7,operation,expression:[operation,left,right].join(':'),
  });
  const graph=f=>({facts:[f],summaries:[]});
  const edits=(a,b)=>compare(graph(a),graph(b),new Set(['Exam.java'])).changes;
  for(const suffix of ['','_EQUAL']){
    const a=fact('GREATER_THAN'+suffix,id,n),b=fact('LESS_THAN'+suffix,n,id);
    assert.deepEqual(edits(a,b),[]);
    assert.deepEqual(edits(b,a),[]);
    assert.deepEqual(edits(fact(a.operation,n,id),fact(b.operation,id,n)),[]);
    assert.equal(edits(a,fact(a.operation,n,id)).length,1);
    assert.equal(edits(a,fact(b.operation,'INT_LITERAL:91',id)).length,1);
    assert.equal(edits(a,fact(b.operation,n,'IDENTIFIER:rank')).length,1);
    assert.equal(edits({...a,resolution:'UNKNOWN'},b).length,1);
    assert.equal(edits({...a,kind:'GUARD'},{...b,kind:'GUARD'}).length,1);
    assert.equal(edits(fact(a.operation,'METHOD_INVOCATION:score',n),fact(b.operation,n,'METHOD_INVOCATION:score')).length,1);
  }
  const before=fact('GREATER_THAN_EQUAL',id,n),after=fact('LESS_THAN',n,id);
  const [edit]=edits(before,after);
  assert.equal(edit.category,'CONTRACT_CHANGED');
  assert.equal(edit.head.expression,after.expression);
  assert.equal(edit.base.expression,before.expression);
});
