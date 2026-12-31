'use strict';
const yaml = require('./node_modules/yaml');

module.exports = function openapi([{file,text}],rootId) {
  const counter = new yaml.LineCounter();
  const doc = yaml.parseDocument(text,{lineCounter:counter});
  if (doc.errors.length || doc.warnings.length) throw Error();
  const api = doc.toJS({maxAliasCount:0});
  if (!/^3\.\d+\.\d+$/.test(api.openapi) || !Array.isArray(api.servers) || api.servers.length !== 1 ||
      !yaml.isMap(doc.get('paths'))) throw Error();
  const root = rootId(api.servers[0].url);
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
      rows.push({root,path,route,verb,operation:op.operationId,file,line:counter.linePos(node.range[0]).line});
    }
  }
  return rows;
};
