'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {write,tmpDir,sh} = require('./helpers');
const {job,inspect,validate} = require('../src/web/client-operations');
const parsers = path.resolve(__dirname,'../tools/route-parsers');
const installed = fs.existsSync(path.join(parsers,'node_modules/web-tree-sitter'));
const files = {web:'client.ts',mobile:'app.dart',server:'controller.ts',api:'api.json',
  prefix:'/rooms',sdk:'@stay/client',dart:'package:stay/api.dart'};
const side = repo=>({repo,ref:'HEAD'});
const input = {web:side('test/web'),mobile:side('test/mobile'),server:side('test/server'),files};
const fake = repo=>({repo,sha:'a'.repeat(40)});

function single(client) {
  const body={client,server:input.server,[client]:input[client],files:{...files}};
  for (const k of client==='web'?['mobile','dart']:['web','sdk','helper']) delete body.files[k];
  return body;
}

test('only explicitly selected client sources are pinned and partial scopes fail closed',()=>{
  assert.equal(job(input,fake).args.length,17);
  for (const client of ['web','mobile']) {
    const other=client==='web'?'mobile':'web', seen=[];
    const {args}=job(single(client),repo=>{seen.push(repo);return fake(repo);});
    assert.deepEqual(seen,['test/'+client,'test/server']);
    assert.equal(args.length,18);
    assert.equal(args[17],client);
    assert.equal(validate(args)[other],'');
    assert.throws(()=>validate(args.slice(0,17)));
    assert.throws(()=>validate([...args.slice(0,17),other]));
    assert.throws(()=>job({...single(client),[other]:input[other]},fake));
    assert.throws(()=>job({...single(client),files},fake));
    for (const i of client==='web'?[3,4,8,13]:[1,2,7,12,14]) {
      assert.equal(args[i],'');
      assert.throws(()=>validate(args.map((v,j)=>i===j?'unexpected':v)));
    }
  }
  for (const client of ['none',null,'both','']) assert.throws(()=>job({...single('web'),client},fake));
});

test('client operations validate every pin, file and import before starting a job',()=>{
  const {args}=job(input,fake);
  assert.equal(validate(args).prefix,'/rooms');
  for (const i of [2,4,6]) assert.throws(()=>validate(args.map((x,j)=>i===j?'HEAD':x)));
  for (const patch of [{web:'../client.ts'},{server:'-f:api.ts'},{mobile:'/app.dart'},
    {prefix:'rooms'},{sdk:'https://host'},{dart:'../api.dart'},{api:'./api.json'},
    {enums:'enum.ts'},{enumModule:'src/enum'},{helper:'a'.repeat(241)}]) {
    assert.throws(()=>job({...input,files:{...files,...patch}},fake));
  }
});

const sources={
  web:"import { book } from '@stay/client';\nexport function go(){ book(); }",
  mobile:"import 'package:stay/api.dart';\n// BookingApi is part of the app\n"+
    'class App { final BookingApi _api; App(this._api);\n void go(){ _api.book(); } }',
  server:"import {Controller, Post} from '@nestjs/common';\n@Controller('rooms') class Rooms {\n@Post() book(){} }",
  api:'{"openapi":"3.0.3","paths":{"/rooms":{"post":{\n"operationId":"book","tags":["Booking"]}}}}'
};

test('folder search takes its role and pins from a saved unambiguous operation',()=>{
  const parent={args:job(single('web'),fake).args,operations:[{id:'book',unique:true}]};
  const b={mode:'client-search',role:'web',root:'src/lib',id:'book'};
  const {args}=job(b,fake,parent);
  assert.deepEqual(args,['client-search','web','src/lib','book',...parent.args]);
  for(const patch of [{role:'mobile'},{id:'other'},{root:'.'},{root:'a/../b'},{root:'lib/*'},{root:''}])
    assert.throws(()=>job({...b,...patch},fake,parent));
  assert.throws(()=>job(b,fake,{...parent,operations:[{id:'book',unique:false}]}));
  assert.throws(()=>validate(args.slice(0,-1)));
});

test('folder candidates stay within Git pins and require an SDK call, including an imported wrapper',async t=>{
  const cwd=tmpDir('arw-calls-');
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  sh(cwd,['init','-q','-b','main']);
  write(cwd,'src/call.ts',sources.web);
  write(cwd,'src/move.ts',"import {book} from '@stay/client';\nimport {asMutation} from '#lib';\nasMutation(book);");
  write(cwd,'src/other.ts',"import {book} from 'wrong';book()");
  write(cwd,'src/app.dart',sources.mobile);
  write(cwd,'outside.ts',sources.web);
  write(cwd,files.api,sources.api);
  sh(cwd,['add','--','src','outside.ts',files.api]);
  sh(cwd,['commit','-qm','first']);
  const sha=sh(cwd,['rev-parse','HEAD']);
  const pin=(repo,ref)=>({repo,cwd,sha:sh(cwd,['rev-parse',ref])});
  const parent={args:job(input,pin).args,operations:[{id:'book',unique:true}]};
  const search=(role,root)=>job({mode:'client-search',role,root,id:'book'},pin,parent).args;
  write(cwd,'src/call.ts','');
  const args=search('web','src');
  if (!installed) return assert.rejects(inspect(args,pin),/Install parsers/);
  const seen=[];
  const {search:r}=await inspect(args,(repo,ref)=>{seen.push([repo,ref]);return pin(repo,ref);});
  assert.deepEqual(seen,[['test/web',sha],['test/server',sha]]);
  assert.equal(r.files,3);
  assert.deepEqual(r.sites,[{file:'src/call.ts',line:2,helper:''},{file:'src/move.ts',line:3,helper:'#lib'}]);
  assert.deepEqual((await inspect(search('mobile','src'),pin)).search.sites,[{file:'src/app.dart',line:4,helper:''}]);
  await assert.rejects(inspect(search('web','missing'),pin));
});

test('three independent revisions survive branch changes and reject non-regular and oversized blobs',async t=>{
  const dirs={};
  const pin=(repo,ref)=>({repo,cwd:dirs[repo],sha:sh(dirs[repo],['rev-parse',ref])});
  for (const k of ['web','mobile','server']) {
    const dir=dirs[input[k].repo]=tmpDir('arw-client-');
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    sh(dir,['init','-q','-b','main']);
    write(dir,files[k],sources[k]);
    if (k==='server') write(dir,files.api,sources.api);
    sh(dir,['add','--',files[k],...(k==='server'?[files.api]:[])]);
    sh(dir,['commit','-qm','fixture']);
  }
  const {args}=job(input,pin);
  const dir=dirs[input.web.repo];
  const blob=sh(dir,['rev-parse','HEAD:client.ts']);
  write(dir,'client.ts','x'.repeat(524289));
  sh(dir,['add','--','client.ts']);
  sh(dir,['update-index','--add','--cacheinfo','120000,'+blob+',alias.ts']);
  sh(dir,['commit','-qm','different head']);
  for (const web of ['client.ts','alias.ts','absent.ts']) {
    await assert.rejects(inspect(job({...input,files:{...files,web}},pin).args,pin),/Cannot read supported web/);
  }
  if (!installed) {
    await assert.rejects(inspect(args,pin),/Install parsers/);
    return;
  }
  const {operations:[r]}=await inspect(args,pin);
  assert.deepEqual([r.web,r.mobile,r.server,r.api],[[2],[4],3,2]);
  for (const client of ['web','mobile']) {
    const other=client==='web'?'mobile':'web';
    const request=single(client);
    if (client==='web') request.web={...request.web,ref:args[2]};
    const selected=job(request,pin).args;
    const seen=[];
    const {operations}=await inspect(selected,(repo,ref)=>{seen.push(repo);return pin(repo,ref);});
    assert.deepEqual(seen,['test/'+client,'test/server']);
    assert.deepEqual(operations,[{...r,[other]:null}]);
  }
});

test('optional client analysis withholds ambiguous links and rejects duplicate JSON keys', {skip:!installed},async()=>{
  const {analyze}=require('../tools/route-parsers/client-operations');
  const check=async patch=>(await analyze({...sources,...patch},files))[0];
  assert.deepEqual((await check({web:sources.web.replace('go()','go(book)')})).web,[]);
  assert.deepEqual((await check({mobile:sources.mobile+' typedef BookingApi = Other;'})).mobile,[]);
  assert.deepEqual((await check({mobile:sources.mobile.replace('api.dart','other.dart')})).mobile,[]);
  assert.equal((await check({server:sources.server.replace('book(){}','book(){} @Post() other(){}')})).server,null);
  const duplicate=await check({api:sources.api.replace('"/rooms"', '"/other":{"get":{"operationId":"book"}},"/rooms"')});
  assert.deepEqual([duplicate.unique,duplicate.web,duplicate.mobile,duplicate.server],[false,[],[],null]);
  await assert.rejects(check({api:sources.api.replace('"operationId"','"\\u006fperationId":"other","operationId"')}));
  assert.deepEqual(await analyze(sources,{...files,prefix:'/room'}),[]);
});
