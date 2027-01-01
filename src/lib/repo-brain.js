'use strict';
// Incremental Persistent Repo Brain (A7-Brain):
// Content-addressed symbol, flag, return-type, and posting-list store keyed by
// repository, indexer digest and a path-specific blob key. The legacy
// blob_sha column holds this cache key. Full source text stays outside the cache.
// Backends:
//   - sqlite: Node 22+ built-in `node:sqlite` (WAL + batched transactions)
//   - pack:   zero-dependency gzipped compact JSON pack fallback (Node 20+)
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { ROOT, sha256, ensureDir } = require('./util');
const git = require('./git');

const BRAIN_SCHEMA_VERSION = '2';
const INDEXER_FILES = ['impact.js', 'polyglot-index.js', 'graph/graph-index.js', 'repo-brain.js'];
const MAX_TOKENS_PER_FILE = 1500;

const ENTRYPOINT_HINT_RE = /@(?:Path|GET|POST|PUT|DELETE|PATCH|RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|KafkaListener|RabbitListener|JmsListener|EventListener|Scheduled)\b/;
const EVENT_ENTRY_RE = /@(KafkaListener|RabbitListener|JmsListener|SqsListener|EventListener|StreamListener|app\.task|shared_task)\b/;
const GUARD_HINT_RE = /SecurityFilterChain|HttpSecurity|@EnableMethodSecurity|@EnableWebSecurity|@(?:Rest)?ControllerAdvice\b|(?:app|router)\.use\s*\(|APP_GUARD|useGlobalGuards|useGlobalFilters|APIRouter\s*\(|add_middleware\s*\(|MIDDLEWARE\s*=|DEFAULT_PERMISSION_CLASSES/;
const EXC_ADVICE_RE = /@(?:Rest)?ControllerAdvice\b|@ExceptionHandler\b|@(?:app\.)?exception_handler\b|\(\s*err\s*,\s*req\s*,\s*res\s*,\s*next\s*\)/;
const DOMAIN_PATH_RE = /(?:^|\/)(?:domain|entit(?:y|ies)|models?|dto|dtos?|schemas?|vo|persistence|entity)\//i;
const ENTITY_ANNOT_RE = /@(?:Entity|Table|Document|MappedSuperclass|Embeddable|dataclass|BaseModel)\b|\bclass\s+\w+\s*\(\s*(?:models\.Model|BaseModel|SQLModel|Base)\b/;
const CONTROLLER_PATH_RE = /(?:^|\/)(?:web\/rest|controllers?|resources?|routes?|handlers?|endpoints?|api)\//i;
const CONTROLLER_ANNOT_RE = /@(?:Rest)?Controller\b|@RequestMapping\b|@Path\(|@(?:app|router|bp|blueprint)\.(?:route|get|post|put|patch|delete)\b/;
const WRITE_HINT_RE = /\.(?:save|saveAll|saveAndFlush|saveOrUpdate|delete|deleteBy\w*|update|insert|persist|merge|create|import|remove|validate|setStatus|transition)\s*\(/;

const STOP_TOKENS = new Set([
  'public', 'private', 'protected', 'static', 'final', 'void', 'return', 'import', 'package',
  'class', 'interface', 'enum', 'record', 'extends', 'implements', 'throws', 'new', 'throw',
  'else', 'for', 'while', 'switch', 'case', 'catch', 'try', 'finally', 'const', 'let', 'var',
  'function', 'async', 'await', 'export', 'default', 'from', 'true', 'false', 'null', 'undefined',
  'this', 'super', 'self', 'def', 'None', 'True', 'False', 'Override', 'int', 'boolean', 'long',
  'double', 'float', 'char', 'byte', 'short',
]);

let memoIndexerKey = null;
let cachedSqliteCtor;

function detectSqliteCtor() {
  if (cachedSqliteCtor !== undefined) return cachedSqliteCtor;
  try {
    const mod = require('node:sqlite');
    cachedSqliteCtor = mod && typeof mod.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    cachedSqliteCtor = null;
  }
  return cachedSqliteCtor;
}

function backendMode(env = process.env) {
  const pref = String((env && env.ARW_BRAIN_BACKEND) || 'auto').trim().toLowerCase();
  if (pref === 'pack') return 'pack';
  if (pref === 'sqlite') return detectSqliteCtor() ? 'sqlite' : 'pack';
  return detectSqliteCtor() ? 'sqlite' : 'pack';
}

function indexerDigest(overrideDigest = null) {
  if (overrideDigest) return sha256(`v${BRAIN_SCHEMA_VERSION}:${overrideDigest}`).slice(0, 16);
  if (!memoIndexerKey) {
    const parts = [`v${BRAIN_SCHEMA_VERSION}`];
    for (const rel of INDEXER_FILES) {
      const full = path.join(ROOT, 'src', 'lib', rel);
      if (fs.existsSync(full)) parts.push(`${rel}\0${sha256(fs.readFileSync(full))}`);
    }
    memoIndexerKey = sha256(parts.join('\n')).slice(0, 16);
  }
  return memoIndexerKey;
}

function brainRoot(env = process.env) {
  const runsDir = env && env.ARW_RUNS_DIR ? path.resolve(env.ARW_RUNS_DIR) : path.join(ROOT, 'runs');
  return path.join(runsDir, 'cache', 'brain');
}

function extractTokens(strippedText) {
  if (!strippedText) return [];
  const seen = new Set();
  const re = /[A-Za-z_$][\w$]{2,}/g;
  let m;
  while ((m = re.exec(strippedText)) !== null) {
    const tok = m[0];
    if (STOP_TOKENS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    if (seen.size >= MAX_TOKENS_PER_FILE) break;
  }
  return [...seen];
}

function extractFlags(rel, strippedText) {
  const p = String(rel || '').replace(/\\/g, '/');
  const s = strippedText || '';
  return {
    entry: ENTRYPOINT_HINT_RE.test(s),
    event: EVENT_ENTRY_RE.test(s),
    guard: GUARD_HINT_RE.test(s),
    exc_advice: EXC_ADVICE_RE.test(s),
    domain: DOMAIN_PATH_RE.test(p) || ENTITY_ANNOT_RE.test(s),
    controller: CONTROLLER_PATH_RE.test(p) || CONTROLLER_ANNOT_RE.test(s),
    write: WRITE_HINT_RE.test(s),
  };
}

function extractReturnTypesForFile(idx) {
  if (!idx || !idx.text) return [];
  const types = idx.types || [];
  if (!types.length && !(idx.methods || []).length) return [];
  const MODIFIERS = new Set([
    'public', 'private', 'protected', 'static', 'final', 'abstract', 'default',
    'synchronized', 'native', 'strictfp', 'transient', 'volatile', 'override',
    'async', 'suspend', 'inline', 'operator', 'infix', 'tailrec', 'open',
  ]);
  const NON_TYPES = new Set([
    'void', 'return', 'new', 'throw', 'else', 'if', 'for', 'while', 'switch',
    'case', 'catch', 'class', 'interface', 'enum', 'record', 'extends', 'implements',
    'throws', 'import', 'package', 'var', 'val', 'let', 'const', 'def', 'fn', 'func', 'fun',
  ]);
  const WRAPPER_TYPES = new Set(['Optional', 'CompletableFuture', 'Future', 'Mono', 'Flux', 'Supplier', 'Provider']);
  const parseTypeToken = (rawType) => {
    if (!rawType) return [];
    const trimmed = String(rawType).trim().replace(/\[\s*\]/g, '');
    const gen = /^([A-Za-z_$][\w$.]*)\s*<\s*([^<>]+)\s*>$/.exec(trimmed);
    if (gen) {
      const outer = gen[1].split('.').pop();
      const inner = gen[2].trim().split(/[,\s]+/)[0].split('.').pop();
      const res = [];
      if (/^[A-Z][\w$]*$/.test(outer) && !NON_TYPES.has(outer)) res.push(outer);
      if (WRAPPER_TYPES.has(outer) && /^[A-Z][\w$]*$/.test(inner) && !NON_TYPES.has(inner)) res.push(inner);
      return res;
    }
    const simple = trimmed.split('.').pop();
    if (/^[A-Z][\w$]*$/.test(simple) && !NON_TYPES.has(simple) && !MODIFIERS.has(simple)) return [simple];
    return [];
  };

  let nl = null;
  const lineOfOffset = (pos) => {
    if (!nl) {
      nl = [0];
      for (let i = idx.text.indexOf('\n'); i >= 0; i = idx.text.indexOf('\n', i + 1)) nl.push(i + 1);
    }
    let lo = 0;
    let hi = nl.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (nl[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const ownerAt = (line) => {
    let best = null;
    for (const t of types) {
      if (t.start <= line && line <= t.end && (!best || t.start > best.start)) best = t;
    }
    return best ? best.name : null;
  };

  const out = [];
  const seen = new Set();
  const pushRet = (owner, method, rt) => {
    const k = `${owner || ''}\0${method}\0${rt}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push([owner || '', method, rt]);
    }
  };

  if (idx.lang === 'java' || idx.lang === 'kotlin') {
    const javaBodyDeclRe = /(?:^|[\n;{])\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:(?:public|protected|private|static|final|abstract|default|synchronized|native|strictfp)\s+)*(?:<[^<>\n]+>\s+)?([A-Z][\w$.]*(?:\s*<[^<>\n]+>)?(?:\s*\[\s*\])*)\s+([a-z_$][\w$]*)\s*\(/g;
    const javaIfaceSigRe = /(?:^|[;{}])\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:(?:public|protected|private|default|abstract|static)\s+)*(?:<[^<>\n]+>\s+)?([A-Z][\w$.]*(?:\s*<[^<>\n]+>)?(?:\s*\[\s*\])*)\s+([a-z_$][\w$]*)\s*\([^()]*\)\s*(?:throws\s+[\w\s,.$]+)?\s*;/g;
    const hasIface = types.some((t) => t.kind === 'interface');
    const re = hasIface ? javaIfaceSigRe : javaBodyDeclRe;
    let hm;
    while ((hm = re.exec(idx.text)) !== null) {
      const mname = hm[2];
      if (!mname || NON_TYPES.has(mname) || MODIFIERS.has(mname)) continue;
      const owner = types.length === 1 ? types[0].name : ownerAt(lineOfOffset(hm.index + hm[0].length - 1));
      for (const rt of parseTypeToken(hm[1])) pushRet(owner, mname, rt);
    }
    if (hasIface && (idx.methods || []).length) {
      let bm;
      while ((bm = javaBodyDeclRe.exec(idx.text)) !== null) {
        const mname = bm[2];
        if (!mname || NON_TYPES.has(mname) || MODIFIERS.has(mname)) continue;
        const owner = types.length === 1 ? types[0].name : ownerAt(lineOfOffset(bm.index + bm[0].length - 1));
        for (const rt of parseTypeToken(bm[1])) pushRet(owner, mname, rt);
      }
    }
  } else if (idx.lang === 'typescript' || idx.lang === 'python') {
    const re = idx.lang === 'typescript'
      ? /(?:function\s+|(?:public|private|protected|async|static|\s)*)([a-z_$][\w$]*)\s*\([^()]*\)\s*:\s*([A-Z][\w$]*)/g
      : /def\s+([a-z_]\w*)\s*\([^()]*\)\s*->\s*([A-Z]\w*)/g;
    let hm;
    while ((hm = re.exec(idx.text)) !== null) {
      const owner = types.length === 1 ? types[0].name : ownerAt(lineOfOffset(hm.index));
      for (const rt of parseTypeToken(hm[2])) pushRet(owner, hm[1], rt);
    }
  }
  return out;
}

function compactRecord(idx, { flags = null, returnTypes = null } = {}) {
  if (!idx || typeof idx !== 'object') return null;
  const out = {
    lang: idx.lang,
    pkg: idx.pkg || '',
    module: idx.module || '',
    imports: idx.imports || [],
    types: idx.types || [],
    methods: idx.methods || [],
    fields: idx.fields || [],
    vars: idx.vars instanceof Map ? [...idx.vars.entries()].map(([k, v]) => [k, [...v]]) : (Array.isArray(idx.vars) ? idx.vars : []),
    return_types: returnTypes || idx.return_types || [],
    flags: flags || idx.flags || null,
  };
  return out;
}

function stripByLang(lang, raw) {
  if (raw == null) return '';
  if (lang === 'java' || lang === 'python') {
    const impact = require('./impact');
    return lang === 'java' ? impact.stripJava(raw) : impact.stripPython(raw);
  }
  const polyglot = require('./polyglot-index');
  if (lang === 'typescript' || lang === 'javascript') return polyglot.stripCLike(raw, { backtick: 'template' });
  if (lang === 'go') return polyglot.stripCLike(raw, { backtick: 'raw' });
  if (lang === 'kotlin' || lang === 'swift') return polyglot.stripCLike(raw, { nestedComments: true });
  if (lang === 'rust') return polyglot.stripCLike(raw, { backtick: 'rust', nestedComments: true });
  return raw;
}

function attachLazyText(idx, blobRef, initialText = null) {
  if (!idx || typeof idx !== 'object') return idx;
  let cached = typeof initialText === 'string' ? initialText : null;
  let hydrated = cached !== null;
  Object.defineProperty(idx, '_blobRef', {
    value: blobRef || null,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(idx, '_hydrated', {
    enumerable: false,
    configurable: true,
    get() {
      return hydrated;
    },
    set(val) {
      hydrated = Boolean(val);
    },
  });
  Object.defineProperty(idx, 'text', {
    enumerable: true,
    configurable: true,
    get() {
      if (cached !== null) return cached;
      hydrated = true;
      if (!idx._blobRef || !idx._blobRef.cwd || !idx._blobRef.rel) {
        cached = '';
        return cached;
      }
      let raw = null;
      try {
        raw = idx._blobRef.rev
          ? git.showFile(idx._blobRef.cwd, idx._blobRef.rev, idx._blobRef.rel)
          : fs.readFileSync(path.join(idx._blobRef.cwd, idx._blobRef.rel), 'utf8');
      } catch {
        raw = null;
      }
      cached = raw != null ? stripByLang(idx.lang, raw) : '';
      return cached;
    },
    set(val) {
      cached = val;
      hydrated = typeof val === 'string';
    },
  });
  return idx;
}

function hydrateIndex(raw, relPath, blobRef, initialText = null) {
  if (!raw || typeof raw !== 'object') return null;
  const vars = Array.isArray(raw.vars)
    ? new Map(raw.vars.map(([k, v]) => [k, new Set(Array.isArray(v) ? v : [])]))
    : (raw.vars instanceof Map ? raw.vars : new Map());
  const out = {
    lang: raw.lang,
    path: relPath || raw.path,
    pkg: raw.pkg || '',
    module: raw.module || '',
    imports: raw.imports || [],
    types: raw.types || [],
    methods: raw.methods || [],
    fields: raw.fields || [],
    vars,
    return_types: raw.return_types || [],
    flags: raw.flags || null,
  };
  return attachLazyText(out, blobRef, initialText);
}

// Batch-hydrate `idx.text` for a candidate subset (only reading unhydrated blobs via ONE git cat-file call).
function hydrateTexts(candidates, { cwd = null, rev = 'HEAD', prefetch = false } = {}) {
  const bySource = new Map();
  for (const idx of candidates || []) {
    if (!idx || !idx._blobRef) continue;
    // Probe backing state via descriptor or skip if raw _blobRef already hydrated via explicit set.
    if (idx._hydrated) continue;
    const ref = idx._blobRef;
    const srcCwd = ref.cwd || cwd;
    const srcRev = ref.rev || rev;
    if (!srcCwd || !ref.rel) continue;
    const k = `${srcCwd}\0${srcRev}`;
    if (!bySource.has(k)) bySource.set(k, { cwd: srcCwd, rev: srcRev, list: [] });
    bySource.get(k).list.push(idx);
  }
  for (const { cwd: srcCwd, rev: srcRev, list } of bySource.values()) {
    const rels = [...new Set(list.map((x) => x._blobRef.rel))];
    let blobs = new Map();
    try {
      blobs = (prefetch
        ? git.readBlobs(srcCwd, srcRev, rels, 16 * 1024 * 1024, { bounded: true })
        : git.readBlobs(srcCwd, srcRev, rels)) || new Map();
    } catch {
      blobs = new Map();
    }
    for (const idx of list) {
      const raw = blobs.get(idx._blobRef.rel);
      if (typeof raw === 'string') {
        idx.text = stripByLang(idx.lang, raw);
      }
    }
  }
}

function repoHash(repoId) {
  return sha256(String(repoId || 'default')).slice(0, 16);
}

const BUSY_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  try {
    Atomics.wait(BUSY_SLEEP_BUF, 0, 0, ms);
  } catch {
    /* ignore */
  }
}

function withBusyRetry(fn, attempts = 6) {
  let delay = 25;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return fn();
    } catch (err) {
      const msg = String((err && (err.message || err.code)) || '');
      if (!/database is locked|SQLITE_BUSY/i.test(msg) || i === attempts - 1) throw err;
      sleepSyncMs(delay + Math.floor(Math.random() * 25));
      delay = Math.min(250, delay * 2);
    }
  }
}

function openSqliteSession({ dbFile, indexerKey }) {
  const DatabaseSync = detectSqliteCtor();
  let db = null;

  const ensureOpen = () => withBusyRetry(() => {
    if (db) return db;
    ensureDir(path.dirname(dbFile));
    db = new DatabaseSync(dbFile);
    try {
      db.exec('PRAGMA busy_timeout = 15000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      db.exec(`
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE IF NOT EXISTS blobs (blob_sha TEXT PRIMARY KEY, record_json TEXT NOT NULL, tokens_text TEXT NOT NULL);
      `);
      const row = db.prepare("SELECT value FROM meta WHERE key = 'indexer_key'").get();
      if (!row || row.value !== indexerKey) {
        db.exec('BEGIN IMMEDIATE');
        db.exec('DROP TABLE IF EXISTS postings; DROP TABLE IF EXISTS blobs;');
        db.exec('CREATE TABLE blobs (blob_sha TEXT PRIMARY KEY, record_json TEXT NOT NULL, tokens_text TEXT NOT NULL);');
        db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('indexer_key', ?)").run(indexerKey);
        db.exec('COMMIT');
      }
      return db;
    } catch (err) {
      try { db.close(); } catch { /* ignore */ }
      db = null;
      throw err;
    }
  });

  const close = () => {
    if (db) {
      try {
        db.close();
      } catch {
        /* ignore close errors */
      }
      db = null;
    }
  };

  const getBlobs = (shas) => {
    const out = new Map();
    if (!shas || !shas.length) return out;
    const conn = ensureOpen();
    const CHUNK = 400;
    for (let i = 0; i < shas.length; i += CHUNK) {
      const slice = shas.slice(i, i + CHUNK);
      const placeholders = slice.map(() => '?').join(',');
      const rows = withBusyRetry(() => conn.prepare(`SELECT blob_sha, record_json, tokens_text FROM blobs WHERE blob_sha IN (${placeholders})`).all(...slice));
      for (const r of rows) {
        try {
          out.set(r.blob_sha, { record: JSON.parse(r.record_json), tokensText: r.tokens_text || '' });
        } catch {
          /* skip corrupted entry */
        }
      }
    }
    return out;
  };

  const putBlobs = (entries) => {
    if (!entries || !entries.length) return;
    withBusyRetry(() => {
      const conn = ensureOpen();
      const insBlob = conn.prepare('INSERT OR REPLACE INTO blobs (blob_sha, record_json, tokens_text) VALUES (?, ?, ?)');
      conn.exec('BEGIN IMMEDIATE');
      try {
        for (const e of entries) {
          const tokStr = typeof e.tokensText === 'string' ? e.tokensText : (e.tokens || []).join(' ');
          insBlob.run(e.sha, JSON.stringify(e.record), tokStr);
        }
        conn.exec('COMMIT');
      } catch (err) {
        try { conn.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }
    });
  };

  return { backend: 'sqlite', getBlobs, putBlobs, close };
}

function openPackSession({ packFile, indexerKey }) {
  let loaded = false;
  let store = null; // Map(sha -> { record, tokensText })

  const ensureLoaded = () => {
    if (loaded) return store;
    loaded = true;
    store = new Map();
    if (!fs.existsSync(packFile)) return store;
    try {
      const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(packFile)).toString('utf8'));
      if (raw && raw.schema === BRAIN_SCHEMA_VERSION && raw.indexer_key === indexerKey && raw.entries) {
        for (const [sha, v] of Object.entries(raw.entries)) store.set(sha, v);
      }
    } catch {
      store = new Map();
    }
    return store;
  };

  const getBlobs = (shas) => {
    const s = ensureLoaded();
    const out = new Map();
    for (const sha of shas || []) {
      const hit = s.get(sha);
      if (hit && hit.r) out.set(sha, { record: hit.r, tokensText: hit.t || '' });
    }
    return out;
  };

  const putBlobs = (entries) => {
    if (!entries || !entries.length) return;
    const s = ensureLoaded();
    for (const e of entries) {
      const tokStr = typeof e.tokensText === 'string' ? e.tokensText : (e.tokens || []).join(' ');
      s.set(e.sha, { r: e.record, t: tokStr });
    }
    ensureDir(path.dirname(packFile));
    const obj = {};
    for (const [k, v] of s.entries()) obj[k] = v;
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ schema: BRAIN_SCHEMA_VERSION, indexer_key: indexerKey, entries: obj }), 'utf8'), { level: 1 });
    const tmp = `${packFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, gz);
    fs.renameSync(tmp, packFile);
  };

  return { backend: 'pack', getBlobs, putBlobs, close: () => {} };
}

function openBrainSession(repoId, { env = process.env, root = null, indexerKey = null } = {}) {
  const key = indexerKey || indexerDigest();
  const base = root || brainRoot(env);
  const hash = repoHash(repoId);
  const mode = backendMode(env);
  if (mode === 'sqlite') {
    return openSqliteSession({ dbFile: path.join(base, `${hash}.sqlite`), indexerKey: key });
  }
  return openPackSession({ packFile: path.join(base, `pack-${key}-${hash}.json.gz`), indexerKey: key });
}

function pruneStaleBrains({ currentKey = indexerDigest(), env = process.env, root = null } = {}) {
  const base = root || brainRoot(env);
  if (!fs.existsSync(base)) return { removed: 0 };
  let removed = 0;
  for (const name of fs.readdirSync(base)) {
    if (!name.startsWith('pack-')) continue;
    if (name.startsWith(`pack-${currentKey}-`)) continue;
    try {
      fs.rmSync(path.join(base, name), { recursive: true, force: true });
      removed += 1;
    } catch {
      /* best effort */
    }
  }
  return { removed };
}

module.exports = {
  BRAIN_SCHEMA_VERSION,
  STOP_TOKENS,
  backendMode,
  indexerDigest,
  brainRoot,
  extractTokens,
  extractFlags,
  extractReturnTypesForFile,
  compactRecord,
  stripByLang,
  attachLazyText,
  hydrateIndex,
  hydrateTexts,
  openBrainSession,
  pruneStaleBrains,
};
