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

test('zero hops, exhausted scope and incomplete search differ',()=>{
 const g=graph(2);
 assert.equal(query(g,'path',{from:'1',to:'1'}).search_status,'FOUND');
 assert.equal(query(g,'path',{from:'1',to:'2'}).search_status,'NOT_FOUND_IN_SCOPE');
 g.coverage={status:'PARTIAL'};
 assert.equal(query(g,'path',{from:'1',to:'2'}).search_status,'INCOMPLETE_SEARCH');
});
test('frozen MCP evidence cannot be redirected or tampered',()=>{
 const {tmpDir,write}=require('./helpers'),dir=tmpDir();
 const json=JSON.stringify({revision:'abc',nodes:[{id:'n',kind:'GUARD'}],edges:[]});
 write(dir,'g.json',json);
 const handler=require('../src/lib/mcp-graph-server').createHandler({evidence_graph_json:dir+'/g.json',evidence_graph_digest:require('../src/lib/util').sha256(json),head_sha:'abc'});
 const request={id:1,method:'tools/call',params:{name:'arw_evidence_get',arguments:{id:'n'}}};
 assert.equal(JSON.parse(handler(request).result.content[0].text).id,'n');
 write(dir,'g.json','{}');
 assert.match(JSON.stringify(handler(request)),/digest mismatch/);
});
