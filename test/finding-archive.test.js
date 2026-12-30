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

function fixture(pr, { spec = false, findings = true } = {}) {
  const { dir: source, base, head } = makeRepo({ maven: true });
  writeJsonAtomic(process.env.ARW_REPOS_FILE, { repos: { [repo]: { checkout: source } } });
  const wt = worktreeDir(repo, pr), dir = prDir(repo, pr);
  git(source, ['worktree', 'add', '--detach', wt, head]);
  const item = { id: 'I1', kind: 'ac', text: 'Late fee applies after 30 days' };
  const inputs = spec ? [{ id: 'review-items', kind: 'requirement-unapproved', content: JSON.stringify([item]) }] : [];
  const ctx = freezeContext({ runDir: dir, checkout: wt, base, head, changed: [{ path: file, status: 'M' }],
    reviewable: [file], patch: git(source, ['diff', base, head]), review: { units: [] }, inputs });
  const rev = revisionDir(dir, ctx.context_id);
  const packet = 'packets/technical/T1.json';
  const evidence = ['base', 'reviewed'].map(revision => {
    const lines = git(source, ['show', (revision === 'base' ? base : head) + ':' + file]).split('\n');
    const index = lines.findIndex((l, i) => i > 0 && l.trim());
    return { kind: 'code', revision, path: file, start_line: index + 1, end_line: index + 1, quote: lines[index] };
  });
  const job = { unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS' };
  const note = { unit_id: job.unit_id, role: job.role, verdict: 'pass', note: 'Checked the fee calculation.' };
  const input = { kind: 'input', path: 'review-items', start_line: 1, end_line: 1, quote: item.text };
  writeJsonAtomic(path.join(rev, packet), { context_digest: ctx.context_digest, role: job.role, unit_id: job.unit_id,
    findings: findings ? [{ id: 'F1', evidence }] : [],
    item_verdicts: spec ? [{ item: item.id, verdict: note.verdict, note: note.note, evidence: [...evidence, input] }] : [] });
  const validation = { context_id: ctx.context_id, context_digest: ctx.context_digest, complete: true, status: 'EXECUTED_PASS',
    gaps: [], drift: [], findings: findings ? [{ id: 'F1' }] : [], jobs: [job],
    items: spec ? [{ ...item, verdicts: [note] }] : [], artifacts: { packets: [{ ...job, path: packet, sha256: sha256File(path.join(rev, packet)) }] } };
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
  assert.throws(() => archive(repo, 71, true, { includeSpec: true }), /no SPEC code/i);
  assert.equal(archive(repo, 71).applied, false);
  assert.ok(fs.existsSync(f.wt));
  const saved = path.join(f.rev, 'finding-source.json.gz');
  assert.ok(!fs.existsSync(saved));
  const command = (...args) => archiveCommand(71, ...args);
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

function archiveCommand(pr, ...args) {
  const cli = path.resolve(__dirname, '../src/cli/arw.js');
  return require('node:child_process').execFileSync(process.execPath,
    [cli, 'archive', repo, String(pr), ...args], { encoding: 'utf8', stdio: 'pipe' });
}

test('archive can keep SPEC source even when there is no finding, only on request', () => {
  const f = fixture(74, { spec: true, findings: false });
  const before = f.evidence.map(e => f.read(e));
  const command = (...args) => archiveCommand(74, ...args);
  const data = s => JSON.parse(s.slice(s.indexOf('{')));
  const saved = path.join(f.rev, 'finding-source.json.gz');
  assert.equal(data(command()).citations, 0);
  for (const typo of ['--include-spec=false', '--include-spec', '--apply=false']) {
    assert.throws(() => command('--include-spec', typo, '--apply'), /Usage/);
  }
  const message = command('--include-spec');
  assert.match(message, /arw archive acme\/shop 74 --include-spec --apply/);
  const preview = data(message);
  assert.equal(preview.applied, false);
  assert.equal(preview.specCitations, 2);
  assert.equal(preview.citations, 2);
  assert.ok(fs.existsSync(f.wt) && !fs.existsSync(saved));
  const applied = data(command('--apply', '--include-spec'));
  assert.deepEqual(applied, { ...preview, applied: true });
  assert.ok(!fs.existsSync(f.wt));
  assert.equal(fs.statSync(saved).size + 64, preview.archiveBytes);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.dir, 'run.json'))), f.run);
  for (const [i, ev] of f.evidence.entries()) assert.deepEqual(f.read(ev), { ...before[i], archived: true });
  assert.doesNotMatch(require('node:zlib').gunzipSync(fs.readFileSync(saved)).toString(), /Late fee applies/);
});

test('finding and SPEC citations share overlapping excerpts but keep base and reviewed code separate', () => {
  const f = fixture(75, { spec: true });
  const archive = require('../src/lib/finding-archive').archive;
  assert.equal(archive(repo, 75).citations, 2);
  const result = archive(repo, 75, true, { includeSpec: true });
  assert.equal(result.citations, 4);
  assert.equal(result.specCitations, 2);
  const saved = path.join(f.rev, 'finding-source.json.gz');
  const body = JSON.parse(require('node:zlib').gunzipSync(fs.readFileSync(saved)));
  assert.equal(body.pieces.length, 2);
  assert.equal(new Set(body.pieces.map(p => p.rev)).size, 2);
  for (const e of f.evidence) assert.ok(f.read(e).archived);
});

test('an unreadable SPEC or unmatched answer cannot silently fall back to findings during archive', () => {
  const f = fixture(76, { spec: true });
  const apply = () => require('../src/lib/finding-archive').archive(repo, 76, true, { includeSpec: true });
  const file = path.join(f.rev, 'inputs', 'review-items.txt');
  const text = fs.readFileSync(file);
  fs.writeFileSync(file, '{');
  assert.throws(apply, /review items/i);
  fs.writeFileSync(file, '[]');
  assert.throws(apply, /review items/i);
  fs.writeFileSync(file, text);
  const original = JSON.parse(fs.readFileSync(f.packet));
  const validationFile = path.join(f.rev, 'validation.json');
  const validation = JSON.parse(fs.readFileSync(validationFile));
  for (const [change, error] of [
    [v => { v.note = 'other answer'; }, /SPEC answer/],
    [v => { v.evidence = []; }, /no SPEC code/i],
    [v => { v.evidence[0].repo = 'acme/other'; }, /Unsupported/],
    [v => { v.evidence[0].quote = 'not present in this revision'; }, /does not match/],
    [v => { v.evidence[0].end_line = 20; }, /range/],
    [v => { v.evidence[0].revision = 'unrecorded'; }, /Unsupported/],
    [v => { v.evidence[0].source_ref_id = 'a'.repeat(40); }, /Unsupported/],
  ]) {
    const copy = structuredClone(original);
    change(copy.item_verdicts[0]);
    writeJsonAtomic(f.packet, copy);
    validation.artifacts.packets[0].sha256 = sha256File(f.packet);
    writeJsonAtomic(validationFile, validation);
    writeJsonAtomic(path.join(f.dir, 'run.json'), { ...f.run, validation_sha256: validationDigest(validation) });
    assert.throws(apply, error);
  }
  assert.ok(fs.existsSync(f.wt));
  assert.ok(!fs.existsSync(path.join(f.rev, 'finding-source.json.gz')));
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

test('Finding reader can recover a complete cited span from a frozen PR diff only', () => {
  const f = fixture(83);
  const opts = { allowDiff: true };
  const live = f.evidence.map(e => f.read(e, opts));
  assert.ok(live.every(x => !x.diff));
  git(f.source, ['worktree', 'remove', f.wt]);
  for (const [i, e] of f.evidence.entries()) {
    assert.throws(() => f.read(e), /unavailable/);
    const saved = f.read(e, opts);
    assert.equal(saved.diff, true);
    assert.equal(saved.sha, live[i].sha);
    assert.equal(saved.revision, e.revision);
    assert.deepEqual(saved.lines, live[i].lines.slice(saved.from - live[i].from, saved.to - live[i].from + 1));
    assert.equal(saved.lines[e.start_line - saved.from], e.quote);
    for (const bad of [{ end: 9999 }, { contextId: '' }, { start: 0 }, { contextId: 'old' }]) {
      assert.throws(() => f.read(e, { ...opts, ...bad }), /unavailable|Stale/);
    }
  }
  const blocked = () => assert.throws(() => f.read(f.evidence[0], opts), /unavailable/);
  writeJsonAtomic(path.join(f.dir, 'run.json'), { ...f.run, payment_data: 'restricted' });
  blocked();
  writeJsonAtomic(path.join(f.dir, 'run.json'), f.run);
  const patch = path.join(f.rev, 'review.patch');
  fs.appendFileSync(patch, 'changed');
  blocked();
});
