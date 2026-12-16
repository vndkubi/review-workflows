'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {tmpDir,sh,write}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('arw-ast-cache-');
const ast=require('../src/lib/java-ast');
const caps=require('../src/lib/java-capabilities');
const {configDigest}=require('../src/lib/eval');
const git=require('../src/lib/git');
const {diff}=require('../src/lib/java-diff');

test('analysis levels and context enter the eval fingerprint independently',()=>{
  const flags={ARW_JAVA_CAPABILITIES:'on',ARW_JAVA_SEMANTIC_GRAPH:'on',ARW_JAVA_BUSINESS_CHECKS:'on'};
  const digest=env=>configDigest({},caps.settings({...flags,...env}),[],{});
  const aliases={ARW_JAVA_ANALYSIS_LEVEL:'aliases'};
  assert.notEqual(digest(aliases),digest({}));
  assert.notEqual(digest(aliases),digest({...aliases,ARW_JAVA_SEMANTIC_CONTEXT:'on'}));
  assert.equal(digest({}),digest({ARW_JAVA_ANALYSIS_LEVEL:'diff',ARW_JAVA_SEMANTIC_CONTEXT:'on'}));
});

test('cold, warm, corrupt, dirty, classpath and missing-revision inputs', {skip:ast.javaVersion()<11},async t=>{
  const cwd=tmpDir('arw-ast-revision-'),file='CacheTarget.java';
  const env={...process.env,ARW_JAVA_CAPABILITIES:'on',ARW_JAVA_ANALYSIS_LEVEL:'aliases',ARW_INDEX_CACHE:'on'};
  const source='import java.util.*; class CacheTarget { void apply(List<String> a){ a.clear(); } }';
  write(cwd,file,source);
  sh(cwd,['init','-q']);
  sh(cwd,['add',file]);sh(cwd,['commit','-qm','base']);
  const head=git.revParse(cwd,'HEAD');
  const run=(extra={},classpath='')=>ast.javaCallGraph(cwd,[file],{env:{...env,...extra},classpath});
  const cold=run();
  await t.test('first analysis is cold',()=>assert.equal(cold.cached,false));
  await t.test('same version is warm',()=>assert.equal(run().cached,true));
  await t.test('semantic context does not change extraction',()=>assert.deepEqual(run({
    ARW_JAVA_BUSINESS_CHECKS:'on',ARW_JAVA_SEMANTIC_GRAPH:'on',ARW_JAVA_SEMANTIC_CONTEXT:'on'
  }).analysis,cold.analysis));
  await t.test('bad gzip falls back to cold extraction',()=>{
    const cache=path.join(env.ARW_RUNS_DIR,'cache','java-ast');
    fs.writeFileSync(path.join(cache,fs.readdirSync(cache)[0]),'broken');
    const fresh=run();
    assert.equal(fresh.cached,false);
    assert.deepEqual(fresh.analysis,cold.analysis);
  });
  await t.test('new level needs distinct data',()=>{
    const next=run({ARW_JAVA_ANALYSIS_LEVEL:'flow'});
    assert.equal(next.cached,false);
    assert.equal(next.analysis.level,'flow');
  });
  await t.test('external classpath bypasses cache even at the same path',()=>{
    const cp=tmpDir('arw-ast-cp-');
    assert.equal(run({},cp).cached,false);
    write(cp,'version.txt','2');
    assert.equal(run({},cp).cached,false);
  });
  await t.test('invalid JDK falls back',()=>assert.match(run({ARW_JAVA_HOME:tmpDir('missing-jdk-')}).error,/./));
  await t.test('disabled index cache is respected',()=>assert.equal(run({ARW_INDEX_CACHE:'off'}).cached,false));
  await t.test('unavailable base reports a gap',()=>assert.throws(()=>diff({cwd,base:null,head,ast:cold,env}),/Unpinned/));
  write(cwd,file,source.replace('clear()','add("x")'));
  await t.test('dirty head cannot be compared',()=>assert.throws(()=>diff({cwd,base:head,head,ast:cold,env}),/dirty/));
  await t.test('dirty content cannot reuse a clean graph',()=>{
    const dirty=run();
    assert.equal(dirty.cached,false);
    assert.ok(dirty.analysis.facts.some(f=>f.kind==='MUTATION'&&f.operation==='add'));
  });
  await t.test('unparseable files are not promoted to facts',()=>{
    write(cwd,file,'class CacheTarget { void broken( { ');
    const broken=run();
    assert.ok(broken.parseErrors.length);
    assert.deepEqual(broken.analysis.facts,[]);
  });
});

test('N2 oversized cache is a warning, never a partial cache entry', t => {
  const dir = tmpDir('n2-cache-');
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,'entry.gz');
  const graph = {types:new Map(),calls:new Map(),facts:[{name:'A'.repeat(400)}]};
  assert.equal(ast.writeAstCache(file,graph,{cache:128}), 'CACHE_SKIPPED_SIZE');
  assert.deepEqual(fs.readdirSync(dir),[]);
  ast.writeAstCache(file,graph);
  assert.deepEqual(ast.readAstCache(file).facts,graph.facts);
  assert.equal(ast.readAstCache(file,{cache:200}),null);
});
