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
    ARW_JAVA_AST: 'on', ARW_JAVA_AST_SCOPE: 'all', ARW_INDEX_CACHE: 'off' });
  const small = cp.spawnSync(process.execPath, ['-e', 'process.stdout.write("x".repeat(4096))'],
    { maxBuffer: 1024, encoding: 'utf8', windowsHide: true });
  result.A1 = small.error?.code;
  if (result.A1 !== 'EPERM') assert.equal(result.A1, 'ENOBUFS');
  let temp, normal = false;
  const message = 'Cannot create a string longer than 0x1fffffe8 characters';
  cp.spawnSync = (_, args, opts) => {
    if (args[0] === '-version') return { stderr: 'java version "17"' };
    if (args[0] === '--list-modules') return { stdout: 'jdk.compiler@17' };
    assert.equal(path.basename(args[0]), 'JavaIndex.java');
    assert.equal(opts.encoding, 'utf8');
    assert.equal(opts.maxBuffer, 512 * 1024 * 1024);
    temp = path.dirname(args[2]);
    assert.equal(path.dirname(temp), root);
    assert.match(path.basename(temp), /^arw-javaidx-/);
    assert.equal(fs.readFileSync(args[2], 'utf8').trim(), 'Tiny.java');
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
    return { escaped, runtime_cleaned_temp: !fs.existsSync(temp), error: value?.error };
  }
  // N2 flips A2/A3 escaped to false and requires runtime_cleaned_temp true.
  result.A2 = observe(direct);
  result.A3 = observe(() => analyzeImpact({ cwd: root, parsed: [] }));
  normal = true;
  result.A4 = observe(direct);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(JSON.stringify(result));
