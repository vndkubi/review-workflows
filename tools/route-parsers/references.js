'use strict';
const {SaxesParser} = require('./node_modules/saxes');
const modules = require('./modules');
const literal = s=>typeof s==='string' && /^[A-Za-z0-9_][\w.-]*$/.test(s);

// Read only project-level dependencies. Never expand properties or build a Maven model.
function descriptor(bytes) {
  const children = modules(bytes);
  const parser = new SaxesParser({xmlns:true});
  const stack = [], deps = [], sections = new Set();
  const own = {}, parent = {};
  const xml = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  const reject = ()=>{throw Error('Ambiguous descriptor');};
  let ns,dep,field,start;
  // Git counts LF at the opening '<', even when the tag spans several lines.
  let offset=0, line=1;
  parser.on('opentagstart',node=>{
    if (node.name.split(':').pop()!=='dependency') return;
    const pos=xml.lastIndexOf('<',parser.position-1);
    while (offset<pos) if (xml.charCodeAt(offset++)===10) line++;
    start=line;
  });
  for (const event of ['comment','processinginstruction','cdata']) parser.on(event,()=>{ if(field) reject(); });
  parser.on('opentag',node=>{
    if (field) reject();
    if (!stack.length) ns=node.uri;
    const path=stack.join('/');
    stack.push(node.uri===ns ? node.local : '?');
    if (node.uri!==ns) return;
    const key=node.local;
    if (path==='project' && (key==='dependencies'||key==='parent')) {
      if (sections.has(key)) reject();
      sections.add(key);
    }
    if (path==='project/dependencies' && key==='dependency') dep={line:start};
    const obj=path==='project'?own:path==='project/parent'?parent:
      path==='project/dependencies/dependency'?dep:null;
    if (obj && (['groupId','artifactId','version'].includes(key) ||
        (obj===dep && ['scope','type','classifier'].includes(key)))) {
      if (Object.hasOwn(obj,key) || Object.keys(node.attributes).length) reject();
      field={obj,key,text:''};
    }
  });
  parser.on('text',s=>{if(field) field.text+=s;});
  parser.on('closetag',()=>{
    if (field) {
      field.obj[field.key]=field.text.trim();
      field=null;
    }
    if (stack.join('/')==='project/dependencies/dependency') {
      deps.push(dep);
      dep=null;
    }
    stack.pop();
  });
  parser.write(xml).close();
  return {children,groupId:own.groupId??parent.groupId,artifactId:own.artifactId,
    version:own.version??parent.version,deps};
}

function coordinate(pom) {
  if(literal(pom.groupId)&&literal(pom.artifactId)) return pom.groupId+':'+pom.artifactId;
}

function references(poms,changed) {
  const queue=['pom.xml'], reached=new Map(), targets=new Map();
  for (const key of queue) {
    const pom=poms.get(key);
    if (!pom || reached.has(key)) throw Error('Incomplete or ambiguous module tree');
    reached.set(key,pom);
    const ga=coordinate(pom);
    if (ga) targets.set(ga,targets.has(ga)?null:key);
    for (const [sub,profiles] of pom.children) {
      if (!profiles.length) queue.push(key.slice(0,-7)+sub+'/pom.xml');
    }
  }
  const rows=[];
  for (const [consumer,pom] of reached) {
    const counts=new Map();
    for (const dep of pom.deps) {
      const ga=coordinate(dep);
      if (ga && (dep.type??'jar')==='jar' && dep.classifier===undefined)
        counts.set(ga,(counts.get(ga)||0)+1);
    }
    for (const dep of pom.deps) {
      const ga=coordinate(dep),producer=targets.get(ga);
      if (!producer || producer===consumer || !changed.has(producer) || counts.get(ga)!==1 ||
          !['compile','runtime'].includes(dep.scope??'compile') || (dep.type??'jar')!=='jar' ||
          dep.classifier!==undefined) continue;
      const version=reached.get(producer).version;
      let state;
      if (dep.version===undefined) state='omitted';
      else if (/^\$\{[\w.-]+\}$/.test(dep.version)) state='expression';
      else if (literal(dep.version) && dep.version===version) state='same literal';
      else continue;
      rows.push({producer,consumer,ga,line:dep.line,version:state});
    }
  }
  return rows;
}
module.exports={descriptor,references};
