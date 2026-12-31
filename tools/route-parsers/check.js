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

const readSpec = spec+`      parameters:
        - {name: key, in: path, required: true}
    get:
      operationId: readOrder
      parameters:
        - {name: key, in: path, required: true}
      responses:
        '200': {description: Order}
`;
const forDiscovery = text=>openapi([{file:'openapi.yml',text}],rootId,{readback:true});

test('discovery alone cites the item route, GET and operation without adding a write',()=>{
  for (const verb of ['put','patch']) {
    const text = readSpec.replace('put:',verb+':');
    const [{readback,...row}] = forDiscovery(text);
    assert.deepEqual(api(text),[row]);
    assert.equal(readback.operation,'readOrder');
    assert.deepEqual(readback.refs.map(r=>[r.line,r.quote]),[
      [5,'/orders/{key}:'],[10,'get:'],[11,'operationId: readOrder']]);
  }
});

test('unsupported readbacks leave the original inventory intact',()=>{
  for (const text of [spec,readSpec.replace('put:','post:'),readSpec.replace('put:','delete:'),
    readSpec.replace('/{key}',''),readSpec.replace('name: key','name: other'),
    readSpec.replace('required: true','required: false'),readSpec.replace('readOrder','saveOrder'),
    readSpec.replace('readOrder','readOrder\n      servers: []'),
    readSpec.replace('readOrder','readOrder\n      $ref: other'),
    readSpec.replace('readOrder','readOrder\n      deprecated: true'),
    readSpec.replace('readOrder','readOrder\n      requestBody: {}'),
    readSpec.replace('readOrder','{toString: invalid}'),
    readSpec+'  /elsewhere:\n    trace:\n      operationId: saveOrder\n',
    readSpec.replace("'200'","'404'"),readSpec.replace('get:','get: null\n    x:'),
    readSpec.replace('operationId: readOrder','operationId: >-\n        readOrder'),
    readSpec+'  /elsewhere:\n    head:\n      operationId: readOrder\n']) {
    assert.deepEqual(forDiscovery(text),api(text),text);
  }
});

test('ambiguous YAML status keys, operation IDs outside paths and external IDs cannot suggest a GET',()=>{
  for (const text of [
    readSpec.replace("'200':",'0xc8:'),
    readSpec.replace("'200':","200: {$ref: elsewhere}\n        '200':"),
    readSpec.replace('3.0.1','3.1.0')+'webhooks:\n  receipt:\n    post:\n      operationId: readOrder\n',
    readSpec.replace('required: true',"required: true, schema: {$ref: './id.yml'}"),
  ]) assert.deepEqual(forDiscovery(text),api(text),text);
});

test('manual checks skip deprecated writes without hiding them from the inventory',()=>{
  for (const verb of ['put','patch']) {
    for (const flag of ['true','null',"'false'",'false']) {
      const text = readSpec.replace('put:',verb+':\n      deprecated: '+flag);
      const [{readback,...write}] = forDiscovery(text);
      assert.deepEqual([write],api(text));
      assert.equal(!!readback,flag === 'false',verb+' '+flag);
    }
  }
});

test('retired checkouts cannot supply routes',()=>{
  for (const side of [true,false]) assert.deepEqual(inventory({checkout:null},side),{base:null,head:null});
});

const bodySpec = spec+`      requestBody:
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/Order'
components:
  schemas:
    Order:
      type: object
      properties:
        note:
          type: string
          minLength: 0
          maxLength: 255
`;

test('JSON request limits cite the reference and both scalar lines',()=>{
  const {body} = api(bodySpec)[0];
  assert.equal(body.schema,'Order');
  assert.equal(body.ref.line,12);
  const [field] = body.fields;
  assert.deepEqual([field.key,field.min,field.max],['note',0,255]);
  assert.equal(field.low.line,20);
  assert.equal(field.high.line,21);
  assert.equal(field.high.quote,'maxLength: 255');
});

test('unsupported body declarations preserve the route without attributing bounds',()=>{
  for (const [part,value] of [
    ['requestBody:', 'responses:'],['application/json:', 'text/plain:'],
    ['application/json:', 'text/plain: {}\n          application/json:'],
    ['#/components/schemas/Order','other.yml#/components/schemas/Order'],
    ['#/components/schemas/Order','#/components/schemas/Missing'],
    ['type: object','type: object\n      allOf: []'],
    ['type: string','type: number'],['type: string','type: string\n          readOnly: true'],
    ['type: string','type: string\n          oneOf: []'],
    ['minLength: 0','minLength: -1'],['minLength: 0','minLength: 256'],
    ['maxLength: 255','maxLength: 4.5'],['maxLength: 255','maxLength: "255"'],
    ['maxLength: 255','description: none']
  ]) {
    const [row] = api(bodySpec.replace(part,value));
    assert.equal(row.operation,'saveOrder');
    assert.equal(row.body,null,value);
  }
});

test('component import and receiver identify a service; assignments revoke that link',()=>{
  const callers = require('./components');
  const file = 'src/app/orders/add.component.ts';
  const text = "import {inject} from '@angular/core'; import {Orders} from './orders.service';"+
    "class Add { api=inject(Orders); run(){ this.api.create(); } }";
  const [hit] = callers([{file,text}]);
  assert.equal(hit.service,'src/app/orders/orders.service.ts');
  assert.equal(hit.serviceClass,'Orders');
  assert.equal(hit.method,'create');
  assert.deepEqual(callers([{file,text:text.replace('this.api.create','this.api = other; this.api.create')}]),[]);
});

function branches(body) {
  const file = 'src/app/orders/add.component.ts';
  const text = [
    "import {inject} from '@angular/core'; import {Orders} from './orders.service';",
    "import {firstValueFrom} from 'rxjs';",
    'class Add { api=inject(Orders); async run(){',body,'}',
    "back(){ this.router.navigate(['/orders']); } }"
  ].join('\n');
  return require('./components')([{file,text}])[0].branches;
}

test('awaited service calls expose both continuations and one direct navigation',()=>{
  const code = 'try { const x = await firstValueFrom(this.api.create());\nthis.saved.set(x);\nthis.back();\n} catch(e){\nthis.error.set(e);\n}';
  const result = branches(code);
  assert.deepEqual(result.next,[5,6,11]);
  assert.deepEqual(result.error,[8]);
  for (const replacement of ['firstValueFrom','await wrapper']) {
    assert.equal(branches(code.replace('await firstValueFrom',replacement)),null);
  }
  for (const replacement of ['if(x) this.back();','return;']) {
    assert.equal(branches(code.replace('this.back();',replacement)),null);
  }
  assert.equal(branches(code+' finally { this.clear(); }'),null);
});

test('subscribe requires both explicit callbacks on the same call',()=>{
  const code = 'this.api.create().subscribe({\nnext: () => this.done(),\nerror: e => {\nthis.fail(e);\n}\n});';
  const result = branches(code);
  assert.deepEqual(result.next,[5]);
  assert.deepEqual(result.error,[7]);
  for (const other of ['complete:', 'next:', '...opts, error:']) {
    assert.equal(branches(code.replace('error:',other)),null);
  }
  assert.equal(branches(code.replace('.subscribe','.pipe(other).subscribe')),null);
});

function formResult(options={}) {
  const callers = require('./components');
  const file = 'src/app/cart/add.component.ts';
  const text = `import {inject} from '@angular/core';
import {form} from '@angular/forms/signals';
import {saveSchema} from './save-form';
import {Orders} from './orders.service';
class Add {
  api=inject(Orders);
  editor=form(this.data,saveSchema,{submission:{action:()=>this.api.create()}});
}`;
  const schema = `import {schema,required,minLength,maxLength,pattern} from '@angular/forms/signals';
export const saveSchema = schema(p=>{
  required(p.phone);
  minLength(p.phone,10);
  maxLength(p.phone,10);
  pattern(p.phone,/^[0-9]*$/);
  for (const field of [p.first,p.last]) {
    required(field);
  }
  custom(p.extra);
});`;
  const change = (s,args)=>args ? s.replace(...args) : s;
  return callers([{file,text:change(text,options.edit)}],
    [{file:'src/app/cart/save-form.ts',text:change(schema,options.schema)}])[0].form;
}

test('client fields are scoped to a submission and backed by source lines',()=>{
  const result = formResult();
  assert.deepEqual(result.rules.map(r=>[r.field,r.label,r.line]),[
    ['phone','Required',3],['phone','Minimum length 10',4],['phone','Maximum length 10',5],
    ['phone','Digits 0–9 only',6],['first','Required',8],['last','Required',8]]);
  assert.deepEqual(result.unknown.map(r=>r.line),[10]);
  assert.equal(result.rules[4].binding.line,7);
  for (const edit of [['submission','something'],['action','onClick'],['this.data,saveSchema','this.data,other'],
    ["'./save-form'","'./missing-form'"],['action:()=>','action:()=>()=>'],['{submission:','{...config,submission:']]) {
    assert.equal(formResult({edit}),null);
  }
});

test('unsupported or conditional validators remain unresolved without evaluating the project',()=>{
  const result = formResult({schema:['required(p.phone);','if (enabled) required(p.phone);']});
  assert.deepEqual(result.unknown.map(r=>r.line),[3,10]);
  for (const replacement of ['required(p.phone,{when:enabled});','notBlank(p.phone);','pattern(p.phone,/evil/);']) {
    assert.equal(formResult({schema:['required(p.phone);',replacement]}).unknown[0].line,3);
  }
  assert.equal(formResult({schema:['export const','const']}),null);
  assert.equal(formResult({schema:['@angular/forms/signals','somewhere']}),null);
});

test('shadowed rules, early exits and missing files cannot imply client enforcement',()=>{
  assert.equal(formResult({schema:['required(p.phone);','const required = other; required(p.phone);']}),null);
  assert.equal(formResult({schema:['required(p.phone);','return;']}),null);
  assert.equal(formResult({schema:['schema(p=>','schema(async p=>']}),null);
  assert.equal(formResult({schema:['minLength(p.phone,10);','minLength(p.phone,limit);']}).unknown[0].line,4);
});

function orderDate(uiEdit=s=>s,serviceEdit=s=>s) {
  const dates=require('./request-dates');
  const ui=uiEdit(`import moment from 'moment';
import {inject} from '@angular/core';
import {form} from '@angular/forms/signals';
import {firstValueFrom} from 'rxjs';
import {Orders} from './orders.service';
import {saveSchema} from './save-form';
class Editor {
  api=inject(Orders);
  editor=form(this.data,saveSchema,{submission:{action:async () => {
    const {due}=this.data();
    const item={due:moment(due).format('YYYY-MM-DD')};
    try { await firstValueFrom(this.api.create(item)); }
    catch (error) { this.error.set(String(error)); }
  }}});
}`);
  const api=serviceEdit(service.slice(0,service.indexOf('  search')).replace('class Service','export class Orders')+
    '  create(order:Order) { return this.http.post(this.entityUrl, order); }\n}');
  const [call]=angular([{file:'src/environments/environment.ts',text:env},
    {file:'src/app/orders/orders.service.ts',text:api}],rootId,dates);
  const [view]=require('./components')([{file:'src/app/orders/editor.component.ts',text:ui}],
    [{file:'src/app/orders/save-form.ts',text:"import {schema,required} from '@angular/forms/signals';\nexport const saveSchema=schema(p=>{required(p.due);});"}],dates);
  return dates.match(view,call);
}

test('a form date reaches the HTTP body by parameter position even with different local names',()=>{
  const hit=orderDate();
  assert.equal(hit.field,'due');
  assert.deepEqual(hit.refs.map(r=>r.line),[10,11,12,7,7]);
  assert.equal(hit.refs[4].file,'src/app/orders/orders.service.ts');
});

test('date candidates require a direct form read, unambiguous literal and unchanged body argument',()=>{
  for (const [from,to] of [
    ['this.data()','this.other()'],['const {due}','const {due:other}'],['moment(due)','moment(other)'],
    ['moment(due)','moment?.(due)'],['.format(','.format?.('],['create(item)','create(\nitem)'],
    ["'YYYY-MM-DD'",'pattern'],['async ()','async (moment)'],["from 'moment'","from 'other'"],
    ['{due:moment','{...extra,due:moment'],['{due:moment','{due:other,due:moment'],
    ['try {','item.due=other; try {'],['create(item)','create(other)'],['create(item)','create(wrap(item))'],
    ['const item','let item'],['firstValueFrom(this','wrap(this'],['{due:moment','{[key]:0,due:moment'],
  ]) assert.equal(orderDate(s=>s.replace(from,to)),null,to);
  for (const [from,to] of [
    ['order);','copy);'],['order);','wrap(order));'],['return this.http','order.due = other; return this.http'],
    ['this.entityUrl,','rewrite(order),'],['this.entityUrl,','(order.due=next,url),'],
    ['return this.http','const copy=mutate(order); return this.http'],
    ['create(order:Order)','create(id:number,order:Order)'],
  ]) assert.equal(orderDate(undefined,s=>s.replace(from,to)),null,to);
});
