'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {matrix,compare}=require('../src/lib/behavior/compare');
const arg={parameter:0},lit=literal=>({literal}),op=(op,left,right)=>({op,left,right});
for(const n of [-101,-1,0,1,7,42,12345,2147483646]){
 for(const kind of ['LESS_THAN','GREATER_THAN'])test(kind+' '+n,()=>{
   const r=matrix(op(kind,arg,lit(n)),op(kind+'_EQUAL',arg,lit(n)),['int'],16);
   assert.equal(r.find(x=>x.inputs[0]===n).direction,'NEWLY_REACHABLE');
 });
}
for(const value of [null,'Enum.ON','Enum.OFF','literal:abc','literal:xyz',true,false,3]){
 for(const reverse of [false,true])test('literal '+value+' '+reverse,()=>{
   const eq=op('EQUAL_TO',arg,lit(value)),neq=op('NOT_EQUAL_TO',arg,lit(value));
   const r=matrix(reverse?neq:eq,reverse?eq:neq,[typeof value==='boolean'?'boolean':typeof value==='number'?'int':'Object'],16);
   assert.equal(r.find(x=>x.inputs[0]===value).direction,reverse?'NEWLY_REACHABLE':'NO_LONGER_REACHABLE');
 });
}
for(const x of [true,false])for(const k of ['CONDITIONAL_AND','CONDITIONAL_OR'])test(k+' '+x,()=>{
 const r=matrix(op(k,lit(x),null),lit(x),[],10);
 assert.equal(r[0].direction,(k==='CONDITIONAL_AND'?!x:x)?'UNCHANGED_IN_SCOPE':'UNKNOWN');
});
for(const [status,expected] of [['OVERWRITTEN','UNCHANGED_IN_SCOPE'],['UNKNOWN','UNKNOWN'],['VALUE_CHANGED','VALUE_CHANGED'],['VALUE_EQUIVALENT','UNCHANGED_IN_SCOPE']])
 test(status,()=>{
 const rows=compare({semantic:{changes:[{id:'x',field:'f'}]}},{effective_states:[{change_id:'x',status,before:1,after:status==='VALUE_CHANGED'?2:1}]},{pairs:8,visits:8},[]);
 assert.equal(rows[0].direction,expected);
});
