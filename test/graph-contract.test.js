'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {query}=require('../src/lib/graph/query');
function graph(n){
 const nodes=Array.from({length:n+1},(_,i)=>({id:String(i),symbol:'f'+i}));
 const edges=nodes.slice(1).map(x=>({id:'e'+x.id,from:'0',to:x.id,resolution:'RESOLVED'}));
 return {revision:'a',nodes,edges,paths:[{nodes:['0','1'],edges:['e1']}]};
}
// Explorer included impact annotations even after removing their edges.
test('routes obey direction and binding',()=>{
 const g=graph(2);
 for(const args of [{symbol:'1',direction:'downstream'},{symbol:'0',resolution:'CANDIDATE'}])
 assert.equal(query(g,'flow',args).routes.length,0);
});
for(const n of [2,49,50,99,100,500])test('direct path survives display cap '+n,()=>{
 const g=graph(n);
 for(const edges of [g.edges,g.edges.slice().reverse()]){
 const r=query({...g,edges},'path',{from:'0',to:String(n),limit:2});
 assert.deepEqual(r.paths,[['e'+n]]);assert.equal(r.search_status,'FOUND');
 }
});
test('MCP returns valid bounded JSON and binds cursor to query',()=>{
 const {page}=require('../src/lib/graph/page');
 const r=graph(500);
 const a=JSON.parse(page(r,'k'));
 assert.ok(a.next_cursor);assert.ok(JSON.stringify(a).length<=16000);
 assert.throws(()=>page(r,'other',a.next_cursor));
 assert.ok(JSON.parse(page(r,'k',a.next_cursor)));
});
