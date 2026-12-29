'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { tmpDir, makeRepo } = require('./helpers');
const root = tmpDir('arw-archive-');
process.env.ARW_RUNS_DIR = path.join(root, 'runs');
process.env.ARW_WT_DIR = path.join(root, 'wt');
process.env.ARW_REPOS_FILE = path.join(root, 'repos.json');
const { prDir, worktreeDir } = require('../src/lib/runs');
const { git } = require('../src/lib/git');
const { freezeContext, revisionDir } = require('../src/lib/freeze');
const { writeJsonAtomic, sha256File } = require('../src/lib/util');
const { validationDigest } = require('../src/lib/artifacts');
const { sourceSnippet } = require('../src/web/data');
const repo = 'acme/shop', file = 'billing/fees.py';

function fixture(pr) {
  const { dir: source, base, head } = makeRepo({ maven: true });
  writeJsonAtomic(process.env.ARW_REPOS_FILE, { repos: { [repo]: { checkout: source } } });
  const wt = worktreeDir(repo, pr), dir = prDir(repo, pr);
  git(source, ['worktree', 'add', '--detach', wt, head]);
  const ctx = freezeContext({ runDir: dir, checkout: wt, base, head, changed: [{ path: file, status: 'M' }],
    reviewable: [file], patch: git(source, ['diff', base, head]), review: { units: [] }, inputs: [] });
  const rev = revisionDir(dir, ctx.context_id);
  const packet = 'packets/technical/T1.json';
  const evidence = ['base', 'reviewed'].map(revision => {
    const lines = git(source, ['show', (revision === 'base' ? base : head) + ':' + file]).split('\n');
    const index = lines.findIndex((l, i) => i > 0 && l.trim());
    return { kind: 'code', revision, path: file, start_line: index + 1, end_line: index + 1, quote: lines[index] };
  });
  writeJsonAtomic(path.join(rev, packet), { findings: [{ id: 'F1', evidence }] });
  const job = { unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS' };
  const validation = { context_id: ctx.context_id, context_digest: ctx.context_digest, complete: true, status: 'EXECUTED_PASS',
    gaps: [], drift: [], findings: [{ id: 'F1' }], jobs: [job], artifacts: { packets: [{ ...job, path: packet, sha256: sha256File(path.join(rev, packet)) }] } };
  writeJsonAtomic(path.join(rev, 'validation.json'), validation);
  const run = { kind: 'pr-review', identity: { repo, pr, checkout: wt, source_checkout: source, base_sha: base, head_sha: head },
    phases: { batch: { status: 'EXECUTED_PASS' } }, validation_sha256: validationDigest(validation) };
  writeJsonAtomic(path.join(dir, 'run.json'), run);
  const read = (ev, opts = {}) => sourceSnippet(path.basename(dir), file, {
    start: ev.start_line, end: ev.end_line, revision: ev.revision, contextId: ctx.context_id, ...opts,
  });
  return { dir, source, wt, rev, packet: path.join(rev, packet), evidence, read, run };
}

test('archive preserves cited base and head lines offline without approving or changing review evidence', () => {
  const f = fixture(71);
  const before = f.evidence.map(e => f.read(e));
  const archive = require('../src/lib/finding-archive').archive;
  assert.equal(archive(repo, 71).applied, false);
  assert.ok(fs.existsSync(f.wt));
  const saved = path.join(f.rev, 'finding-source.json.gz');
  assert.ok(!fs.existsSync(saved));
  const cli = path.resolve(__dirname, '../src/cli/arw.js');
  const command = (...args) => require('node:child_process').execFileSync(process.execPath,
    [cli, 'archive', repo, '71', ...args], { encoding: 'utf8', stdio: 'pipe' });
  assert.throws(() => command('--apply=false'));
  assert.match(command(), /Preview only/);
  assert.ok(fs.existsSync(f.wt));
  assert.match(command('--apply'), /removed worktree/);
  assert.ok(!fs.existsSync(f.wt));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.dir, 'run.json'))), f.run);
  for (const [i, ev] of f.evidence.entries()) assert.deepEqual(f.read(ev), { ...before[i], archived: true });
  assert.throws(() => f.read(f.evidence[0], { start: 500, end: 500 }), /does not exist|unavailable/);
  assert.throws(() => f.read(f.evidence[0], { contextId: 'stale' }), /Stale/);
  const { gzipSync, gunzipSync } = require('node:zlib');
  const body = JSON.parse(gunzipSync(fs.readFileSync(saved)));
  body.pieces[0].lines[0] = 'unexpected change';
  fs.writeFileSync(saved, gzipSync(JSON.stringify(body)));
  assert.throws(() => f.read(f.evidence[0]), /unavailable/);
  fs.writeFileSync(saved, 'corrupt');
  assert.throws(() => f.read(f.evidence[0]), /unavailable/);
});

test('archive refuses active, dirty, ignored, incomplete and unbound worktrees', () => {
  const f = fixture(72);
  const apply = () => require('../src/lib/finding-archive').archive(repo, 72, true);
  for (const name of ['owner.lock', 'review/driver.lock']) {
    const lock = path.join(f.dir, name);
    fs.writeFileSync(lock, '{}');
    assert.throws(apply, /busy|active/i);
    fs.unlinkSync(lock);
  }
  for (const name of ['local.txt', 'target/ignored.txt']) {
    const extra = path.join(f.wt, name);
    fs.mkdirSync(path.dirname(extra), { recursive: true });
    fs.writeFileSync(extra, 'preserve');
    assert.throws(apply, /clean|modified/);
    assert.equal(fs.readFileSync(extra, 'utf8'), 'preserve');
    fs.unlinkSync(extra);
  }
  f.run.phases.batch.status = 'RUNNING';
  writeJsonAtomic(path.join(f.dir, 'run.json'), f.run);
  assert.throws(apply, /complete|active/);
  f.run.phases.batch.status = 'EXECUTED_PASS';
  writeJsonAtomic(path.join(f.dir, 'run.json'), f.run);
  const sibling = path.join(prDir('acme/shop', 73), 'run.json');
  writeJsonAtomic(sibling, { identity: { checkout: f.wt } });
  assert.throws(apply, /shared/);
  fs.unlinkSync(sibling);
  git(f.wt, ['switch', '-c', 'user-branch']);
  assert.throws(apply, /detached/);
  git(f.wt, ['switch', '--detach']);
  git(f.source, ['worktree', 'lock', f.wt]);
  assert.throws(apply, /unlocked/);
  git(f.source, ['worktree', 'unlock', f.wt]);
  const tracked = path.join(f.wt, file);
  fs.appendFileSync(tracked, '# user change\n');
  assert.throws(apply, /clean/);
  git(f.wt, ['restore', '--', file]);
  fs.appendFileSync(f.packet, ' ');
  assert.throws(apply, /changed after validation/);
  assert.ok(fs.existsSync(f.wt));
});
