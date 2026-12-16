'use strict';
// Java call graph from javac (src/lib/JavaIndex.java), when a JDK 11+ is on
// PATH. It resolves what text cannot: the declared type of any receiver,
// overloads, inheritance, `var`, chained and multi-line calls, method
// references. Annotation processing is off and nothing is executed. Without a
// JDK (or with ARW_JAVA_AST=off) impact analysis keeps its structural index.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const { ROOT, envInt, sha256, ensureDir } = require('./util');
const git = require('./git');

const INDEXER = path.join(__dirname, 'JavaIndex.java');
const infoCache = new Map();
const TEST_JAVA_RE = /(^|\/)(test|tests|__tests__|spec|testsuite)\/|Tests?\.java$|IT\.java$/;
let memoIndexerHash = null;

// Probe a single `java` binary for version and `jdk.compiler` module.
function probeJavaBin(bin) {
  if (infoCache.has(bin)) return infoCache.get(bin);
  const info = { bin, version: null, compiler: false, error: null };
  try {
    const r = spawnSync(bin, ['-version'], { encoding: 'utf8', timeout: 20000, windowsHide: true });
    if (r.error) throw r.error;
    const m = /version "(\d+)(?:\.(\d+))?/.exec(`${r.stderr || ''}${r.stdout || ''}`);
    if (m) info.version = m[1] === '1' ? Number(m[2]) : Number(m[1]);
    if (info.version >= 9) {
      const mods = spawnSync(bin, ['--list-modules'], { encoding: 'utf8', timeout: 20000, windowsHide: true });
      info.compiler = /^jdk\.compiler@/m.test(mods.stdout || '');
    }
  } catch (err) {
    info.error = err.code === 'ENOENT' ? `${bin} not found` : err.message;
  }
  infoCache.set(bin, info);
  return info;
}

// Pick the best JDK without modifying user JAVA_HOME / PATH:
// 1. Explicit ARW_JAVA_HOME always wins (no fallback if invalid).
// 2. Otherwise use `java` on PATH when it is >= 11, has jdk.compiler, and meets projectJavaLevel.
// 3. Otherwise auto-pick a suitable installed JDK via host-env.findJdks() (smallest >= level, or newest >= 11).
function resolveJava({ cwd = null, requiredLevel = null, env = process.env, findJdks = null, probe = probeJavaBin } = {}) {
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  const explicitHome = env && env.ARW_JAVA_HOME ? String(env.ARW_JAVA_HOME).trim() : '';
  if (explicitHome) {
    return { ...probe(path.join(explicitHome, 'bin', exe)), home: explicitHome, source: 'ARW_JAVA_HOME' };
  }
  const pathInfo = probe('java');
  const pathUsable = Boolean(pathInfo.version >= 11 && pathInfo.compiler);
  const rawLevel = requiredLevel != null ? Number(requiredLevel) : (cwd ? projectJavaLevel(cwd) : null);
  const level = rawLevel != null && Number.isFinite(rawLevel) && rawLevel > 0 ? rawLevel : null;
  const needsUpgrade = !pathUsable || (level != null && pathInfo.version < level);

  if (needsUpgrade) {
    // Lazy require inside function: host-env imports projectJavaLevel from this module.
    const jdks = (typeof findJdks === 'function' ? findJdks() : require('./host-env').findJdks({ env })) || [];
    const eligible = jdks.filter((j) => j && j.home && Number(j.version) >= 11);
    let ordered = [];
    if (level != null) {
      const matching = eligible.filter((j) => j.version >= Math.max(11, level)).sort((a, b) => a.version - b.version);
      if (matching.length) ordered = matching;
      else if (!pathUsable) ordered = [...eligible].sort((a, b) => b.version - a.version);
    } else {
      ordered = [...eligible].sort((a, b) => b.version - a.version);
    }
    for (const cand of ordered) {
      const info = probe(path.join(cand.home, 'bin', exe));
      if (info.version >= 11 && info.compiler) {
        return { ...info, home: cand.home, source: 'auto' };
      }
    }
  }
  return { ...pathInfo, home: null, source: 'PATH' };
}

// The java launcher to use: ARW_JAVA_HOME/bin/java, else auto-picked JDK, else `java` on PATH.
function javaBin(opts = {}) {
  return resolveJava(opts).bin;
}

// { bin, version (major) | null, compiler (has jdk.compiler), error, home, source }.
function javaInfo(opts = {}) {
  return resolveJava(opts);
}

// Major version if this JDK can run the indexer (11+ with javac), else null.
function javaVersion(opts = {}) {
  const i = javaInfo(opts);
  return i.version >= 11 && i.compiler ? i.version : null;
}

function enabled(opts = {}) {
  const env = (opts && opts.env) || process.env;
  return env.ARW_JAVA_AST !== 'off' && javaVersion(opts) != null;
}

// The Java language level a project builds with, from pom.xml or Gradle
// files (maven.compiler.release/source, <release>, sourceCompatibility,
// toolchain languageVersion). null when it cannot be told.
function projectJavaLevel(dir) {
  const read = (f) => {
    try {
      return fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      return '';
    }
  };
  const num = (v) => {
    const m = /^(?:1\.)?(\d+)/.exec(String(v).trim());
    return m ? Number(m[1]) : null;
  };
  const pom = read('pom.xml');
  for (const re of [/<maven\.compiler\.release>\s*([\d.]+)/, /<release>\s*([\d.]+)\s*<\/release>/, /<maven\.compiler\.source>\s*([\d.]+)/, /<source>\s*([\d.]+)\s*<\/source>/, /<java\.version>\s*([\d.]+)/]) {
    const m = re.exec(pom);
    if (m) return num(m[1]);
  }
  const gradle = read('build.gradle') + read('build.gradle.kts');
  for (const re of [/languageVersion\s*(?:=|\.set\()\s*JavaLanguageVersion\.of\(\s*(\d+)/, /sourceCompatibility\s*=\s*(?:JavaVersion\.VERSION_)?['"]?([\d._]+)/]) {
    const m = re.exec(gradle);
    if (m) return num(m[1].replace(/_/g, '.'));
  }
  return null;
}

function indexerHash() {
  if (!memoIndexerHash) memoIndexerHash = sha256(fs.readFileSync(INDEXER));
  return memoIndexerHash;
}

function javaAstCacheDir(env = process.env) {
  const runsDir = env && env.ARW_RUNS_DIR ? path.resolve(env.ARW_RUNS_DIR) : path.join(ROOT, 'runs');
  return path.join(runsDir, 'cache', 'java-ast');
}

function astCacheKey(cwd, files, classpath, env = process.env, jdkVer = null) {
  if (!cwd || (env && env.ARW_INDEX_CACHE === 'off')) return null;
  try {
    const dirty = git.dirtyFiles(cwd);
    for (const f of files) if (dirty.has(f)) return null;
    const tree = git.treeEntries(cwd, 'HEAD');
    const entries = [];
    for (const f of [...files].sort()) {
      const e = tree.get(f);
      if (!e || !e.sha) return null;
      entries.push(`${f}:${e.sha}`);
    }
    const ver = jdkVer || javaVersion({ cwd, env }) || 0;
    return sha256(`v3|jdk=${ver}|idx=${indexerHash()}|cp=${classpath || ''}\n${entries.join('\n')}`).slice(0, 24);
  } catch {
    return null;
  }
}

const LIMITS = {
  // N2 scoped high-water mark: 516925800 bytes, 1352527 rows, 1250796 IR.
  bytes: 576 * 1024 * 1024, record: 2 * 1024 * 1024, chunk: 65536,
  rows: 1600000, ir: 1450000, cache: 32 * 1024 * 1024,
};

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

// Heap pressure is a backstop in addition to deterministic input limits.
// Keep headroom for the structural graph and a possible scoped retry.
function checkHeap() {
  const { heap_size_limit, used_heap_size } = require('node:v8').getHeapStatistics();
  if (used_heap_size > heap_size_limit * 0.85) fail('HEAP_LIMIT');
}

// Split on bytes so a chunk boundary never splits a decoded character.
function readRecords(file, consume, limits) {
  const cap = { ...LIMITS, ...limits };
  const bytes = fs.statSync(file).size;
  if (bytes > cap.bytes) fail('OUTPUT_LIMIT');
  const buf = Buffer.allocUnsafe(cap.chunk);
  const line = Buffer.allocUnsafe(cap.record);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let length = 0, rows = 0, ir = 0, total = 0;
  function emit() {
    if (length && line[length - 1] === 13) length--;
    if (!length) return;
    if (++rows > cap.rows) fail('ROW_LIMIT');
    if (rows % 8192 === 0) checkHeap();
    let x;
    try { x = JSON.parse(decoder.decode(line.subarray(0, length))); }
    catch { fail('INVALID_RECORD'); }
    if (!['ir','call','type','parse_error','causal','fact'].includes(x?.k)) fail('INVALID_RECORD');
    if (x.k === 'ir' && ++ir > cap.ir) fail('IR_LIMIT');
    consume(x);
    length = 0;
  }
  const fd = fs.openSync(file, 'r');
  try {
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null));) {
      total += n;
      if (total > cap.bytes) fail('OUTPUT_LIMIT');
      for (let start = 0; start < n;) {
        const lf = buf.subarray(0, n).indexOf(10, start);
        const end = lf < 0 ? n : lf;
        if (length + end - start > cap.record) fail('RECORD_LIMIT');
        length += buf.copy(line, length, start, end);
        if (lf >= 0) emit();
        start = end + 1;
      }
    }
    emit();
    if (total !== bytes) fail('INCOMPLETE_OUTPUT');
    return { stdout_bytes: total, rows, ir_rows: ir };
  } finally { fs.closeSync(fd); }
}

function diagnostics(file) {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(16384);
  let tail = '', incomplete = false;
  try {
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null));) {
      const text = tail + buf.toString('utf8', 0, n);
      if (/^analyze:/m.test(text)) incomplete = true;
      tail = text.slice(-16384);
    }
    return { incomplete };
  } finally { fs.closeSync(fd); }
}

function readAstCache(cacheFile, { cache = LIMITS.cache } = {}) {
  if (!cacheFile) return null;
  try {
    if (fs.statSync(cacheFile).size > cache) return null;
    const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(cacheFile), { maxOutputLength: cache }).toString('utf8'));
    if (raw?.v !== 2 || !['types','calls','parseErrors','ambiguous'].every(k => Array.isArray(raw[k]))) return null;
    if (raw.calls.some(pair => !Array.isArray(pair?.[1]) || pair[1].some(c => !c?.name))) return null;
    if (raw.types.some(pair => !Array.isArray(pair?.[1]?.supers))) return null;
    const { types, calls, ambiguous, parseErrors, facts, causal, analysis } = raw;
    return { types: new Map(types), calls: new Map(calls), ambiguous: new Set(ambiguous), parseErrors, facts, causal, analysis };
  } catch { return null; }
}

// Encode incrementally, including nested program and per-method arrays.
function writeAstCache(cacheFile, graph, { cache = LIMITS.cache } = {}) {
  if (!cacheFile || !graph) return;
  const tmp = cacheFile + '.' + require('node:crypto').randomUUID() + '.tmp';
  try {
    const chunks = [];
    let size = 0, pending = '';
    function append(s) {
      size += Buffer.byteLength(s);
      if (size > cache) fail('CACHE_SKIPPED_SIZE');
      pending += s;
      if (pending.length >= 65536) { chunks.push(Buffer.from(pending)); pending = ''; }
    }
    function encode(x, depth = 0) {
      if (depth > 128) fail('CACHE_SKIPPED_SIZE');
      if (!x || typeof x !== 'object') {
        if (typeof x === 'string' && x.length > cache - size) fail('CACHE_SKIPPED_SIZE');
        return append(JSON.stringify(x) ?? 'null');
      }
      const list = Array.isArray(x) || x instanceof Set || x instanceof Map;
      append(list ? '[' : '{');
      let first = true;
      for (const k of list ? x : Object.keys(x)) {
        if (!list && x[k] === undefined) continue;
        if (!first) append(',');
        first = false;
        if (!list) { append(JSON.stringify(k)); append(':'); }
        encode(list ? k : x[k], depth + 1);
      }
      append(list ? ']' : '}');
    }
    const { types, calls, causal, analysis, facts, parseErrors = [], ambiguous = [] } = graph;
    encode({ v: 2, types, calls, causal, analysis, facts, parseErrors, ambiguous });
    chunks.push(Buffer.from(pending));
    const gz = zlib.gzipSync(Buffer.concat(chunks), { level: 1 });
    if (gz.length > cache) fail('CACHE_SKIPPED_SIZE');
    ensureDir(path.dirname(cacheFile));
    fs.writeFileSync(tmp, gz, {flag:'wx'});
    fs.renameSync(tmp, cacheFile);
  } catch (e) {
    return e.code === 'CACHE_SKIPPED_SIZE' ? e.code : 'CACHE_WRITE_FAILED';
  } finally {
    try { fs.rmSync(tmp, {force:true}); } catch { /* best effort */ }
  }
}

// Select the PR closure for proactive scoping and full-analysis recovery.
function selectScopedJavaFiles({ indexes = [], changedFiles = [], changedDecls = [], graphCtx = null, maxFiles = 1500 } = {}) {
  const cap = Math.max(50, Number(maxFiles) || 1500);
  const javaByPath = new Map();
  const javaByType = new Map();
  const javaByPkg = new Map();
  for (const idx of indexes || []) {
    if (!idx || idx.lang !== 'java' || !idx.path) continue;
    javaByPath.set(idx.path, idx);
    for (const t of idx.types || []) {
      if (!javaByType.has(t.name)) javaByType.set(t.name, []);
      javaByType.get(t.name).push(idx.path);
    }
    if (idx.pkg) {
      if (!javaByPkg.has(idx.pkg)) javaByPkg.set(idx.pkg, []);
      javaByPkg.get(idx.pkg).push(idx.path);
    }
  }
  const selected = new Set();
  const addFile = (p) => {
    if (!p || selected.size >= cap || !javaByPath.has(p) || selected.has(p)) return false;
    selected.add(p);
    return true;
  };
  const addTypeFiles = (typeName, prodOnly = false) => {
    for (const p of javaByType.get(typeName) || []) {
      if (prodOnly && TEST_JAVA_RE.test(p)) continue;
      addFile(p);
    }
  };

  const seeds = [];
  for (const p of changedFiles || []) {
    if (addFile(p)) seeds.push(javaByPath.get(p));
  }
  for (const d of changedDecls || []) {
    if (d && d.path && addFile(d.path)) seeds.push(javaByPath.get(d.path));
  }

  // 1-hop imports + supers + field types from seed files
  for (const idx of seeds) {
    if (!idx) continue;
    for (const imp of idx.imports || []) {
      if (imp.endsWith('.*')) {
        const pkg = imp.slice(0, -2);
        for (const p of (javaByPkg.get(pkg) || []).slice(0, 25)) {
          if (!TEST_JAVA_RE.test(p)) addFile(p);
        }
      } else {
        const simple = imp.split('.').pop();
        addTypeFiles(simple, true);
      }
    }
    if (idx.pkg) {
      for (const p of (javaByPkg.get(idx.pkg) || []).slice(0, 25)) addFile(p);
    }
    for (const t of idx.types || []) {
      for (const s of t.supers || []) addTypeFiles(s, true);
      if (graphCtx && graphCtx.hierarchyMaps) {
        for (const sub of graphCtx.hierarchyMaps.concreteSubtypes.get(t.name) || []) addTypeFiles(sub, true);
      }
    }
    if (idx.vars instanceof Map) {
      for (const typeSet of idx.vars.values()) {
        for (const tn of typeSet) addTypeFiles(tn, true);
      }
    }
  }

  // 2. Inverted-index caller candidates of changed declarations (prod first, then tests)
  if (graphCtx && graphCtx.inverted) {
    const names = [...new Set((changedDecls || []).flatMap((d) => [d.name, d.owner]).filter(Boolean))];
    if (typeof graphCtx.inverted.prefetch === 'function') graphCtx.inverted.prefetch(names);
    const prodCands = [];
    const testCands = [];
    for (const name of names) {
      for (const idx of graphCtx.inverted.lookup(name) || []) {
        if (!idx || idx.lang !== 'java' || !idx.path || selected.has(idx.path)) continue;
        if (TEST_JAVA_RE.test(idx.path)) testCands.push(idx.path);
        else prodCands.push(idx.path);
      }
    }
    for (const p of prodCands) if (!addFile(p) && selected.size >= cap) break;
    for (const p of testCands) if (!addFile(p) && selected.size >= cap) break;
  }

  return { files: [...selected], totalJava: javaByPath.size, scoped: javaByPath.size > selected.size };
}

// { types: Map(fqn -> { supers, file, line }), calls: Map('file:line' -> [{ name, owner, params, in }]), ms, cached, jdkVersion, jdkSource, jdkHome } or { error }.
function javaCallGraph(cwd, files, options = {}) {
  const warnings = [];
  const fds = new Set();
  let dir;
  function close() {
    for (const fd of fds) {
      try { fs.closeSync(fd); fds.delete(fd); }
      catch { warnings.push('FD_CLOSE_FAILED'); }
    }
  }
  try {
    const result = extract(cwd, files, options, () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-javaidx-'));
      return dir;
    }, fds, close);
    return { ...result, warnings };
  } catch (e) {
    const message = e?.path ? 'Java index I/O failed (' + e.code + ')' : String(e?.message || e).slice(0,300);
    return { error: message, code: e?.code || 'JAVAC_FAILED', warnings };
  } finally {
    close();
    if (dir) {
      try { fs.rmSync(dir, {recursive:true,force:true,maxRetries:5,retryDelay:100}); }
      catch { warnings.push('TEMP_CLEANUP_FAILED'); }
    }
  }
}

function extract(cwd, files, { limits = {}, classpath = process.env.ARW_JAVA_CLASSPATH || '', timeoutMs = envInt('ARW_JAVA_AST_TIMEOUT_MS', 180000), env = process.env, findJdks = null }, makeDir, fds, close) {
  if (!files.length) return { types: new Map(), calls: new Map(), parseErrors: [], ambiguous: new Set(), ms: 0, cached: false };
  if (files.length > envInt('ARW_JAVA_AST_MAX_FILES', 8000)) return { code:'FILE_LIMIT', error: `${files.length} Java files is above ARW_JAVA_AST_MAX_FILES` };
  const jdk = resolveJava({ cwd, env, findJdks });
  if (!(jdk.version >= 11 && jdk.compiler)) return { code: 'JDK_UNAVAILABLE', error: jdk.error || 'JDK 11+ with javac not found' };
  const started = Date.now();
  const { level, enabled: withFacts, causal: withCausal } = require('./java-capabilities').features(env);
  const advanced = level !== 'legacy';
  if (advanced) {
    files = [...new Set(files)].sort();
  }
  let key = astCacheKey(cwd, files, classpath, env, jdk.version);
  if (advanced && key) {
    // A directory, wildcard or manifest can add transitive inputs. Disable
    // reuse when we cannot establish their full content fingerprint.
    if (classpath) key = null;
    else try {
      const binary = fs.realpathSync(path.isAbsolute(jdk.bin) ? jdk.bin :
        process.env.PATH.split(path.delimiter).map(dir=>path.join(dir,process.platform==='win32'?'java.exe':'java')).find(p=>fs.existsSync(p)));
      const release = fs.readFileSync(path.resolve(binary,'../../release'),'utf8');
      key = sha256(JSON.stringify([key,level,binary,release,require('./freeze').toolDigest()]));
    } catch { key = null; }
  }
  const cacheFile = key ? path.join(javaAstCacheDir(env), key + (withCausal ? '.causal' : withFacts ? '.facts' : '') + '.json.gz') : null;
  if (cacheFile) {
    const cached = readAstCache(cacheFile, limits);
    const valid = !advanced || (cached?.analysis?.level===level && cached.analysis.version===1 &&
      ['facts','edges','summaries','gaps'].every(k=>Array.isArray(cached.analysis[k])));
    if (cached && valid) return { ...cached, ...(advanced?{files}:{}), ms: Date.now() - started, cached: true, jdkVersion: jdk.version, jdkSource: jdk.source, jdkHome: jdk.home || null };
  }
  const dir = makeDir();
  const list = path.join(dir, 'files.txt');
  fs.writeFileSync(list, files.join('\n') + '\n');
  const output = path.join(dir, 'stdout.jsonl'), errors = path.join(dir, 'stderr.txt');
  for (const file of [output, errors]) fds.add(fs.openSync(file, 'wx'));
  const opts = [withFacts || advanced ? 'facts' : 'off', withCausal ? 'causal' : 'off',
    advanced ? 'semantic' : 'off', String(limits.bytes ?? LIMITS.bytes)];
  const r = spawnSync(jdk.bin, [INDEXER, cwd, list, classpath, ...opts], {
    cwd, stdio: ['ignore', ...fds], timeout: timeoutMs, windowsHide: true,
  });
  close();
  if (r.error) throw r.error;
  if (r.status === 42) return {error:'OUTPUT_LIMIT', code:'OUTPUT_LIMIT', metrics:{stdout_bytes:fs.statSync(output).size}};
  if (r.status === 43) fail('OUTPUT_WRITE_FAILED');
  const stderr = diagnostics(errors);
  if (r.status !== 0) return { error: 'javac exit ' + r.status, code:'JAVAC_EXIT' };
  const types = new Map();
  const calls = new Map();
  const parseErrors = [];
  const facts = [], causal = [], rows = [];
  // A fully qualified name declared in two files (two modules, or Java 8 and
  // 11 variants of one API): javac kept one of them, so its answers for that
  // name cannot be trusted.
  const ambiguous = new Set();
  const metrics = readRecords(output, x => {
    if (x.k === 'parse_error') parseErrors.push({ file: x.file, line: x.line, msg: x.msg });
    else if (x.k === 'causal') causal.push(x);
    else if (x.k === 'ir') {
      // Rows from one method repeat long qualified symbols and paths.
      // Reuse adjacent strings without an unbounded intern table.
      const previous = rows.at(-1);
      if (previous && x.file === previous.file) {
        x.file = previous.file;
        if (x.method === previous.method) x.method = previous.method;
      }
      rows.push(x);
    }
    else if (x.k === 'fact') facts.push(x);
    else if (x.k === 'type') {
      if (types.has(x.fqn) && types.get(x.fqn).file !== x.file) ambiguous.add(x.fqn);
      types.set(x.fqn, { supers: x.supers, file: x.file, line: x.line });
    } else if (x.k === 'call') {
      const key2 = `${x.file}:${x.line}`;
      if (!calls.has(key2)) calls.set(key2, []);
      calls.get(key2).push({ name: x.name, owner: x.owner, params: x.params, in: x.in });
    }
  }, limits);
  const res = { metrics, types, calls, parseErrors, ambiguous, ms: Date.now() - started, cached: false, jdkVersion: jdk.version, jdkSource: jdk.source, jdkHome: jdk.home || null };
  if (withCausal) res.causal = causal;
  if (withFacts) res.facts = facts;
  if (advanced) {
    res.files = files;
    try {
      checkHeap();
      res.analysis = require('./java-analysis').analyze(rows, level,
        new Set(parseErrors.map(e => e.file)), ambiguous, 'head', checkHeap);
      if (stderr.incomplete) res.analysis.gaps.push('javac attribution incomplete');
    } catch (e) {
      if (e.code === 'HEAP_LIMIT') throw e;
      return { error: 'Semantic analysis failed: ' + e.message, code: 'SEMANTIC_FAILED', metrics };
    }
    res.ms = Date.now()-started;
  }
  if (cacheFile && key) {
    const warning = writeAstCache(cacheFile, res, limits);
    if (warning) res.cache_warning = warning;
  }
  return res;
}

// Is `fqn` the same as, or a subtype of, `ancestor` in the javac hierarchy?
function isSubtypeFqn(graph, fqn, ancestor) {
  const seen = new Set();
  const stack = [fqn];
  while (stack.length) {
    const t = stack.pop();
    if (t === ancestor) return true;
    if (seen.has(t)) continue;
    seen.add(t);
    for (const s of (graph.types.get(t) || { supers: [] }).supers) stack.push(s);
  }
  return false;
}

// The javac name of a type the structural index knows by simple name in a file.
function fqnOf(graph, file, simpleName) {
  for (const [fqn, t] of graph.types) if (t.file === file && (fqn === simpleName || fqn.endsWith(`.${simpleName}`))) return graph.ambiguous && graph.ambiguous.has(fqn) ? null : fqn;
  return null;
}

module.exports = { readRecords, readAstCache, writeAstCache, enabled, javaBin, javaInfo, javaVersion, resolveJava, projectJavaLevel, javaCallGraph, selectScopedJavaFiles, isSubtypeFqn, fqnOf, INDEXER };
