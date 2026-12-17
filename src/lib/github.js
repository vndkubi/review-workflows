'use strict';
// GitHub via the authenticated gh CLI, and per-PR git worktrees.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, readJsonIfExists } = require('./util');
const { git, revParse, mergeBase } = require('./git');

function gh(args, input, timeout) {
  try {
    return execFileSync('gh', args, { encoding: 'utf8', input, timeout, maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch (err) {
    throw new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${err.stderr ? String(err.stderr).trim() : err.message}`);
  }
}

function prView(repo, pr, timeout) {
  const fields = 'number,title,body,url,headRefName,baseRefName,headRefOid,baseRefOid,author,isDraft,state';
  return JSON.parse(gh(['pr', 'view', String(pr), '--repo', repo, '--json', fields], undefined, timeout));
}

// The PR's baseRefOid can lag the live branch by years. Read the PR and
// its target together, then independently verify both fetched refs.
function reviewerPrView(repo, pr, timeout, send = gh) {
  const [owner, name] = repo.split('/');
  const query = `query($owner:String!,$name:String!,$number:Int!){
    repository(owner:$owner,name:$name){pullRequest(number:$number){
      number title body url headRefName headRefOid baseRefName baseRef { name target { oid } }
      author { login } isDraft state
    }}
  }`;
  const response = JSON.parse(send(['api', 'graphql', '-f', 'query=' + query, '-f', 'owner=' + owner,
    '-f', 'name=' + name, '-F', 'number=' + pr], undefined, timeout));
  const info = response.data?.repository?.pullRequest;
  if (response.errors?.length || !info?.baseRef || info.baseRef.name !== info.baseRefName ||
      !/^[a-f0-9]{40}$/.test(info.baseRef.target?.oid || '')) throw Error('Cannot verify GitHub target ref');
  return info;
}

function reposConfig() {
  const file = process.env.ARW_REPOS_FILE ? path.resolve(process.env.ARW_REPOS_FILE) : path.join(ROOT, 'config', 'repos.json');
  return readJsonIfExists(file, { repos: {} });
}

// Local clone used to create worktrees for `repo` ("owner/name").
function sourceCheckoutFor(repo) {
  const entry = reposConfig().repos[repo];
  if (!entry || !entry.checkout) throw new Error(`no local checkout for ${repo}: add it to config/repos.json`);
  if (!fs.existsSync(entry.checkout)) throw new Error(`checkout ${entry.checkout} for ${repo} does not exist`);
  return { checkout: entry.checkout, remote: entry.remote || 'origin', test_command: entry.test_command || null };
}

// The merge-base with the target branch, so the diff is exactly what the PR
// adds. Once merged, the branch holds the head and the merge-base is the head
// itself: the base is then the parent of the PR's first commit.
function prBase(checkout, baseRef, head, firstParent) {
  const base = mergeBase(checkout, baseRef, head);
  if (base !== head) return base;
  const parent = firstParent();
  const behind = parent && parent !== head && git(checkout, ['merge-base', '--is-ancestor', parent, head], { allowFail: true }) !== null;
  if (!behind) throw new Error(`cannot tell the base of the merged PR at ${head.slice(0, 12)}: the target branch already contains it`);
  return revParse(checkout, parent);
}

function firstCommitParent(repo, pr) {
  const out = gh(['api', `repos/${repo}/pulls/${pr}/commits?per_page=100`, '--jq', '.[0].parents[0].sha']).trim();
  return out || null;
}

// Detached worktree at the PR head, diffed against prBase.
function preparePrWorktree({ repo, pr, info, worktree, attempt }) {
  if (attempt) return require('./reviewer-snapshot').checkout({ repo, pr, info, worktree, attempt });
  const { checkout, remote } = sourceCheckoutFor(repo);
  git(checkout, ['fetch', '--no-tags', remote, `+refs/pull/${pr}/head:refs/arw/pr-${pr}`, `+refs/heads/${info.baseRefName}:refs/arw/base-${pr}`]);
  const head = revParse(checkout, `refs/arw/pr-${pr}`);
  if (head !== info.headRefOid) throw new Error(`fetched head ${head} != PR head ${info.headRefOid}; the PR moved, retry`);
  const base = prBase(checkout, `refs/arw/base-${pr}`, head, () => firstCommitParent(repo, pr));
  if (fs.existsSync(worktree)) {
    const current = git(worktree, ['rev-parse', 'HEAD'], { allowFail: true });
    if (current && current.trim() === head && git(worktree, ['status', '--porcelain']).trim() === '') return { checkout: worktree, head, base, source: checkout };
    git(checkout, ['worktree', 'remove', '--force', worktree], { allowFail: true });
    fs.rmSync(worktree, { recursive: true, force: true });
  }
  git(checkout, ['worktree', 'prune']);
  git(checkout, ['worktree', 'add', '--detach', worktree, head]);
  return { checkout: worktree, head, base, source: checkout };
}

function removeWorktree(source, worktree) {
  git(source, ['worktree', 'remove', '--force', worktree], { allowFail: true });
  git(source, ['worktree', 'prune'], { allowFail: true });
}

function apiGet(apiPath) {
  return JSON.parse(gh(['api', apiPath]));
}

// GraphQL through gh: strings with -f, numbers with -F.
function graphql(query, vars = {}) {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push(typeof v === 'number' ? '-F' : '-f', `${k}=${v}`);
  return JSON.parse(gh(args));
}

function currentLogin() {
  return JSON.parse(gh(['api', 'user'])).login;
}

// Pending review = visible only to its author until they submit it on GitHub
// with their own verdict. Any older pending review by the same user is
// deleted first (GitHub allows one per user per PR).
function createPendingReview({ repo, pr, commitId, body, comments }) {
  const me = currentLogin();
  const reviews = JSON.parse(gh(['api', `repos/${repo}/pulls/${pr}/reviews?per_page=100`]));
  for (const r of reviews) {
    if (r.state === 'PENDING' && r.user && r.user.login === me) gh(['api', '--method', 'DELETE', `repos/${repo}/pulls/${pr}/reviews/${r.id}`]);
  }
  const payload = { commit_id: commitId, body, comments };
  return JSON.parse(gh(['api', '--method', 'POST', `repos/${repo}/pulls/${pr}/reviews`, '--input', '-'], JSON.stringify(payload)));
}

// PR numbers to queue: "12,15 20", [12, "15"] or 12 -> [12, 15, 20], each
// once, in order, at most 20.
const MAX_QUEUED_PRS = 20;
function parsePrList(value) {
  const parts = Array.isArray(value) ? value.map(String) : String(value == null ? '' : value).split(/[\s,]+/);
  const out = [];
  for (const p of parts.map((s) => s.trim()).filter(Boolean)) {
    if (!/^[1-9]\d*$/.test(p)) throw new Error(`"${p}" is not a PR number`);
    if (!out.includes(Number(p))) out.push(Number(p));
  }
  if (!out.length) throw new Error('give at least one PR number');
  if (out.length > MAX_QUEUED_PRS) throw new Error(`at most ${MAX_QUEUED_PRS} PR numbers at a time`);
  return out;
}

module.exports = { gh, prView, reviewerPrView, prBase, reposConfig, sourceCheckoutFor, preparePrWorktree, removeWorktree, createPendingReview, currentLogin, apiGet, graphql, parsePrList };
