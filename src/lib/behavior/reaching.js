'use strict';
const {walk}=require('./ir');
function location(m,n){return {path:m.file,method:m.method,line:n.line,position:n.pos};}
// Evaluate a single storage location, keeping ambiguous writes as weak
// updates. Each syntactic statement is a block with an ordered transfer list.
function reaching(summary,ops,focus,config){
  const successors=new Map(),incoming=new Map(),at=new Map(),read=new Map(),kills=new Set();
  for(const edge of summary.cfg||[]){
    if(!successors.has(edge.from))successors.set(edge.from,new Set());
    if(edge.to!=null)successors.get(edge.from).add(edge.to);
  }
  const starts=[...successors.keys()].sort((a,b)=>a-b);
  if(!starts.length)return {reason:'NO_CFG'};
  for(const op of ops){
    const k=starts.findLast(x=>x<=op.position);
    if(k==null)continue;
    if(!at.has(k))at.set(k,[]);
    at.get(k).push(op);
  }
  const work=[starts[0]];
  incoming.set(work[0],new Set(['ENTRY']));
  for(let i=0;i<work.length;i++){
    if(i>=10000)return {reason:'BLOCK_LIMIT'};
    const k=work[i];
    let defs=new Set(incoming.get(k));
    for(const op of at.get(k)||[]){
      const same=op.object_key&&op.object_key===focus.object_key&&op.resolution==='RESOLVED';
      if(op.kind==='READ'){
        const values=read.get(op.id)||new Set();
        for(const d of defs)values.add(d);
        read.set(op.id,values);
      }else if(op.kind==='WRITE'){
        if(same&&op.strong){
          if(defs.has(focus.id)&&focus.id!==op.id)kills.add(op.id);
          defs.clear();
        }
        defs.add(op.id);
      }
      if(defs.size>config.definitions)return {reason:'DEFINITION_LIMIT'};
    }
    for(const next of successors.get(k)||[]){
      const values=incoming.get(next)||new Set(),n=values.size;
      for(const d of defs)values.add(d);
      if(values.size>config.definitions)return {reason:'DEFINITION_LIMIT'};
      if(!incoming.has(next)||values.size>n){work.push(next);incoming.set(next,values);}
    }
  }
  return {reads:read,kills:[...kills]};
}
// Map each operation to its enclosing statement, so evaluation of the RHS
// and of a setter argument precedes the write even on a single line.
function definitions(analysis,c,config){
  const summary=analysis?.summaries.find(s=>s.method===c.method&&s.file===c.file);
  const m=analysis?.program?.find(s=>s.method===c.method&&s.file===c.file);
  if(!summary||!m)return null;
  const ops=analysis.facts.filter(f=>f.method===c.method&&f.field===c.field&&['READ','WRITE'].includes(f.kind));
  const focus=ops.find(f=>f.id===c.head?.fact_id);
  if(!focus)return null;
  const ordered=[];
  const blocks=new Set(summary.cfg.map(x=>x.from));
  function visit(n,block,weak){
    if(!n)return;
    if(blocks.has(n.pos))block=n.pos;
    const guarded=weak||['CONDITIONAL_AND','CONDITIONAL_OR','CONDITIONAL_EXPRESSION','LAMBDA_EXPRESSION'].includes(n.op);
    visit(n.receiver,block,guarded);
    for(const x of n.args||[])visit(x,block,guarded);
    for(const op of ops)if(op.position===n.pos&&
       (op.kind==='READ'?n.field:n.op.includes('ASSIGNMENT')||['METHOD_INVOCATION','VARIABLE'].includes(n.op)||/INCREMENT|DECREMENT/.test(n.op))){
      if(!ordered.some(x=>x.id===op.id))ordered.push({...op,position:block,strong:!guarded&&op.origin!=='SETTER'});
    }
  }
  visit(m.body,m.body?.pos,false);
  return reaching(summary,ordered,focus,config);
}
function lifecycle(db,c){
  const m=db.methods.get(c.method);
  if(!m?.created)return null;
  const outer=db.methods.get(m.enclosing);
  let allocation;
  walk(outer?.body,n=>{if(n.op==='NEW_CLASS'&&n.pos===m.site)allocation=n;});
  const constructors=[...db.methods.values()].filter(x=>x?.owner===m.created&&x.kind==='CONSTRUCTOR'&&x.params.length===allocation?.args.length);
  if(constructors.length!==1)return null;
  let state;
  const visited=new Set(),events=[];
  function follow(ctor){
    if(!ctor||visited.has(ctor.method)||visited.size>=8)return;
    visited.add(ctor.method);
    const statements=ctor.body?.args||[];
    const first=statements[0]?.args?.[0];
    if(['this','super'].includes(first?.name))follow(db.methods.get(first.target));
    if(first?.name!=='this')for(const init of db.init.get(ctor.owner)||[])if(!init.static)inspect(init,init.body);
    for(const stmt of statements.slice(1))inspect(ctor,stmt);
  }
  function inspect(owner,n){
    if(!n)return;
    if(n.op==='BLOCK'){for(const x of n.args)inspect(owner,x);return;}
    const a=n.op==='EXPRESSION_STATEMENT'?n.args[0]:n;
    const lhs=a?.op==='VARIABLE'?a:a?.op==='ASSIGNMENT'?a.args[0]:null;
    const value=a?.args?.at(-1);
    if(!lhs?.field||lhs.key!==c.field||lhs.receiver&&!['this','super'].includes(lhs.receiver.key))return;
    state={...location(owner,n),value:value?.value??null,kind:'INITIALIZES',certainty:'CANDIDATE'};
    events.push(state);
  }
  follow(constructors[0]);
  inspect(m,m.body);
  return {events,last_explicit_write:state,assumptions:['NO_INTERVENING_MUTATION','CONSTRUCTION_COMPLETES']};
}
module.exports={reaching,definitions,lifecycle,location};
