'use strict';
// The compiler establishes identities. All call effects remain static hints.
const {sha256} = require('./util');
const levels = ['legacy','symbols','aliases','effects','flow','control','diff'];
const mutators = {
  collection: new Set('add addAll remove removeAll retainAll clear set replaceAll sort removeIf'.split(' ')),
  map: new Set('put putAll putIfAbsent replace replaceAll remove clear compute computeIfAbsent computeIfPresent merge'.split(' ')),
};
const loops = new Set(['FOR_LOOP','WHILE_LOOP','DO_WHILE_LOOP','ENHANCED_FOR_LOOP']);
const branches = new Set(['IF','CONDITIONAL_EXPRESSION','CONDITIONAL_AND','CONDITIONAL_OR','TRY','SWITCH',...loops]);
const uniq = a => [...new Set(a)].sort();
function adapter(n) {
  const owner=n.owner||'', name=n.name;
  const guards=[];
  let effect;
  if (owner==='reactor.core.publisher.Flux' && ['flatMap','concatMap'].includes(name)) {
    effect='ASYNC_BOUNDARY';
    if (name==='concatMap') guards.push('concatMap');
    if (/^.*#flatMap\(java\.util\.function\.Function,int(,int)?\)$/.test(n.target) && n.constants[1]===1)
      guards.push('concurrency=1');
  }
  if (owner==='java.util.Collections' && name==='synchronizedList') guards.push('synchronizedList');
  if (owner==='java.lang.Thread' && ['start','join'].includes(name)) effect='ASYNC_BOUNDARY';
  if (/^java\.util\.concurrent\.(CompletableFuture|Future|CompletionStage)$/.test(owner) &&
      /^(join|get|runAsync|supplyAsync|then.*)$/.test(name)) effect='ASYNC_BOUNDARY';
  if (/^(javax|jakarta)\.persistence\.EntityManager$|^org\.springframework\.data\.repository\./.test(owner) &&
      /^(persist|merge|remove|save|saveAll|flush|delete)$/.test(name)) effect='PERSISTENCE';
  if ((owner==='org.springframework.context.ApplicationEventPublisher' && name==='publishEvent') ||
      (/^(javax|jakarta)\.enterprise\.event\.Event$/.test(owner) && /^fire(Async)?$/.test(name)) ||
      (/^(javax|jakarta)\.jms\.(JMSProducer|MessageProducer)$/.test(owner) && name==='send')) effect='EVENT_PUBLICATION';
  if(n.family==='resource' && name==='close') effect='RELEASE';
  return {effect,guards};
}

function analyze(rows,level,invalid,ambiguous,revision='head',checkHeap=null) {
  const at = name=>levels.indexOf(level)>=levels.indexOf(name);
  const facts=[],edges=[],gaps=new Set(),methods=[],byMethod=new Map(),files=new Map();
  const edgeKeys=new Set();
  function link(from,to,kind) {
    if(!from || !to) return;
    const key=from+'|'+to+'|'+kind;
    if(!edgeKeys.has(key)) { edgeKeys.add(key); edges.push({from,to,kind}); }
  }
  let visited = 0;
  for(const n of rows) {
    if (checkHeap && ++visited % 8192 === 0) checkHeap();
    if(invalid.has(n.file)) { gaps.add(n.file+': parse failure'); continue; }
    if(!files.has(n.file)) files.set(n.file,new Map());
    const nodes=files.get(n.file);
    nodes.set(n.id,n);
    n.children=[];
    nodes.get(n.parent)?.children.push(n);
    if(n.kind==='METHOD') {
      const m={root:n,nodes,method:n.method,file:n.file,calls:[],params:[],effects:new Map(),returns:[],cfg:[]};
      methods.push(m);
      if(!byMethod.has(n.method)) byMethod.set(n.method,[]);
      byMethod.get(n.method).push(m);
    }
  }
  function fact(n,kind,values={}) {
    const id=sha256(JSON.stringify([revision,n.file,n.method,n.pos,n.end,n.id,n.kind,kind,values.operation,values.source])).slice(0,24);
    const f={id,kind,revision,file:n.file,line:n.line,end:n.end,method:n.method,
      execution:'UNKNOWN',resolution:'RESOLVED',...(values.field?{position:n.pos}:{}),...values};
    facts.push(f);
    return f;
  }
  for(const m of methods) {
    if (checkHeap && ++visited % 512 === 0) checkHeap();
    const {nodes,root}=m;
    const get=id=>nodes.get(id);
    const values=new Map(), bindings=new Map(), declarations=new Map();
    const partial=new Set(), protectedBy=new Map();
    const object = n=>m.file+':'+m.method+'@'+n.pos;
    const objects=n=>n ? values.get(n.id)||[] : [];
    const owners=byMethod.get(m.method);
    m.decl=fact(root,'DECLARATION',{context_kind:root.context,object_key:root.instance,enclosing:root.enclosing,...(root.body?{}:{abstract:true}),resolution:owners.length>1||ambiguous.has(m.method.split('#')[0])?'AMBIGUOUS':m.method.startsWith('?')?'UNRESOLVED':'RESOLVED'});
    for(const id of root.params) {
      const p=get(id);
      if(!p) continue;
      const obj=object(p);
      bindings.set(p.key,[obj]);
      m.params.push(obj);
    }
    m.writeIds=new Map();
    const state=at('aliases')?require('./java-state').tracker({m,get,objects,partial,fact,link,gaps,expression,declarations}):null;
    function mutation(n,objs,operation,resolution,source) {
      const f=fact(n,'MUTATION',{objects:objs,operation,resolution,source});
      for(const o of objs) {
        link(declarations.get(o),f.id,'MUTATES');
        const i=m.params.indexOf(o);
        if(i>=0) m.effects.set(i+'|'+operation,{parameter:i,operation,source:f.id});
      }
      return f;
    }
    m.mutation=mutation;
    function merge(a,b) {
      for(const key of new Set([...a.keys(),...b.keys()])) {
        const x=a.get(key)||[],y=b.get(key)||[];
        if(JSON.stringify(x)!==JSON.stringify(y)) partial.add(key);
        bindings.set(key,uniq([...x,...y]));
      }
    }
    function visit(n) {
      if(!n) return;
      const k=n.kind;
      if(k==='LAMBDA_EXPRESSION' && at('control')) fact(n,'ASYNC_BOUNDARY',{operation:'callback',resolution:'CANDIDATE'});
      if(k==='IF'||k==='CONDITIONAL_EXPRESSION') {
        visit(get(n.condition));
        const before=new Map(bindings);
        visit(get(n.yes));
        const yes=new Map(bindings);
        bindings.clear();
        for(const [key,val] of before) bindings.set(key,val);
        visit(get(n.no));
        merge(yes,new Map(bindings));
        values.set(n.id,uniq([...objects(get(n.yes)),...objects(get(n.no))]));
      } else {
        const before=branches.has(k)?new Map(bindings):null;
        for(const child of n.children) visit(child);
        if(before) merge(before,new Map(bindings));
      }
      if(at('control') && branches.has(k)) {
        let cond=get(n.condition);
        while(cond?.kind==='PARENTHESIZED') cond=cond.children[0];
        const predicate=require('./behavior/predicate').extract(cond,get,root);
        const guard=fact(n,'GUARD',{...(predicate?{predicate}:{}),initial:get(root.body)?.children[0]===n,parameter:root.params.findIndex(i=>get(i)?.key===cond?.children[0]?.key),operation:cond?.kind||k,condition:cond?expression(cond):k, resolution:'CANDIDATE'});
        // A direct early exit dominates subsequent siblings only. Never
        // carry it across assignment, callback entry or a join of branches.
        const block=get(n.parent), then=get(n.yes);
        const exit=then?.kind==='BLOCK'?then.children.at(-1):then;
        if(k==='IF'&&block?.kind==='BLOCK'&&cond?.kind==='EQUAL_TO'&&!n.no&&
           ['RETURN','THROW'].includes(exit?.kind)&&cond.children.some(c=>c.kind==='NULL_LITERAL')) {
          const key=cond.children.find(c=>c.kind==='IDENTIFIER')?.key;
          if(key?.includes('@')) protectedBy.set(key,{block,id:guard.id});
        }
      }
      if(k==='NEW_CLASS'||k==='NEW_ARRAY') {
        const obj=object(n);
        values.set(n.id,[obj]);
        const f=fact(n,'ALLOCATION',{objects:[obj],type:n.type||k});
        if(at('effects')&&n.resource) fact(n,'SIDE_EFFECT',{objects:[obj],operation:'ACQUIRE',resolution:'CANDIDATE'});
        declarations.set(obj,f.id);
      }
      state?.inspect(n);
      if(k==='VARIABLE' || k==='ASSIGNMENT') {
        const lhs=k==='VARIABLE'?n:get(n.left), rhs=get(k==='VARIABLE'?n.init:n.right);
        if(!lhs) return;
        const objs=objects(rhs);
        if(lhs.key && rhs) {
          protectedBy.delete(lhs.key);
          bindings.set(lhs.key,objs);
          if(partial.has(rhs.key)||objs.length>1||['METHOD_INVOCATION','CONDITIONAL_EXPRESSION'].includes(rhs.kind)) partial.add(lhs.key);
          else partial.delete(lhs.key);
        }
        values.set(n.id,objs);
        if(k==='VARIABLE') {
          const f=fact(n,'DECLARATION',{symbol:n.key||'?local',objects:bindings.get(n.key)||[]});
          if(n.member&&n.init)link(declarations.get(objs[0]),f.id,'INITIALIZES');
          if(m.params.includes(object(n))) declarations.set(object(n),f.id);
        } else if(at('aliases')) {
          const target=objects(get(lhs.receiver));
          const write=state.assignment(n,lhs,rhs)||fact(n,'WRITE',{symbol:lhs.key,expression:expression(rhs),objects:objs,resolution:lhs.key?'RESOLVED':'UNRESOLVED'});
          m.writeIds.set(n.id,write.id);
          // A field write also mutates the receiver. Preserve the summary used
          // by callers that pass that receiver as an argument.
          if(target.length) mutation(n,target,lhs.key||'field','CANDIDATE');
        }
        if(at('aliases') && objs.length && !['NEW_CLASS','NEW_ARRAY'].includes(rhs?.kind)) {
          const f=fact(n,'ALIAS',{symbol:lhs.key,objects:objs,resolution:partial.has(lhs.key)?'CANDIDATE':'RESOLVED'});
          for(const o of objs) link(declarations.get(o),f.id,'ALIASES');
        }
      }
      if(k==='IDENTIFIER'||k==='MEMBER_SELECT') {
        const objs=bindings.get(n.key)||[];
        values.set(n.id,objs);
        if(at('aliases') && objs.length && !state.field(n)) {
          const f=fact(n,'READ',{symbol:n.key,objects:objs,resolution:partial.has(n.key)?'CANDIDATE':'RESOLVED'});
          for(const o of objs) link(declarations.get(o),f.id,'READS');
          const guard=protectedBy.get(n.key);
          if(guard) for(let p=get(n.parent);p&&p.kind!=='LAMBDA_EXPRESSION';p=get(p.parent)) {
            if(p===guard.block) { link(guard.id,f.id,'GUARDS');break; }
          }
        }
      }
      if(k==='PARENTHESIZED'||k==='TYPE_CAST') values.set(n.id,objects(n.children.at(-1)));
      if(k==='METHOD_INVOCATION'||k==='MEMBER_REFERENCE') {
        const args=n.args.map(i=>objects(get(i))), receiver=get(n.receiver), objs=objects(receiver);
        const resolution=!n.target?'UNRESOLVED':ambiguous.has(n.owner)?'AMBIGUOUS':'RESOLVED';
        if(resolution!=='RESOLVED') gaps.add(n.file+': '+resolution+' call at '+n.line);
        n.constants=n.args.map(i=>get(i)?.value??null);
        const {effect,guards}=resolution==='RESOLVED'?adapter(n):{guards:[]};
        // Restrict exclusion to adjacent siblings and an unchanged primitive parameter.
        let stmt=n;
        while(get(stmt.parent)&&get(stmt.parent).kind!=='BLOCK') stmt=get(stmt.parent);
        const siblings=get(stmt.parent)?.children||[];
        const prev=siblings[siblings.indexOf(stmt)-1];
        let condition=get(prev?.condition);
        while(condition?.kind==='PARENTHESIZED') condition=condition.children[0];
        const excluded=[];
        if(prev?.kind==='IF'&&!prev.no&&get(prev.yes)?.kind==='RETURN'&&condition?.kind==='EQUAL_TO'&&
            ['INT_LITERAL','LONG_LITERAL'].includes(condition.children[1]?.kind)&&stmt.kind==='RETURN'&&
            (stmt.children[0]===n||stmt.children[0]?.args?.[0]===n.id)) {
          const key=condition.children[0]?.key;
          if(key&&root.params.some(i=>get(i)?.key===key)&&
              ![...m.nodes.values()].some(v=>/ASSIGNMENT|INCREMENT|DECREMENT/.test(v.kind)))
            n.args.forEach((i,index)=>{if(get(i)?.key===key) excluded.push({index,value:String(condition.children[1].value),line:prev.line});});
        }
        // Record a dominating early exit only for a direct, unchanged parameter.
        let exit;
        if(at('control')&&prev?.kind==='IF'&&!prev.no&&['RETURN','THROW'].includes(get(prev.yes)?.kind)&&
          stmt.kind==='RETURN'&&(stmt.children[0]===n||stmt.children[0]?.args?.[0]===n.id)&&
          ![...m.nodes.values()].some(v=>/ASSIGNMENT|INCREMENT|DECREMENT/.test(v.kind))){
          const index=root.params.findIndex(i=>get(i)?.key&&get(i).key===get(n.args[0])?.key);
          const predicate=require('./behavior/predicate').extract(condition,get,root);
          if(index>=0&&predicate)exit={index,predicate,line:prev.line};
        }
        const call=fact(n,'CALL',{...(exit?{exit}:{}),usage:get(n.parent)?.kind,excluded,operation:n.name,owner:n.owner,target:n.target,returns:n.returns,
          receiverType:n.receiverType,staticCall:n.staticCall,constants:n.constants,guards,objects:objs,args,resolution});
        m.calls.push({n,call,args,setter:k==='METHOD_INVOCATION'?state?.call(n):null});
        if(at('flow') && resolution==='RESOLVED' && byMethod.get(n.target)?.length===1) {
          const callee=byMethod.get(n.target)[0];
          const body=callee.nodes.get(callee.root.body);
          const ret=body?.children.length===1?body.children[0]:null;
          const key=ret?.kind==='RETURN'?ret.children[0]?.key:null;
          const parameter=key?callee.root.params.findIndex(i=>callee.nodes.get(i)?.key===key):-1;
          if(parameter>=0 && args[parameter]?.length) {
            values.set(n.id,args[parameter]);
            call.returnCandidates=args[parameter];
          }
        }
        if(at('aliases') && (mutators[n.family]?.has(n.name) ||
            (/^java\.util\.concurrent\.atomic\./.test(n.owner) && /^(set|increment|decrement|add|compareAnd|update|getAnd)/.test(n.name)))) {
          const f=mutation(n,objs,n.name,objs.length===1&&receiver?.key?.includes('@')&&!partial.has(receiver.key)&&resolution==='RESOLVED'&&k!=='MEMBER_REFERENCE'?'RESOLVED':'CANDIDATE');
          link(call.id,f.id,'MUTATES');
          for(let p=get(n.parent);p;p=get(p.parent)) {
            if(p.kind==='LAMBDA_EXPRESSION'||p.kind==='METHOD_INVOCATION') {
              if((p.name==='flatMap'||p.name==='concatMap') && (!p.owner||p.owner==='reactor.core.publisher.Flux')) {
                const binding=p.owner&&!ambiguous.has(p.owner)?'RESOLVED':'UNRESOLVED';
                const constants=p.args.map(i=>get(i)?.value??null);
                f.callback={line:p.line,operator:p.name,owner:p.owner||null,resolution:binding,
                  guards:binding==='RESOLVED'?adapter({...p,constants}).guards:[]};
                for(const o of objs) link(declarations.get(o),f.id,'CAPTURES');
                break;
              }
            }
          }
        }
        if(at('effects') && effect) {
          const f=fact(n,effect==='ASYNC_BOUNDARY'?effect:'SIDE_EFFECT',{operation:effect,target:n.target,objects:objs,resolution:'CANDIDATE'});
          link(call.id,f.id,'CALLS');
        }
      }
      if(at('effects') && (k==='RETURN'||k==='THROW')) {
        const val=n.children[0], objs=objects(val);
        const f=fact(n,k==='RETURN'?'RETURN_FLOW':'THROW',{operation:val?.kind||'VOID',expression:expression(val),objects:objs});
        if(k==='RETURN') m.returns.push(f);
        for(const o of objs) link(declarations.get(o),f.id,'RETURNS_TO');
      }
    }
    visit(root);
    if(root.context?.endsWith('INITIALIZER')&&m.decl.resolution!=='RESOLVED')gaps.add('AMBIGUOUS_INITIALIZER_MAPPING '+m.method);
    if(at('control')) m.cfg=control(root,nodes,gaps);
  }
  // Finite lattice: one (parameter, operation) per method. Propagate only
  // through unambiguous signatures. No call-stack expansion on recursion.
  if(at('effects')) {
    const dependents=new Map();
    for(const m of methods) for(const c of m.calls) {
      const targets=byMethod.get(c.call.target);
      if(c.setter){
        const f=c.setter(c.call.resolution==='RESOLVED'&&targets?.length===1?targets[0]:null);
        if(f)link(c.call.id,f.id,'WRITES');
      }
      if(c.call.resolution!=='RESOLVED'||targets?.length!==1||c.n.kind==='MEMBER_REFERENCE') continue;
      const target=targets[0];
      if(!dependents.has(target)) dependents.set(target,[]);
      dependents.get(target).push({m,c});
      if(at('flow')) {
        link(c.call.id,target.decl.id,['this','super'].includes(c.n.name)?'DELEGATES_TO':'CALLS');
        c.args.forEach((objs,i)=>{
          if(!objs.length||!target.params[i]) return;
          const arg=fact(c.n,'ARGUMENT_FLOW',{objects:objs,operation:String(i),source:target.decl.id,resolution:'CANDIDATE'});
          link(c.call.id,arg.id,'PASSES_TO');
          link(arg.id,target.decl.id,'PASSES_TO');
        });
        for(const f of target.returns) link(f.id,c.call.id,'RETURNS_TO');
      }
    }
    const queue=methods.slice(), queued=new Set(queue), seen=new Set();
    for(let i=0;i<queue.length;i++) {
      const callee=queue[i]; queued.delete(callee);
      for(const {m,c} of dependents.get(callee)||[]) for(const e of callee.effects.values()) {
        const objs=c.args[e.parameter];
        const key=c.call.id+'|'+e.parameter+'|'+e.operation;
        if(!objs?.length||seen.has(key)) continue;
        seen.add(key);
        const size=m.effects.size;
        const f=m.mutation(c.n,objs,e.operation,'CANDIDATE',e.source);
        link(e.source,f.id,'MUTATES');
        link(c.call.id,f.id,'MUTATES');
        if(size<m.effects.size&&!queued.has(m)) { queue.push(m); queued.add(m); }
      }
    }
  }
  // Join an anonymous allocation to its initializer only for a unique target.
  const constructions=new Map();
  for(const f of facts)if(f.kind==='WRITE'&&f.expression?.startsWith('NEW_CLASS:')&&f.symbol){
    const key=JSON.stringify([f.file,f.method,f.symbol.replace(/@\d+$/,'')]);
    constructions.set(key,constructions.has(key)?null:f.id);
  }
  for(const m of methods)if(m.root.context==='ANONYMOUS_INITIALIZER'&&m.decl.resolution==='RESOLVED'){
    link(constructions.get(JSON.stringify([m.file,m.root.enclosing,m.root.instance])),m.decl.id,'INITIALIZES');
  }
  const grouped=new Map();
  for(const f of facts) {
    const key=f.file+'|'+f.method;
    if(!grouped.has(key)) grouped.set(key,[]);
    grouped.get(key).push(f);
  }
  const summaries=methods.map(m=>({method:m.method,file:m.file,line:m.root.line,context_kind:m.root.context,object_key:m.root.instance,
    resolution:m.decl.resolution,effects:[...m.effects.values()],
    sources:at('effects')?(grouped.get(m.file+'|'+m.method)||[]).filter(f=>['MUTATION','SIDE_EFFECT','RETURN_FLOW','THROW','WRITE','ASYNC_BOUNDARY'].includes(f.kind)).map(f=>f.id):[],
    cfg:m.cfg}));
  // Normalize each record in place in the result arrays. Never duplicate
  // the entire graph as a string or retain a second complete graph.
  function normalize(value) {
    if (Array.isArray(value)) return value.map(v => normalize(v) ?? null);
    if (value && typeof value === 'object') {
      const record = {};
      for (const [key,v] of Object.entries(value)) if (v !== undefined) record[key] = normalize(v);
      return record;
    }
    return typeof value === 'number' && !Number.isFinite(value) ? null : value;
  }
  for (const list of [facts,edges,summaries]) {
    for (let i=0; i<list.length; i++) {
      if (checkHeap && i % 8192 === 0) checkHeap();
      list[i] = normalize(list[i]);
    }
  }
  const output={version:1,level,facts,edges,summaries,gaps:[...gaps].sort()};
  if(level==='diff')output.program=methods.map((m,i) => {
    if (checkHeap && i % 512 === 0) checkHeap();
    return require('./behavior/ir').lower(m);
  });
  return output;
}

// Structural predicate, not raw source. Strip declaration offsets for diffing.
function expression(n) {
  if(!n) return '?';
  return [n.kind,n.key?.replace(/@\d+$/,''),n.name,n.type,n.value,n.constant,n.literalHash,...n.children.map(expression)].filter(x=>x!=null).join(':');
}

function control(root,nodes,gaps) {
  const cfg=[];
  const add=(n,to,kind)=>cfg.push({from:n.pos,line:n.line,to:to?.pos??null,kind});
  function walk(n,next,ctx={}) {
    if(!n) return next;
    const k=n.kind, get=i=>nodes.get(i);
    if(k==='BLOCK') {
      let target=next;
      for(const child of [...n.children].reverse()) target=walk(child,target,ctx);
      add(n,target,'ENTER');
    } else if(k==='IF'||k==='CONDITIONAL_EXPRESSION') {
      add(n,walk(get(n.yes),next,ctx),'TRUE');
      add(n,walk(get(n.no),next,ctx),'FALSE');
      const cond=get(n.condition);
      for(const x of cond?.children||[]) if(['CONDITIONAL_AND','CONDITIONAL_OR'].includes(x.kind)) {
        add(x,get(x.right),x.kind==='CONDITIONAL_AND'?'TRUE':'FALSE');
        add(x,x.kind==='CONDITIONAL_AND'?get(n.no)||next:get(n.yes),'SHORT_CIRCUIT');
      }
    } else if(loops.has(k)) {
      const body=n.children[k==='DO_WHILE_LOOP'?0:n.children.length-1];
      const enter=walk(body,n,{...ctx,stop:next,repeat:n});
      add(n,enter,'LOOP'); add(n,next,'EXIT');
      if(k==='DO_WHILE_LOOP') return enter;
    } else if(k==='TRY') {
      const cleanup=walk(get(n.cleanup),next,ctx);
      const handlers=n.handlers.map(id=>walk(get(id),cleanup,{...ctx,cleanup}));
      const body=walk(get(n.body),cleanup,{...ctx,cleanup,handlers});
      add(n,body,'TRY');
      for(const h of handlers) add(n,h,'POSSIBLE_EXCEPTION');
    } else if(k==='SWITCH') {
      let target=next;
      for(const c of [...n.children].reverse()) if(c.kind==='CASE') {
        target=walk(c,target,{...ctx,stop:next}); add(n,target,'CASE');
      }
      add(n,next,'POSSIBLE_EXIT');
    } else if(['RETURN','THROW','CONTINUE','BREAK'].includes(k)) {
      const target=k==='CONTINUE'?ctx.repeat:k==='BREAK'?ctx.stop:null;
      if(k==='THROW') for(const h of ctx.handlers||[]) add(n,h,'CATCH');
      add(n,ctx.cleanup||target,k);
    } else if(['CATCH','SYNCHRONIZED','CASE'].includes(k)) {
      let target=next;
      for(const c of [...n.children].reverse()) target=walk(c,target,ctx);
      add(n,target,k);
    } else add(n,next,'NEXT');
    return n;
  }
  walk(nodes.get(root.body),null);
  return cfg;
}

function query(graph) {
  const index=new Map(graph.facts.map(f=>[f.id,f])), next=new Map(),prev=new Map();
  for(const {from,to} of graph.edges) for(const [map,a,b] of [[next,from,to],[prev,to,from]]) {
    if(!map.has(a)) map.set(a,[]);
    map.get(a).push(b);
  }
  function traverse(start,map,goal) {
    const queue=[start], back=new Map([[start,null]]);
    for(let i=0;i<queue.length;i++) {
      const id=queue[i];
      if(id===goal) {
        const path=[];
        for(let x=id;x;x=back.get(x)) path.push(index.get(x));
        return path.reverse();
      }
      for(const x of map.get(id)||[]) if(!back.has(x)) {back.set(x,id);queue.push(x);}
    }
    return goal?[]:queue.slice(1).map(x=>index.get(x));
  }
  return {
    originsOf:id=>traverse(id,prev),
    mutationsOf:o=>graph.facts.filter(f=>f.kind==='MUTATION'&&f.objects.includes(o)),
    consumersOf:o=>graph.facts.filter(f=>f.objects?.includes(o)&&['READ','RETURN_FLOW','ARGUMENT_FLOW'].includes(f.kind)),
    effectsOf:m=>graph.summaries.filter(s=>s.method===m).flatMap(s=>s.sources.map(id=>index.get(id))),
    callersOf:m=>graph.facts.filter(f=>f.kind==='CALL'&&f.target===m),
    pathsBetween:(a,b)=>traverse(a,next,b)
  };
}

module.exports={levels,analyze,query,adapter};
