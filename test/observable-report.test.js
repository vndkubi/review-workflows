'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {compare}=require('../scripts/observable-report');
function sample(){
 const result={};
 for(const k of ['A1','B1','C1','C2','B2','A2']){
   const expand=k.startsWith('C');
   result[k]={key:k[0],tool:k.startsWith('A')?'old':'new',split:'development',
     config:{jdk:25,java:'jdk',node:'22',level:'diff',limit:128,harness:'h',
       behavior:k.startsWith('A')?{}:{expand,observables:true},expansion:expand?'on':'off'},
     rows:[{id:'box',base:'base',head:'head',scope_hash:'index',gaps:[],changes:[{field:'x'}],
       total_ms:10,peak_node_rss_kb:100,bytes:40,observations:[]}]};
 }
 return result;
}
test('paired comparison refuses incomplete, mixed or blocked measurements',()=>{
 assert.deepEqual(compare(sample()).failures,[]);
 for(const patch of [r=>r.rows=[],r=>r.rows[0].blocked=true,r=>r.rows[0].scope_hash='other',
   r=>r.rows[0].head='other',r=>r.config.jdk=11,r=>r.tool='x',r=>r.key='x']){
   const data=sample();
   patch(data.C2);
   assert.throws(()=>compare(data));
 }
});
test('performance, semantic drift and unstable outcomes are distinct failures',()=>{
 const data=sample();
 data.B2.rows[0].total_ms=30;
 data.C1.rows[0].changes=[];
 data.C2.rows[0].observations=[{status:'UNKNOWN'}];
 const {failures}=compare(data);
 assert.deepEqual(failures,['C1 semantic drift box','C2 unstable assessments box','B ms exceeds 1.25x']);
});
