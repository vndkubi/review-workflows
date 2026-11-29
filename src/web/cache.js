'use strict';
// A small in-memory cache for the dashboard's read models. An entry is kept
// while its SIGNATURE is the same: a string made only from cheap stat calls
// (modification times, sizes, directory entry names), never from reading a big
// JSON file or running git. A change to any file the answer depends on changes
// the signature, so a hit is never stale; a write route may also drop entries
// by key prefix. Zero dependencies, nothing persisted.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAX_ENTRIES = 5000;
const store = new Map(); // key -> { sig, value, at }
const inflight = new Map(); // key -> { sig, promise }
const counters = { hits: 0, misses: 0 };

function usable(entry, sig, maxAgeMs) {
  return Boolean(entry) && entry.sig === sig && (!maxAgeMs || Date.now() - entry.at <= maxAgeMs);
}

function remember(key, sig, value) {
  store.delete(key);
  store.set(key, { sig, value, at: Date.now() });
  if (store.size > MAX_ENTRIES) store.delete(store.keys().next().value);
}

// The value for `key` while signatureFn() stays the same, else computeFn().
function cached(key, signatureFn, computeFn, { maxAgeMs = 0 } = {}) {
  const sig = String(signatureFn());
  const hit = store.get(key);
  if (usable(hit, sig, maxAgeMs)) {
    counters.hits += 1;
    return hit.value;
  }
  counters.misses += 1;
  const value = computeFn();
  remember(key, sig, value);
  return value;
}

// Same for an asynchronous computation. Callers that arrive while one runs for
// the same signature share it (two clicks are one scan). A result is stored
// only if the key was not invalidated meanwhile.
function cachedAsync(key, signatureFn, computeFn, { maxAgeMs = 0 } = {}) {
  const sig = String(signatureFn());
  const hit = store.get(key);
  if (usable(hit, sig, maxAgeMs)) {
    counters.hits += 1;
    return Promise.resolve(hit.value);
  }
  const flying = inflight.get(key);
  if (flying && flying.sig === sig) {
    counters.hits += 1;
    return flying.promise;
  }
  counters.misses += 1;
  const entry = { sig, promise: null };
  entry.promise = Promise.resolve().then(computeFn).then(
    (value) => {
      if (inflight.get(key) === entry) {
        inflight.delete(key);
        remember(key, sig, value);
      }
      return value;
    },
    (err) => {
      if (inflight.get(key) === entry) inflight.delete(key);
      throw err;
    },
  );
  inflight.set(key, entry);
  return entry.promise;
}

// Drops every entry (and running computation) whose key starts with prefix.
function invalidate(prefix = '') {
  for (const key of [...store.keys()]) if (key.startsWith(prefix)) store.delete(key);
  for (const key of [...inflight.keys()]) if (key.startsWith(prefix)) inflight.delete(key);
}

function stats() {
  return { ...counters, entries: store.size };
}

function _clear() {
  store.clear();
  inflight.clear();
  counters.hits = 0;
  counters.misses = 0;
}

// ---------- signatures ----------
function statKey(p) {
  try {
    const st = fs.statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '-';
  }
}

// One entry per file: changes when any is edited, added or deleted.
function filesSig(paths) {
  return paths.map((p) => (p ? statKey(p) : '-')).join('|');
}

// A directory: its own stat and the names inside it.
function dirSig(dir) {
  try {
    return `${statKey(dir)}[${fs.readdirSync(dir).sort().join(',')}]`;
  } catch {
    return '-';
  }
}

// A directory and the stat of each file in it that `filter` accepts.
function dirFilesSig(dir, filter = () => true) {
  try {
    const names = fs.readdirSync(dir).filter(filter).sort();
    return `${statKey(dir)}[${names.map((n) => `${n}=${statKey(path.join(dir, n))}`).join(',')}]`;
  } catch {
    return '-';
  }
}

// A long signature as a short one (a hundred runs make a long string).
function digest(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex');
}

// Where a checkout's HEAD points, without running git: the HEAD file, the ref
// file it names and packed-refs. A commit, a checkout or a fetch moves one.
function gitHeadSig(checkout) {
  let gitDir = path.join(checkout, '.git');
  try {
    if (fs.statSync(gitDir).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitDir, 'utf8'));
      if (m) gitDir = path.resolve(checkout, m[1].trim());
    }
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const ref = /^ref:\s*(.+)$/.exec(head);
    // a linked worktree keeps shared refs in its common directory
    let common = gitDir;
    try {
      common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
    } catch {
      /* the git directory itself */
    }
    return [head, ...(ref ? [ref[1]].flatMap((r) => [statKey(path.join(gitDir, r)), statKey(path.join(common, r))]) : []), statKey(path.join(common, 'packed-refs')), statKey(path.join(gitDir, 'HEAD'))].join('|');
  } catch {
    return '-';
  }
}

module.exports = { cached, cachedAsync, invalidate, stats, _clear, statKey, filesSig, dirSig, dirFilesSig, digest, gitHeadSig };
