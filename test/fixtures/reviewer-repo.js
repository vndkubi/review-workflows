'use strict';
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const cp = require('node:child_process');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-rv-'));
  const file = name => path.join(dir, name);
  const env = { ...process.env, ARW_RUNS_DIR: file('runs'), ARW_WT_DIR: file('wt'), ARW_REPOS_FILE: file('repos.json'),
    ARW_ENV_FILE: file('none.env'), ARW_EXECUTOR_MODULE: path.resolve('test/fixtures/reviewer-executor.js'),
    ARW_TEST_PR: file('pr.json'), NODE_OPTIONS: '--require "' + path.resolve('test/fixtures/reviewer-github.js').replaceAll('\\', '/') + '"',
    ARW_GRAPH_PLANNER: 'off', ARW_SMALL_PR: 'off', ARW_PLAIN_REVIEW: 'off', ARW_SKIP_SYNTHESIS: 'off' };
  const git = (...args) => cp.execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'user.name', 'Fixture');
  git('config', 'core.autocrlf', 'false');
  const commit = code => {
    fs.writeFileSync(file('price.js'), code);
    git('add', 'price.js');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const base = commit('export const price = 1;\n');
  git('checkout', '-qb', 'feature');
  const head = commit('export const price = 2;\n');
  git('update-ref', 'refs/pull/7/head', head);
  git('remote', 'add', 'origin', dir);
  const info = { number: 7, url: 'https://github.com/acme/shop/pull/7', state: 'OPEN', isDraft: false, headRefOid: head, baseRefOid: base,
    headRefName: 'feature', baseRefName: 'main', title: 'ABC-42 change price', body: 'Fixes #8' };
  fs.writeFileSync(env.ARW_TEST_PR, JSON.stringify(info));
  fs.writeFileSync(env.ARW_REPOS_FILE, JSON.stringify({ repos: { 'acme/shop': { checkout: dir } } }));
  const root = path.join(env.ARW_RUNS_DIR, 'prs', 'acme__shop__7');
  const id = 'a'.repeat(32);
  const attempt = path.join(root, 'reviewer', 'attempts', id);
  const cli = (...args) => cp.spawnSync(process.execPath, ['src/cli/arw.js', ...args], { encoding: 'utf8', env, windowsHide: true, timeout: 90000 });
  const start = (...args) => cli('review', '--reviewer', '--repo', 'acme/shop', '--pr', '7', '--request-id', id, ...args);
  return { env, dir, git, base, head, commit, info, cli, root, attempt, id, start };
}
module.exports = { fixture };
