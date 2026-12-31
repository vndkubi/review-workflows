'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const angular = require('./angular');
const openapi = require('./openapi');
const {rootId,inventory} = require('../../src/web/route-inventory');

const env = "export const environment = {REST_API_URL:'https://example.test/api/'};";
const service = `import {environment} from '../../environments/environment';
import {HttpClient} from '@angular/common/http';
import {inject} from '@angular/core';
class Service {
  http = inject(HttpClient);
  entityUrl = environment.REST_API_URL + 'orders';
  search() { let url=this.entityUrl; url += '?mine'; }
  update(id:string) { return this.http.put(this.entityUrl + '/' + id, {}); }
  create(id:string) {
    const url = environment.REST_API_URL + \`orders/\${id}/items\`;
    return this.http.post(url, {});
  }
}`;
const parse = (text,config=env)=>angular([
  {file:'src/environments/environment.ts',text:config},
  {file:'src/app/orders/orders.service.ts',text},
],rootId);

test('direct and nested writes remain distinct from local search changes',()=>{
  const rows = parse(service);
  assert.deepEqual(rows.map(r=>[r.verb,r.path,r.line]),[['put','/orders/{}',8],['post','/orders/{}/items',11]]);
  assert.equal(rows[0].root,rootId('https://example.test/api'));
  assert.equal(parse('/*'+service+'*/').length,0);
});

test('shadowed services, mutations and unsupported templates cannot supply paths',()=>{
  for (const change of ['this.entityUrl = other;', 'this.http = other;', 'environment.REST_API_URL = other;',
    'this[key] = other;', 'const environment = other;', 'Object.assign(this,other);']) {
    assert.ok(parse(service.replace('let url=',change+' let url=')).every(r=>!r.path));
  }
  for (const text of [service.replace('const url','let url'),service.replace('${id}','${id+1}'),
    service.replace('${id}','p${id}'),service.replace('return this.http.post','const url = other; return this.http.post'),
    service.replace('const url =','return this.http.post(url, {}); const url =').replace('return this.http.post(url, {});\n  }','\n  }')]) {
    assert.equal(parse(text)[1].path,null);
  }
  assert.ok(parse(service.replace('../../environments/environment','./another')).every(r=>!r.path));
  assert.throws(()=>parse(service,env+'environment.REST_API_URL = other;'));
});

const spec = `openapi: 3.0.1
servers:
  - url: https://example.test/api
paths:
  /orders/{key}:
    put:
      operationId: saveOrder
`;
const api = text=>openapi([{file:'openapi.yml',text}],rootId);

test('server routes retain line numbers and reject duplicate shapes or overrides',()=>{
  const [row] = api(spec);
  assert.equal(row.line,7);
  assert.equal(row.path,parse(service)[0].path);
  assert.equal(row.operation,'saveOrder');
  for (const text of [spec+'  /orders/{id}: {}',spec+'      servers: []',spec+'    servers: []',
    spec+'  /orders/{key}: {}',spec.replace('operationId: saveOrder','$ref: elsewhere')]) {
    assert.throws(()=>api(text));
  }
});

test('retired checkouts cannot supply routes',()=>{
  for (const side of [true,false]) assert.deepEqual(inventory({checkout:null},side),{base:null,head:null});
});
