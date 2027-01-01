'use strict';
const {parse}=require('./openapi-json');

const object=x=>x!==null && typeof x==='object' && !Array.isArray(x);
const label=x=>typeof x==='string' && x.length>0 && x.length<=240 && !/[\x00-\x1f\x7f]/.test(x);
const verbs=['post','put','patch','delete'];
const unsupported=['$ref','allOf','anyOf','oneOf','not','if','then','else','dependentRequired',
  'dependentSchemas','dependencies','$dynamicRef','patternProperties','discriminator'];

// Compare explicit top-level declarations only. No external fetches or schema evaluation.
function request(doc,op,node,field,line) {
  const body=op.requestBody;
  if (!object(body)) return {gap:'No direct request body'};
  if (Object.hasOwn(body,'$ref') || (Object.hasOwn(body,'required') && typeof body.required!=='boolean'))
    return {gap:'Unsupported request body'};
  const json=body.content?.['application/json'];
  if (!object(json) || !object(json.schema)) return {gap:'No direct JSON schema'};
  let schema=json.schema, name='Inline';
  if (Object.hasOwn(schema,'$ref')) {
    const match=typeof schema.$ref==='string' && /^#\/components\/schemas\/([\w.-]{1,180})$/.exec(schema.$ref);
    if (!match || Object.keys(schema).length!==1 || !object(doc.components?.schemas) ||
        !Object.hasOwn(doc.components.schemas,match[1])) return {gap:'Unsupported schema reference'};
    name=match[1];
    schema=doc.components.schemas[name];
    node=field(field(field(node.root,'components'),'schemas'),name);
  } else {
    node=field(field(field(field(node.op,'requestBody'),'content'),'application/json'),'schema');
  }
  if (!object(schema) || schema.type!=='object' || !object(schema.properties) ||
      unsupported.some(k=>Object.hasOwn(schema,k))) return {gap:'Unsupported object schema'};
  const list=Object.hasOwn(schema,'required')?schema.required:[];
  if (!Array.isArray(list) || new Set(list).size!==list.length ||
      !list.every(k=>label(k) && Object.hasOwn(schema.properties,k) && object(schema.properties[k])))
    return {gap:'Invalid or unsupported required list'};
  const required=field(node,'required'),props=field(node,'properties');
  const lines=new Map(list.map((key,i)=>[key,line(required.elements[i])]));
  return {
    info:{schema:name,line:line(node),required:required?line(required):null,body:body.required===true},
    lines,
    state:key=>lines.has(key)?'required':Object.hasOwn(schema.properties,key)?'unlisted':'undeclared',
    location:key=>lines.get(key) || (Object.hasOwn(schema.properties,key)?line(field(props,key)):null)
  };
}

function inventory(text) {
  const {doc,root,paths,field,line}=parse(text);
  if (!/^3\.(0|1)\.\d+$/.test(doc.openapi) || !paths) throw Error();
  const rows=new Map(),counts=new Map();
  for (const [route,item] of paths) {
    if (route.startsWith('x-')) continue;
    const path=doc.paths[route];
    if (!route.startsWith('/') || !label(route) || !object(path) || Object.hasOwn(path,'$ref')) throw Error();
    for (const verb of [...verbs,'get','head','trace','options']) {
      if (!Object.hasOwn(path,verb)) continue;
      const op=path[verb], id=label(op?.operationId)?op.operationId:null;
      if (id) counts.set(id,(counts.get(id)||0)+1);
      if (!verbs.includes(verb)) continue;
      if (rows.size>=2000 || !object(op)) throw Error();
      const key=verb.toUpperCase()+' '+route;
      const node=field(item,verb);
      rows.set(key,{id,operation:line(node),read:()=>request(doc,op,{root,op:node},field,line)});
    }
  }
  for (const row of rows.values()) if (!row.id || counts.get(row.id)!==1) row.gap='Missing or ambiguous operation ID';
  return rows;
}

function compare(base,head) {
  const left=inventory(base),right=inventory(head);
  const changes=[],gaps=[];
  let compared=0,budget=10000;
  for (const key of new Set([...left.keys(),...right.keys()])) {
    const a=left.get(key),b=right.get(key);
    const skip=reason=>gaps.push({key,reason});
    if (!a || !b) { skip(a?'Only in baseline':'Only in current'); continue; }
    if (a.gap || b.gap || a.id!==b.id) { skip(a.gap || b.gap || 'Operation ID changed'); continue; }
    const old=a.read(),now=b.read();
    if (old.gap || now.gap) {
      skip([old.gap && 'Baseline · '+old.gap,now.gap && 'Current · '+now.gap].filter(Boolean).join(' / '));
      continue;
    }
    compared++;
    const fields=[];
    for (const name of new Set([...old.lines.keys(),...now.lines.keys()])) {
      if (old.state(name)===now.state(name)) continue;
      if (--budget<0) throw Error();
      fields.push({name,before:old.state(name),after:now.state(name),
        beforeLine:old.location(name),afterLine:now.location(name)});
    }
    if (fields.length || old.info.body!==now.info.body) changes.push({key,id:a.id,fields,
      before:{operation:a.operation,...old.info},after:{operation:b.operation,...now.info}});
  }
  return {compared,changes,gaps};
}
module.exports={compare};
