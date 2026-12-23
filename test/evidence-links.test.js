'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const eg=require('../src/lib/evidence-graph'),{outputSchema}=require('../src/lib/schema');
const identity={repo:'a/b',head_sha:'a',base_sha:'b'};
const pack={flows:{graph_v4:{nodes:[{id:'n',path:'P.java',line:2,symbol:'P.x'}],edges:[],paths:[]}}};
const graph=eg.build(pack,identity),unit={covers:['file:P.java']};
eg.attach([unit],graph,{});
const key=graph.nodes[0].id;
function finding(){
 return {id:'F1',evidence:[{kind:'code',path:'P.java',start_line:2,end_line:2}],
 evidence_links:{sources:[{role:'trigger',evidence_index:0}],supports:[key],counter_evidence:[],graph_status:'LINKED',limitations:[]}};
}
test('links and repair candidates use the unique quoted lines within a wider range',()=>{
 const f=finding(),ev=f.evidence[0];
 Object.assign(ev,{start_line:1,end_line:3,quote:'first();'});
 const sources={code:()=>['first();','other();','last();']};
 const original=structuredClone(f);
 assert.deepEqual(eg.validate(f,unit,sources),['UNSUPPORTED_GRAPH_CLAIM '+key]);
 assert.deepEqual(eg.candidates(f,unit,sources),[]);
 assert.deepEqual(f,original);
 f.evidence_links.supports=[];
 f.evidence_links.counter_evidence=[key];
 f.evidence_links.graph_status='PARTIAL';
 f.evidence_links.limitations=['Static only'];
 assert.deepEqual(eg.validate(f,unit,sources),['UNSUPPORTED_GRAPH_CLAIM '+key]);
 ev.quote='other();\r\nlast();';
 assert.deepEqual(eg.validate(f,unit,sources),[]);
 assert.deepEqual(eg.candidates(f,unit,sources)[0].candidate_evidence_indices,[0]);
 ev.quote='first();';
 assert.deepEqual(eg.validate(f,unit,{code:()=>['first();','first();','last();']}),[]);
 assert.deepEqual(eg.validate(f,unit),[]);
});

test('schema modes are isolated across packets',()=>{
 for(const mode of ['required','off','optional','required']){
 const schema=outputSchema('review','packet',false,mode);
 const links=schema.$defs.finding.properties.evidence_links;
 assert.equal(!!links,mode!=='off');if(mode==='required')assert.ok(!links.anyOf);
 }
});
for(const [label,mutate] of [
 ['missing',f=>delete f.evidence_links],['index',f=>f.evidence_links.sources[0].evidence_index=4],
 ['fabricated',f=>f.evidence_links.supports=['no']],['base',f=>f.evidence[0].revision='base'],
 ['wrong file',f=>f.evidence[0].path='B.java'],['wrong line',f=>f.evidence[0].end_line=1],
 ['other repository',f=>f.evidence[0].repo='b/c'],['contradicts itself',f=>f.evidence_links.counter_evidence=[key]],
 ['wrong revision',f=>f.evidence_links.supports=[eg.build(pack,{...identity,head_sha:'next'}).nodes[0].id]]
])test('reject evidence '+label,()=>{const f=finding();mutate(f);assert.ok(eg.validate(f,unit).length);});
test('validated graph evidence, source-only fallback and explicit coverage gaps',()=>{
 const f=finding();assert.deepEqual(eg.validate(f,unit),[]);
 Object.assign(f.evidence_links,{supports:[],graph_status:'UNAVAILABLE'});
 assert.ok(eg.validate(f,unit).length);f.evidence_links.limitations.push('dispatch unknown');
 assert.deepEqual(eg.validate(f,unit),[]);
 const post=eg.review(graph,{context_id:'1'},{findingById:new Map([[f.id,f]]),rebuttals:new Map()});
 assert.equal(eg.select(post,'gaps').length,1);assert.equal(post.findings.length,1);
});
