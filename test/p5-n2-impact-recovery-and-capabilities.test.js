'use strict';
// Seen on martian-keycloak-36880 and keycloak-clean-3e1b06e1.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');
const root = tmpDir('n2-tests-');
process.env.ARW_RUNS_DIR = root;
process.env.ARW_INDEX_CACHE = 'off';
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
const ast = require('../src/lib/java-ast');

test('bounded JSONL splits bytes before decoding and rejects incomplete output', t => {
  const dir = tmpDir('n2-reader-');
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const file = path.join(dir,'out');
  const row = JSON.stringify({k:'ir',file:'\u00e9.java'});
  fs.writeFileSync(file, row+'\r\n'+row);
  const rows = [];
  const read = limits => ast.readRecords(file, x => rows.push(x), {chunk:1,...limits});
  read({});
  assert.deepEqual(rows, [JSON.parse(row),JSON.parse(row)]);
  for (const [key,code] of Object.entries({bytes:'OUTPUT_LIMIT',record:'RECORD_LIMIT',rows:'ROW_LIMIT',ir:'IR_LIMIT'}))
    assert.throws(() => read({[key]:1}), {code});
  fs.writeFileSync(file, '{"k":');
  assert.throws(() => read({}), {code:'INVALID_RECORD'});
});

test('advanced auto uses the closure budget, explicit modes and legacy retain their meaning', () => {
  const { useScopedJava } = require('../src/lib/impact');
  for (const n of [1020,1500,1501,6464,8001]) {
    assert.equal(useScopedJava('auto',n,8000,1500,true),n>1500);
    assert.equal(useScopedJava('auto',n,8000,1500,false),n>8000);
    assert.equal(useScopedJava('all',n,8000,1500,true),false);
    assert.equal(useScopedJava('scoped',n,8000,1500,true),true);
  }
});

test('all retries once with a smaller closure and never adopts a failed graph', () => {
  const { runJavaAttempts } = require('../src/lib/impact');
  const opts = {files:['A','B'],select:()=>['A'],scoped:false};
  const fail = () => { throw Object.assign(Error('too large'),{code:'OUTPUT_LIMIT'}); };
  const ok = runJavaAttempts({...opts,run:files=>files.length===2?fail():{ok:true}});
  assert.equal(ok.graph.ok,true);
  assert.deepEqual(ok.attempts.map(a=>a.reason),['OUTPUT_LIMIT','OK']);
  for (const select of [()=>[],()=>['B','A'],()=>['A']]) {
    const r = runJavaAttempts({...opts,select,run:fail});
    assert.equal(r.graph,null);
    assert.equal(r.attempts.length,select().length===1?2:1);
  }
});

test('coverage, zero results, unavailable, disabled and historical data remain distinct', () => {
  const caps = require('../src/lib/capabilities');
  const impact = {scanned:1,changed:[],edges:[],javac_total:1,ast_error:'failed',coverage:{gaps:[]}};
  const pack = {impact,flows:{flows:[],coverage:{gaps:[]}}};
  const r = caps.build(pack,null,{});
  assert.equal(r.capabilities.impact.status,'PARTIAL');
  assert.equal(r.capabilities.javac_ast.status,'UNAVAILABLE');
  assert.equal(r.capabilities.behavior.status,'DISABLED');
  assert.ok(r.capability_gaps.length);
  assert.deepEqual(caps.fields({}),{capabilities:null,capability_gaps:null});
  const empty = caps.build({impact:{scanned:1,edges:[],changed:[]},flows:pack.flows},null,{});
  assert.equal(empty.capabilities.flow_graph.status,'AVAILABLE');
  assert.equal(caps.build({impact:{error:'bad'}},null,{}).capabilities.impact.status,'UNAVAILABLE');
  assert.equal(caps.build({},null,{ARW_IMPACT:'off'}).capabilities.impact.status,'DISABLED');
});

test('no retry on missing compiler, no second retry after scoped, warnings do not reduce coverage', () => {
  const {runJavaAttempts} = require('../src/lib/impact');
  const files = ['A','B'];
  const select = () => ['A'];
  for (const scoped of [false,true]) {
    const r = runJavaAttempts({files,select,scoped,run:()=>({error:'no compiler',code:'JDK_UNAVAILABLE'})});
    assert.equal(r.attempts.length,1);
    assert.equal(r.graph,null);
  }
  const {build,markdown} = require('../src/lib/capabilities');
  const impact = {scanned:2,changed:[],edges:[],javac_total:2,javac_scope_mode:'all',
    javac_attempts:[{scope:'all',reason:'OK',warnings:['CACHE_SKIPPED_SIZE']}]};
  const full = build({impact,flows:{flows:[]}},null,{});
  assert.equal(full.capabilities.javac_ast.status,'AVAILABLE');
  assert.deepEqual(full.capability_gaps,[]);
  assert.match(markdown(full).join('\n'),/CACHE_SKIPPED_SIZE/);
  const partial = build({impact,flow_error:'FLOW_BUILD_FAILED',java_evidence:{semantic:{gaps:['base incomplete']}}},
    {gaps:[{reason:'ANALYZER_UNAVAILABLE'}]},{});
  assert.equal(partial.capabilities.javac_ast.status,'PARTIAL');
  assert.equal(partial.capabilities.flow_graph.status,'UNAVAILABLE');
  assert.equal(partial.capabilities.behavior.status,'UNAVAILABLE');
});

test('Java producer stops before exceeding the byte limit on JDK 11+', t => {
  const {spawnSync} = require('node:child_process');
  const dir = tmpDir('n2-producer-');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,'out');
  fs.writeFileSync(path.join(dir,'Tiny.java'),'class Tiny { void ping() {} }');
  fs.writeFileSync(path.join(dir,'files.txt'),'Tiny.java\n');
  const fd = fs.openSync(file,'w');
  try {
    const r = spawnSync('java',[ast.INDEXER,dir,path.join(dir,'files.txt'),'','off','off','off','1'],
      {stdio:['ignore',fd,'inherit'],windowsHide:true,timeout:30000});
    if (r.error?.code === 'ENOENT') return t.skip('No java on PATH');
    assert.equal(r.status,42,String(r.error || r.status));
    assert(fs.fstatSync(fd).size <= 1);
  } finally { fs.closeSync(fd); }
});

test('a failed structural scan is visible even when no symbol was found', t => {
  const dir = tmpDir('n2-pack-');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const old = process.env.ARW_IMPACT;
  process.env.ARW_IMPACT = 'on';
  const key = require.resolve('../src/lib/evidence-pack');
  const cached = require.cache[key];
  t.after(()=>{
    if (old == null) delete process.env.ARW_IMPACT;
    else process.env.ARW_IMPACT = old;
    if (cached) require.cache[key] = cached;
    else delete require.cache[key];
  });
  t.mock.method(require('../src/lib/impact'),'analyzeImpact',()=>{ throw Error('private absolute path'); });
  delete require.cache[key];
  const pack = require(key).buildEvidencePack({cwd:dir,base:'base',head:'head',changed:[],parsed:[]});
  assert.match(pack.text,/Impact analysis - UNAVAILABLE/);
  assert.doesNotMatch(pack.text,/private absolute path/);
  const ledger = require('../src/lib/capabilities').build(pack,null,{});
  assert.equal(ledger.capabilities.impact.status,'UNAVAILABLE');
  assert.equal(ledger.capabilities.flow_graph.status,'UNAVAILABLE');
});

test('unexpected javac exceptions preserve the real structural caller and never fabricate binding', t => {
  const git = require('../src/lib/git');
  const file = 'Tiny.java';
  fs.writeFileSync(path.join(root,file), [
    'class Tiny {', '  int value() {', '    return 2;', '  }',
    '  int caller() {', '    return value();', '  }', '}',
  ].join('\n'));
  t.mock.method(git,'git',()=>file+'\n');
  t.mock.method(git,'treeEntries',()=>new Map());
  t.mock.method(git,'readBlobs',()=>new Map());
  t.mock.method(git,'dirtyFiles',()=>new Set([file]));
  t.mock.method(ast,'javaCallGraph',()=>{throw new RangeError('simulated oversized output');});
  const saved = process.env.ARW_JAVA_AST;
  t.after(()=>{
    if (saved == null) delete process.env.ARW_JAVA_AST;
    else process.env.ARW_JAVA_AST = saved;
  });
  process.env.ARW_JAVA_AST = 'on';
  const parsed = [{path:file,hunks:[{lines:[{type:'+',new_line:3,text:'    return 2;'}]}]}];
  const result = require('../src/lib/impact').analyzeImpact({cwd:root,parsed});
  assert.equal(result.scanned,1);
  assert.equal(result.engine,'structural');
  assert.match(result.ast_error,/oversized/);
  assert(result.edges.some(e=>e.from.symbol==='Tiny.caller' && e.to.symbol==='Tiny.value'));
  assert(!result.edges.some(e=>e.confidence.startsWith('ast')));
});
