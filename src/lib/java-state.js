'use strict';
// Local storage identities survive whitespace changes. Allocation IDs from the
// data-flow engine are revision-local and stay out of cross-revision keys.
function tracker({m,get,objects,partial,fact,link,gaps,expression,declarations}) {
  const {root,method}=m;
  const ids=new Map(m.params.map((id,i)=>[id,method+'@param:'+i]));
  const allocations=new Map(),concrete=new Map();
  const field=n=>n?.member && !['this','super'].includes(n.ident);
  const scope={context_kind:root.context||'METHOD'};
  function receiver(n) {
    if(!n||n.ident==='this'||n.ident==='super')return root.instance;
    if(n.kind==='PARENTHESIZED'||n.kind==='TYPE_CAST')return receiver(n.children.at(-1));
    if(partial.has(n.key))return;
    const refs=objects(n);
    if(refs.length>1)return;
    if(refs.length===1&&ids.has(refs[0]))return ids.get(refs[0]);
    if(field(n)){
      if(!n.receiver||n.staticField||['this','super'].includes(get(n.receiver)?.ident))return n.key;
      const owner=receiver(get(n.receiver));
      if(owner)return owner+'.'+n.key;
    }
  }
  function objectKey(n){
    return n.staticField?n.key.slice(0,n.key.lastIndexOf('.'))+'#static':receiver(get(n.receiver));
  }
  function allocate(n){
    const dest=get(n.parent),lhs=dest?.kind==='VARIABLE'?dest:get(dest?.left);
    const obj=objects(n)[0];
    if(!lhs?.key||!obj)return;
    if(n.kind==='NEW_CLASS'&&!n.anonymous&&dest.kind==='VARIABLE'&&!field(lhs)&&n.type)concrete.set(obj,n.type);
    const name=field(lhs)?lhs.key:method+'@local:'+lhs.key.replace(/@\d+$/,'');
    const count=(allocations.get(name)||0)+1;
    allocations.set(name,count);
    ids.set(obj,count===1?name:name+'@allocation:'+count);
  }
  function connect(refs,f,kind){
    for(const ref of refs)link(declarations.get(ref),f.id,kind);
  }
  function record(n,lhs,rhs,operation,origin='DIRECT'){
    const symbol=lhs.key;
    const key=objectKey(lhs);
    const refs=objects(get(lhs.receiver));
    if(!key)gaps.add(n.file+': AMBIGUOUS_RECEIVER at '+n.line);
    const f=fact(n,'WRITE',{...scope,symbol,field:symbol,operation,object_key:key,
      expression:expression(rhs),origin,objects:refs,
      resolution:key&&symbol?'RESOLVED':'CANDIDATE'});
    connect(refs,f,'WRITES');
    if(root.context?.endsWith('INITIALIZER'))link(m.decl.id,f.id,'INITIALIZES');
    return f;
  }
  function inspect(n){
    const k=n.kind;
    if(k==='NEW_CLASS'||k==='NEW_ARRAY')allocate(n);
    if(k==='VARIABLE'&&n.init&&field(n))record(n,n,get(n.init),'ASSIGN','INITIALIZER');
    if(k==='IDENTIFIER'||k==='MEMBER_SELECT'){
      const parent=get(n.parent);
      if(field(n)&&!(parent?.kind==='ASSIGNMENT'&&parent.left===n.id)){
        const refs=objects(get(n.receiver)),key=objectKey(n);
        const f=fact(n,'READ',{...scope,field:n.key,symbol:n.key,object_key:key,objects:refs,
          resolution:key?'RESOLVED':'CANDIDATE'});
        connect(refs,f,'READS');
      }
    }
    if(k.endsWith('_ASSIGNMENT')||/^(POSTFIX|PREFIX)_(INCREMENT|DECREMENT)$/.test(k)){
      const lhs=get(n.left)||n.children[0];
      if(field(lhs))record(n,lhs,get(n.right),k);
    }
  }
  function assignment(n,lhs,rhs){
    if(field(lhs))return record(n,lhs,rhs,'ASSIGN');
    if(!lhs.key&&lhs.ident&&root.context==='ANONYMOUS_INITIALIZER'){
      gaps.add(n.file+': UNRESOLVED_FIELD at '+n.line);
      return fact(n,'WRITE',{...scope,field:'?'+lhs.ident,object_key:root.instance,
        operation:'ASSIGN',origin:'DIRECT',expression:expression(rhs),objects:[],resolution:'CANDIDATE'});
    }
  }
  function call(n){
    if(!/^set[A-Z]/.test(n.name)||n.args.length!==1||n.staticCall)return;
    // Snapshot the binding before later statements reassign the alias.
    const lhs=get(n.receiver),obj=receiver(lhs),refs=objects(lhs);
    const local=lhs?.kind==='IDENTIFIER'&&!field(lhs)&&refs.length===1&&concrete.get(refs[0])===n.owner;
    return target=>{
      const setter=target&&simpleSetter(target);
      if(!obj||(!n.exactDispatch&&!local)||!setter||target.decl.resolution!=='RESOLVED'){
        gaps.add(n.file+': UNVERIFIED_SETTER at '+n.line);
        return;
      }
      const f=fact(n,'WRITE',{...scope,symbol:setter.field,field:setter.field,operation:'ASSIGN',
        object_key:obj,expression:expression(get(n.args[0])),origin:'SETTER',objects:refs,
        setter:setter.location,resolution:'RESOLVED'});
      connect(refs,f,'WRITES');
      link(setter.id,f.id,'WRITES');
      return f;
    };
  }
  return {inspect,assignment,call,field};
}
function simpleSetter(m){
  if(m.root.params.length!==1)return;
  const statements=m.nodes.get(m.root.body)?.children;
  if(statements?.length!==1||statements[0].kind!=='EXPRESSION_STATEMENT')return;
  const a=statements[0].children[0];
  if(a?.kind!=='ASSIGNMENT')return;
  const lhs=m.nodes.get(a.left),rhs=m.nodes.get(a.right);
  if(!lhs?.member||lhs.staticField||(lhs.receiver&&m.nodes.get(lhs.receiver)?.ident!=='this'))return;
  if(!rhs?.key||rhs.key!==m.nodes.get(m.root.params[0])?.key)return;
  return {field:lhs.key,id:m.writeIds.get(a.id),location:{file:m.file,line:a.line,method:m.method}};
}
module.exports={tracker};
