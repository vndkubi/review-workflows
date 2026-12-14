'use strict';
function predicate(n,params,depth=0){
  if(!n||depth>12)return null;
  const child=i=>predicate(n.args?.[i],params,depth+1);
  if(n.op==='PARENTHESIZED')return child(0);
  if(n.op==='NULL_LITERAL')return {literal:null};
  if(n.op==='STRING_LITERAL'&&n.value)return {literal:'interned:'+n.value};
  if(n.enum)return {literal:n.enum};
  if(typeof n.value==='boolean'||Number.isSafeInteger(n.value))return {literal:n.value};
  if(n.op==='IDENTIFIER'&&n.key){
    const parameter=params.findIndex(p=>p.key===n.key);
    if(parameter!==-1)return {parameter};
  }
  if(n.op==='LOGICAL_COMPLEMENT')return {op:'NOT',arg:child(0)};
  if(['EQUAL_TO','NOT_EQUAL_TO','LESS_THAN','LESS_THAN_EQUAL','GREATER_THAN','GREATER_THAN_EQUAL','CONDITIONAL_AND','CONDITIONAL_OR'].includes(n.op))
    return {op:n.op,left:child(0),right:child(1)};
  return null;
}
// Only leading, side-effect-free stop conditions followed by a direct action.
function prefix(m){
  if(m?.body?.op!=='BLOCK')return null;
  let guards=0,allow={literal:true},count=0,target,line;
  for(const s of m.body.args){
    if(s.op==='IF'&&!count&&!s.args[2]){
      if(++guards>16)return null;
      const yes=s.args[1],exit=yes?.op==='BLOCK'&&yes.args.length===1?yes.args[0]:yes;
      if(!['RETURN','THROW'].includes(exit?.op))return null;
      allow={op:'CONDITIONAL_AND',left:allow,right:{op:'NOT',arg:predicate(s.args[0],m.params)}};
      continue;
    }
    const call=s.op==='EXPRESSION_STATEMENT'&&s.args[0];
    if(call?.op!=='METHOD_INVOCATION'||!call.target||count&&call.target!==target)break;
    line??=s.line;
    target=call.target;count++;
  }
  return count?{target,allow,count,line}:null;
}
module.exports={predicate,prefix};
