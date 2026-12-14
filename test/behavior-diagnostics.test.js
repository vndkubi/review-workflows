'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {analyze,settings}=require('../src/lib/behavior');
const graph=require('../src/lib/evidence-graph');
const input={repo:'a/b',head:'head',base:'base',analysis:{facts:[],program:[]},previous:{program:[]},
 boundary:{facts:[],prior:[],links:[]},semantic:{changes:[{id:'x',method:'m',category:'GUARD_CHANGED',file:'A.java',
 base:{file:'A.java',line:2},head:{file:'A.java',line:3}}]}};
function run(readers,compare,negative){
 const b=analyze(input,{ARW_BEHAVIORAL_IMPACT:'review',ARW_BEHAVIOR_READERS:readers,
   ARW_BEHAVIOR_COMPARE:compare,ARW_BEHAVIOR_NEGATIVE_PATHS:negative});
 return {b,g:graph.build({},{repo:'a/b',head_sha:'head'},[],b)};
}
test('Java diagnostics inherit shadow by default and follow the parent mode',()=>{
 const all=mode=>({readers:mode,comparisons:mode,negative_paths:mode});
 assert.deepEqual(analyze(input,{}).diagnostics.modes,all('shadow'));
 for(const mode of ['off','shadow','review']){
   const env={ARW_BEHAVIORAL_IMPACT:mode,ARW_BEHAVIOR_COMPARE:'',ARW_BEHAVIOR_READERS:'inherit'};
   assert.deepEqual(settings(env).diagnostics,all(mode));
 }
 assert.equal(analyze(input,{ARW_BEHAVIORAL_IMPACT:'off',ARW_BEHAVIOR_READERS:'review'}),null);
 assert.ok(run().g.nodes.some(n=>n.stage==='comparisons'));
});
test('a single override preserves inherited settings and respects prerequisites',()=>{
 const b=analyze(input,{ARW_BEHAVIOR_NEGATIVE_PATHS:'off'});
 assert.deepEqual(b.diagnostics.modes,{readers:'shadow',comparisons:'shadow',negative_paths:'off'});
 assert.equal(b.diagnostics.negative_paths,undefined);
 assert.deepEqual(run(undefined,'shadow').b.diagnostics.modes,{readers:'review',comparisons:'shadow',negative_paths:'shadow'});
 assert.equal(run('off').b.diagnostics.gaps.filter(g=>g.reason==='DEPENDENCY_OFF').length,2);
});
test('Settings exposes inheritance separately from explicit shadow',()=>{
 const {ENV_SETTINGS}=require('../src/lib/settings');
 for(const key of ['READERS','COMPARE','NEGATIVE_PATHS']){
   const setting=ENV_SETTINGS.find(s=>s.key==='ARW_BEHAVIOR_'+key);
   assert.equal(setting.default,'inherit');
   assert.deepEqual(setting.options,['inherit','off','shadow','review']);
 }
});
test('shadow never changes review references',()=>{
 const base=run('off','off','off'),shadow=run('shadow','review','review');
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
