'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { sha256, sha256Value, readJson, writeJsonAtomic, writeFileAtomic, ensureDir } = require('../../src/lib/util');
const { acquireLockFile } = require('../../src/lib/driver');

function check(ok, code) {
  if (!ok) throw new Error(code);
}

function directory(root, name) {
  const dir = path.join(root, name);
  ensureDir(dir);
  check(fs.lstatSync(dir).isDirectory(), 'UNSAFE_DIRECTORY');
  return dir;
}

// One transaction covers both the registry and every experiment using it.
function transaction(root, action) {
  const stateFile = path.join(root, 'checkpoint.json');
  const watermark = path.join(root, 'sequence.json');
  const unlock = acquireLockFile(path.join(root, 'owner.lock'), 'experiment');
  try {
    const saved = fs.existsSync(stateFile) ? readJson(stateFile) : null;
    const last = fs.existsSync(watermark) ? readJson(watermark) : 0;
    check(Number.isSafeInteger(last) && last >= 0 && (saved || !last),'STALE_CHECKPOINT');
    if (saved !== null || fs.existsSync(stateFile)) {
      check(saved?.state?.schema_version === 1, 'UNSUPPORTED_SCHEMA');
      check(sha256Value(saved.state) === saved.digest, 'STALE_CHECKPOINT');
      // A crash between renames leaves the checkpoint exactly one step ahead.
      const n = saved.state.history.length;
      check(n === last || n === last + 1,'STALE_CHECKPOINT');
      if (n !== last) writeJsonAtomic(watermark,n,{retryRename:true});
    }
    function save(state, id, reason) {
      state.history.push({ sequence: state.history.length + 1, id, reason,
        phase: state.records[id]?.phase || 'INITIALIZED', at: new Date().toISOString() });
      writeJsonAtomic(stateFile, { state, digest: sha256Value(state) }, {retryRename:true});
      writeJsonAtomic(watermark,state.history.length,{retryRename:true});
    }
    return action(saved?.state, save);
  } finally { unlock(); }
}

function artifacts(root) {
  const dir = directory(root, 'objects');
  function put(obj) {
    const bytes = JSON.stringify(obj);
    const hash = sha256(bytes);
    const file = hash + '.json';
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) writeFileAtomic(target, bytes);
    read({file,hash});
    return {file,hash};
  }
  function read(ref) {
    check(/^[a-f0-9]{64}$/.test(ref?.hash) && ref.file === ref.hash + '.json', 'INVALID_REFERENCE');
    const target = path.join(dir, ref.file);
    check(fs.lstatSync(target).isFile(), 'INVALID_OBJECT');
    const raw = fs.readFileSync(target);
    check(sha256(raw) === ref.hash, 'STALE_EVIDENCE');
    return JSON.parse(raw);
  }
  return {put,read};
}

// Scratch owns only the marker and an empty directory. Never recurse into user files.
function scratch(root, record, apply) {
  const dir = path.join(directory(root, 'scratch'), record.identity.id);
  const marker = path.join(dir, 'owner');
  const expected = sha256Value(record.identity);
  if (!fs.existsSync(dir)) return {dir, status:'ABSENT'};
  check(fs.lstatSync(dir).isDirectory() && fs.lstatSync(marker).isFile()
    && fs.readFileSync(marker,'utf8') === expected, 'UNOWNED_RESOURCE');
  check(['DISCARDED','INCONCLUSIVE','BASELINE_PROMOTED','INVALIDATED','PARKED'].includes(record.phase)
    && !record.budget.reserved, 'ACTIVE_OR_RETAINED');
  check(fs.readdirSync(dir).length === 1, 'ACTIVE_OR_RETAINED');
  if (apply) {
    fs.unlinkSync(marker);
    fs.rmdirSync(dir);
  }
  return {dir,status:apply ? 'REMOVED' : 'WOULD_REMOVE'};
}

module.exports = {check,directory,transaction,artifacts,scratch};
