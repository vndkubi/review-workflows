'use strict';
const {location}=require('./reaching');
const {match}=require('./adapters');
const testFile=p=>require('../flow-spine').isTestPath(p)||/(?:Test|Tests|IT)\.java$/.test(p);
// Summaries use a monotone set of dependent parameters. Only explicit value
// and control edges travel across a call. An unrelated effect in a method
// cannot become a dependent sink merely by being in the same summary.
function dependencies(db,c,config,adapters,fixture,gaps){
  const paths=[],queue=[],seen=new Set(),weakReads=[];
  const fieldName=c.field.split('.').pop();
  let visits=0;
  for(const [m,n] of db.unbound.get(fieldName)||[]){
    if(weakReads.length<5)weakReads.push(location(m,n));
  }
  for(const [m] of db.fieldReads.get(c.field)||[])queue.push({m,depth:0,chain:[],source:'field'});
  if(weakReads.length)gaps.push({reason:'UNBOUND_READER',change_id:c.id,examples:weakReads});
  for(let i=0;i<queue.length;i++){
    const {m,depth,chain,source}=queue[i];
    const key=m.file+'|'+m.method+'|'+source;
    if(seen.has(key))continue;
    if(depth>config.depth){gaps.push({reason:'DEPTH_LIMIT',change_id:c.id});continue;}
    if(++visits>config.visits){gaps.push({reason:'PROPAGATION_LIMIT',change_id:c.id,remaining:queue.length-i});break;}
    seen.add(key);
    const values=new Map();
    if(typeof source==='number'&&m.params[source])values.set(m.params[source].key,chain);
    const step=(n,kind,extra)=>({...location(m,n),kind,...extra});
    function sink(n,kind,path,controlled,binding='CANDIDATE'){
      if(paths.length>=config.visits)return;
      const scope=testFile(c.file)||testFile(m.file)||path.some(x=>testFile(x.path))?'TEST_ONLY':'PRODUCTION';
      paths.push({scope,kind,binding,location:location(m,n),steps:[...path,step(n,controlled?'AFFECTS_EXECUTION':'AFFECTS_PAYLOAD'),step(n,'OBSERVED_AT')]});
    }
    function schedule(target,parameter,path,n){
      if(queue.length>=config.visits*2){limited=true;return;}
      if(target)queue.push({m:target,source:parameter,chain:path,depth:depth+1});
      else if(n?.target)gaps.push({reason:'EXTERNAL_DEPENDENCY',change_id:c.id,path:m.file,line:n.line});
    }
    let limited=false;
    function scan(n,guard){
      if(!n)return null;
      const [a,b,d]=n.args||[];
      if(n.op==='BLOCK'){
        let control=guard;
        for(const x of n.args){
          const dep=scan(x,control);
          if(x.op==='IF'&&dep&&['RETURN','THROW'].includes(x.args[1]?.op)&&!x.args[2])control=dep;
          if(['RETURN','THROW'].includes(x.op))break;
        }
        return null;
      }
      if(n.op==='ASSIGNMENT'||n.op==='VARIABLE'){
        const lhs=n.op==='VARIABLE'?n:a;
        const dep=scan(n.op==='VARIABLE'?a:b,guard)||guard;
        if(dep&&lhs?.key)values.set(lhs.key,[...dep,step(n,'VALUE_DEPENDS_ON')]);
        else if(!guard&&lhs?.key)values.delete(lhs.key);
        return dep;
      }
      if(n.op==='IF'||n.op==='CONDITIONAL_EXPRESSION'){
        const dep=scan(a,guard);
        const control=dep?[...dep,step(n,'CONTROLS')]:guard;
        const orig=new Map(values);
        const yes=scan(b,control),then=new Map(values);
        values.clear();for(const [k,v] of orig)values.set(k,v);
        const no=scan(d,control);
        for(const [k,v] of then)if(!values.has(k))values.set(k,v);
        return control||yes||no;
      }
      if(n.op==='RETURN'||n.op==='THROW'){
        const value=scan(a,guard),basis=value||guard;
        if(!basis)return;
        if(n.op==='THROW')sink(n,'EXCEPTION',basis,!value);
        else{
          if(m.public)sink(n,'RETURN',basis,!value);
          for(const {m:caller,n:site} of db.callers.get(m.method)||[])
            schedule(caller,'call:'+site.pos,[...basis,step(n,'FLOWS_TO_RETURN')],site);
        }
        return basis;
      }
      if(n.op==='METHOD_INVOCATION'){
        const args=n.args.map(x=>scan(x,guard)),receiver=scan(n.receiver,guard);
        const data=args.find(Boolean)||receiver;
        const adapter=match(n,adapters,fixture);
        if(adapter&&(data||guard))sink(n,adapter.kind,data||guard,!data,adapter.binding);
        if(!adapter)args.forEach((path,j)=>{
          if(path)schedule(db.methods.get(n.target),j,[...path,step(n,'FLOWS_TO_ARGUMENT',{parameter:j})],n);
        });
        return source==='call:'+n.pos?chain:null;
      }
      if(n.field&&n.key===c.field&&source==='field')return [step(n,'REACHES_READ',{binding:'FIELD_ONLY'})];
      if(n.key&&values.has(n.key))return values.get(n.key);
      const refs=[scan(n.receiver,guard),...(n.args||[]).map(x=>scan(x,guard))];
      const path=refs.find(Boolean);
      return path?[...path,step(n,'VALUE_DEPENDS_ON')]:null;
    }
    scan(m.body,null);
    if(limited||paths.length>=config.visits){gaps.push({reason:'PATH_FRONTIER',change_id:c.id});break;}
  }
  return paths;
}
module.exports={dependencies,testFile};
