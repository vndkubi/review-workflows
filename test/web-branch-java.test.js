'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {scan} = require('../src/web/branch-java');

const ref={producer:'lib/pom.xml',consumer:'client/pom.xml',unchanged:true};
const source='lib/src/main/java/p/Foo.java';
const file='client/src/main/java/q/App.java';

function fixture(body,extra={}) {
  const blobs={
    [source]:'package p;\n@Tag("class Foo")\npublic final class Foo {}',
    [file]:'package q;\nimport p.Foo;\n'+body,
    ...extra,
  };
  const objects=new Map();
  let tree='';
  for(const [key,text] of Object.entries(blobs)){
    const hash=String(objects.size+1).padStart(40,'0');
    objects.set(hash,text);
    tree+='100644 blob '+hash+'\t'+key+'\0';
  }
  tree+='120000 blob '+'f'.repeat(40)+'\tclient/src/main/java/Link.java\0';
  return (args,input)=>{
    if(args[0]==='ls-tree')return Buffer.from(args.includes('base')?
      tree.replace('1\t'+source,'9\t'+source):tree);
    assert.equal(args[0],'cat-file');
    return Buffer.from(input.trim().split('\n').map(hash=>{
      const s=objects.get(hash);
      return hash+' blob '+Buffer.byteLength(s)+'\n'+s+'\n';
    }).join(''));
  };
}

test('Java lookup only reads changed producers and unchanged consumers within limits',()=>{
  const git=fixture('class App {}');
  for(const refs of [[],[{...ref,unchanged:false}]])
    assert.deepEqual(scan(git,'head',[source],refs,Date.now()+5000).rows,[]);
  assert.deepEqual(scan(git,'head',[],[ref],Date.now()+5000).rows,[]);
  assert.throws(()=>scan(fixture('x'.repeat(524289)),'head',[source],[ref],Date.now()+5000));
});

test('Java locations separate import lines, type names and qualifiers',t=>{
  if(!require('../src/lib/java-ast').javaVersion())return t.skip('Needs JDK 11+');
  const next=file.replace('App','Other');
  const git=fixture('class App { Foo x; }',{
    [next]:'package q;\nimport p.Foo;\nclass Other { int i=Foo.VALUE; }',
    [file+'Extra.java']:'package q;\nimport p.Foo;\nclass Extra { int Foo; int i=Foo.VALUE; }',
    [file+'Unused.java']:'package q;\nimport p.Foo;\nclass Unused { String x="Foo"; /* Foo y; */ }',
    [file+'Bad.java']:'package q;\nimport p.Foo;\nclass Bad { Foo y;',
    [file+'Wildcard.java']:'package q;\nimport p.*;\nclass Wildcard { Foo y; }',
    [file+'Static.java']:'package q;\nimport static p.Foo.VALUE;\nclass Static { int y=VALUE; }',
    [file+'Nested.java']:'package q;\nimport p.Foo;\nclass Nested { class Foo {} Foo y; }',
    [file+'Generic.java']:'package q;\nimport p.Foo;\nclass Generic<Foo> { Foo y; }',
    [file+'Dir/pom.xml']:'',
    [file+'Dir/A.java']:'package q;\nimport p.Foo;\nclass A { Foo y; }',
  });
  const result=scan(git,'head',[source],[ref],Date.now()+15000);
  assert.equal(result.skipped,1);
  const common={source,sourceLine:3,type:'p.Foo',line:2,site:3};
  assert.deepEqual(result.rows,[{...common,file,kind:'type'},{...common,file:next,kind:'qualifier'}]);
});

test('a changed consumer module can still contain an unchanged Java caller',t=>{
  if(!require('../src/lib/java-ast').javaVersion())return t.skip('Needs JDK 11+');
  const git=fixture('class App { Foo x; }',{
    [file+'Split.java']:'package q;\nimport p.Foo;\nclass Split { int x=Foo\n.VALUE; }',
    [file+'Changed.java']:'package q;\nimport p.Foo;\nclass Changed { Foo x; }',
  });
  const edges=[{...ref,unchanged:false}];
  const out=scan(git,'head',[source,file+'Changed.java'],edges,Date.now()+15000,'base');
  assert.deepEqual(out.rows,[{file,line:2,type:'p.Foo',source,sourceLine:3,site:3,kind:'type'}]);
  assert.equal(out.split,1);
  const mismatched=(args,input)=>{
    const data=git(args,input);
    return args.includes('base') ? Buffer.from(data.toString().replace('2\t'+file,'8\t'+file)) : data;
  };
  assert.deepEqual(scan(mismatched,'head',[source,file+'Changed.java'],edges,Date.now()+15000,'base').rows,[]);
});
