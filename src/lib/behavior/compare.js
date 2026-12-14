'use strict';
const {evaluate}=require('./predicate');
// Only enumerate a bounded set of inputs. A row describes a branch, never a whole method.
function matrix(before,after,types,limit,gaps=[]){
  const domains=types.map(t=>new Set(t==='boolean'?[false,true]:['int','long'].includes(t)?[0]:[null]));
  function collect(p){
    if(!p)return;
    for(const [arg,lit] of [[p.left,p.right],[p.right,p.left]]){
      const set=domains[arg?.parameter];
      if(!set||!lit||!Object.hasOwn(lit,'literal'))continue;
      const x=lit.literal;
      if(Number.isSafeInteger(x)){
        for(const n of [x,x-1,x+1])if(Number.isSafeInteger(n)&&(types[arg.parameter]!=='int'||n>=-2147483648&&n<=2147483647))set.add(n);
      }else set.add(x);
    }
    collect(p.left);collect(p.right);collect(p.arg);
  }
  collect(before);collect(after);
  const rows=[];
  function walk(inputs){
    if(rows.length>=limit){gaps.push({reason:'INPUT_MATRIX_LIMIT'});return false;}
    if(inputs.length<domains.length){
      for(const x of domains[inputs.length])if(!walk([...inputs,x]))return false;
      return true;
    }
    const a=evaluate(before,inputs,true),b=evaluate(after,inputs,true);
    const direction=typeof a!=='boolean'||typeof b!=='boolean'?'UNKNOWN':a===b?'UNCHANGED_IN_SCOPE':b?'NEWLY_REACHABLE':'NO_LONGER_REACHABLE';
    rows.push({inputs,before:a,after:b,direction});
    return true;
  }
  if(types.length<=8)walk([]);
  else gaps.push({reason:'PARAMETER_LIMIT'});
  return rows;
}
function compare(input,b,config,gaps){
  const states=new Map((b.effective_states||[]).map(s=>[s.change_id,s]));
  const edits=(input.semantic?.changes||[]).filter(c=>c.field||/^(GUARD_|BOUNDARY_)/.test(c.category));
  const rows=[];
  if(edits.length>config.visits)gaps.push({reason:'COMPARE_LIMIT',remaining:edits.length-config.visits});
  for(const c of edits.slice(0,config.visits)){
    const meta={change_id:c.id,path:c.file,line:c.head?.line||c.base?.line,revision:c.head?'reviewed':'base',execution:'NOT_EXECUTED'};
    if(c.field){
      const s=states.get(c.id);
      const before=Object.hasOwn(s||{},'before')?s.before:s?.base?.last_explicit_write?.value;
      const after=Object.hasOwn(s||{},'after')?s.after:s?.head?.last_explicit_write?.value;
      const known=before!==undefined&&after!==undefined&&['VALUE_CHANGED','VALUE_EQUIVALENT','OVERWRITTEN','MAY_CHANGE'].includes(s?.status);
      const direction=!known?'UNKNOWN':before===after?'UNCHANGED_IN_SCOPE':'VALUE_CHANGED';
      rows.push({...meta,scope:s?.status==='MAY_CHANGE'?'CANDIDATE_INITIALIZATION':'INDEXED_STATE',direction,before,after,
        assumptions:[...new Set([...(s?.base?.assumptions||[]),...(s?.head?.assumptions||[])])]});
    }else{
      const method=input.analysis?.program?.find(m=>m.method===c.method);
      const types=method?.params.map(p=>p.type);
      function guard(m,side){
        if(!side)return null;
        const nodes=m?.body?.args?.filter(n=>n?.op==='IF'&&n.line===side.line);
        if(nodes?.length===1)return require('./branch').predicate(nodes[0].args[0],m.params);
        return side.predicate;
      }
      const before=guard(input.previous?.program?.find(m=>m.method===c.method),c.base);
      const after=guard(method,c.head);
      let result=types&&before&&after&&c.category!=='GUARD_REORDERED'?
        matrix(before,after,types,config.pairs,gaps):[];
      let scope='GUARD_ONLY';
      if(types&&['GUARD_REMOVED','GUARD_ADDED'].includes(c.category)){
        const {prefix}=require('./branch');
        const x=prefix(input.previous?.program?.find(m=>m.method===c.method)),y=prefix(method);
        if(x&&y&&x.target===y.target&&meta.line<=(c.head?y.line:x.line)){
          result=matrix(x.allow,y.allow,types,config.pairs,gaps);
          scope='ACTION_PREFIX';
          meta.target=x.target;
        }
      }
      for(const row of result.length?result:[{direction:'UNKNOWN'}])rows.push({...meta,scope,...row});
    }
  }
  return rows;
}
module.exports={matrix,compare};
