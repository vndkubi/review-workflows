'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { fixture } = require('./fixtures/reviewer-repo');
const { capture, bundle, readBundle, usage } = require('../src/web/reviewer-archive');
const { exportCorpus } = require('../scripts/reviewer-corpus');

test('historical export is read-only, checks packet bytes and rejects changed or duplicate data', () => {
  const f = fixture();
  const r = f.start('--study','B7.5.1','--unbounded');
  assert.ok([0,2].includes(r.status),r.stderr+r.stdout);
  const current = path.join(f.root,'reviewer','current.json');
  const before = fs.readFileSync(current);
  const file = path.join(f.dir,'review-comparisons.json');
  const [row] = exportCorpus(file,[f.attempt]);
  const {comparisons}=require('../src/web/reviewer-comparisons');
  const catalog=comparisons(f.env.ARW_RUNS_DIR,new URLSearchParams());
  assert.deepEqual(catalog.attempts.map(x=>x.id),[row.id]);
  assert.equal(row.head,f.head);
  assert.equal(row.study,'B7.5.1');
  assert.deepEqual(fs.readFileSync(current),before);
  assert.throws(()=>bundle([row,row]),/distinct/);
  assert.throws(()=>exportCorpus(file,[f.attempt]),/EEXIST/);
  const modified = JSON.parse(fs.readFileSync(file));
  modified.attempts[0].head = f.base;
  fs.writeFileSync(file,JSON.stringify(modified));
  assert.throws(()=>readBundle(file),/changed/);
  const context = JSON.parse(fs.readFileSync(path.join(f.attempt,'review','context.json')));
  const rev = path.join(f.attempt,'review','revisions',context.context_id);
  const v = JSON.parse(fs.readFileSync(path.join(rev,'validation.json')));
  fs.appendFileSync(path.join(rev,v.artifacts.packets[0].path),' ');
  assert.throws(()=>capture(f.attempt),/changed/);
});

test('a stalled dispatch with zero placeholders leaves usage incomplete', () => {
  const ok = {status:'returned',usage:{input_tokens:120,cached_input_tokens:100,output_tokens:9}};
  const stall = {status:'stall',usage:{input_tokens:0,output_tokens:0}};
  const totals = usage({calls:[ok,stall]});
  assert.equal(totals.tokens,null);
  assert.equal(totals.known,129);
  assert.equal(totals.missing,1);
  assert.equal(totals.repairs,null);
  assert.equal(usage({calls:[ok]}).tokens,129);
});
