'use strict';
// Read-only git helpers. Prompts are disabled so a missing credential fails
// fast instead of hanging an unattended run.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C' };
const MAX_BUFFER = 256 * 1024 * 1024;

// Only set in the isolated reviewer child, never in the dashboard.
let deadline = Infinity;
function setDeadline(at) { deadline = at; }
function boundedRead(until, fn) {
  const prior = deadline;
  deadline = Math.min(prior, until);
  try { return fn(); } finally { deadline = prior; }
}
function readOptions() {
  return {
    env: GIT_ENV,
    timeout: Number.isFinite(deadline) ? Math.max(1, Math.min(60000, deadline - Date.now())) : undefined,
    stdio: ['pipe', 'pipe', 'pipe'],
  };
}
function git(cwd, args, { allowFail = false, input } = {}) {
  try {
    return execFileSync('git', args, {
      cwd,
      ...readOptions(),
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER,
      input,
      windowsHide: true,
    });
  } catch (err) {
    if (allowFail) return null;
    const stderr = err.stderr ? String(err.stderr).trim() : err.message;
    throw new Error(`git ${args.join(' ')} failed: ${stderr}`);
  }
}

function samePath(a, b) {
  const real = (p) => {
    try {
      return path.join(fs.realpathSync.native(path.dirname(p)), path.basename(p));
    } catch {
      return path.resolve(p);
    }
  };
  const norm = (p) => (process.platform === 'win32' ? real(p).toLowerCase() : real(p));
  return norm(a) === norm(b);
}

// The git dir of worktree `wt` as the main repository `source` records it,
// or null when `wt` is not one of its worktrees.
function worktreeGitDir(source, wt) {
  const common = path.resolve(source, git(source, ['rev-parse', '--git-common-dir']).trim());
  const dir = path.join(common, 'worktrees');
  if (!fs.existsSync(dir)) return null;
  for (const name of fs.readdirSync(dir)) {
    let recorded;
    try {
      recorded = fs.readFileSync(path.join(dir, name, 'gitdir'), 'utf8').trim();
    } catch {
      continue;
    }
    if (samePath(recorded, path.join(wt, '.git'))) return path.join(dir, name);
  }
  return null;
}

// Git in a worktree that PR code has run in. That code can rewrite the
// worktree's .git file to point at a repository of its own, whose config
// runs commands (core.fsmonitor, hooks) when git runs there, on the host; or
// delete it, so git walks up to a parent repository. So the git dir comes
// from the main repository's records, never from the .git file, and hooks
// and fsmonitor are off.
function worktreeGit(source, wt, args, { allowFail = false } = {}) {
  const gitDir = worktreeGitDir(source, wt);
  if (!gitDir) {
    if (allowFail) return null;
    throw new Error(`${wt} is not a worktree of ${source}`);
  }
  return git(wt, ['--git-dir', gitDir, '--work-tree', wt, '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${path.join(gitDir, 'arw-no-hooks')}`, ...args], { allowFail });
}

function revParse(cwd, rev) {
  return git(cwd, ['rev-parse', '--verify', `${rev}^{commit}`]).trim();
}

function mergeBase(cwd, a, b) {
  return git(cwd, ['merge-base', a, b]).trim();
}

function mergeBases(cwd, a, b) {
  const out = git(cwd, ['merge-base', '--all', a, b], { allowFail: true });
  if (out == null) return [];
  return out.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^[0-9a-f]{40}$/.test(s));
}

// Uncommitted tracked changes or untracked files make a checkout unreviewable:
// the review must read exactly the frozen commit.
function isClean(cwd) {
  return git(cwd, ['status', '--porcelain', '--untracked-files=normal']).trim() === '';
}

// [{ status: 'M'|'A'|'D'|'R', path, old_path? }]
function changedFiles(cwd, base, head) {
  const out = git(cwd, ['diff', '--name-status', '-M', '-z', base, head]);
  const parts = out.split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = parts[i++];
      files.push({ status: status[0], path: parts[i++], old_path: oldPath });
    } else {
      files.push({ status: status[0], path: parts[i++] });
    }
  }
  return files;
}

function diffPatch(cwd, base, head) {
  return git(cwd, ['diff', '-M', '--no-color', '--no-ext-diff', base, head]);
}

const blobCache = new Map();
const PINNED = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const recentPinned = new Map();
const MAX_RECENT_PATHS = 2000;

// A revision miss always reads Git first. Only share storage when the
// decoded text matches exactly. The path alone can never satisfy a read.
function rememberBlob(cwd, rev, file, text) {
  if (typeof text === 'string' && PINNED.test(rev)) {
    const pathKey = `${cwd}\0${file}`;
    const prior = recentPinned.get(pathKey);
    if (prior === text) text = prior;
    else {
      if (prior === undefined && recentPinned.size >= MAX_RECENT_PATHS) {
        recentPinned.delete(recentPinned.keys().next().value);
      }
      recentPinned.set(pathKey, text);
    }
  }
  blobCache.set(`${cwd}\0${rev}\0${file}`, text);
}

// Content of <rev>:<path>, or null when the path does not exist at rev.
function showFile(cwd, rev, file) {
  const key = `${cwd}\0${rev}\0${file}`;
  if (!blobCache.has(key)) {
    rememberBlob(cwd, rev, file, git(cwd, ['show', `${rev}:${file}`], { allowFail: true }));
  }
  return blobCache.get(key);
}

// Files at `rev` containing `word` as a whole word, capped. Returns
// { files, truncated }.
function grepFiles(cwd, rev, word, pathspecs, cap) {
  const out = git(cwd, ['grep', '-l', '-w', '-F', '-e', word, rev, '--', ...pathspecs], { allowFail: true });
  if (!out) return { files: [], truncated: false };
  const files = out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.slice(rev.length + 1));
  return { files: files.slice(0, cap), truncated: files.length > cap };
}

// Read many blobs at `rev` in one `git cat-file --batch` subprocess.
// Returns Map<path, utf8Text> for existing blobs; missing/non-blob paths are omitted.
function readBlobs(cwd, rev, paths, maxBuffer = 512 * 1024 * 1024, { bounded = false } = {}) {
  const out = new Map();
  if (!paths || !paths.length) return out;
  const CHUNK = 2000;
  for (let offset = 0; offset < paths.length; offset += CHUNK) {
    const slice = paths.slice(offset, offset + CHUNK);
    const buf = execFileSync('git', ['cat-file', '--batch'], {
      cwd,
      ...(bounded ? readOptions() : {}),
      input: `${slice.map((p) => `${rev}:${p}`).join('\n')}\n`,
      maxBuffer,
      windowsHide: true,
    });
    let pos = 0;
    for (const p of slice) {
      const nl = buf.indexOf(10, pos);
      if (nl < 0) break;
      const header = buf.subarray(pos, nl).toString('utf8');
      pos = nl + 1;
      const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
      if (!m) continue; // "<object> missing"
      const size = Number(m[2]);
      if (m[1] === 'blob') out.set(p, buf.subarray(pos, pos + size).toString('utf8'));
      pos += size + 1;
    }
  }
  return out;
}

// Tracked blobs at `rev` with their git blob SHA and byte size in one git call.
// Returns Map<path, { sha, bytes }>.
function treeEntries(cwd, rev = 'HEAD') {
  const out = new Map();
  const raw = git(cwd, ['ls-tree', '-r', '-l', '-z', rev], { allowFail: true });
  if (!raw) return out;
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const meta = entry.slice(0, tab).trim().split(/\s+/);
    const rel = entry.slice(tab + 1);
    if (meta.length >= 4 && meta[1] === 'blob') {
      out.set(rel, { sha: meta[2], bytes: Number(meta[3]) || 0 });
    }
  }
  return out;
}

// Repository-relative paths with staged, unstaged, or untracked edits.
function dirtyFiles(cwd) {
  const out = new Set();
  const raw = git(cwd, ['status', '--porcelain', '-z'], { allowFail: true });
  if (!raw) return out;
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    out.add(entry.slice(3));
    if ((status.includes('R') || status.includes('C')) && parts[i + 1]) {
      out.add(parts[i + 1]);
      i += 1;
    }
  }
  return out;
}

// Cache successful immutable reads only. A failed prefetch must never
// turn a transient error into negative evidence.
function warmBlobs(cwd,rev,paths) {
  if(!PINNED.test(rev)) return 0;
  const key=p=>cwd+'\0'+rev+'\0'+p;
  const wanted=[...new Set(paths)].filter(p=>typeof p==='string' && p &&
    !/[\r\n\0]/.test(p) && !blobCache.has(key(p))).slice(0,2000);
  let count=0;
  try {
    for(const [p,text] of readBlobs(cwd,rev,wanted,32*1024*1024,{ bounded: true })) {
      rememberBlob(cwd,rev,p,text);
      count++;
    }
  } catch { /* showFile remains the authoritative fallback */ }
  return count;
}
module.exports = { warmBlobs, setDeadline, boundedRead, git, worktreeGit, worktreeGitDir, revParse, mergeBase, mergeBases, isClean, changedFiles, diffPatch, showFile, grepFiles, readBlobs, treeEntries, dirtyFiles };
