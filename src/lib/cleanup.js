'use strict';
// Disk usage and cleanup of old runs. Always reports what it would remove;
// removes only when apply is true. Kinds:
//   worktrees: PR review worktrees (and legacy repro-wt/tests-wt if present;
//              the run becomes read-only: re-validation and the source view
//              need its checkout)
//   attempts:  per-call prompt/output files (receipts, packets, reports stay)
//   runs:      whole run directories
const fs = require('node:fs');
const path = require('node:path');
const { readJsonIfExists } = require('./util');
const { RUNS, worktreeRoot } = require('./runs');
const git = require('./git');

const DAY = 24 * 3600 * 1000;

// Bytes under p (symlinks are not followed). Subtrees named in `skip` (a Set
// of absolute paths) are left out, so a caller that measures them on their
// own walks every byte once. A worktree's .git is a file; the object store
// lives in the source repo.
function sizeOf(p, skip = null) {
  let st;
  try {
    st = fs.lstatSync(p);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  let total = 0;
  const stack = [p];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (skip && skip.has(full)) continue;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(full);
      else {
        try {
          total += fs.lstatSync(full).size;
        } catch {
          /* gone */
        }
      }
    }
  }
  return total;
}

// The same walk without blocking the event loop: asynchronous reads, and a
// turn of the loop every few directories.
const YIELD_EVERY = 50;
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

async function sizeOfAsync(p, skip = null) {
  let st;
  try {
    st = await fs.promises.lstat(p);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  let total = 0;
  let dirs = 0;
  const stack = [p];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    const files = [];
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (skip && skip.has(full)) continue;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(full);
      else files.push(full);
    }
    for (let i = 0; i < files.length; i += 256) {
      const sizes = await Promise.all(files.slice(i, i + 256).map((file) => fs.promises.lstat(file).then((x) => x.size, () => 0)));
      for (const n of sizes) total += n;
    }
    dirs += 1;
    if (dirs % YIELD_EVERY === 0) await nextTurn();
  }
  return total;
}

function lastTouched(dir) {
  const run = readJsonIfExists(path.join(dir, 'run.json'), {});
  const stamps = Object.values(run.phases || run.stages || {}).map((p) => Date.parse(p.at)).filter(Number.isFinite);
  if (stamps.length) return Math.max(...stamps);
  try {
    return fs.statSync(dir).mtimeMs;
  } catch {
    return 0;
  }
}

function attemptDirs(runDir) {
  const out = [];
  for (const base of ['plan-work', 'work']) if (fs.existsSync(path.join(runDir, base, 'attempts'))) out.push(path.join(runDir, base, 'attempts'));
  const revs = path.join(runDir, 'review', 'revisions');
  if (fs.existsSync(revs)) for (const r of fs.readdirSync(revs)) if (fs.existsSync(path.join(revs, r, 'attempts'))) out.push(path.join(revs, r, 'attempts'));
  return out;
}

// What a run's size is made of, found without measuring anything: the review
// worktree (outside the run directory), and the subtrees inside it that are
// reported on their own (legacy repro-wt/tests-wt, attempt files). Each is
// measured once, and the run directory is measured without them: no byte is
// counted twice.
function plan() {
  const out = [];
  for (const kind of ['prs', 'tickets']) {
    const base = path.join(RUNS, kind);
    if (!fs.existsSync(base)) continue;
    for (const id of fs.readdirSync(base)) {
      const dir = path.join(base, id);
      if (!fs.statSync(dir).isDirectory()) continue;
      const run = readJsonIfExists(path.join(dir, 'run.json'), {});
      const worktrees = []; // { path, source, inside }
      if (kind === 'prs') {
        const source = run.identity && run.identity.source_checkout;
        const review = run.identity && run.identity.checkout;
        // Only worktrees this tool created: under the worktree root or legacy scratch worktrees.
        if (review && path.resolve(review).startsWith(path.resolve(worktreeRoot()) + path.sep) && fs.existsSync(review)) worktrees.push({ path: review, source, inside: false });
        const repro = path.join(dir, 'repro-wt'); // legacy repro worktree
        if (fs.existsSync(repro)) worktrees.push({ path: repro, source: review || source, inside: true });
        const testsWt = path.join(dir, 'tests-wt'); // legacy impacted-test worktree
        if (fs.existsSync(testsWt)) worktrees.push({ path: testsWt, source: review || source, inside: true });
      }
      out.push({ kind: kind === 'prs' ? 'pr' : 'ticket', id, dir, last: new Date(lastTouched(dir)).toISOString(), worktrees, attempts: attemptDirs(dir) });
    }
  }
  return out;
}

// The paths measured on their own, inside the run directory.
const separate = (p) => [...p.worktrees.filter((w) => w.inside).map((w) => w.path), ...p.attempts];

function finish(p, sizes, restSize) {
  const worktrees = p.worktrees.map((w) => ({ path: w.path, size: sizes.get(w.path), source: w.source }));
  const attempts = p.attempts.reduce((n, d) => n + sizes.get(d), 0);
  const inside = separate(p).reduce((n, d) => n + sizes.get(d), 0);
  const review = p.worktrees.filter((w) => !w.inside).reduce((n, w) => n + sizes.get(w.path), 0);
  return { kind: p.kind, id: p.id, dir: p.dir, size: restSize + inside + review, last: p.last, worktrees, attempts };
}

// [{ kind, id, dir, size, last, worktrees:[{path,size,source}], attempts }]
function diskUsage() {
  const rows = plan().map((p) => {
    const sizes = new Map();
    for (const d of [...separate(p), ...p.worktrees.filter((w) => !w.inside).map((w) => w.path)]) sizes.set(d, sizeOf(d));
    return finish(p, sizes, sizeOf(p.dir, new Set(separate(p))));
  });
  return rows.sort((a, b) => b.size - a.size);
}

// The same numbers, without blocking the event loop (the dashboard).
async function diskUsageAsync() {
  const rows = [];
  for (const p of plan()) {
    const sizes = new Map();
    for (const d of [...separate(p), ...p.worktrees.filter((w) => !w.inside).map((w) => w.path)]) sizes.set(d, await sizeOfAsync(d));
    rows.push(finish(p, sizes, await sizeOfAsync(p.dir, new Set(separate(p)))));
  }
  return rows.sort((a, b) => b.size - a.size);
}

function removeWorktree(wt) {
  if (wt.source && fs.existsSync(wt.source)) git.git(wt.source, ['worktree', 'remove', '--force', wt.path], { allowFail: true });
  fs.rmSync(wt.path, { recursive: true, force: true });
  if (wt.source && fs.existsSync(wt.source)) git.git(wt.source, ['worktree', 'prune'], { allowFail: true });
}

// opts: { olderThanDays, worktrees, attempts, runs, apply }
function clean({ olderThanDays = 14, worktrees = true, attempts = true, runs = false, apply = false } = {}) {
  const cutoff = Date.now() - olderThanDays * DAY;
  const actions = [];
  for (const row of diskUsage()) {
    if (Date.parse(row.last) > cutoff) continue;
    // Reviewer attempts are retained, including interrupted evidence.
    if (fs.existsSync(path.join(row.dir, 'reviewer')) || fs.existsSync(path.join(row.dir, 'owner.lock'))) continue;
    if (runs) {
      actions.push({ action: 'remove run', target: row.dir, bytes: row.size });
      if (apply) {
        row.worktrees.forEach(removeWorktree);
        fs.rmSync(row.dir, { recursive: true, force: true });
      }
      continue;
    }
    if (worktrees) {
      for (const wt of row.worktrees) {
        actions.push({ action: 'remove worktree', target: wt.path, bytes: wt.size });
        if (apply) removeWorktree(wt);
      }
    }
    if (attempts && row.attempts) {
      for (const d of attemptDirs(row.dir)) {
        actions.push({ action: 'remove attempt files', target: d, bytes: sizeOf(d) });
        if (apply) fs.rmSync(d, { recursive: true, force: true });
      }
    }
  }
  const indexCache = require('./index-cache');
  const idxRoot = path.join(RUNS, 'cache', 'index');
  if (fs.existsSync(idxRoot)) {
    const keep = indexCache.cacheKey();
    for (const name of fs.readdirSync(idxRoot)) {
      if (name === keep) continue;
      const target = path.join(idxRoot, name);
      actions.push({ action: 'remove stale index cache', target, bytes: sizeOf(target) });
      if (apply) fs.rmSync(target, { recursive: true, force: true });
    }
  }
  return { applied: Boolean(apply), cutoff: new Date(cutoff).toISOString(), actions, bytes: actions.reduce((n, a) => n + a.bytes, 0) };
}

module.exports = { diskUsage, diskUsageAsync, clean, sizeOf };
