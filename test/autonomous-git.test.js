'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, sh, write } = require('./helpers');
const { gitAdapter } = require('../scripts/autonomous/git');

function fixture(t) {
  const root = tmpDir('arw-release-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'local');
  const remote = path.join(root, 'mirror.git');
  sh(root, ['init', '-q', '-b', 'main', 'local']);
  const git = (...args) => sh(cwd, args);
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  git('config', 'core.hooksPath', path.join(root, 'hooks'));
  write(cwd, 'source', 'base');
  write(cwd, '.gitignore', 'runs/\n.env\n');
  git('add', '--', 'source', '.gitignore');
  git('commit', '-qm', 'baseline');
  sh(root, ['clone', '-q', '--bare', '--no-local', cwd, remote]);
  git('remote', 'add', 'origin', remote);
  return { git, cwd, remote, adapter: gitAdapter(cwd) };
}

test('47,49 snapshot binds unstaged and untracked content without touching user files or index', t => {
  const { cwd, git, adapter } = fixture(t);
  const initial = adapter.snapshot();
  assert.equal(initial.tree, initial.committedTree);
  write(cwd, '.claude/launch.json', 'private');
  write(cwd, 'Sổ tay làm việc với AI.md', 'private');
  write(cwd, 'runs/autonomous/report.md', 'mutable report');
  assert.deepEqual(adapter.snapshot(), initial);
  write(cwd, 'source', 'staged');
  git('add', '--', 'source');
  write(cwd, 'source', 'unstaged');
  const index = fs.readFileSync(path.join(cwd, '.git/index'));
  const dirty = adapter.snapshot();
  assert.notEqual(dirty.tree, initial.tree);
  assert.notEqual(dirty.tree, dirty.staged);
  write(cwd, 'schema [1].json', '{}');
  const withNew = adapter.snapshot();
  assert.notEqual(withNew.tree, dirty.tree);
  assert.deepEqual(fs.readFileSync(path.join(cwd, '.git/index')), index);
  assert.equal(git('show', ':source'), 'staged');
  assert.equal(fs.readFileSync(path.join(cwd, 'source'), 'utf8'), 'unstaged');
  assert.throws(() => adapter.commit('wrong stage', withNew.tree, initial.head), /G20/);
  git('add', '--', '.claude/launch.json');
  assert.throws(() => adapter.snapshot(), /private/);
});

test('38,39 candidate drift blocks commit and wrong content or parent blocks verification', t => {
  const { cwd, git, adapter } = fixture(t);
  write(cwd, 'source', 'measured');
  git('add', '--', 'source');
  const candidate = adapter.snapshot();
  write(cwd, 'source', 'changed');
  assert.throws(() => adapter.commit('drift', candidate.tree, candidate.head), /G20/);
  assert.equal(git('rev-parse', 'HEAD'), candidate.head);
  write(cwd, 'source', 'measured');
  const sha = adapter.commit('measured content', candidate.tree, candidate.head);
  assert.equal(git('rev-parse', 'HEAD'), sha);
  adapter.verifyCommit(sha, candidate.head, candidate.tree);
  assert.throws(() => adapter.verifyCommit(sha, candidate.head, candidate.committedTree), /G20/);
  assert.throws(() => adapter.verifyCommit(sha, sha, candidate.tree), /G20/);
});

test('20 local-only bare mirror verifies exact main SHA and rejects remote or branch changes', t => {
  const { cwd, git, remote, adapter } = fixture(t);
  write(cwd, 'new', 'release');
  git('add', '--', 'new');
  const candidate = adapter.snapshot();
  const sha = adapter.commit('fixture', candidate.tree, candidate.head);
  assert.equal(adapter.remoteHead(remote), candidate.head);
  assert.throws(() => adapter.push(sha, remote + '.other'), /G20/);
  git('checkout', '-qb', 'other');
  assert.throws(() => adapter.push(sha, remote), /G20/);
  git('checkout', '-q', 'main');
  assert.notEqual(adapter.remoteHead(remote), sha);
  adapter.push(sha, remote);
  assert.equal(adapter.remoteHead(remote), sha);
});
