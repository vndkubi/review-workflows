'use strict';
// Only constants and compiler identities. Unknown syntax leaves a hole, never a negative result.
const comparisons=new Set(['GREATER_THAN','LESS_THAN','GREATER_THAN_EQUAL','LESS_THAN_EQUAL','EQUAL_TO','NOT_EQUAL_TO']);
function extract(n,get,root,depth=0){
 if(!n||depth>8)return null;
 const next=x=>extract(x,get,root,depth+1);
 if(n.kind==='PARENTHESIZED')return next(n.children[0]);
 if(n.kind==='LOGICAL_COMPLEMENT'){
   const arg=next(n.children[0]);return arg?{op:'NOT',arg}:null;
 }
 if(['CONDITIONAL_AND','CONDITIONAL_OR'].includes(n.kind)||comparisons.has(n.kind)){
   const left=next(n.children[0]),right=next(n.children[1]);
   return left&&right?{op:n.kind,left,right}:null;
 }
 if(n.kind==='NULL_LITERAL')return {literal:null};
 if(n.enumName)return {literal:n.enumName};
 if(n.value!=null)return {literal:n.value};
 if(n.owner==='java.math.BigDecimal'&&n.name==='compareTo'&&n.args?.length===1){
   const left=next(get(n.receiver)),right=get(n.args[0]);
   const constant=({ 'java.math.BigDecimal.ZERO':0,'java.math.BigDecimal.ONE':1,'java.math.BigDecimal.TEN':10 })[right?.key];
   const value=right?.owner==='java.math.BigDecimal'&&right.name==='valueOf'&&right.args.length===1?get(right.args[0])?.value:constant;
   if(left&&Number.isSafeInteger(value))return {op:'DECIMAL_COMPARE',left,right:{literal:value}};
 }
 const index=n.key?root.params.findIndex(i=>get(i)?.key===n.key):-1;
 return index<0?null:{parameter:index};
}
function evaluate(p,args,shortCircuit=false){
 if(!p)return undefined;
 if(Object.hasOwn(p,'literal'))return p.literal;
 if(Number.isInteger(p.parameter))return args[p.parameter];
 if(p.op==='NOT'){
   const a=evaluate(p.arg,args,shortCircuit);return typeof a==='boolean'?!a:undefined;
 }
 const a=evaluate(p.left,args,shortCircuit);
 if(shortCircuit&&p.op==='CONDITIONAL_AND'&&a===false)return false;
 if(shortCircuit&&p.op==='CONDITIONAL_OR'&&a===true)return true;
 const b=evaluate(p.right,args,shortCircuit);
 if(a===undefined||b===undefined)return undefined;
 if(p.op==='CONDITIONAL_AND'||p.op==='CONDITIONAL_OR')
   return typeof a==='boolean'&&typeof b==='boolean'?(p.op==='CONDITIONAL_AND'?a&&b:a||b):undefined;
 if(p.op==='EQUAL_TO'||p.op==='NOT_EQUAL_TO')return p.op==='EQUAL_TO'?a===b:a!==b;
 if(!Number.isSafeInteger(a)||!Number.isSafeInteger(b))return undefined;
 return {DECIMAL_COMPARE:a===b?0:a<b?-1:1,GREATER_THAN:a>b,LESS_THAN:a<b,GREATER_THAN_EQUAL:a>=b,LESS_THAN_EQUAL:a<=b}[p.op];
}
module.exports={extract,evaluate};
