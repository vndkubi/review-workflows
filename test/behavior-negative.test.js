'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {probe}=require('../src/lib/behavior/negative');
const node=(op,...args)=>({op,args}),x={op:'IDENTIFIER',key:'x'},go={op:'METHOD_INVOCATION',target:'Service#go()'};
const call=node('EXPRESSION_STATEMENT',go);
const method=(...body)=>({params:[{key:'x',type:'int'}],body:node('BLOCK',...body)});
const guard=(n,op='LESS_THAN',exit='RETURN')=>node('IF',node(op,x,{op:'INT_LITERAL',value:n}),node(exit),null);
for(let i=0;i<10;i++){
 const a=method(guard(i),call);
 test('weaker validation '+i,()=>assert.equal(probe(a,method(guard(i-1),call),16).status,'CANDIDATE'));
 test('replacement guard '+i,()=>assert.equal(probe(a,method(guard(i-1),guard(i),call),16).status,'COUNTER_EVIDENCE'));
 test('equivalent refactor '+i,()=>assert.equal(probe(a,method(guard(i-1,'LESS_THAN_EQUAL'),call),16).status,'COUNTER_EVIDENCE'));
 test('unsupported dependency '+i,()=>assert.equal(probe(a,method(node('IF',go,node('RETURN')),call),16).status,'UNKNOWN'));
}
for(const [label,a,b] of [
 ['duplicate',method(call),method(call,call)],
 ['removed return',method(guard(1),call),method(call)],
 ['removed throw',method(guard(1,'LESS_THAN','THROW'),call),method(call)],
 ['null',method(node('IF',node('EQUAL_TO',x,node('NULL_LITERAL')),node('RETURN')),call),method(call)],
 ['disabled',method(node('IF',node('LOGICAL_COMPLEMENT',x),node('RETURN')),call),method(call)]
])test(label,()=>{
 if(label==='disabled'||label==='null')a.params[0].type=b.params[0].type=label==='disabled'?'boolean':'Object';
 assert.equal(probe(a,b,16).status,'CANDIDATE');
});

test('an unrelated initializer call is not counterevidence for a later field write',()=>{
 const m={...method(call),method:'m'};
 const input={analysis:{program:[m]},previous:{program:[m]},semantic:{changes:[{id:'c',field:'a.enabled',method:'m',head:{line:9}}]}};
 const run=d=>require('../src/lib/behavior/negative').negative(input,{}, {pairs:8,visits:8},[],d)[0];
 assert.equal(run().status,'UNKNOWN');
 assert.equal(run({comparisons:[{change_id:'c',before:true,after:false,direction:'VALUE_CHANGED'}],
   readers:[{change_id:'c',reason:'LEXICAL_GUARD',binding:'UNKNOWN'}]}).status,'CANDIDATE');
});
test('previous throw in a catch now empty is only a candidate',()=>{
 const wrap=(...body)=>method(node('TRY',node('BLOCK',call),node('CATCH',{op:'VARIABLE',type:'E'},node('BLOCK',...body))));
 assert.equal(probe(wrap(node('THROW')),wrap(),8).reason,'EMPTY_CATCH_AFTER_THROW');
});

test('ordinary duplicate calls can be absent from the semantic edit list',()=>{
 const side=n=>({program:[{...method(...Array(n).fill({...call,line:9})),file:'Demo.java',method:'demo',resolution:'RESOLVED'}]});
 const input={analysis:side(2),previous:side(1),changed:['Demo.java'],semantic:{changes:[]}};
 const run=()=>require('../src/lib/behavior/negative').negative(input,{}, {pairs:8,visits:8},[]);
 assert.equal(run()[0]?.reason,'REPEATED_CALL_TARGET');
 input.changed=['Other.java'];
 assert.deepEqual(run(),[]);
});
