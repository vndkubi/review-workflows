'use strict';
// A compact, source-free expression tree, kept in the compiler cache only.
// Unsupported statements retain their children for conservative dependency search.
function lower({root,nodes,method,file,decl}) {
  const get=id=>nodes.get(id);
  function expr(n){
    if(!n)return null;
    const x={op:n.kind,line:n.line,pos:n.pos};
    const children=()=>n.children.map(expr);
    if(n.kind.endsWith('_LITERAL')){
      x.value=n.value??n.literalHash??n.constant??null;
    }else if(n.kind==='VARIABLE'){
      x.key=n.key;x.type=n.declType;x.field=!!n.member;x.args=[expr(get(n.init))];
    }else if(n.kind==='IDENTIFIER'||n.kind==='MEMBER_SELECT'){
      x.spelling=n.spelling;x.key=n.key||n.ident;x.type=n.fieldType;x.field=!!n.member;x.static=!!n.staticField;
      if(n.enumName)x.enum=n.enumName;
      if(n.value!=null)x.value=n.value;
      if(n.receiver)x.receiver=expr(get(n.receiver));
    }else if(n.kind==='METHOD_INVOCATION'||n.kind==='NEW_CLASS'){
      x.target=n.target;x.name=n.name;x.owner=n.owner||n.type;
      x.receiver=expr(get(n.receiver));x.exact=!!(n.exactDispatch||n.staticCall);
      x.anonymous=!!n.anonymous;x.args=(n.args||[]).map(i=>expr(get(i)));
    }else if(n.kind==='IF'||n.kind==='CONDITIONAL_EXPRESSION'){
      x.args=[n.condition,n.yes,n.no].map(i=>expr(get(i)));
    }else x.args=children();
    return x;
  }
  return {method,file,line:root.line,pos:root.pos,end:root.end,kind:root.context,owner:root.ownerType,
    instance:root.instance,created:root.creationType,site:root.creationPos,enclosing:root.enclosing,
    public:!!root.isPublic,static:!!root.isStatic,resolution:decl.resolution,
    params:root.params.map(i=>({key:get(i)?.key,type:get(i)?.declType})),body:expr(get(root.body))};
}
function walk(x,visit){
  if(!x)return;
  visit(x);
  if(x.receiver)walk(x.receiver,visit);
  for(const arg of x.args||[])walk(arg,visit);
}
module.exports={lower,walk};
