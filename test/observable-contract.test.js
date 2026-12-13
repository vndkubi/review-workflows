'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
process.env.ARW_RUNS_DIR=require('./helpers').tmpDir();
const graph=require('../src/lib/evidence-graph');
const {policy}=require('../src/lib/behavior/adapters');
const {build}=require('../src/lib/behavior/observable');
const {settings}=require('../src/lib/behavior');
const change={id:'c',method:'Demo#f()',field:'Demo.x',file:'Demo.java',head:{file:'Demo.java',line:4}};
test('missing paths stay visible in gaps and never become evidence of equality',()=>{
  const gaps=[];
  const b=build({semantic:{changes:[change]},analysis:{summaries:[],facts:[],program:[]},previous:{}},settings({}),[],{},gaps);
  assert.equal(b.assessments[0].status,'UNKNOWN');
  assert.ok(gaps.some(x=>x.reason==='NO_VERIFIED_PATH'));
});
test('behavior references require opt-in, source coverage and a signed status',()=>{
  const unit={covers:['file:Demo.java']};
  function attach(mode,verified_imports,limit){
    const b={config:{mode},changes:[change],assessments:[{id:'a',change_id:'c',status:'STATIC_DIFFERENCE',verified_imports}]};
    graph.attach([unit],graph.build({}, {repo:'x/y'},[],b),{ARW_BEHAVIOR_CONTEXT_CHARS:limit});
    return unit.evidence_contract.refs.find(r=>r.kind==='BEHAVIOR_ASSESSMENT');
  }
  assert.equal(attach('shadow'),undefined);
  assert.equal(attach('review',[],1),undefined);
  const ref=attach('review');
  const f={impact:'OBSERVED_DIFFERENCE',evidence:[{kind:'code',path:'Demo.java',start_line:4,end_line:4}],
    evidence_links:{sources:[{evidence_index:0}],supports:[ref.id],counter_evidence:[],graph_status:'LINKED',limitations:[]}};
  assert.match(graph.validate(f,unit).join(),/UNSUPPORTED_OBSERVATION/);
  attach('review',[{status:'OBSERVED_DIFFERENCE'}]);
  assert.deepEqual(graph.validate(f,unit),[]);
  f.evidence[0].revision='base';
  assert.match(graph.validate(f,unit).join(),/UNSUPPORTED_GRAPH_CLAIM/);
});
test('adapter policy accepts only distinct declarative signatures',()=>{
  const item={target:'demo.Screen#display(boolean)',kind:'UI_VISIBILITY'};
  assert.deepEqual(policy(JSON.stringify([item])),[item]);
  for(const list of [[item,item],[{...item,command:'x'}],[{...item,target:'*'}]])assert.throws(()=>policy(JSON.stringify(list)));
});

test('reaching writes merge across branches, distinguish weak kills and stop at budget',()=>{
 const {reaching}=require('../src/lib/behavior/reaching');
 const cfg=[{from:1,to:2},{from:1,to:3},{from:2,to:3},{from:3,to:null}];
 const focus={kind:'WRITE',position:1,id:'first',strong:true,object_key:'obj',resolution:'RESOLVED'};
 const kill={...focus,position:2,id:'second'};
 const reader={kind:'READ',position:3,id:'use'};
 const joined=reaching({cfg},[focus,kill,reader],focus,{definitions:2});
 assert.deepEqual([...joined.reads.get('use')].sort(),['first','second']);
 assert.deepEqual([...joined.kills],['second']);
 assert.equal(reaching({cfg},[focus,kill,reader],focus,{definitions:1}).reason,'DEFINITION_LIMIT');
 const weak=reaching({cfg},[focus,{...kill,strong:false},reader],focus,{definitions:2});
 assert.deepEqual([...weak.kills],[]);
});
test('a reader affects only dependent calls and test-only consumers stay separate',()=>{
 const {index}=require('../src/lib/behavior/outcomes');
 const {dependencies}=require('../src/lib/behavior/dependencies');
 const read={op:'IDENTIFIER',field:true,key:'Demo.x',line:6};
 const call=(arg,line)=>({op:'METHOD_INVOCATION',line,name:'save',owner:'org.springframework.data.Repository',
   target:'org.springframework.data.Repository#save(int)',args:[arg]});
 const m={method:'Tests#run()',file:'src/test/java/DemoTest.java',params:[],resolution:'RESOLVED',
   body:{op:'BLOCK',args:[call(read,6),call({op:'INT_LITERAL',value:0},7)]}};
 const paths=dependencies(index([m]),change,settings({}),new Map(),false,[]);
 assert.deepEqual(paths.map(p=>[p.kind,p.location.line,p.scope]),[['DATABASE',6,'TEST_ONLY']]);
});
test('sampled integer inputs and capped booleans cannot justify complete exclusion',()=>{
 const {domain}=require('../src/lib/behavior/outcomes');
 assert.equal(domain({params:[{type:'int'}]},64).complete,false);
 assert.equal(domain({params:[{type:'boolean'},{type:'boolean'}]},3).capped,true);
 assert.equal(domain({params:[{type:'boolean'},{type:'boolean'}]},4).complete,true);
});
