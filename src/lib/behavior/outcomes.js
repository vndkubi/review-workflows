'use strict';
// A closed, bounded interpreter for data-only compiler facts. Never evaluate
// source text. Refuse a proof when a statement could escape the model.
const {walk}=require('./ir');
const fixtureEffects={store:'DATABASE',publish:'EVENT',send:'HTTP',enqueue:'SCHEDULE',render:'UI_VISIBILITY',enable:'USER_ACTION',configure:'CONFIGURATION'};
function fail(reason){throw Error(reason);}
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function index(program=[]){
  const methods=new Map(),init=new Map(),callers=new Map(),anonymous=new Map(),fieldReads=new Map(),unbound=new Map();
  for(const m of program){
    if(m.resolution!=='RESOLVED'||methods.has(m.method))methods.set(m.method,null);
    else methods.set(m.method,m);
    if(m.kind?.endsWith('INITIALIZER')){
      if(!init.has(m.owner))init.set(m.owner,[]);
      init.get(m.owner).push(m);
      if(m.created)anonymous.set(m.file+':'+m.site,m);
    }
    walk(m.body,n=>{
      if(n.field||n.spelling){
        const table=n.field?fieldReads:unbound,key=n.field?n.key:n.spelling;
        if(!table.has(key))table.set(key,new Map());
        if(!table.get(key).has(m))table.get(key).set(m,n);
      }
      if(!n.target)return;
      if(!callers.has(n.target))callers.set(n.target,[]);
      callers.get(n.target).push({m,n});
    });
  }
  for(const list of init.values())list.sort((a,b)=>a.pos-b.pos);
  return {methods,init,callers,anonymous,fieldReads,unbound,program};
}
function domain(method,budget){
  let rows=[[]],complete=true;
  for(const p of method.params){
    let values;
    if(p.type==='boolean')values=[false,true];
    else if(p.type==='int'){
      complete=false;
      const points=new Set([0,-1,1,-2147483648,2147483647]);
      walk(method.body,n=>{if(n.op==='INT_LITERAL')for(const i of [-1,0,1])points.add((n.value+i)|0);});
      values=[...points];
    }else return {rows:[],complete:false};
    const next=[];
    for(const row of rows)for(const v of values){
      if(next.length===budget)return {rows:next,complete:false,capped:true};
      next.push([...row,v]);
    }
    rows=next;
  }
  return {rows,complete};
}
function run(db,entry,input,config,fixture,focus,replace){
  const observations=[],trace=[],seen=new Set(),active=new Set();
  let steps=0,atoms=0,serial=0,hit=false,original,read=false,overwritten=false;
  function tick(){if(++steps>10000)fail('BLOCK_LIMIT');}
  function step(m,n,kind,data={}){
    if(trace.length>=config.visits)fail('PROPAGATION_LIMIT');
    trace.push({kind,path:m.file,line:n.line,method:m.method,...data});
  }
  const scalar=x=>x===null||['boolean','number','string'].includes(typeof x);
  function observable(kind,value,m,n){
    if(!scalar(value))fail('ESCAPING_OBJECT');
    observations.push({kind,value});step(m,n,'OBSERVED_AT',{sink:kind});
  }
  function invoke(m,args,self,depth){
    if(!m?.body||m.resolution!=='RESOLVED'||m.params.length!==args.length)fail('UNRESOLVED_CALL');
    if(depth>config.depth)fail('DEPTH_LIMIT');
    if(active.has(m.method))fail('SUMMARY_NOT_CONVERGED');
    if((db.init.get(m.owner)||[]).some(x=>x.static))fail('STATIC_LIFECYCLE_UNKNOWN');
    active.add(m.method);
    const vars=new Map(m.params.map((p,i)=>[p.key,args[i]]));
    const object=n=>n.receiver?expr(n.receiver):self;
    function assign(lhs,v,n){
      if(lhs?.receiver&&!['IDENTIFIER','MEMBER_SELECT'].includes(lhs.receiver.op))fail('UNSUPPORTED_RECEIVER');
      if(!lhs?.key)fail('UNRESOLVED_WRITE');
      if(!lhs.field){vars.set(lhs.key,v);return v;}
      const o=object(lhs);
      if(lhs.static||!o?.fields)fail('UNKNOWN_RECEIVER');
      const prior=o.fields.get(lhs.key);
      const source=m.method===focus?.method&&n.pos===focus.pos&&lhs.key===focus.field;
      if(prior?.source){
        overwritten=true;step(m,n,'OVERWRITTEN_BY',{field:lhs.key});
      }
      if(source){
        if(hit||!scalar(v))fail('AMBIGUOUS_RECEIVER');
        hit=true;original=v;
        if(replace==='SKIP_WRITE')return v;
        if(replace!==undefined)v=replace;
        step(m,n,'WRITES',{field:lhs.key,value:v});
      }
      o.fields.set(lhs.key,{v,source});return v;
    }
    function field(n){
      if(n.enum)return 'enum:'+n.enum;
      if(n.key==='this'||n.key==='super')return self;
      if(!n.field){
        if(vars.has(n.key))return vars.get(n.key);
        if(n.value!==undefined)return n.value;
        fail('UNRESOLVED_VALUE');
      }
      if(n.static)fail('STATIC_LIFECYCLE_UNKNOWN');
      const o=object(n),def=o?.fields?.get(n.key);
      if(!def){
        // A fresh allocation whose whole constructor chain completed still
        // carries Java defaults at untouched slots. Never infer caller state.
        if(!o?.fields||!n.type)fail('UNKNOWN_INITIAL_VALUE');
        if(n.type==='boolean')return false;
        if(['byte','short','int'].includes(n.type))return 0;
        if(!['float','double','char','long'].includes(n.type))return null;
        fail('UNSUPPORTED_NUMERIC_TYPE');
      }
      if(def.source){read=true;step(m,n,'REACHES_READ',{field:n.key,value:def.v});}
      return def.v;
    }
    function construct(n){
      if(n.anonymous)fail('ANONYMOUS_LIFECYCLE');
      const obj={id:++serial,fields:new Map(),type:n.owner};
      const params=n.args.map(expr);
      if(!n.target)fail('UNRESOLVED_CONSTRUCTOR');
      invoke(db.methods.get(n.target),params,obj,depth+1);
      return obj;
    }
    function expr(n){
      tick();
      if(!n)fail('UNSUPPORTED_EXPRESSION');
      const [a,b,c]=n.args||[];
      switch(n.op){
        case 'BOOLEAN_LITERAL':case 'INT_LITERAL':return n.value;
        case 'STRING_LITERAL':return 'string:'+n.value;
        case 'NULL_LITERAL':return null;
        case 'IDENTIFIER':case 'MEMBER_SELECT':return field(n);
        case 'NEW_CLASS':return construct(n);
        case 'PARENTHESIZED':return expr(a);
        case 'ASSIGNMENT':return assign(a,expr(b),n);
        case 'LOGICAL_COMPLEMENT':return !bool(a);
        case 'CONDITIONAL_AND':return bool(a)&&bool(b);
        case 'CONDITIONAL_OR':return bool(a)||bool(b);
        case 'CONDITIONAL_EXPRESSION':return expr(bool(a)?b:c);
        case 'METHOD_INVOCATION':{
          const target=db.methods.get(n.target);
          const receiver=n.receiver&&!target?.static?expr(n.receiver):self;
          const args=n.args.map(expr);
          if(fixture&&n.owner==='Record'&&Object.hasOwn(fixtureEffects,n.name)){
            observable(fixtureEffects[n.name],args[0],m,n);return null;
          }
          if(n.target==='java.lang.Object#<init>()')return null;
          if(!target?.static&&!receiver?.fields)fail('UNKNOWN_RECEIVER');
          if(!target||(!target.static&&!n.exact&&receiver?.type!==n.owner&&!['super','this'].includes(n.name)))fail('UNVERIFIED_CALL');
          if(target.static&&n.receiver&&n.receiver.op!=='IDENTIFIER')fail('UNSUPPORTED_RECEIVER');
          step(m,n,'FLOWS_TO_ARGUMENT');
          const result=invoke(target,args,target.static?null:receiver,depth+1);
          step(m,n,'FLOWS_TO_RETURN');return result;
        }
      }
      if(!a||!b)fail('UNSUPPORTED_EXPRESSION');
      const left=expr(a),right=expr(b);
      if(n.op==='EQUAL_TO'||n.op==='NOT_EQUAL_TO'){
        if(typeof left==='string'&&typeof right==='string'&&left.startsWith('string:'))fail('STRING_IDENTITY');
        return n.op==='EQUAL_TO'?left===right:left!==right;
      }
      if(!Number.isInteger(left)||!Number.isInteger(right))fail('UNSUPPORTED_NUMERIC_TYPE');
      switch(n.op){
        case 'PLUS':return (left+right)|0;
        case 'MINUS':return (left-right)|0;
        case 'MULTIPLY':return Math.imul(left,right);
        case 'LESS_THAN':return left<right;
        case 'LESS_THAN_EQUAL':return left<=right;
        case 'GREATER_THAN':return left>right;
        case 'GREATER_THAN_EQUAL':return left>=right;
        default:fail('UNSUPPORTED_EXPRESSION');
      }
    }
    function bool(n){
      if(++atoms>config.atoms)fail('PREDICATE_LIMIT');
      const v=expr(n);if(typeof v!=='boolean')fail('UNKNOWN_GUARD');return v;
    }
    function stmt(n){
      tick();if(!n)return;
      const [a,b,c]=n.args||[];
      switch(n.op){
        case 'BLOCK':for(const x of n.args){const r=stmt(x);if(r)return r;}break;
        case 'VARIABLE':if(a)assign(n,expr(a),n);break;
        case 'EXPRESSION_STATEMENT':expr(a);break;
        case 'IF':{
          const chosen=bool(a);step(m,n,'CONTROLS',{chosen});return stmt(chosen?b:c);
        }
        case 'RETURN':return {value:a?expr(a):null,node:n};
        case 'THROW':
          if(a?.op!=='NEW_CLASS'||a.args.length||!/^java\.lang\.(IllegalStateException|IllegalArgumentException|RuntimeException)$/.test(a.owner))fail('UNKNOWN_EXCEPTION');
          observable('EXCEPTION',a.owner,m,n);throw 'MODELED_THROW';
        case 'EMPTY_STATEMENT':break;
        default:fail('UNSUPPORTED_'+n.op);
      }
    }
    let result;
    if(m.kind==='CONSTRUCTOR'){
      const [first,...rest]=m.body.args||[],call=first?.args?.[0];
      if(!['this','super'].includes(call?.name))fail('CONSTRUCTOR_ORDER_UNKNOWN');
      stmt(first);
      if(call.name!=='this'&&!seen.has(self.id+':'+m.owner)){
        seen.add(self.id+':'+m.owner);
        for(const init of db.init.get(m.owner)||[])if(!init.static)invoke(init,[],self,depth+1);
      }
      result=stmt({...m.body,args:rest});
    }else result=stmt(m.body);
    active.delete(m.method);
    if(depth===0)observable('RETURN',result?.value??null,m,result?.node||m.body);
    return result?.value??null;
  }
  try{invoke(entry,input,null,0);}catch(err){if(err!=='MODELED_THROW')throw err;}
  return {observations,trace,hit,original,read,overwritten};
}
function roots(db,change,config){
  const queue=[change.method],visited=new Set(),entries=[];
  for(let i=0;i<queue.length&&visited.size<config.visits;i++){
    const key=queue[i];if(visited.has(key))continue;visited.add(key);
    const m=db.methods.get(key);if(!m)continue;
    if(m.public&&m.static)entries.push(m);
    for(const {m:caller} of db.callers.get(key)||[])queue.push(caller.method);
    if(m.kind?.endsWith('INITIALIZER')){
      for(const k of db.methods.keys())if(k.startsWith(m.owner+'#<init>('))queue.push(k);
    }
  }
  return entries;
}
function assess(before,after,c,config,fixture){
  const candidates=roots(after,c,config);
  if(!c.head||!candidates.length)return null;
  const focus=(point)=>point&&({method:c.method,pos:point.position,field:c.field});
  let excluded,reason;
  for(const entry of candidates){
    const prior=before.methods.get(entry.method);
    if(!prior?.public||!prior.static)continue;
    const {rows,complete,capped}=domain(entry,config.pairs);
    if(capped)reason='PATH_BUDGET_EXCEEDED';
    let hits=0,mask;
    for(const input of rows){
      try{
        const a=run(before,prior,input,config,fixture,focus(c.base));
        const b=run(after,entry,input,config,fixture,focus(c.head));
        if((c.base&&!a.hit)||!b.hit)continue;
        hits++;
        const evidence={entry:entry.method,inputs:input,base:a.observations,head:b.observations,
          before:a.original,after:b.original,trace:b.trace,prior_trace:a.trace};
        if(!equal(a.observations,b.observations)){
          const restored=run(after,entry,input,config,fixture,focus(c.head),c.base?a.original:'SKIP_WRITE');
          if((c.base&&equal(a.original,b.original))||!equal(restored.observations,a.observations)){
            reason='UNATTRIBUTED_DIFFERENCE';continue;
          }
          const index=b.observations.findIndex((o,i)=>!equal(o,a.observations[i]));
          return {...evidence,status:input.length?'CONDITIONAL_IMPACT':'STATIC_DIFFERENCE',
            reason:'STATIC_WITNESS',sink:b.observations[index]?.kind||a.observations[index]?.kind||'RETURN'};
        }
        mask={...evidence,reason:b.overwritten&&!b.read?'OVERWRITTEN':'EQUIVALENT_OUTPUT'};
      }catch(err){reason=err.message||'UNSUPPORTED_PATH';}
    }
    if(mask)excluded={...mask,status:complete&&hits===rows.length&&!reason&&candidates.length===1?'EXCLUDED_IN_SCOPE':'MASKED_ON_PATH'};
  }
  return reason?{reason,status:'UNKNOWN'}:excluded||null;
}
module.exports={index,assess,run,domain};
