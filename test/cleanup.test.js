'use strict';
// Disk usage: every run directory is walked once (it used to walk repro-wt
// three times and attempts twice), the sync and async forms agree, and the
// async one lets the event loop run while it scans.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, write } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-cleanup-runs-');
process.env.ARW_WT_DIR = tmpDir('arw-cleanup-wt-');
const cleanup = require('../src/lib/cleanup');

const RUNS = process.env.ARW_RUNS_DIR;
const WT = process.env.ARW_WT_DIR;
const bytes = (n) => 'x'.repeat(n);

function totalOf(dir) {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? totalOf(path.join(dir, e.name)) : fs.statSync(path.join(dir, e.name)).size;
  return n;
}

function fixture() {
  const reviewWt = path.join(WT, 'acme__shop__1');
  write(reviewWt, 'src/App.java', bytes(4000));
  const dir = path.join(RUNS, 'prs', 'acme__shop__1');
  write(dir, 'run.json', JSON.stringify({ identity: { repo: 'acme/shop', checkout: reviewWt, source_checkout: path.join(WT, 'no-source') }, phases: { batch: { status: 'EXECUTED_PASS', at: '2026-01-01T00:00:00Z' } } }));
  write(dir, 'repro-wt/a.bin', bytes(1000));
  write(dir, 'repro-wt/deep/b.bin', bytes(250));
  write(dir, 'tests-wt/t.bin', bytes(500));
  write(dir, 'review/revisions/r1/attempts/x-1/prompt.txt', bytes(2048));
  write(dir, 'review/revisions/r1/validation.json', '{}');
  write(dir, 'work/attempts/y-1/out.txt', bytes(300));
  write(dir, 'plan-work/attempts/p-1/out.txt', bytes(77));
  const tdir = path.join(RUNS, 'tickets', 'ABC-1');
  write(tdir, 'run.json', JSON.stringify({ stages: {} }));
  write(tdir, 'work/attempts/z-1/out.txt', bytes(900));
  return { dir, reviewWt, tdir };
}

test('diskUsage counts each byte of a run once: the run directory plus its review worktree', () => {
  const f = fixture();
  const rows = cleanup.diskUsage();
  const pr = rows.find((r) => r.id === 'acme__shop__1');
  assert.equal(pr.size, totalOf(f.dir) + 4000, 'repro-wt and tests-wt are inside the run directory and counted once');
  assert.equal(pr.attempts, 2048 + 300 + 77);
  assert.deepEqual(pr.worktrees.map((w) => [path.basename(w.path), w.size]), [['acme__shop__1', 4000], ['repro-wt', 1250], ['tests-wt', 500]]);
  assert.equal(rows.find((r) => r.id === 'ABC-1').size, totalOf(f.tdir));
});

test('diskUsageAsync returns exactly what diskUsage returns', async () => {
  fixture();
  const sync = cleanup.diskUsage();
  const asyncRows = await cleanup.diskUsageAsync();
  assert.deepEqual(asyncRows, sync);
});

test('each file is lstat-ed at most once per scan, in both forms', async () => {
  fixture();
  const count = (map, p) => map.set(p, (map.get(p) || 0) + 1);
  const seenSync = new Map();
  const seenAsync = new Map();
  const origSync = fs.lstatSync;
  const origAsync = fs.promises.lstat;
  fs.lstatSync = (p, ...rest) => {
    count(seenSync, String(p));
    return origSync.call(fs, p, ...rest);
  };
  fs.promises.lstat = (p, ...rest) => {
    count(seenAsync, String(p));
    return origAsync.call(fs.promises, p, ...rest);
  };
  try {
    cleanup.diskUsage();
    await cleanup.diskUsageAsync();
  } finally {
    fs.lstatSync = origSync;
    fs.promises.lstat = origAsync;
  }
  for (const [name, seen] of [['sync', seenSync], ['async', seenAsync]]) {
    const twice = [...seen].filter(([p, n]) => n > 1 && /(repro-wt|tests-wt|attempts)/.test(p));
    assert.deepEqual(twice, [], `${name}: walked more than once`);
    assert.ok([...seen.keys()].some((p) => p.endsWith('a.bin')), `${name}: the files were measured`);
  }
});

test('the async scan lets the event loop run', async () => {
  const dir = path.join(RUNS, 'prs', 'acme__wide__2');
  write(dir, 'run.json', JSON.stringify({ identity: { repo: 'acme/wide' }, phases: {} }));
  for (let i = 0; i < 300; i += 1) write(dir, `repro-wt/d${i}/f.txt`, 'x');
  let turns = 0;
  let done = false;
  const spin = () => {
    turns += 1;
    if (!done) setImmediate(spin);
  };
  setImmediate(spin);
  try {
    await cleanup.diskUsageAsync();
  } finally {
    done = true;
  }
  assert.ok(turns >= 5, `the loop turned ${turns} times during the scan`);
});
