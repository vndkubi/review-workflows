'use strict';
// All writers for one PR share a single lease, including the legacy CLI.
// An abandoned lease is evidence of an interruption. Never steal by age/PID.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ensureDir, nowIso, readJson } = require('./util');

function rootOf(dir) {
  const parent = path.dirname(dir);
  return path.basename(parent) === 'attempts' && path.basename(path.dirname(parent)) === 'reviewer'
    ? path.resolve(dir, '../../..') : dir;
}

function acquire(dir, task) {
  const file = path.join(ensureDir(rootOf(dir)), 'owner.lock');
  const owner = { task, nonce: randomUUID(), pid: process.pid, started: nowIso(), processStart: Date.now() - Math.round(process.uptime() * 1000) };
  try {
    fs.writeFileSync(file, JSON.stringify(owner), { flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    throw Error('Review busy or interrupted. Check owner.lock and running processes before recovery.');
  }
  const check = () => {
    if (readJson(file).nonce !== owner.nonce) throw Error('Review owner changed');
  };
  return { owner, check, release() { check(); fs.unlinkSync(file); } };
}

function withOwner(dir, task, fn) {
  const lease = acquire(dir, task);
  let value;
  try { value = fn(lease); }
  catch (err) { lease.release(); throw err; }
  if (value && typeof value.then === 'function') return value.finally(lease.release);
  lease.release();
  return value;
}

function isAttempt(dir) {
  return rootOf(dir) !== dir || fs.existsSync(path.join(dir, 'session.json'));
}

module.exports = { rootOf, acquire, withOwner, isAttempt };
