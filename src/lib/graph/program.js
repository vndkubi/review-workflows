'use strict';
const {sha256}=require('../util');
const id=x=>sha256(JSON.stringify(x)).slice(0,24);
const key=n=>n.path+'#'+n.symbol;
const reliable=new Set(['ast','typed','resolved','interface','ast-dispatch']);
function nodeId(n) {return key(n)+'@'+(n.start||n.lines?.[0]||n.line||1);}
function validate(graph,paths=[]) {
  const errors=[],nodes=new Set(),edges=new Map();
  for(const n of graph.nodes) {
    if(!n.id||nodes.has(n.id)) errors.push('DUPLICATE_NODE');
    nodes.add(n.id);
  }
  for(const e of graph.edges) {
    if(!e.id||edges.has(e.id)) errors.push('DUPLICATE_EDGE');
    if(!nodes.has(e.from)||!nodes.has(e.to)) errors.push('DANGLING_EDGE');
    if(!['RESOLVED','CANDIDATE'].includes(e.resolution)||e.execution!=='UNKNOWN') errors.push('INVALID_CERTAINTY');
    if(!e.origin||!e.evidence?.path||!(e.evidence.line>0)||e.evidence.revision!==graph.revision)
      errors.push('UNVERIFIED_EDGE');
    edges.set(e.id,e);
  }
  const facts=new Set(Object.values(graph.details||{}).flat().map(f=>f.id));
  for(const e of graph.data_edges||[]) if(!facts.has(e.from)||!facts.has(e.to))errors.push('DANGLING_DATA_EDGE');
  for(const p of graph.paths||[]){
    if(!p.nodes?.length||!Array.isArray(p.edges)){errors.push('INVALID_ROUTE');continue;}
    if(p.nodes.length!==p.edges.length+1||p.nodes.some(n=>!nodes.has(n))) errors.push('INVALID_ROUTE');
    p.edges.forEach((id,i)=>{
      const e=edges.get(id);
      if(!e||e.from!==p.nodes[i]||e.to!==p.nodes[i+1]) errors.push('PATH_EDGE_UNVERIFIED');
    });
  }
  for(const p of paths) {
    if(!p.nodes.length||p.nodes.length!==p.edges.length+1||p.nodes.some(n=>!nodes.has(n.id))) errors.push('PATH_EDGE_UNVERIFIED');
    p.edges.forEach((eid,i)=>{
      const e=edges.get(eid);
      if(!e||e.from!==p.nodes[i]?.id||e.to!==p.nodes[i+1]?.id) errors.push('PATH_EDGE_UNVERIFIED');
    });
  }
  return [...new Set(errors)];
}
function annotate(path,semantic,analysis) {
  const seed=path.nodes.at(-1);
  const matches=(n,method)=>method?.split('(')[0].replace('#','.').endsWith('.'+n.symbol)||method?.split('(')[0].replace('#','.')===n.symbol;
  const changes=semantic.changes.filter(c=>c.file===seed.path&&matches(seed,c.method)&&
    c.head&&c.head.line>=seed.start&&c.head.line<=seed.end);
  const result={relation:'CALL_ONLY',changes:changes.map(c=>c.id),evidence:[],execution:'UNKNOWN',effects:'UNKNOWN'};
  if(!changes.length||!analysis) return result;
  let target=changes[0].method;
  for(let i=path.nodes.length-2;i>=0;i--) {
    const n=path.nodes[i];
    const calls=analysis.facts.filter(f=>f.kind==='CALL'&&f.file===n.path&&matches(n,f.method)&&
      f.line===n.line&&f.target===target&&f.resolution==='RESOLVED');
    if(calls.length!==1) return result;
    const call=calls[0];
    result.evidence.push(call.id);
    if(i===path.nodes.length-2&&changes.length===1&&changes[0].category==='BOUNDARY_CHANGE') {
      const c=changes[0],guard=analysis.facts.find(f=>f.kind==='GUARD'&&f.method===target&&f.line===c.head.line);
      const operand=c.head.condition.split(':').slice(1).join(':');
      if(guard?.initial&&operand===c.base.condition.split(':').slice(1).join(':')&&
          target.endsWith('(int)')&&guard.parameter===0&&call.method.endsWith('(int)')&&
          call.excluded?.some(x=>x.index===0&&operand.endsWith(':INT_LITERAL:'+x.value)))
        return {...result,relation:'BOUNDARY_EXCLUDED',guard:call.excluded[0].line};
    }
    if(call.usage==='EXPRESSION_STATEMENT') return {...result,relation:'RETURN_UNUSED'};
    if(call.returns==='void'||!['RETURN','VARIABLE','ASSIGNMENT','METHOD_INVOCATION'].includes(call.usage)||
        (i>0&&call.usage!=='RETURN')) return result;
    target=call.method;
  }
  return path.nodes.length>1?{...result,relation:'DATA_DEPENDENT'}:result;
}
function dataEdges(details,analysis) {
  const ids=new Set(Object.values(details).flat().map(f=>f.id));
  return (analysis?.edges||[]).filter(e=>ids.has(e.from)&&ids.has(e.to));
}
function finish(out,impact,revision,gaps=[],indexes=[],semantic,analysis) {
  if(semantic?.gaps?.length) gaps.push({reason:'SEMANTIC_PARTIAL',count:semantic.gaps.length});
  const nodes=new Map(), edges=new Map(), paths=[], byFile=new Map(indexes.map(x=>[x.path,x]));
  function gap(reason,seed,extra={}) {gaps.push({reason,seed,...extra});}
  function add(n,kind='METHOD') {
    const id=n.id||nodeId(n);
    const prev=nodes.get(id);
    if(!prev) nodes.set(id,{id,kind,path:n.path,symbol:n.symbol,line:n.start||n.line||1,end:n.end||n.lines?.[1],changed:!!n.changed});
    else if(kind==='ENTRYPOINT') prev.kind=kind;
    if(n.changed) nodes.get(id).changed=true;
    return id;
  }
  function edge(a,b,kind,origin,path,line,resolution='CANDIDATE') {
    if(!origin||!path||!Number.isInteger(line)||line<1) {gap('PATH_EDGE_UNVERIFIED',a);return null;}
    const eid=id([revision,a,b,kind,path,line]);
    edges.set(eid,{id:eid,from:a,to:b,kind,origin,resolution,execution:'UNKNOWN',evidence:{revision,path,line}});
    return eid;
  }
  const site=(a,b,via,line)=>edge(a.id,b.id,['interface','ast-dispatch','di-interface'].includes(via)?'DISPATCHES_TO':'CALLS',
    via,a.path,line,via==='ast'?'RESOLVED':'CANDIDATE');
  for(const flow of [...out.flows,...out.witness_flows]) {
    for(const p of flow.paths) {
      for(const [i,n] of p.nodes.entries()) n.id=add(n,i===0?'ENTRYPOINT':'METHOD');
      p.edges=p.nodes.slice(1).map((b,i)=>{
        const a=p.nodes[i];
        return site(a,b,a.via,a.line);
      });
      p.id=id([revision,p.nodes.map(n=>n.id),p.edges]);
      if(semantic) p.impact=annotate(p,semantic,analysis);
      paths.push(p);
    }
    for(const s of flow.sinks) {
      const method=(byFile.get(s.path)?.methods||[]).filter(m=>m.start<=s.line&&m.end>=s.line&&
        (m.owner?m.owner+'.'+m.name:m.name)===s.via_symbol);
      if(!s.via_symbol||method.length!==1) {gap('SINK_OWNER_UNKNOWN',s.path,{line:s.line});continue;}
      const owner={path:s.path,symbol:s.via_symbol,start:method[0].start};
      s.owner=add(owner);
      const sink=add({...s,id:'sink:'+id([s.path,s.line,s.kind,s.symbol])},'SINK');
      edge(s.owner,sink,'EFFECT','sink-pattern',s.path,s.line);
    }
    for(const ac of flow.async_consumers||[]) {
      const consumer=add(ac,'ENTRYPOINT');
      if(ac.publisher) edge(add(ac.publisher),consumer,'ASYNC','topic-pattern',ac.path,ac.line);
      gap('ASYNC_BINDING_CANDIDATE',ac.path,{line:ac.line});
    }
  }
  const resolve=(n,line)=>{
    const methods=(byFile.get(n.path)?.methods||[]).filter(m=>(m.owner?m.owner+'.'+m.name:m.name)===n.symbol&&
      (!line||m.start<=line&&m.end>=line));
    if(methods.length>1) {gap('AMBIGUOUS_DISPATCH',key(n));return null;}
    return {...n,start:methods[0]?.start||line||1};
  };
  for(const c of impact?.changed||[]) add({...c,start:c.lines?.[0],changed:true});
  for(const e of impact?.edges||[]) {
    if(e.repo||!reliable.has(e.confidence)) continue;
    const a=resolve(e.from,e.from.line),b=resolve(e.to,e.to.start);
    if(!a||!b) continue;
    a.id=add(a); b.id=add(b);
    site(a,b,e.confidence,e.from.line);
  }
  if(impact?.truncated) gap('EDGE_LIMIT',null,{dropped:impact.dropped_edges});
  if(impact?.frontier_capped) gap('SEED_LIMIT',null,{dropped:impact.frontier_capped});
  if(impact?.index?.skipped?.count||impact?.javac_scope_mode==='scoped') gap('INDEX_SCOPE_LIMIT');
  if(impact?.ast_error||impact?.ast_notes?.length) gap('UNRESOLVED_BINDING');

  if(out.seeds_total>out.seeds_scanned) gap('SEED_LIMIT',null,{dropped:out.seeds_total-out.seeds_scanned});
  if(out.fanout_capped) gap('ENTRYPOINT_LIMIT',null,{dropped:out.entrypoints-out.witness_flows.length});
  const initNodes=new Map();
  const changedContexts=new Set((semantic?.changes||[]).map(c=>c.method));
  for(const f of analysis?.facts||[])if(f.kind==='DECLARATION'&&!f.symbol&&f.context_kind?.endsWith('INITIALIZER')&&
    f.resolution==='RESOLVED'&&changedContexts.has(f.method)){
    const id=add({path:f.file,symbol:f.method,line:f.line,end:f.end,changed:true},f.context_kind);
    initNodes.set(f.method,id);
  }
  const graph={schema_version:'4.0',revision,nodes:[...nodes.values()],edges:[...edges.values()]};
  graph.details={};
  graph.paths=paths.map(p=>({id:p.id,nodes:p.nodes.map(n=>n.id),edges:p.edges,impact:p.impact}));
  const byPath=new Map();
  for(const n of graph.nodes) {
    n.test=require('../flow-spine').isTestPath(n.path);
    if(!byPath.has(n.path)) byPath.set(n.path,[]);
    byPath.get(n.path).push(n);
  }
  for(const f of analysis?.facts||[]) {
    const init=initNodes.get(f.method);
    if(init){(graph.details[init]??=[]).push(f);continue;}
    const owners=(byPath.get(f.file)||[]).filter(n=>n.kind!=='SINK'&&f.method.split('(')[0].replace('#','.').endsWith(n.symbol)&&(!n.end||(f.line>=n.line&&f.line<=n.end)));
    if(owners.length>1)gap('AMBIGUOUS_DISPATCH',f.method);
    if(owners.length===1) (graph.details[owners[0].id]??=[]).push(f);
  }
  graph.data_edges=dataEdges(graph.details,analysis);
  const errors=validate(graph,paths);
  for(const error of errors) gap(error);
  if(errors.length) {
    graph.edges=[];graph.paths=[];
    out.flows=[];out.witness_flows=[];out.note='Invalid flow paths withheld: '+errors.join(', ');
  }
  out.graph_v4=graph;
  out.graph_v3=require('./graph-index').buildTypedGraph(impact,out);
  const unique=[...new Map(gaps.map(g=>[JSON.stringify(g),g])).values()];
  out.coverage=graph.coverage={status:unique.length?'PARTIAL':'COMPLETE_WITHIN_SCOPE',gaps:unique,
    presentation:out.graph_v3.omitted||{},paths:errors.length?0:paths.length};
  return out;
}
function chains(f) {return f.paths?.length?f.paths.map(p=>p.nodes):[f.chain||[]];}
function steps(f,format) {return chains(f).map((nodes,i)=>(f.paths?.length>1?'P'+(i+1)+' ':'')+nodes.map(format).join(' -> ')+(f.paths?.[i]?.impact?' ['+f.paths[i].impact.relation+', execution unknown]':'')).join('\n');}
module.exports={dataEdges,finish,validate,chains,steps,nodeId};
