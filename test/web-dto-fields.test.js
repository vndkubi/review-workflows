'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const p=require('node:path');
const {tmpDir,sh,write}=require('./helpers');
const bridge=require('../src/web/client-operations');
const installed=fs.existsSync(p.resolve(__dirname,'../tools/route-parsers/node_modules/typescript'));
const c="import {Controller,Post,Body} from '@nestjs/common'; import {Input} from 'src/dtos/input.dto'; @Controller('photos') export class Api { @Post(':id') save(@Body() data:Input){} }"
const f="export class Input { title:string }"
const z="import {createZodDto} from '@immich/nestjs-standard-schema/zod';export class Input extends createZodDto({title:z.string()}){}"
const cases=[
['direct',c,f,true],['literal',c,z,true],['optional',c,f.replace('title','title?'),true],
['class generic',c.replace('Api {','Api<Input> {')],['method generic',c.replace('save(','save<Input>(')],
['controller shadow',c+' const Controller=fn'],['dto shadow',c+' class Input {}'],['factory shadow',c,z+' function createZodDto(){}'],
['aliased duplicate',c+" import {Other as Input} from 'a';"],['duplicate type',c+" import type {Input} from 'a';"],
['type only',c.replace('import {Input','import type {Input')],['ambient',c,f.replace('export','export declare')],
['default',c,f.replace('export','export default')],['DTO generic',c,f.replace('Input','Input<T>')],
['inherited',c,f.replace('Input','Input extends Other')],['class decorator',c,'@Transform() '+f],
['overload',c.replace('){}',');')],['static',c.replace('save','static save')],
['controller alias',c.replace('Post,','Post,Controller as Route,').replace('export class','@Route() export class')],
['different method decorator',c.replace('Post,','Post,Get as Read,').replace('save','@Read() save')],
['body selector',c.replace('Body()', "Body('title')")],['additional body',c.replace('data:', '@Body() data:')],
['parameter decorator',c.replace('data:', '@Query() data:')],['unknown namespace route',c.replace('save','@nest.Get() save')],
['multiple controller',c.replace('export class','@Controller() export class')],['dynamic',c.replace("':id'",'path')],
['spread',c,z.replace('title:', '...other,title:')],['nonliteral',c,z.replace('{title:z.string()}','ref')],
['duplicate field',c,f.replace('title:', 'title:string; title:')],['computed',c,f.replace('title','[name]')],
['collision',c.replace(/ }$/, " @Post(':key') other(@Body() x:Input){} }")],
['slash collision',c.replace(/ }$/, " @Post('/:id/') other(@Body() x:Input){} }")],
['all collision',c.replace('Post,','Post,All,').replace(/ }$/, " @All(':id') other(){} }")],
['alias collision',c.replace('Post,','Post,Post as Send,').replace(/ }$/, " @Send(':id') other(){} }")],
['missing',c,''],['wrong module',c.replace('@nestjs/common','unknown')]]

test('NestJS links only unambiguous direct body declarations',{skip:!installed},()=>{
 const {compare}=require('../tools/route-parsers/dto-fields');
 for(const [name,controller,src=f,positive=false] of cases){
   const files=new Map([['server/src/controllers/api.controller.ts',controller],['server/src/dtos/input.dto.ts',src]]);
   const result=compare(files,files,'server/src');
   assert.equal(result.compared,Number(positive),name);
   assert.equal(result.changes.length,0,name);
   if(!positive)assert.ok(result.gaps.length,name);
 }
});

test('source-only discovery reads configured Git roots and ignores local changes',async t=>{
 const cwd=tmpDir('arw-nest-');
 t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
 sh(cwd,['init','-q','-b','main']);
 write(cwd,'src/controllers/api.controller.ts',c.replace('src/dtos','../dtos'));
 function add(text){
   write(cwd,'src/dtos/input.dto.ts',text);
   sh(cwd,['add','--','src']);
   sh(cwd,['commit','-qm','fixture']);
   return sh(cwd,['rev-parse','HEAD']);
 }
 const base=add(f),head=add(z.replace('title','slug'));
 const pin=(repo,sha)=>({cwd,repo,sha});
 const input={mode:'dto-fields',repo:'a/b',base,head,file:'src'};
 const {args}=bridge.job(input,pin);
 assert.deepEqual(args,['dto-fields','a/b',base,head,'src']);
 for(const file of ['.','/src','-a','../src','src/..','a//src','src*','src:','src/']){
   assert.throws(()=>bridge.job({...input,file},pin));
 }
 assert.throws(()=>bridge.job({...input,head:base},pin));
 const huge=add('x'.repeat(524289));
 await assert.rejects(bridge.inspect([...args.slice(0,3),huge,'src'],pin),/Cannot read/);
 await assert.rejects(bridge.inspect([...args.slice(0,4),'other'],pin),/Cannot read/);
 write(cwd,'src/dtos/input.dto.ts','invalid');
 if(!installed)return assert.rejects(bridge.inspect(args,pin),/Install parsers/);
 const {dtos}=await bridge.inspect(args,pin);
 assert.equal(dtos.compared,1);
 assert.deepEqual(dtos.changes[0].added,[{name:'slug',line:1}]);
 assert.deepEqual(dtos.changes[0].removed,[{name:'title',line:1}]);
 assert.equal(dtos.changes[0].key,'POST /photos/:id');
});
