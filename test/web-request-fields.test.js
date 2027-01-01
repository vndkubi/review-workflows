'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {tmpDir,sh,write}=require('./helpers');
const bridge=require('../src/web/client-operations');
const installed=fs.existsSync(path.resolve(__dirname,'../tools/route-parsers/node_modules/typescript'));
const compare=(a,b)=>require('../tools/route-parsers/request-fields').compare(a,b);
const object={type:'object',properties:{a:{type:'string'},b:{type:'boolean'}},required:['a']};
function spec(schema=object,required=true) {
  return {openapi:'3.0.3',paths:{'/items':{post:{operationId:'save',
    requestBody:{required,content:{'application/json':{schema}}}}}}};
}
const json=x=>JSON.stringify(x,null,2);

test('request comparison pins two commits in the same repository and excludes local edits',async t=>{
  const cwd=tmpDir('arw-request-');
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  sh(cwd,['init','-q','-b','main']);
  const add=s=>{
    write(cwd,'api.json',s);
    sh(cwd,['add','--','api.json']);
    sh(cwd,['commit','-qm','fixture']);
    return sh(cwd,['rev-parse','HEAD']);
  };
  const base=add(json(spec())),head=add(json(spec({...object,required:['b']})));
  const pin=(repo,ref)=>({cwd,repo,sha:sh(cwd,['rev-parse',ref])});
  const input={mode:'request-fields',repo:'app/api',base,head:'main',file:'api.json'};
  const {args}=bridge.job(input,pin);
  assert.deepEqual(args,['request-fields','app/api',base,head,'api.json']);
  assert.throws(()=>bridge.job({...input,head:base},pin));
  for (const file of ['../api.json','/api.json','file.yaml','-a:api.json','./api.json']) {
    assert.throws(()=>bridge.job({...input,file},pin));
  }
  const huge=add('x'.repeat(4194305));
  write(cwd,'api.json','{}');
  await assert.rejects(bridge.inspect([...args.slice(0,4),'missing.json'],pin),/Cannot read/);
  await assert.rejects(bridge.inspect([...args.slice(0,3),huge,'api.json'],pin),/Cannot read/);
  if (!installed) return assert.rejects(bridge.inspect(args,pin),/Install parsers/);
  const result=await bridge.inspect(args,pin);
  assert.deepEqual(result.args,args);
  assert.deepEqual(result.requests.changes[0].fields.map(x=>x.name).sort(),['a','b']);
});

test('request fields distinguish unlisted, undeclared and required with source positions', {skip:!installed},()=>{
  const old=spec(),next=spec({$ref:'#/components/schemas/Request'},false);
  next.components={schemas:{Request:{type:'object',properties:{a:{},c:{}},required:['c']}}};
  const cmp=compare(json(old),json(next));
  assert.equal(cmp.compared,1);
  const [r]=cmp.changes;
  assert.deepEqual(r.fields.map(x=>[x.name,x.before,x.after]),[
    ['a','required','unlisted'],['c','undeclared','required']]);
  assert.equal(r.before.body,true);
  assert.equal(r.after.body,false);
  assert.match(json(next).split('\n')[r.after.required-1],/required/);
  assert.match(json(next).split('\n')[r.fields[1].afterLine-1],/"c"/);
  assert.equal(compare(json(old),json(spec(object,false))).changes[0].fields.length,0);
  assert.equal(compare(json(old),json(old)).changes.length,0);
});

test('request fields reject ambiguous JSON and show coverage gaps for unsupported contracts', {skip:!installed},()=>{
  const good=json(spec());
  assert.throws(()=>compare(good,good.replace('"paths"', '"\\u0070aths":{}, "paths"')));
  assert.throws(()=>compare(good,json({openapi:'3.0.0',paths:{'/x':{$ref:'other.json'}}})));
  const many=Object.fromEntries(Array.from({length:2001},(_,i)=>['/'+i,{post:{operationId:'call'+i}}]));
  assert.throws(()=>compare(good,json({openapi:'3.0.0',paths:many})));
  const cycle=spec({$ref:'#/components/schemas/A'});
  cycle.components={schemas:{A:{$ref:'#/components/schemas/A'}}};
  const duplicate=spec();
  duplicate.paths['/other']={get:{operationId:'save'}};
  const renamed=spec();
  renamed.paths['/items'].post.operationId='other';
  const moved=spec();
  moved.paths={'/other':moved.paths['/items']};
  for (const bad of [cycle,duplicate,renamed,moved,spec({$ref:'other.json#/A'}),
    spec({...object,allOf:[]}),spec({...object,required:['a','a']}),spec({...object,required:['unknown']}),
    spec({...object,required:null}),spec({...object,properties:null}),spec(object,'yes')]) {
    const r=compare(good,json(bad));
    assert.equal(r.compared,0);
    assert.equal(r.changes.length,0);
    assert.ok(r.gaps.length>0);
  }
});
