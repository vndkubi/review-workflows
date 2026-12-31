'use strict';
const yaml = require('./node_modules/yaml');

// Only direct JSON request objects. Keep unsupported bodies separate from
// route discovery, including response-only fields and composed schemas.
function requestBody(api,op,location,cite) {
  const body = op.requestBody;
  const content = body?.content;
  if (!content || body.$ref || Object.keys(content).length !== 1) return null;
  const schema = content['application/json']?.schema;
  const name = typeof schema?.$ref === 'string' && schema.$ref.match(/^#\/components\/schemas\/([\w-]{1,120})$/)?.[1];
  const schemas = api.components?.schemas;
  if (!name || Object.keys(schema).length !== 1 || !schemas || !Object.hasOwn(schemas,name)) return null;
  const simple = item=>item && !['$ref','oneOf','allOf','anyOf','not','if','then','else','$dynamicRef'].some(k=>Object.hasOwn(item,k));
  const obj = schemas[name];
  if (!simple(obj) || obj.type !== 'object' || !obj.properties || Array.isArray(obj.properties)) return null;
  const ref = cite([...location,'requestBody','content','application/json','schema','$ref']);
  if (!ref) return null;
  const fields = [];
  for (const [key,f] of Object.entries(obj.properties)) {
    if (!simple(f) || f.type !== 'string' || f.readOnly || !/^[\w.-]{1,120}$/.test(key)) continue;
    const {minLength:min,maxLength:max} = f;
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 0 || min > max) continue;
    const path = ['components','schemas',name,'properties',key];
    const low = cite([...path,'minLength']), high = cite([...path,'maxLength']);
    if (low && high) fields.push({key,min,max,low,high});
    if (fields.length > 50) return null;
  }
  return fields.length ? {schema:name,ref,fields} : null;
}

module.exports = function openapi([{file,text}],rootId) {
  const counter = new yaml.LineCounter();
  const doc = yaml.parseDocument(text,{lineCounter:counter});
  if (doc.errors.length || doc.warnings.length) throw Error();
  const api = doc.toJS({maxAliasCount:0});
  if (!/^3\.\d+\.\d+$/.test(api.openapi) || !Array.isArray(api.servers) || api.servers.length !== 1 ||
      !yaml.isMap(doc.get('paths'))) throw Error();
  const root = rootId(api.servers[0].url);
  const lines = text.split('\n');
  function cite(path) {
    const node = doc.getIn(path,true);
    if (!yaml.isScalar(node) || !node.range) return null;
    const line = counter.linePos(node.range[0]).line;
    const quote = lines[line-1].trim();
    return quote && quote.length <= 512 && counter.linePos(node.range[1]).line === line ? {line,quote} : null;
  }
  let remaining = 500;
  const rows = [], seen = new Set(), ids = new Set();
  for (const [route,item] of Object.entries(api.paths)) {
    if (!/^\/(?:[\w-]+|\{[\w-]+\})(?:\/(?:[\w-]+|\{[\w-]+\}))*$/.test(route) ||
        !yaml.isMap(doc.getIn(['paths',route])) || Object.hasOwn(item,'$ref') || Object.hasOwn(item,'servers')) throw Error();
    const path = route.replace(/\{[\w-]+\}/g,'{}');
    if (seen.has(path)) throw Error();
    seen.add(path);
    for (const verb of ['post','put','patch','delete']) {
      if (!Object.hasOwn(item,verb)) continue;
      const op = item[verb];
      if (Object.hasOwn(op,'servers') || Object.hasOwn(op,'$ref') ||
          typeof op.operationId !== 'string' || !/^[\w.-]{1,150}$/.test(op.operationId)) throw Error();
      if (ids.has(op.operationId)) throw Error();
      ids.add(op.operationId);
      const node = doc.getIn(['paths',route,verb,'operationId'],true);
      let body = remaining ? requestBody(api,op,['paths',route,verb],cite) : null;
      if (body && body.fields.length > remaining) body = null;
      if (body) remaining -= body.fields.length;
      const summary = typeof op.summary === 'string' ? op.summary.slice(0,240) : '';
      rows.push({root,path,route,verb,body,summary,operation:op.operationId,file,line:counter.linePos(node.range[0]).line});
    }
  }
  return rows;
};
