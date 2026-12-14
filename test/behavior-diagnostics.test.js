'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {analyze}=require('../src/lib/behavior');
const graph=require('../src/lib/evidence-graph');
const input={repo:'a/b',head:'head',base:'base',analysis:{facts:[],program:[]},previous:{program:[]},
 boundary:{facts:[],prior:[],links:[]},semantic:{changes:[{id:'x',method:'m',category:'GUARD_CHANGED',file:'A.java',
 base:{file:'A.java',line:2},head:{file:'A.java',line:3}}]}};
function run(readers,compare,negative){
 const b=analyze(input,{ARW_BEHAVIORAL_IMPACT:'review',ARW_BEHAVIOR_READERS:readers,
   ARW_BEHAVIOR_COMPARE:compare,ARW_BEHAVIOR_NEGATIVE_PATHS:negative});
 return {b,g:graph.build({},{repo:'a/b',head_sha:'head'},[],b)};
}
test('shadow never changes review references',()=>{
 const base=run(),shadow=run('shadow','review','review');
 assert.equal(base.b.diagnostics,undefined);
 assert.deepEqual(shadow.g,base.g);
 assert.equal(shadow.b.diagnostics.modes.negative_paths,'shadow');
});
test('dependencies fail closed',()=>{
 const {b}=run('off','review','review');
 assert.equal(b.diagnostics.gaps.filter(x=>x.reason==='DEPENDENCY_OFF').length,2);
 assert.throws(()=>run('bad'));
});
test('review diagnostics share the existing behavior allowance',()=>{
 const {g}=run('review','review','review');
 const unit={covers:['file:A.java']};
 graph.attach([unit],g,{});
 assert.ok(unit.evidence_contract.refs.some(x=>x.stage==='comparisons'&&x.execution==='UNKNOWN'));
 graph.attach([unit],g,{ARW_BEHAVIOR_CONTEXT_CHARS:'1'});
 assert.ok(!unit.evidence_contract.refs.some(x=>x.stage));
});
