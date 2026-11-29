'use strict';
// Persistent content-addressed cache for parsed FileIndex records.
// Keyed by (tool_digest, git blob SHA) under runs/cache/index/<key>/<aa>/<sha>.json
// so repeated reviews and related-repo scans skip re-reading and re-parsing
// unchanged blobs while invalidating automatically on any runtime change.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { ROOT, sha256, readJsonIfExists, writeJsonAtomic, ensureDir } = require('./util');

const INDEX_SCHEMA_VERSION = '3';

let memoKey = null;

function enabled(env = process.env) {
  return env.ARW_INDEX_CACHE !== 'off';
}

function cacheRoot(env = process.env) {
  const runsDir = env.ARW_RUNS_DIR ? path.resolve(env.ARW_RUNS_DIR) : path.join(ROOT, 'runs');
  return path.join(runsDir, 'cache', 'index');
}

function cacheKey(toolDigestOverride = null) {
  if (toolDigestOverride) return sha256(`v${INDEX_SCHEMA_VERSION}:${toolDigestOverride}`).slice(0, 16);
  if (!memoKey) {
    const { toolDigest } = require('./freeze');
    memoKey = sha256(`v${INDEX_SCHEMA_VERSION}:${toolDigest()}`).slice(0, 16);
  }
  return memoKey;
}

function entryPath(root, key, blobSha) {
  const safeSha = String(blobSha || '').replace(/[^0-9a-f]/gi, '');
  if (safeSha.length < 16) return null;
  return path.join(root, key, safeSha.slice(0, 2), `${safeSha}.json`);
}

function serializeIndex(idx) {
  if (!idx || typeof idx !== 'object') return null;
  const out = { ...idx };
  if (idx.vars instanceof Map) {
    out.vars = [...idx.vars.entries()].map(([k, v]) => [k, [...v]]);
  }
  return out;
}

function deserializeIndex(raw, relPath = null) {
  if (!raw || typeof raw !== 'object') return null;
  const out = { ...raw };
  if (relPath) out.path = relPath;
  if (Array.isArray(raw.vars)) {
    out.vars = new Map(raw.vars.map(([k, v]) => [k, new Set(Array.isArray(v) ? v : [])]));
  } else if (!(out.vars instanceof Map)) {
    out.vars = new Map();
  }
  return out;
}

function getCached(key, blobSha, { root = null, env = process.env, relPath = null } = {}) {
  if (!enabled(env) || !key || !blobSha) return null;
  const file = entryPath(root || cacheRoot(env), key, blobSha);
  if (!file) return null;
  const raw = readJsonIfExists(file);
  if (!raw || raw.schema !== INDEX_SCHEMA_VERSION) return null;
  return deserializeIndex(raw.index, relPath);
}

function putCached(key, blobSha, idx, { root = null, env = process.env } = {}) {
  if (!enabled(env) || !key || !blobSha || !idx) return false;
  const file = entryPath(root || cacheRoot(env), key, blobSha);
  if (!file) return false;
  try {
    writeJsonAtomic(file, { schema: INDEX_SCHEMA_VERSION, index: serializeIndex(idx) });
    return true;
  } catch {
    return false;
  }
}

function repoPackPath(root, key, repoId) {
  const hash = sha256(String(repoId || 'default')).slice(0, 16);
  return path.join(root, key, `pack-${hash}.json.gz`);
}

// Load a single gzipped pack of blobSha -> FileIndex for one repository.
// Much faster than thousands of per-blob files on Windows NTFS.
function loadRepoPack(key, repoId, { root = null, env = process.env } = {}) {
  if (!enabled(env) || !key || !repoId) return new Map();
  const file = repoPackPath(root || cacheRoot(env), key, repoId);
  if (!fs.existsSync(file)) return new Map();
  try {
    const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
    if (!raw || raw.schema !== INDEX_SCHEMA_VERSION || !raw.entries) return new Map();
    const out = new Map();
    for (const [sha, idx] of Object.entries(raw.entries)) out.set(sha, idx);
    return out;
  } catch {
    return new Map();
  }
}

function saveRepoPack(key, repoId, entriesMap, { root = null, env = process.env } = {}) {
  if (!enabled(env) || !key || !repoId || !entriesMap || !entriesMap.size) return false;
  const file = repoPackPath(root || cacheRoot(env), key, repoId);
  try {
    ensureDir(path.dirname(file));
    const entries = {};
    for (const [sha, idx] of entriesMap.entries()) entries[sha] = idx;
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ schema: INDEX_SCHEMA_VERSION, entries }), 'utf8'), { level: 1 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, gz);
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

function pruneStaleCache(currentKey = cacheKey(), { root = null, env = process.env } = {}) {
  const base = root || cacheRoot(env);
  if (!fs.existsSync(base)) return { removed: 0 };
  let removed = 0;
  for (const name of fs.readdirSync(base)) {
    if (name === currentKey) continue;
    const full = path.join(base, name);
    try {
      fs.rmSync(full, { recursive: true, force: true });
      removed += 1;
    } catch {
      /* best effort */
    }
  }
  return { removed };
}

module.exports = {
  INDEX_SCHEMA_VERSION,
  enabled,
  cacheRoot,
  cacheKey,
  serializeIndex,
  deserializeIndex,
  getCached,
  putCached,
  loadRepoPack,
  saveRepoPack,
  pruneStaleCache,
};
