'use strict';
// Run only as a standalone child. Never patch the test runner's spawnSync.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const assert = require('node:assert/strict');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'n1-java-'));
const result = { root };
try {
  fs.writeFileSync(path.join(root, 'Tiny.java'), 'class Tiny { void ping() {} }\n');
  Object.assign(process.env, { TMPDIR: root, TEMP: root, TMP: root, ARW_JAVA_HOME: root,
    ARW_JAVA_AST: 'on', ARW_JAVA_ANALYSIS_LEVEL: 'diff', ARW_JAVA_AST_SCOPE: 'all', ARW_INDEX_CACHE: 'off' });
  const small = cp.spawnSync(process.execPath, ['-e', 'process.stdout.write("x".repeat(4096))'],
    { maxBuffer: 1024, encoding: 'utf8', windowsHide: true });
  result.A1 = small.error?.code;
  if (result.A1 !== 'EPERM') assert.equal(result.A1, 'ENOBUFS');
  const temps = [];
  let temp, normal = false, simulate;
  const message = 'Cannot create a string longer than 0x1fffffe8 characters';
  cp.spawnSync = (_, args, opts) => {
    if (args[0] === '-version') return { stderr: 'java version "17"' };
    if (args[0] === '--list-modules') return { stdout: 'jdk.compiler@17' };
    assert.equal(path.basename(args[0]), 'JavaIndex.java');
    assert.equal(opts.stdio[0], 'ignore');
    for (const fd of opts.stdio.slice(1)) assert(fs.fstatSync(fd).isFile());
    temp = path.dirname(args[2]);
    temps.push(temp);
    assert.equal(path.dirname(temp), root);
    assert.match(path.basename(temp), /^arw-javaidx-/);
    assert.equal(fs.readFileSync(args[2], 'utf8').trim(), 'Tiny.java');
    if (simulate) return simulate(opts.stdio);
    if (normal) return { error: Object.assign(new Error('ENOBUFS'), { code: 'ENOBUFS' }) };
    throw Object.assign(new RangeError(message), { code: 'ERR_STRING_TOO_LONG' });
  };
  const git = require('../../src/lib/git');
  git.git = () => 'Tiny.java\n';
  git.treeEntries = git.readBlobs = () => new Map();
  git.dirtyFiles = () => new Set(['Tiny.java']);
  const { javaCallGraph } = require('../../src/lib/java-ast');
  const { analyzeImpact } = require('../../src/lib/impact');
  const direct = () => javaCallGraph(root, ['Tiny.java']);
  function observe(call) {
    temp = null;
    let escaped = false, value;
    try { value = call(); } catch (err) {
      assert(err instanceof RangeError);
      assert.equal(err.code, 'ERR_STRING_TOO_LONG');
      assert.equal(err.message, message);
      escaped = true;
    }
    assert(temp);
    return { escaped, runtime_cleaned_temp: temps.every(p => !fs.existsSync(p)), error: value?.error,
      ...(value?.engine ? { engine: value.engine, scanned: value.scanned, ast_error: value.ast_error } : {}) };
  }
  result.A2 = observe(direct);
  result.A3 = observe(() => analyzeImpact({ cwd: root, parsed: [] }));
  normal = true;
  result.A4 = observe(direct);

  // Exercise the file transport itself without launching a real compiler.
  const run = (fn, limits) => {
    simulate = fn;
    const value = javaCallGraph(root, ['Tiny.java'], {limits});
    assert(temps.every(p => !fs.existsSync(p)));
    return value;
  };
  for (const [status,code] of [[42,'OUTPUT_LIMIT'],[43,'OUTPUT_WRITE_FAILED'],[9,'JAVAC_EXIT']]) {
    assert.equal(run(()=>({status})).code,code);
  }
  assert.equal(run(()=>({error:Object.assign(Error('timeout'),{code:'ETIMEDOUT'})})).code,'ETIMEDOUT');
  const row = '{"k":"type","file":"Tiny.java","fqn":"Tiny","supers":[],"line":1}\n';
  const over = run(([,fd])=>{fs.writeSync(fd,row);return {status:0};},{bytes:1});
  assert.equal(over.code,'OUTPUT_LIMIT');
  assert.equal(over.types,undefined);
  const malformed = run(([,fd])=>{fs.writeSync(fd,row+'{');return {status:0};});
  assert.equal(malformed.code,'INVALID_RECORD');
  assert.equal(malformed.types,undefined);
  const good = run(([,fd,err])=>{
    fs.writeSync(fd,row);
    fs.writeSync(err,'analyze: failed\n'+'x'.repeat(32768));
    return {status:0};
  });
  assert(good.types.has('Tiny'));
  assert(good.analysis.gaps.includes('javac attribution incomplete'));
  const open = fs.openSync;
  let first;
  try {
    fs.openSync = (file,...args) => {
      if (path.basename(file)==='stderr.txt') throw Object.assign(Error('full'),{code:'ENOSPC'});
      const fd = open(file,...args);
      if (path.basename(file)==='stdout.jsonl') first = fd;
      return fd;
    };
    assert.equal(direct().code,'ENOSPC');
    assert.throws(()=>fs.fstatSync(first),{code:'EBADF'});
    assert(!fs.readdirSync(root).some(f=>f.startsWith('arw-javaidx-')));
  } finally { fs.openSync = open; }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(JSON.stringify(result));
