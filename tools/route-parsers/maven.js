'use strict';
// Literal declarations only. Do not evaluate Maven properties, profiles or plugins.
const {SaxesParser} = require('./node_modules/saxes');
const chain = ['project','build','plugins','plugin','executions','execution','configuration'];

module.exports = function declarations(pom,xml) {
  const parser = new SaxesParser({xmlns:true});
  const stack = [], rows = [];
  let field, namespace;
  const reject = ()=>{ throw Error(); };
  parser.on('doctype',reject);
  parser.on('xmldecl',decl=>{
    if (decl.encoding && !/^utf-8$/i.test(decl.encoding)) reject();
  });
  for (const event of ['comment','processinginstruction','cdata']) parser.on(event,()=>{ field = null; });
  parser.on('opentag',node=>{
    field = null;
    if (!stack.length) {
      namespace = node.uri;
      if (node.local !== 'project' || !['','http://maven.apache.org/POM/4.0.0'].includes(namespace)) reject();
    }
    if (stack.length >= 80) reject();
    if (stack.length === chain.length && chain.every((name,i)=>stack[i] === name) &&
        node.uri === namespace && ['inputSpec','specificationUri'].includes(node.local) &&
        !Object.keys(node.attributes).length) {
      field = {tag:node.local,line:parser.line,value:''};
    }
    stack.push(node.uri === namespace ? node.local : null);
  });
  parser.on('text',text=>{ if (field) field.value += text; });
  parser.on('closetag',()=>{
    stack.pop();
    if (!field) return;
    const {tag,line,value} = field;
    field = null;
    const relative = value.trim().replace(/^\$\{project\.basedir\}\//,'');
    if (relative.split('/').some(s=>!/^[-.\w]+$/.test(s) || s === '.' || s === '..')) return;
    rows.push({file:pom.slice(0,-'pom.xml'.length)+relative,tag,line});
  });
  parser.write(xml).close();
  return rows;
};
