'use strict';
// Offline adapter for a real local Git remote with a fixture PR namespace.
const fs = require('node:fs');
const github = require('../../src/lib/github');
const git = require('../../src/lib/git');
const original = git.git;
git.git = (cwd, args, opts) => args[0] === 'remote' && args[1] === 'get-url'
  ? 'https://github.com/acme/shop.git' : original(cwd, args, opts);
github.prView = () => JSON.parse(fs.readFileSync(process.env.ARW_TEST_PR, 'utf8'));
github.reviewerPrView = () => {
  const info = github.prView();
  return { ...info, baseRef: { name: info.baseRefName, target: { oid: info.baseRefOid } } };
};
const cp = require('node:child_process');
const exec = cp.execFile;
cp.execFile = (cmd, args, opts, cb) => cmd === 'gh'
  ? cb(null, JSON.stringify([{ ...github.prView(), author: { login: 'fixture' } }]), '')
  : exec(cmd, args, opts, cb);
github.createPendingReview = () => { throw Error('Unexpected publish'); };
