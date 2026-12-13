'use strict';
// Partition the domain on literal boundaries. Never evaluate Java expressions.
function region(c){
 const parse=x=>/^(GREATER_THAN(?:_EQUAL)?|LESS_THAN(?:_EQUAL)?|EQUAL_TO|NOT_EQUAL_TO):IDENTIFIER:([^:]+):(?:INT_LITERAL|LONG_LITERAL):(-?\d+)$/.exec(x?.condition);
 const a=parse(c.base),b=parse(c.head);
 if(!a||!b||a[2]!==b[2])return null;
 function compare(m,n){
   const t=BigInt(m[3]);
   return {GREATER_THAN:n>t,LESS_THAN:n<t,GREATER_THAN_EQUAL:n>=t,LESS_THAN_EQUAL:n<=t,EQUAL_TO:n===t,NOT_EQUAL_TO:n!==t}[m[1]];
 }
 const max=c.method?.endsWith('(int)')?2147483647n:9223372036854775807n;
 const points=[...new Set([-max-1n,max+1n,...[a,b].flatMap(m=>[BigInt(m[3]),BigInt(m[3])+1n])])].sort((x,y)=>x<y?-1:1);
 const intervals=[];
 for(let i=0;i<points.length-1;i++){
   const n=points[i];
   if(n>=-max-1n&&n<=max&&compare(a,n)!==compare(b,n))intervals.push([String(n),String(points[i+1]-1n)]);
 }
 return {parameter:b[2],intervals};
}
function classify(c){
 const op=c.head?.operation||c.base?.operation;
 if(/REORDERED/.test(c.category))return 'ORDERING_CHANGE';
 if(region(c))return 'BOUNDARY_CHANGE';
 if(/NULL_LITERAL/.test(c.head?.condition||c.base?.condition))return 'NULL_HANDLING_CHANGE';
 if(op==='PERSISTENCE'||op==='EVENT_PUBLICATION')return op==='PERSISTENCE'?'PERSISTENCE_CHANGE':'EVENT_CHANGE';
 const k=c.category.split('_')[0];
 return (({CONTRACT:'RETURN',STATE:'MUTATION',GUARD:'VALIDATION'})[k]||k)+'_CHANGE';
}
function feasibility(c,call,guard){
 const r=region(c),unknown={feasibility:'UNKNOWN'};
 if(!r&&guard?.initial&&call?.resolution==='RESOLVED'&&call.target===c.method&&c.base?.predicate&&c.head?.predicate){
   const args=(call.constants||[]).map(x=>typeof x==='boolean'||Number.isSafeInteger(x)?x:undefined);
   const {evaluate}=require('./predicate');
   const a=evaluate(c.base.predicate,args),b=evaluate(c.head.predicate,args);
   if(typeof a==='boolean'&&typeof b==='boolean'&&a!==b)return {feasibility:'FEASIBLE',witness:args};
 }
 if(!r||!guard?.initial||guard.parameter!==0||call?.resolution!=='RESOLVED'||!/\((int|long)\)$/.test(c.method)||call.target!==c.method)return unknown;
 const value=call.constants?.[0];
 if(Number.isSafeInteger(value)&&r.intervals.some(([a,b])=>value>=BigInt(a)&&value<=BigInt(b)))return {feasibility:'FEASIBLE',witness:value};
 if(call.exit&&r.intervals.length&&r.intervals.every(([a,b])=>{
   if(a!==b||!Number.isSafeInteger(Number(a)))return false;
   const args=[];args[call.exit.index]=Number(a);
   return require('./predicate').evaluate(call.exit.predicate,args)===true;
 }))return {feasibility:'EXCLUDED',excluded_effect:'BOUNDARY_CONDITION',guard:call.exit.line};
 const excluded=call.excluded?.filter(x=>x.index===0)||[];
 if(r.intervals.length&&r.intervals.every(([a,b])=>a===b&&excluded.some(x=>String(x.value)===a)))
   return {feasibility:'EXCLUDED',excluded_effect:'BOUNDARY_CONDITION',guard:excluded[0].line};
 return unknown;
}
module.exports={region,classify,feasibility};
