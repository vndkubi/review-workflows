'use strict';
// Pure queries over one immutable graph. Upstream and downstream searches
// never reverse direction mid-path (which would pull in unrelated siblings).
function query(graph,action,args={}) {
  if(!graph?.nodes) throw Error('Graph unavailable');
  const {nodes,edges,revision,coverage}=graph;
  const result={revision,coverage,scope:graph.scope||'PR',execution:'UNKNOWN'};
  const input=String(args.query||'').toLowerCase();
  const limit=Math.max(1,Math.min(100,Number(args.limit)||50));
  if(action==='symbol') {
    const matches=nodes.filter(n=>(n.symbol+' '+n.path+' '+n.kind).toLowerCase().includes(input));
    const offset=Math.max(0,Number(args.offset)||0);
    return {...result,total:matches.length,nodes:matches.slice(offset,offset+limit)};
  }
  if(action==='gaps') return result;
  const root=nodes.find(n=>n.id===(args.from||args.symbol));
  if(!root) throw Error('Select a symbol ID from this revision');
  const details=graph.details?.[root.id]||[];
  const factIds=new Set(details.map(f=>f.id));
  const data_edges=(graph.data_edges||[]).filter(e=>factIds.has(e.from)||factIds.has(e.to));
  if(['data','effects'].includes(action))
    return {...result,root,data_edges,details:details.filter(f=>action==='data'?['GUARD','RETURN_FLOW','CALL','DECLARATION'].includes(f.kind):!['GUARD','RETURN_FLOW','CALL','DECLARATION'].includes(f.kind))};
  if(!['flow','impact','path','tests','callers','callees'].includes(action)) throw Error('Unknown graph query');
  if(action==='path'&&!nodes.some(n=>n.id===args.to)) throw Error('Select destination symbol');
  const depth=['callers','callees'].includes(action)?1:Math.min(8,Math.max(1,Number(args.depth)||5));
  const direction=action==='path'||action==='callees'?'downstream':['impact','tests','callers'].includes(action)?'upstream':args.direction||'both';
  if(!['both','upstream','downstream'].includes(direction)) throw Error('Invalid direction');
  const selected=new Set([root.id]), links=new Set(), cuts=[], paths=[];
  for(const up of direction==='both'?[true,false]:[direction==='upstream']) {
    const adj=new Map();
    for(const e of edges) {
      if(args.resolution&&args.resolution!==e.resolution) continue;
      const key=up?e.to:e.from;
      if(!adj.has(key)) adj.set(key,[]);
      adj.get(key).push(e);
    }
    const seen=new Set([root.id]),queue=[{id:root.id,path:[]}];
    for(let i=0;i<queue.length;i++) {
      const cur=queue[i],next=adj.get(cur.id)||[];
      if(action==='path'&&cur.id===args.to) {paths.push(cur.path);break;}
      if(cur.path.length>=depth) {
        if(next.some(e=>!seen.has(up?e.from:e.to))) cuts.push({reason:'DEPTH_LIMIT',at:cur.id});
        continue;
      }
      for(const e of next) {
        const id=up?e.from:e.to;
        if((!selected.has(id)&&selected.size>=limit)||links.size>=300) {
          cuts.push({reason:'RESULT_LIMIT',at:cur.id});break;
        }
        links.add(e.id);
        selected.add(id);
        if(seen.has(id)) continue;
        seen.add(id);
        queue.push({id,path:up?[e.id,...cur.path]:[...cur.path,e.id]});
      }
    }
  }
  if(action==='path') {
    links.clear();selected.clear();selected.add(root.id);
    for(const id of paths[0]||[]) links.add(id);
    for(const e of edges) if(links.has(e.id)) {selected.add(e.from);selected.add(e.to);}
  }
  const found=nodes.filter(n=>selected.has(n.id));
  return {...result,root,details,data_edges,paths,cuts,direction,nodes:found,edges:edges.filter(e=>links.has(e.id)),
    routes:(graph.paths||[]).filter(p=>p.nodes.includes(root.id)).slice(0,limit),
    tests:found.filter(n=>n.test),hypothetical:action==='impact'&&graph.scope==='REPOSITORY'};
}
module.exports={query};
