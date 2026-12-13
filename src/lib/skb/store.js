'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { RUNS } = require('../runs');
const { git } = require('../git');
const { ensureDir, sha256, readJson, writeJsonAtomic, writeFileAtomic } = require('../util');

const roles = ['backend','web','android','ios','flutter','sdk','library','gateway','database','spec','other'];
const home = path.join(RUNS, 'knowledge-bank');

function key(id) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) ||
      /^(con|prn|aux|nul|com\d|lpt\d)$/.test(id)) throw Error('Invalid system or source id');
  return id;
}

function folder(id) { return path.join(home, key(id)); }
function file(id) { return path.join(folder(id), 'manifest.json'); }
function manifest(id) {
  const data = readJson(file(id));
  if (data.version !== 1 || data.id !== id) throw Error('Unsupported or mismatched system manifest');
  return data;
}

function validRef(ref) {
  if (typeof ref !== 'string' || !/^[a-zA-Z0-9_][\w./+-]*$/.test(ref) || ref.includes('..') ||
      ref.endsWith('/') || ref.includes('//')) throw Error('Invalid Git ref');
  return ref;
}

function source(args, repos) {
  const entry = Object.hasOwn(repos, args.repo) && repos[args.repo];
  if (!entry || !entry.checkout || !roles.includes(args.role)) throw Error('Expected registered repo and source role');
  const dir = fs.realpathSync(entry.checkout);
  const root = (args.root || '.').replace(/\\/g, '/');
  if (root !== '.' && (path.isAbsolute(root) || root.split('/').some(s => !s || s === '.' || s === '..' || /[:\0]/.test(s))))
    throw Error('Invalid source root');
  const remote = entry.remote || 'origin';
  validRef(remote);
  const ref = args.ref || git(dir, ['symbolic-ref','--short','refs/remotes/' + remote + '/HEAD'], { allowFail: true })?.trim()
    || git(dir, ['symbolic-ref','--short','HEAD'], { allowFail: true })?.trim() || 'HEAD';
  // Validate the selected Git tree, including bare or sparse checkouts. Never follow a worktree symlink.
  if (root !== '.' && git(dir, ['cat-file','-t',validRef(ref)+':'+root], {allowFail:true})?.trim() !== 'tree')
    throw Error('Missing source tree at selected revision');
  const refs = Array.isArray(args.refs) ? args.refs : String(args.refs || '').split(',').filter(Boolean);
  return { id: key(args.id || args.repo.split('/').pop().toLowerCase().replace(/[^\w-]/g, '-')),
    repo: args.repo, root, role: args.role, tracking_ref: validRef(ref),
    supported_refs: [...new Set(refs.map(r => validRef(r.trim())))].sort() };
}

function registry(action, id, args = {}, repos = require('../github').reposConfig().repos) {
  if (action === 'list') return fs.existsSync(home) ? fs.readdirSync(home).filter(n => fs.existsSync(file(n))) : [];
  if (action === 'init') {
    const choice = args.backend || process.env.ARW_SKB_BACKEND || 'auto';
    if (!['sqlite','pack','auto'].includes(choice)) throw Error('Invalid backend');
    const backend = require('../repo-brain').backendMode({ ARW_BRAIN_BACKEND: choice });
    ensureDir(home);
    fs.mkdirSync(folder(id));
    const initial = { version: 1, id, backend, sources: [], active: null };
    writeJsonAtomic(file(id), initial);
    return initial;
  }
  const data = manifest(id);
  if (action === 'status') return data;
  if (action === 'sources') return data.sources;
  if (!['add-source','remove-source','update-source'].includes(action)) throw Error('Unknown kb action');
  const pos = data.sources.findIndex(s => s.id === args.id);
  if (action !== 'add-source' && pos === -1) throw Error('Unknown source');
  if (action === 'remove-source') data.sources.splice(pos, 1);
  else {
    const old = data.sources[pos];
    const next = source(action === 'update-source' ?
      { ...old, ref: old.tracking_ref, refs: old.supported_refs, ...args } : args, repos);
    if (action === 'add-source') {
      if (data.sources.some(s => s.id === next.id)) throw Error('Duplicate source id');
      data.sources.push(next);
    } else data.sources[pos] = next;
  }
  data.active = null;
  writeJsonAtomic(file(id), data);
  return data;
}

// One database per System. Cache values use identical JSON encoding on both backends.
function store(id) {
  const dir = path.join(folder(id), 'store');
  ensureDir(dir);
  if (manifest(id).backend === 'sqlite') {
    const db = new (require('node:sqlite').DatabaseSync)(path.join(dir, 'knowledge.db'));
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS objects (k TEXT PRIMARY KEY, body TEXT NOT NULL)');
    const read = db.prepare('SELECT body FROM objects WHERE k=?');
    const write = db.prepare('INSERT OR REPLACE INTO objects VALUES (?,?)');
    return { batch(fn) {
      db.exec('BEGIN IMMEDIATE');
      try { fn(); db.exec('COMMIT'); } catch (err) { db.exec('ROLLBACK'); throw err; }
    }, get: k => JSON.parse(read.get(k)?.body || 'null'),
      put: (k, value) => write.run(k, JSON.stringify(value)), close: () => db.close() };
  }
  const name = k => path.join(dir, sha256(k) + '.json.gz');
  return {
    batch: fn => fn(),
    get: k => fs.existsSync(name(k)) ? JSON.parse(zlib.gunzipSync(fs.readFileSync(name(k))).toString()) : null,
    put: (k, value) => writeFileAtomic(name(k), zlib.gzipSync(JSON.stringify(value))),
    close() {},
  };
}

module.exports = { folder, file, manifest, key, validRef, registry, store, roles };
