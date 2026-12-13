'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {classify,region,feasibility}=require('../src/lib/behavior/conditions');
const {evaluate}=require('../src/lib/behavior/predicate');
const {settings,analyze,asyncSignals}=require('../src/lib/behavior');
const {scan,connect}=require('../src/lib/behavior/boundaries');
const {query}=require('../src/lib/graph/query');
const {page}=require('../src/lib/graph/page');
const method='Price#fee(int)',guard={initial:true,parameter:0};
function change(x=10,op='GREATER_THAN',invert=false){
 const cond=k=>({line:4,condition:k+':IDENTIFIER:n:INT_LITERAL:'+x});
 const a=cond(op),b=cond(op+'_EQUAL');
 return {id:'c',file:'P.java',category:'BOUNDARY_CHANGE',method,base:invert?b:a,head:invert?a:b};
}
const call={id:'k',file:'A.java',line:2,kind:'CALL',method:'Api#run(int)',target:method,resolution:'RESOLVED',returns:'int',usage:'RETURN'};
for(const op of ['GREATER_THAN','LESS_THAN'])for(const inv of [true,false])
 for(const value of [-2147483648,-1,0,10,2147483647])test('boundary '+op+inv+value,()=>{
   const c=change(value,op,inv);
   assert.deepEqual(region(c).intervals,[[String(value),String(value)]]);
   assert.equal(feasibility(c,{...call,constants:[value]},guard).feasibility,'FEASIBLE');
   for(const index of [0,1])assert.equal(feasibility(c,{...call,excluded:[{index,value,line:1}]},guard).feasibility,index?'UNKNOWN':'EXCLUDED');
 });
for(const resolution of ['AMBIGUOUS','UNRESOLVED','CANDIDATE'])test('unbound '+resolution,()=>{
 assert.equal(feasibility(change(),{...call,resolution,excluded:[{index:0,value:10}]},guard).feasibility,'UNKNOWN');
});
test('long above safe range',()=>assert.deepEqual(region({...change('9007199254740993'),method:'X#x(long)'}).intervals,[['9007199254740993','9007199254740993']]));
for(const [op,value,rhs,expected] of [['NOT',false,null,true],['EQUAL_TO',null,null,true],['NOT_EQUAL_TO','Status.ACTIVE','Status.CLOSED',true],['CONDITIONAL_AND',true,true,true],['CONDITIONAL_OR',false,true,true],['DECIMAL_COMPARE',10,1,1]]){
 test('predicate '+op,()=>{
   const p={op,arg:{parameter:0},left:{parameter:0},right:{literal:rhs}};
   assert.equal(evaluate(p,[value]),expected);assert.equal(evaluate(p,[]),undefined);
 });
}
function fact(method,kind,operation){return {id:kind+operation,kind,method,file:method.startsWith('Price')?'P.java':'A.java',line:4,resolution:'RESOLVED',operation};}
function run(list,env={}){
 return analyze({repo:'shop',semantic:{changes:[change()]},analysis:{facts:[fact(method,'DECLARATION'),fact(call.method,'DECLARATION'),{...fact(method,'GUARD'),...guard},...list]},boundary:{facts:[],prior:[],links:[]}},env);
}
for(const [k,op,d] of [['MUTATION','add','STATE'],['WRITE','status','STATE'],['THROW','throw','EXCEPTION'],['SIDE_EFFECT','PERSISTENCE','PERSISTENCE'],['SIDE_EFFECT','EVENT_PUBLICATION','EVENT']]){
 for(const usage of ['VARIABLE','RETURN','EXPRESSION_STATEMENT','ASSIGNMENT'])test('dependency '+k+op+usage,()=>{
   const r=run([{...call,usage},fact(method,k,op)]);
   assert.equal(r.impacts.length,1);assert.ok(r.impacts[0].dependencies.includes(d+'_DEPENDENT'));
   assert.equal(r.impacts[0].dependencies.includes('RETURN_DEPENDENT'),usage!=='EXPRESSION_STATEMENT');
   assert.equal(r.execution,'UNKNOWN');
 });
}
test('cycle, depth and visit budget',()=>{
 const inputs=[call,{...call,id:'other',target:call.method,method}];
 assert.equal(run(inputs).impacts.length,2);
 assert.ok(run(inputs,{ARW_FLOW_MAX_HOPS:'1'}).gaps.some(g=>g.reason==='DEPTH_LIMIT'));
 assert.ok(run(inputs,{ARW_FLOW_MAX_VISITS:'1'}).gaps.some(g=>g.reason==='PROPAGATION_LIMIT'));
});
test('shadow is default, off has no output',()=>{
 assert.equal(settings({}).mode,'shadow');assert.equal(run([call],{ARW_BEHAVIORAL_IMPACT:'off'}),null);
 assert.throws(()=>settings({ARW_BEHAVIORAL_IMPACT:'bad'}));
});
for(const [k,expect] of Object.entries({GUARD:'VALIDATION',ASYNC:'ASYNC',CONTRACT:'RETURN',MUTATION:'MUTATION',STATE:'MUTATION',EXCEPTION:'EXCEPTION'}))
 test('categorize '+k,()=>assert.equal(classify({category:k+'_CHANGED'}),expect+'_CHANGE'));
function source(text,repo='a',gaps=[]){return scan({repo,sha:repo.repeat(40),path:'Test.java',text},gaps);}
for(const tx of ['REQUIRES_NEW','NESTED','REQUIRED','NOT_SUPPORTED','MANDATORY','NEVER','SUPPORTS'])
 for(const readOnly of [true,false])test('transaction '+tx+readOnly,()=>{
   const [f]=source('@Transactional(propagation=Propagation.'+tx+', readOnly='+readOnly+', noRollbackFor=Conflict.class)');
   assert.equal(f.propagation,tx);assert.equal(f.readOnly,readOnly);assert.equal(f.rules.length,1);assert.equal(f.execution,'UNKNOWN');
 });
for(const phase of ['AFTER_COMMIT','BEFORE_COMMIT','AFTER_ROLLBACK','AFTER_COMPLETION'])
 test('listener '+phase,()=>assert.equal(source('@TransactionalEventListener(phase=TransactionPhase.'+phase+')')[0].phase,phase));
test('self invocation and catch',()=>assert.deepEqual(source('this.submit();\ncatch (Exception ex) {}').map(f=>f.kind),['SELF_INVOCATION','EXCEPTION_HANDLER']));
for(const [owner,ops] of [['reactor.core.publisher.Flux',['flatMap','concatMap','map','zip','publishOn','subscribeOn','then','onErrorResume']],['java.util.concurrent.CompletableFuture',['thenApply','thenCompose','supplyAsync','runAsync','get','join','allOf','handle','exceptionally']]]){
 for(const operation of ops)test('async '+operation,()=>{
   const item={...call,owner,operation};
   assert.equal(asyncSignals([item]).length,1);
   assert.equal(asyncSignals([{...item,resolution:'CANDIDATE'}]).length,0);
   assert.equal(asyncSignals([{...item,owner:'local.SameName'}]).length,0);
 });
}
for(const guards of [[],['concurrency=1']])test('callback guards '+guards,()=>{
 const signals=asyncSignals([{kind:'MUTATION',callback:{operator:'flatMap',guards}}]);
 assert.equal(signals.some(s=>s.kind==='MAY_RUN_CONCURRENTLY'),!guards.length);
});
for(const verb of ['Get','Post','Patch','Put','Delete']){
 for(const matches of [true,false])test('Feign '+verb+' '+matches,()=>{
   const a=source('@FeignClient("shop")\n@'+verb+'Mapping("/items/{id}")');
   const b=source('@'+verb+'Mapping("/'+(matches?'items':'orders')+'/{key}")','b');
   const links=connect([...a,...b],'a',1,[]);
   assert.equal(links.length,+matches);if(matches)assert.equal(links[0].to.sha,'b'.repeat(40));
 });
}
for(const protocol of ['Kafka','Jms'])for(const topic of ['orders','a/b','billing.v2','other','dynamic']){
 test(protocol+' '+topic,()=>{
   const gaps=[],a=source(protocol.toLowerCase()+'Template.send("'+topic+'", value);');
   const b=source('@'+protocol+'Listener(destination="'+(topic==='other'?'x':topic==='dynamic'?'$'+'{queue}':topic)+'")','b',gaps);
   const links=connect([...a,...b],'a',2,gaps);
   assert.equal(links.length,['other','dynamic'].includes(topic)?0:1);
   if(topic==='dynamic')assert.ok(gaps.length);
   if(links.length)assert.equal(links[0].binding,'CANDIDATE');
 });
}
test('service transitions stop at configured frontier',()=>{
 const gaps=[],a=source('kafka.send("a", x);'),b=source('@KafkaListener(topics="a")\nkafka.send("b",x);','b'),c=source('@KafkaListener(topics="b")','c');
 assert.equal(connect([...a,...b,...c],'a',1,gaps).length,1);assert.equal(gaps[0].reason,'SERVICE_HOP_LIMIT');
});
for(const depth of [1,2,3,4,5,6,7,8])for(const reverse of [false,true])test('path depth '+depth+' reverse '+reverse,()=>{
 const nodes=Array.from({length:9},(_,i)=>({id:String(i)})),edges=nodes.slice(1).map(n=>({id:'e'+n.id,from:String(n.id-1),to:n.id}));
 if(reverse)edges.reverse();
 const r=query({nodes,edges},'path',{from:'0',to:'8',depth,limit:1});
 assert.equal(r.search_status,depth===8?'FOUND':'INCOMPLETE_SEARCH');
});
for(const size of [100,15999,16000,16001,50000])test('bounded MCP '+size,()=>{
 const text=page({nodes:[{id:'n',symbol:'x'.repeat(size)}]},'x');
 assert.ok(text.length<=16000);assert.ok(JSON.parse(text));
});

test('shadow candidates never enter worker evidence unless requested',()=>{
 const eg=require('../src/lib/evidence-graph');
 const input={...run([call]),config:{mode:'shadow'}};
 const identity={repo:'shop',head_sha:'a'};
 assert.equal(eg.build({},identity).nodes.length,0);
 const graph=eg.build({},identity,[],input);
 assert.equal(graph.nodes.filter(n=>n.kind==='EFFECT').length,1);
 assert.ok(graph.edges.some(e=>e.kind==='CHANGED_BY'));
});
test('a caller early return covering the boundary excludes that condition only',()=>{
 const exit={index:0,predicate:{op:'LESS_THAN_EQUAL',left:{parameter:0},right:{literal:10}},line:3};
 const r=feasibility(change(),{...call,exit},guard);
 assert.equal(r.excluded_effect,'BOUNDARY_CONDITION');
 assert.equal(feasibility(change(11),{...call,exit},guard).feasibility,'UNKNOWN');
});
test('related snapshots match pinned destinations rather than working files',()=>{
 const {tmpDir,write,sh}=require('./helpers');
 function repo(body){
  const dir=tmpDir(); sh(dir,['init','-q']);write(dir,'Order.java',body);
  sh(dir,['add','Order.java']);sh(dir,['commit','-qm','pinned']);
  const sha=require('../src/lib/git').revParse(dir,'HEAD');
  write(dir,'Order.java','// dirty');
  return {dir,sha};
 }
 const a=repo('kafka.send("orders",payload);'),b=repo('@KafkaListener(topics="orders")');
 const r=analyze({repo:'shop',cwd:a.dir,head:a.sha,base:a.sha,changed:['Order.java'],related:[{...b,name:'billing'}]},{});
 assert.equal(r.boundary.links.length,1);assert.equal(r.boundary.links[0].to.sha,b.sha);
});
