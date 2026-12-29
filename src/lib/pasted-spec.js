'use strict';
// Only the reference travels in a job. The same text on two PRs must never
// share an approval, and a queued input must survive later edits.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { ticketDir } = require('./runs');

function reference(repo, pr, text) {
  const digest = createHash('sha256').update(JSON.stringify([repo, pr, text])).digest('hex');
  return 'PASTE' + digest.slice(0, 24).toUpperCase() + '-' + pr;
}

function save(key, text) {
  const dir = ticketDir(key);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'pasted.md');
  try {
    fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code !== 'EEXIST' || fs.readFileSync(file, 'utf8') !== text) throw err;
  }
  return file;
}

function inputFile(key, repo, pr) {
  if (!/^PASTE[A-F0-9]{24}-\d+$/.test(key)) throw Error('Invalid pasted SPEC reference');
  const file = path.join(ticketDir(key), 'pasted.md');
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim() || reference(repo, pr, text) !== key) throw Error('Pasted SPEC changed or belongs to another PR');
  return file;
}

module.exports = { reference, save, inputFile };
