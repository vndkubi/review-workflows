'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {scopeFromTree,inspectScope} = require('../src/web/source-scope');

test('scope rejects an incomplete Git traversal instead of reporting no server sources',async()=>{
  await assert.rejects(inspectScope({cwd:__dirname,sha:'0'.repeat(40)}));
});

test('saved source inventories stay bound to the exact server and revision',t=>{
  const fs = require('node:fs'), path = require('node:path');
  const {readReport,job} = require('../src/web/discovery');
  const dir = path.join(require('../src/lib/runs').RUNS,'.jobs');
  const id = Date.now().toString(36)+'-'+require('node:crypto').randomBytes(3).toString('hex');
  const file = path.join(dir,id+'.flows.json');
  const args = ['java-scope','acme/api','a'.repeat(40)];
  const run = {id,kind:'discovery',args,status:'succeeded'};
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(file,JSON.stringify({args,scope:{roots:[]}}),{flag:'wx'});
  t.after(()=>fs.unlinkSync(file));
  run.flowDigest = readReport(run,true).digest;
  assert.deepEqual(readReport(run).report.args,args);
  const extended = {...run,args:[...args,'maven']};
  assert.throws(()=>readReport(extended,true));
  fs.writeFileSync(file,JSON.stringify({args:extended.args,scope:{roots:[]}}));
  assert.throws(()=>readReport(extended,true));
  fs.writeFileSync(file,JSON.stringify({args:extended.args,scope:{roots:[],maven:{rows:[]}}}));
  extended.flowDigest = readReport(extended,true).digest;
  assert.deepEqual(readReport(extended).report.scope.maven.rows,[]);
  fs.writeFileSync(file,JSON.stringify({args,scope:{roots:[]}}));
  assert.throws(()=>readReport({...run,args:['java-scope','acme/other',args[2]]}));
  assert.throws(()=>readReport({...run,args:['java-scope',args[1],'b'.repeat(40)]}));
  const saved = process.env.ARW_PAYMENT_DATA;
  try {
    process.env.ARW_PAYMENT_DATA = 'restricted';
    assert.throws(()=>readReport(run),/restricted/);
    assert.throws(()=>job({mode:'java-scope',server:args[1],serverRef:'HEAD'}),/restricted/);
  } finally {
    if (saved == null) delete process.env.ARW_PAYMENT_DATA;
    else process.env.ARW_PAYMENT_DATA = saved;
  }
  fs.appendFileSync(file,' ');
  assert.throws(()=>readReport(run));
});
const item = (file,mode='100644 blob')=>Buffer.from(mode+' '+'a'.repeat(40)+'\t'+file+'\0');

test('source scope counts regular files and separates nested, root and nonstandard paths',async()=>{
  const bytes = Buffer.concat([
    item('src/main/java/x/FooController.java'), item('other/src/main/java/BarControllerV2.java','100755 blob'),
    item('other/src/main/java/Service.java'),item('src/test/java/T.java'),item('src/main/java/Link.java','120000 blob'),
    item('dependency','160000 commit'),item('docs/OpenAPI.yml'),item('shared/日本語/src/main/java/Model.java'),
    item('other/src/main/java/openapi.yaml','120000 blob')
  ]);
  const data = await scopeFromTree(Array.from(bytes,b=>Buffer.from([b])));
  assert.deepEqual(data.roots,[
    {path:'other/src/main/java',files:2,controllers:1},
    {path:'shared/日本語/src/main/java',files:1,controllers:0},
    {path:'src/main/java',files:1,controllers:1}
  ]);
  assert.deepEqual(data.specs,['docs/OpenAPI.yml']);
  assert.equal(data.otherJava,1);
  assert.equal(data.skipped,3);
  assert.equal(data.bytes,bytes.length);
});

test('Maven inspection uses only nearest regular pinned POMs and reports gaps',async()=>{
  const {mavenScope} = require('../src/web/maven-scope');
  const poms = new Map();
  const data = await scopeFromTree([item('pom.xml'),item('one/pom.xml','120000 blob'),
    item('one/openapi.yml'),item('two/pom.xml'),item('three/openapi.yaml')],undefined,poms);
  assert.equal(poms.get('two/pom.xml'),'a'.repeat(40));
  assert.equal(poms.get('one/pom.xml'),null);
  assert.equal(data.maven,undefined);
  assert.match(mavenScope('',[data.specs[0]],poms).rows[0].gap,/regular/);
  assert.match(mavenScope('',[data.specs[1]],new Map()).rows[0].gap,/No ancestor/);
  assert.match(mavenScope('',Array(257).fill('openapi.yml'),poms).gap,/large/);
  assert.deepEqual(mavenScope('',[],poms),{rows:[]});
});

test('empty trees are explicit and malformed or oversized inventories never yield partial totals',async()=>{
  assert.deepEqual((await scopeFromTree([])).roots,[]);
  for (const bad of [item('bad\nname'),item('a').subarray(0,-1),Buffer.from('bad\0'),Buffer.alloc(65537),
    Buffer.concat([item('x').subarray(0,-1),Buffer.from([255,0])])]) await assert.rejects(scopeFromTree([bad]));
  await assert.rejects(scopeFromTree([item('a')],1));
});
