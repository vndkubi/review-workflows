'use strict';
// Read-only excerpts for one validated revision. Never a replacement for
// a checkout when validating, resuming, reproducing or approving a review.
const fs = require('node:fs');
const path = require('node:path');
const { gzipSync, gunzipSync } = require('node:zlib');
const { git, worktreeGit, worktreeGitDir } = require('./git');
const { prDir, worktreeDir, worktreeRoot } = require('./runs');
const { loadContext, revisionDir } = require('./freeze');
const { readJson, sha256, writeFileAtomic } = require('./util');
const { verifyArtifacts } = require('./artifacts');
const { reviewItemsEntry, specAnswers } = require('./spec-evidence');
const { quoteMatchesAt } = require('./validate');

const NAME = 'finding-source.json.gz';
const LIMIT = 16 * 1024 * 1024;
const RADIUS = 8;
const NO_SPEC = 'No SPEC code citations. Preview without --include-spec for findings only.';

function boundReview(dir, includeSpec = false) {
  const run = readJson(path.join(dir, 'run.json'));
  const ctx = loadContext(dir);
  if (ctx.context_id !== ctx.context_digest.slice(0, 16)) throw Error('Unexpected context id');
  const rev = revisionDir(dir, ctx.context_id);
  for (const part of [path.join(dir, 'review'), path.dirname(rev), rev]) {
    if (fs.lstatSync(part).isSymbolicLink()) throw Error('Linked review directory');
  }
  const validation = readJson(path.join(rev, 'validation.json'));
  if (run.kind !== 'pr-review' || (run.review?.context_id && run.review.context_id !== ctx.context_id) ||
      validation.context_id !== ctx.context_id || validation.context_digest !== ctx.context_digest ||
      validation.status !== 'EXECUTED_PASS' || !validation.complete || validation.gaps.length || validation.drift.length ||
      run.phases?.batch?.status !== 'EXECUTED_PASS' || run.payment_data === 'restricted' || run.identity.local ||
      run.identity.reviewer || fs.existsSync(path.join(dir, 'reviewer'))) {
    throw Error('Archive needs a complete, unrestricted standard PR review');
  }
  const packets = new Map();
  verifyArtifacts(dir, validation, run, packets);
  if (includeSpec) {
    if (!validation.items?.length) throw Error(NO_SPEC);
    let bytes, items;
    try {
      bytes = fs.readFileSync(path.join(rev, 'inputs', 'review-items.txt'));
      items = JSON.parse(bytes);
    } catch { /* A broken snapshot must stop removal, even if the findings are fine. */ }
    if (!reviewItemsEntry(ctx, validation, bytes, items)) {
      throw Error('Cannot verify the review items for this SPEC. Keep the worktree.');
    }
  }
  return { run, ctx, validation, packets, file: path.join(rev, NAME) };
}

function sameAdmin(marker, admin) {
  const line = fs.readFileSync(marker, 'utf8').trim();
  if (!line.startsWith('gitdir: ')) return false;
  const recorded = path.resolve(path.dirname(marker), line.slice(8));
  return path.relative(fs.realpathSync.native(recorded), fs.realpathSync.native(admin)) === '';
}

function checkCheckout(dir, repo, pr, source, wt, { run, ctx }) {
  const id = run.identity;
  if (id.repo !== repo || id.pr !== pr || path.resolve(id.source_checkout) !== source ||
      path.resolve(id.checkout) !== wt || ctx.source.checkout !== wt ||
      id.head_sha !== ctx.source.head_sha || id.base_sha !== ctx.source.base_sha ||
      ![id.head_sha, id.base_sha].every(x => /^[a-f0-9]{40}$/.test(x))) throw Error('PR checkout identity mismatch');
  if (fs.existsSync(path.join(dir, 'review', 'driver.lock')) ||
      Object.values(run.phases).some(p => p.status === 'RUNNING')) throw Error('Review active');
  const parent = path.dirname(dir);
  for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
    const sibling = path.join(parent, entry.name);
    if (!entry.isDirectory() || path.relative(dir, sibling) === '') continue;
    const file = path.join(sibling, 'run.json');
    if (!fs.existsSync(file)) continue;
    const other = readJson(file).identity?.checkout;
    if (other && fs.existsSync(other) && fs.realpathSync.native(other) === fs.realpathSync.native(wt)) {
      throw Error('Worktree shared with another PR');
    }
  }
  const admin = worktreeGitDir(source, wt);
  const marker = path.join(wt, '.git');
  if (!admin || fs.lstatSync(wt).isSymbolicLink() || !fs.lstatSync(marker).isFile() ||
      fs.lstatSync(worktreeRoot()).isSymbolicLink() ||
      !sameAdmin(marker, admin) ||
      fs.existsSync(path.join(admin, 'locked')) || fs.readFileSync(path.join(admin, 'HEAD'), 'utf8').trim() !== id.head_sha) {
    throw Error('Expected an unlocked, registered detached PR worktree at the reviewed commit');
  }
  if (worktreeGit(source, wt, ['status', '--porcelain', '--ignored', '--untracked-files=all', '--ignore-submodules=none']) ||
      worktreeGit(source, wt, ['ls-files', '-v']).split('\n').some(line => line && !line.startsWith('H '))) {
    throw Error('Worktree must be clean, including ignored files');
  }
}

function capture(source, { ctx, run, packets, validation }, includeSpec) {
  const groups = new Map(), ids = new Set();
  let citations = 0;
  function collect(evidence) {
    for (const e of evidence) {
      if (e.kind !== 'code') continue;
      if (e.repo || !e.path || e.path.includes('\0') ||
          (includeSpec && (e.source_ref_id || (e.revision != null && !['base', 'reviewed'].includes(e.revision))))) {
        throw Error('Unsupported citation');
      }
      const rev = e.revision === 'base' ? ctx.source.base_sha : ctx.source.head_sha;
      const key = rev + ':' + e.path;
      if (!groups.has(key)) groups.set(key, { rev, file: e.path, refs: [] });
      groups.get(key).refs.push(e);
      citations++;
    }
  }

  const jobs = new Map();
  if (includeSpec) {
    for (const job of validation.jobs) {
      if (job.status === 'EXECUTED_PASS') jobs.set('packets/' + job.role + '/' + job.unit_id + '.json', job);
    }
  }
  const rows = [];
  for (const [rel, bytes] of packets) {
    const packet = JSON.parse(bytes);
    for (const f of packet.findings || []) {
      ids.add(f.id);
      collect(f.evidence || []);
    }
    if (jobs.has(rel) && packet.item_verdicts?.length) rows.push({ ...jobs.get(rel), packet });
  }
  if (validation.findings.some(f => !ids.has(f.id))) throw Error('Missing finding packet');
  const findingCount = citations;
  if (includeSpec) {
    const answer = specAnswers(validation, rows);
    for (const item of validation.items) {
      for (const note of item.verdicts || []) {
        const { evidence } = answer(item.id, note);
        if (!evidence) throw Error('Cannot match a SPEC answer to its accepted packet. Keep the worktree.');
        collect(evidence);
      }
    }
    if (citations === findingCount) throw Error(NO_SPEC);
  }
  const pieces = [];
  let size = 0;
  for (const [key, { rev, file, refs }] of groups) {
    const lines = git(source, ['--no-lazy-fetch', '--no-replace-objects', 'cat-file', 'blob', key]).split('\n');
    const ranges = [];
    for (const e of refs.sort((a, b) => a.start_line - b.start_line)) {
      const match = quoteMatchesAt(lines, e.start_line, e.end_line, e.quote);
      if (!match.ok) throw Error('Citation does not match pinned source');
      if (includeSpec && (e.end_line > lines.length || match.how.endsWith('+end_slack'))) {
        throw Error('Cannot verify the exact citation range. Keep the worktree.');
      }
      const from = Math.max(1, e.start_line - RADIUS), to = Math.min(lines.length, e.end_line + RADIUS);
      const last = ranges.at(-1);
      if (last && last.to + 1 >= from) last.to = Math.max(last.to, to);
      else ranges.push({ from, to });
    }
    for (const { from, to } of ranges) {
      const part = { rev, file, from, to, lines: lines.slice(from - 1, to) };
      size += Buffer.byteLength(JSON.stringify(part));
      if (size > LIMIT) throw Error('Archive too large, keep worktree');
      pieces.push(part);
    }
  }
  return { version: 1, context: ctx.context_digest, validation: run.validation_sha256, citations,
    ...(includeSpec ? { specCitations: citations - findingCount } : {}), pieces };
}

function readArchive(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > LIMIT + 65536) throw Error('Invalid archive');
  const bytes = fs.readFileSync(file);
  if (sha256(bytes) !== fs.readFileSync(file + '.sha256', 'utf8')) throw Error('Archive checksum mismatch');
  return bytes;
}

function decode(bytes, review) {
  const json = gunzipSync(bytes, { maxOutputLength: LIMIT });
  const data = JSON.parse(json);
  if (data.version !== 1 || data.context !== review.ctx.context_digest ||
      data.validation !== review.run.validation_sha256) throw Error('Stale finding archive');
  return data;
}

function archive(repo, pr, apply = false, { includeSpec = false } = {}) {
  if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isSafeInteger(pr) || pr < 1) throw Error('Expected owner/name and PR number');
  const dir = prDir(repo, pr), wt = worktreeDir(repo, pr);
  if (!fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink()) throw Error('Missing PR directory');
  const source = path.resolve(require('./github').sourceCheckoutFor(repo).checkout);
  return require('./review-owner').withOwner(dir, 'archive', lease => {
    const review = boundReview(dir, includeSpec);
    checkCheckout(dir, repo, pr, source, wt, review);
    const data = capture(source, review, includeSpec);
    const raw = Buffer.from(JSON.stringify(data));
    const bytes = gzipSync(raw);
    const check = input => {
      if (sha256(input) !== sha256(bytes) || JSON.stringify(decode(input, review)) !== raw.toString()) throw Error('Archive verification failed');
    };
    check(bytes);
    const result = { applied: false, worktree: wt, worktreeBytes: require('./cleanup').sizeOf(wt), archiveBytes: bytes.length + 64, citations: data.citations };
    if (includeSpec) result.specCitations = data.specCitations;
    if (apply === true) {
      writeFileAtomic(review.file, bytes);
      writeFileAtomic(review.file + '.sha256', sha256(bytes));
      const current = boundReview(dir, includeSpec);
      check(readArchive(current.file));
      if (current.ctx.context_digest !== data.context || current.run.validation_sha256 !== data.validation) throw Error('Review changed');
      checkCheckout(dir, repo, pr, source, wt, current);
      lease.check();
      // Git has the final veto. Never force, prune, or fall back to rm.
      git(source, ['worktree', 'remove', wt]);
      result.applied = true;
    }
    return result;
  });
}

function archivedSource(dir, sha, file, start, end, radius) {
  const review = boundReview(dir);
  const data = decode(readArchive(review.file), review);
  if (![start, end, radius].every(Number.isSafeInteger) || start < 1 || end < start || radius < 0) return null;
  const part = data.pieces.find(p => p.rev === sha && p.file === file && p.from <= start && p.to >= end);
  if (!part) return null;
  const from = Math.max(part.from, start - radius), to = Math.min(part.to, end + radius);
  return { archived: true, from, to, lines: part.lines.slice(from - part.from, to - part.from + 1) };
}

module.exports = { archive, archivedSource };
