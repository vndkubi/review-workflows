'use strict';

const unknown={status:'UNKNOWN',reason:'UNSUPPORTED_PATH'};
const {prefix}=require('./branch');
function singleCatch(m){
  const block=m?.body?.args?.[0];
  if(block?.op!=='TRY')return;
  const catches=block.args.filter(n=>n?.op==='CATCH');
  if(catches.length===1&&catches[0].args[1]?.op==='BLOCK')
    return {type:catches[0].args[0]?.type,body:catches[0].args[1].args};
}
function probe(a,b,limit,gaps=[]){
  const old=singleCatch(a),now=singleCatch(b);
  if(old?.type&&old.type===now?.type&&old.body.at(-1)?.op==='THROW'&&!now.body.length)
    return {status:'CANDIDATE',reason:'EMPTY_CATCH_AFTER_THROW'};
  const x=prefix(a),y=prefix(b);
  if(!x||!y||x.target!==y.target)return unknown;
  const rows=require('./compare').matrix(x.allow,y.allow,b.params.map(p=>p.type),limit,gaps);
  const witness=rows.find(r=>r.direction==='NEWLY_REACHABLE'||r.after===true&&r.before===true&&y.count>x.count);
  const meta={target:x.target,base_line:x.line,head_line:y.line};
  if(witness)return {...meta,status:'CANDIDATE',reason:witness.before?'REPEATED_CALL_TARGET':'GUARD_WEAKENED',witness};
  if(!rows.length||rows.some(r=>r.direction==='UNKNOWN'))return unknown;
  return {...meta,status:'COUNTER_EVIDENCE',reason:'NO_EXTRA_ACTION_IN_SAMPLES',samples:rows.length};
}
// Normal method calls are not part of java-diff's effect categories.
// Compare direct top-level calls in changed files independently of that filter.
function repeatedCalls(before,after,files,limit,gaps){
  const rows=[];
  function counts(method){
    const calls=new Map();
    for(const s of method?.body?.args||[]){
      const call=s?.op==='EXPRESSION_STATEMENT'&&s.args[0];
      if(call?.op!=='METHOD_INVOCATION'||!call.target)continue;
      let lines=calls.get(call.target);
      if(!lines)calls.set(call.target,lines=[]);
      lines.push(s.line);
    }
    return calls;
  }
  for(const [method,m] of after){
    const prior=before.get(method);
    if(!m||!files.has(m.file)||prior?.file!==m.file||!prior||m.resolution!=='RESOLVED'||prior.resolution!=='RESOLVED')continue;
    const base=counts(prior);
    for(const [target,lines] of counts(m)){
      const n=base.get(target)?.length||0;
      if(!n||lines.length<=n)continue;
      if(rows.length>=limit){gaps.push({reason:'REPEATED_CALL_LIMIT'});return rows;}
      rows.push({method,path:m.file,line:lines.at(-1),revision:'reviewed',target,
        before:n,after:lines.length,status:'CANDIDATE',reason:'REPEATED_CALL_TARGET',
        scope:'DIRECT_STATEMENTS_VERIFY_ARGUMENTS_AND_RECEIVER',execution:'NOT_EXECUTED'});
    }
  }
  return rows;
}
function negative(input,b,config,gaps,diagnostics={}){
  const edits=input.semantic?.changes||[];
  const files=new Set(input.changed||edits.map(c=>c.file));
  const wanted=new Set(edits.filter(c=>!c.field).map(c=>c.method));
  const index=side=>{
    const map=new Map();
    for(const m of side?.program||[]){
      if(files.has(m.file)||wanted.has(m.method))map.set(m.method,map.has(m.method)?null:m);
    }
    return map;
  };
  const base=index(input.previous),head=input.previous?index(input.analysis):new Map();
  const results=[];
  for(const c of input.semantic?.changes||[]){
    if(results.length>=config.visits){gaps.push({reason:'NEGATIVE_PATH_LIMIT'});break;}
    const a=base.get(c.method),z=head.get(c.method);
    const counter=(b.counter_evidence||[]).filter(e=>e.change_id===c.id);
    let result=unknown;
    if(counter.length)result={status:'COUNTER_EVIDENCE',reason:counter.map(e=>e.kind).join(','),scope:'ON_PATH_ONLY',counter_evidence:counter.map(e=>({kind:e.kind,reason:e.reason,entry:e.entry}))};
    else if(c.field){
      const change=diagnostics.comparisons?.find(x=>x.change_id===c.id);
      const guard=diagnostics.readers?.find(x=>x.change_id===c.id&&['LEXICAL_GUARD','CONTROL_DEPENDENCY'].includes(x.reason));
      if(change?.direction==='VALUE_CHANGED'&&change.before===true&&change.after===false&&guard)
        result={status:'CANDIDATE',reason:'CHECK_DISABLED_FLAG',reader:guard,assumptions:change.assumptions,
          scope:'VERIFY_RECEIVER_AND_GUARD_POLARITY'};
    }else if(/^(GUARD_|BOUNDARY_|EXCEPTION_|EFFECT_)/.test(c.category)){
      const candidate=probe(a,z,config.pairs,gaps);
      const point=c.head||c.base;
      const end=c.head?candidate.head_line:candidate.base_line;
      if(candidate.reason==='EMPTY_CATCH_AFTER_THROW'?c.category==='EXCEPTION_REMOVED':
          point?.line<=end&&/^(GUARD_|BOUNDARY_)/.test(c.category))result=candidate;
    }
    results.push({change_id:c.id,path:c.file,line:c.head?.line||c.base?.line,revision:c.head?'reviewed':'base',
      scope:'STATIC_PREFIX_ONLY',execution:'NOT_EXECUTED',...result});
  }
  const repeats=repeatedCalls(base,head,files,config.visits,gaps);
  return [...results,...repeats];
}
module.exports={negative,probe};
