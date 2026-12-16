'use strict';
// Zero-model, zero-network, zero-mutation offline preflight checker (`arw check --offline`).
// Produces deterministic LEAD signals (never confirmed findings, approval is always null)
// with explicit check execution status and coverage gaps.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { parseArgs } = require('./util');
const { detectDeletedAssertions } = require('./deleted-assertions');
const { parsePatch } = require('./patch');
const staticEvidence = require('./static-evidence');
const { referencePatterns } = require('./test-reference');
const { scanStructuralLeads } = require('./structural-leads');
const risk = require('./risk');
const { scrubbedEnv } = require('./worker-env');

const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const SOURCE_CODE_RE = /\.(java|kt|py|tsx?|jsx?|mjs|cjs|go|rs|swift)$/i;
const MAX_LEADS_PER_CHECK = 80;
const DEFAULT_LINTER_TIMEOUT_MS = 5000;
const MAX_BLOB_BYTES = 16 * 1024 * 1024;
const CAT_FILE_MAX_BUFFER = 64 * 1024 * 1024;

const DISABLED_TEST_RULES = [
  { re: /@(?:Disabled|Ignore)\b/, label: 'Java/Kotlin disabled test annotation' },
  { re: /@(?:pytest\.mark\.skip(?:if)?|unittest\.skip(?:If|Unless)?)\b|\bpytest\.skip\s*\(/, label: 'Python skipped test marker' },
  { re: /\b(?:it|test|describe)\.skip\s*\(|\b(?:xit|xtest|xdescribe)\s*\(/, label: 'JS/TS skipped test call' },
  { re: /\bt\.Skip(?:f|Now)?\s*\(/, label: 'Go skipped test call' },
  { re: /#\[ignore\b/, label: 'Rust ignored test attribute' },
];

const REDACT_PATTERNS = [
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]+-----|$)/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  /\bsk_live_[0-9A-Za-z]{20,}\b/g,
  /(\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|private[_-]?key|auth[_-]?token)\s*[:=]\s*['"])([A-Za-z0-9/+=_-]{20,})(['"])/gi,
];

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function redactText(input) {
  if (typeof input !== 'string') return input;
  let out = input;
  for (const re of REDACT_PATTERNS) {
    out = out.replace(re, (match, g1, _g2, g3) => (g1 && g3 ? `${g1}[REDACTED]${g3}` : '[REDACTED]'));
  }
  return out;
}

function redactDeep(value) {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v);
    return out;
  }
  return value;
}

function offlineGitEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
  };
}

function gitOffline(cwd, args, { allowFail = false, encoding = 'utf8' } = {}) {
  try {
    return execFileSync('git', args, {
      cwd,
      env: offlineGitEnv(),
      encoding,
      maxBuffer: CAT_FILE_MAX_BUFFER,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (allowFail) return null;
    const msg = (err.stderr ? String(err.stderr) : err.message).trim().split(/\r?\n/)[0];
    throw new Error(`git ${args[0]} failed: ${redactText(msg)}`);
  }
}

function readSingleBlob(top, oid) {
  const r = spawnSync('git', ['cat-file', '--batch'], {
    cwd: top,
    env: offlineGitEnv(),
    input: `${oid}\n`,
    maxBuffer: MAX_BLOB_BYTES + 4096,
    windowsHide: true,
  });
  if (r.error) {
    const reason = r.error.code === 'ENOBUFS' ? 'blob_too_large' : 'blob_read_error';
    return { ok: false, reason, detail: redactText(r.error.message || r.error.code || 'cat-file error') };
  }
  if (r.status !== 0 || !r.stdout) {
    const errMsg = r.stderr ? String(r.stderr).trim().split(/\r?\n/)[0] : `git cat-file exited ${r.status}`;
    return { ok: false, reason: 'blob_read_error', detail: redactText(errMsg || 'cat-file failed') };
  }
  const buf = r.stdout;
  const nl = buf.indexOf(0x0a);
  if (nl < 0) return { ok: false, reason: 'blob_read_error', detail: 'truncated cat-file header' };
  const header = buf.slice(0, nl).toString('utf8');
  if (header.endsWith(' missing')) return { ok: false, reason: 'missing_blob', detail: 'git object missing' };
  const parts = header.split(' ');
  const size = Number(parts[parts.length - 1]);
  if (!Number.isFinite(size) || size < 0) return { ok: false, reason: 'blob_read_error', detail: 'invalid cat-file size' };
  if (size > MAX_BLOB_BYTES) return { ok: false, reason: 'blob_too_large', detail: `blob size ${size} exceeds ${MAX_BLOB_BYTES} byte limit` };
  const start = nl + 1;
  if (start + size > buf.length) return { ok: false, reason: 'blob_read_error', detail: 'truncated cat-file body' };
  const content = buf.slice(start, start + size);
  if (content.includes(0)) return { ok: true, binary: true, text: null };
  return { ok: true, binary: false, text: content.toString('utf8') };
}

function readBlobsByOid(top, oids) {
  const unique = [...new Set(oids.filter(Boolean))];
  const blobs = new Map();
  const binaryOids = new Set();
  const errors = new Map();
  if (!unique.length) return { blobs, binaryOids, errors };

  const r = spawnSync('git', ['cat-file', '--batch'], {
    cwd: top,
    env: offlineGitEnv(),
    input: unique.join('\n') + '\n',
    maxBuffer: CAT_FILE_MAX_BUFFER,
    windowsHide: true,
  });

  if (r.error || r.status !== 0 || !r.stdout) {
    // If the batch call failed (e.g. ENOBUFS because one blob is huge, or git error),
    // try bounded per-oid reads when batch overflowed; otherwise record explicit errors for every oid.
    if (r.error && r.error.code === 'ENOBUFS' && unique.length > 1) {
      for (const oid of unique) {
        const one = readSingleBlob(top, oid);
        if (one.ok) {
          if (one.binary) binaryOids.add(oid);
          else blobs.set(oid, one.text);
        } else {
          errors.set(oid, { reason: one.reason, detail: one.detail });
        }
      }
      return { blobs, binaryOids, errors };
    }
    const reason = r.error && r.error.code === 'ENOBUFS' ? 'blob_too_large' : 'blob_read_error';
    const detail = redactText(
      (r.error && (r.error.message || r.error.code))
      || (r.stderr && String(r.stderr).trim().split(/\r?\n/)[0])
      || `git cat-file exited ${r.status}`,
    );
    for (const oid of unique) errors.set(oid, { reason, detail });
    return { blobs, binaryOids, errors };
  }

  const buf = r.stdout;
  let offset = 0;
  for (let i = 0; i < unique.length; i += 1) {
    const oid = unique[i];
    const nl = buf.indexOf(0x0a, offset);
    if (nl < 0) {
      for (let j = i; j < unique.length; j += 1) {
        errors.set(unique[j], { reason: 'blob_read_error', detail: 'truncated cat-file batch output' });
      }
      break;
    }
    const header = buf.slice(offset, nl).toString('utf8');
    offset = nl + 1;
    if (header.endsWith(' missing')) {
      errors.set(oid, { reason: 'missing_blob', detail: 'git object missing' });
      continue;
    }
    const parts = header.split(' ');
    const size = Number(parts[parts.length - 1]);
    if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) {
      for (let j = i; j < unique.length; j += 1) {
        errors.set(unique[j], { reason: 'blob_read_error', detail: 'malformed or truncated cat-file batch entry' });
      }
      break;
    }
    const content = buf.slice(offset, offset + size);
    offset += size + 1; // trailing LF
    if (size > MAX_BLOB_BYTES) {
      errors.set(oid, { reason: 'blob_too_large', detail: `blob size ${size} exceeds ${MAX_BLOB_BYTES} byte limit` });
      continue;
    }
    if (content.includes(0)) {
      binaryOids.add(oid);
    } else {
      blobs.set(oid, content.toString('utf8'));
    }
  }
  return { blobs, binaryOids, errors };
}

function parseLsFilesStageZ(raw) {
  const map = new Map();
  for (const rec of String(raw || '').split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(' ');
    const filePath = rec.slice(tab + 1);
    const mode = meta[0];
    const oid = meta[1];
    const stage = Number(meta[2] || 0);
    if (stage === 0 && filePath) map.set(filePath, { mode, oid });
  }
  return map;
}

function parseLsTreeZ(raw) {
  const map = new Map();
  for (const rec of String(raw || '').split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(' ');
    const filePath = rec.slice(tab + 1);
    const mode = meta[0];
    const type = meta[1];
    const oid = meta[2];
    if (type === 'blob' && filePath) map.set(filePath, { mode, oid });
  }
  return map;
}

// Parses `git diff --name-status -z` into exact, NUL-delimited file status records.
function parseNameStatusZ(raw) {
  const tokens = String(raw || '').split('\0');
  const records = [];
  let i = 0;
  while (i < tokens.length) {
    const code = tokens[i];
    if (!code) {
      i += 1;
      continue;
    }
    const kind = code[0];
    if (kind === 'R' || kind === 'C') {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 3;
      if (newPath) {
        records.push({
          code,
          status: kind === 'R' ? 'renamed' : 'copied',
          old_path: oldPath || null,
          path: newPath,
        });
      }
    } else {
      const filePath = tokens[i + 1];
      i += 2;
      if (filePath) {
        const status = kind === 'D' ? 'deleted'
          : kind === 'A' ? 'added'
            : kind === 'T' ? 'typechange'
              : 'modified';
        records.push({ code, status, old_path: filePath, path: filePath });
      }
    }
  }
  return records;
}

// Decodes Git C-quoted paths (still emitted for paths containing quotes, tabs, or backslashes
// even when core.quotePath=false) into exact UTF-8 paths.
function unquoteGitPath(raw) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.replace(/\t$/, '');
  if (!(trimmed.startsWith('"') && trimmed.endsWith('"'))) return trimmed;
  const inner = trimmed.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = inner[i + 1];
    if (next == null) break;
    if (/[0-7]/.test(next)) {
      const oct = inner.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
      bytes.push(parseInt(oct, 8) & 0xff);
      i += oct.length;
    } else {
      const esc = { n: 0x0a, r: 0x0d, t: 0x09, b: 0x08, f: 0x0c, v: 0x0b, a: 0x07, '"': 0x22, '\\': 0x5c }[next];
      if (esc !== undefined) bytes.push(esc);
      else bytes.push(...Buffer.from(next, 'utf8'));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function normalizeParsedDiffPath(raw, prefixRe = null) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/\t$/, '');
  const wasQuoted = trimmed.startsWith('"') && trimmed.endsWith('"');
  const unquoted = wasQuoted ? unquoteGitPath(trimmed) : trimmed;
  if (unquoted === '/dev/null') return null;
  // parsePatch() already stripped `a/` or `b/` from unquoted `---`/`+++` headers.
  // Only strip the pinned prefix once when C-quoting prevented parsePatch() from stripping it.
  return (wasQuoted && prefixRe) ? unquoted.replace(prefixRe, '') : unquoted;
}

function captureSnapshot({ dir, mode = 'branch', base = null, head = null }) {
  const resolved = path.resolve(dir || process.cwd());
  if (!fs.existsSync(resolved)) throw new Error(`repository path does not exist: ${resolved}`);
  const gitDir = gitOffline(resolved, ['rev-parse', '--git-dir'], { allowFail: true });
  if (!gitDir) throw new Error(`${resolved} is not a git repository`);
  const top = gitOffline(resolved, ['rev-parse', '--show-toplevel']).trim();

  const effectiveMode = head ? 'range' : mode;
  if (!['branch', 'staged', 'range'].includes(effectiveMode)) {
    throw new Error(`unsupported --mode "${effectiveMode}" (expected branch or staged)`);
  }

  let requestedBase = base || null;
  let effectiveBase = null;
  let headSha = null;
  let diffText = '';
  let nameStatusRaw = '';
  let entries = new Map();
  let snapshotDigest = null;

  if (effectiveMode === 'staged') {
    const unmerged = gitOffline(top, ['ls-files', '--unmerged', '-z']);
    if (unmerged && unmerged.length > 0) {
      throw new Error('cannot inspect staged snapshot: index has unmerged conflicts');
    }
    const indexBefore = gitOffline(top, ['ls-files', '--stage', '-z']);
    entries = parseLsFilesStageZ(indexBefore);
    const curHead = gitOffline(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowFail: true });
    effectiveBase = curHead ? curHead.trim() : null;
    requestedBase = requestedBase || (effectiveBase ? 'HEAD' : null);
    headSha = null;
    const diffCommon = [
      '-c', 'core.quotePath=false',
      '-c', 'diff.noprefix=false',
      '-c', 'diff.mnemonicPrefix=false',
      'diff', '--cached', '--no-ext-diff', '--no-textconv',
    ];
    const diffTarget = effectiveBase ? [] : [EMPTY_TREE_SHA];
    nameStatusRaw = gitOffline(top, [...diffCommon, '--name-status', '-z', ...diffTarget]);
    diffText = gitOffline(top, [...diffCommon, '--src-prefix=a/', '--dst-prefix=b/', '--no-color', ...diffTarget]);
    const indexAfter = gitOffline(top, ['ls-files', '--stage', '-z']);
    if (indexAfter !== indexBefore) {
      throw new Error('staged index changed while capturing snapshot; retry once index is idle');
    }
    snapshotDigest = sha256(JSON.stringify({
      mode: 'staged',
      effective_base: effectiveBase,
      head: null,
      index_sha256: sha256(indexBefore),
      name_status_sha256: sha256(nameStatusRaw),
      diff_sha256: sha256(diffText),
    }));
  } else {
    const headRef = head || 'HEAD';
    const resolvedHead = gitOffline(top, ['rev-parse', '--verify', '--quiet', `${headRef}^{commit}`], { allowFail: true });
    if (!resolvedHead) throw new Error(`head revision "${headRef}" not found`);
    headSha = resolvedHead.trim();

    requestedBase = base || 'main';
    let baseCommit = gitOffline(top, ['rev-parse', '--verify', '--quiet', `${requestedBase}^{commit}`], { allowFail: true });
    if (!baseCommit && !base) {
      baseCommit = gitOffline(top, ['rev-parse', '--verify', '--quiet', 'origin/main^{commit}'], { allowFail: true })
        || gitOffline(top, ['rev-parse', '--verify', '--quiet', 'master^{commit}'], { allowFail: true })
        || gitOffline(top, ['rev-parse', '--verify', '--quiet', 'origin/master^{commit}'], { allowFail: true });
    } else if (!baseCommit && base) {
      baseCommit = gitOffline(top, ['rev-parse', '--verify', '--quiet', `origin/${base}^{commit}`], { allowFail: true });
    }
    if (!baseCommit) throw new Error(`base revision "${requestedBase}" not found`);
    const baseSha = baseCommit.trim();
    const mb = gitOffline(top, ['merge-base', baseSha, headSha], { allowFail: true });
    if (!mb || !mb.trim()) {
      throw new Error(`cannot determine merge-base between "${requestedBase}" (${baseSha.slice(0, 12)}) and "${headRef}" (${headSha.slice(0, 12)}); ensure full history is fetched and revisions share ancestry`);
    }
    effectiveBase = mb.trim();
    const diffCommon = [
      '-c', 'core.quotePath=false',
      '-c', 'diff.noprefix=false',
      '-c', 'diff.mnemonicPrefix=false',
      'diff', '--no-ext-diff', '--no-textconv',
    ];
    nameStatusRaw = gitOffline(top, [...diffCommon, '--name-status', '-z', `${effectiveBase}..${headSha}`]);
    diffText = gitOffline(top, [...diffCommon, '--src-prefix=a/', '--dst-prefix=b/', '--no-color', `${effectiveBase}..${headSha}`]);
    const treeRaw = gitOffline(top, ['ls-tree', '-r', '-z', headSha]);
    entries = parseLsTreeZ(treeRaw);
    snapshotDigest = sha256(JSON.stringify({
      mode: effectiveMode,
      effective_base: effectiveBase,
      head: headSha,
      name_status_sha256: sha256(nameStatusRaw),
      diff_sha256: sha256(diffText),
    }));
  }

  // Authoritative changed file list & statuses from NUL-delimited `--name-status -z`.
  const fileRecords = parseNameStatusZ(nameStatusRaw);
  const statusByPath = new Map();
  for (const r of fileRecords) statusByPath.set(r.path, r);

  const changedFiles = [...new Set(fileRecords.map((r) => r.path))].sort();
  const deletedFiles = new Set(fileRecords.filter((r) => r.status === 'deleted').map((r) => r.path));
  const nonDeletedFiles = [...new Set(fileRecords.filter((r) => r.status !== 'deleted').map((r) => r.path))].sort();

  // Attach authoritative status to unified-diff entries, decode any C-quoted paths,
  // and record explicit gaps if any hunk-bearing diff path fails to map back to --name-status -z.
  const deletedDiff = [];
  const rawParsed = parsePatch(diffText);
  const unmappedDiffPaths = [];
  const parsedDiff = [];
  for (const f of rawParsed) {
    const hasHeaderPrefix = Boolean((f.hunks && f.hunks.length > 0) || f.added > 0 || f.removed > 0);
    const cleanPath = normalizeParsedDiffPath(f.path, hasHeaderPrefix ? /^b\// : null);
    const cleanOld = normalizeParsedDiffPath(f.old_path, hasHeaderPrefix ? /^a\// : null);
    if (cleanOld && deletedFiles.has(cleanOld) && (!cleanPath || cleanPath === cleanOld)) {
      deletedDiff.push({ ...f, path: cleanOld });
      continue;
    }
    const rec = (cleanPath && statusByPath.get(cleanPath)) || null;
    if (!rec) {
      if (cleanOld && deletedFiles.has(cleanOld)) continue;
      if ((f.hunks && f.hunks.length > 0) || f.added > 0) {
        unmappedDiffPaths.push(cleanPath || cleanOld || '<unknown>');
      }
      continue;
    }
    if (rec.status === 'deleted') continue;
    parsedDiff.push({
      ...f,
      path: rec.path,
      old_path: rec.old_path || cleanOld || rec.path,
      status: rec.status,
    });
  }

  const missingBlobs = [];
  const unreadableBlobs = [];
  const symlinks = new Set();
  const binaryFiles = new Set();
  const oidsToRead = [];
  const pathToOid = new Map();

  for (const p of nonDeletedFiles) {
    const e = entries.get(p);
    if (!e) {
      missingBlobs.push(p);
      continue;
    }
    if (e.mode === '120000') {
      symlinks.add(p);
      continue;
    }
    if (e.mode === '160000') {
      unreadableBlobs.push({ path: p, reason: 'unsupported_snapshot', detail: `gitlink/submodule skipped: ${p}` });
      continue;
    }
    pathToOid.set(p, e.oid);
    oidsToRead.push(e.oid);
  }

  const readRes = readBlobsByOid(top, oidsToRead);
  for (const [p, oid] of pathToOid.entries()) {
    if (readRes.binaryOids.has(oid)) {
      binaryFiles.add(p);
    } else if (readRes.errors.has(oid)) {
      const err = readRes.errors.get(oid);
      unreadableBlobs.push({ path: p, reason: err.reason, detail: `${p}: ${err.detail}` });
    } else if (!readRes.blobs.has(oid)) {
      unreadableBlobs.push({ path: p, reason: 'blob_read_error', detail: `${p}: blob missing from cat-file output` });
    }
  }
  for (const f of parsedDiff) {
    if (f.binary && f.path) binaryFiles.add(f.path);
  }

  const readBlob = (relPath) => {
    const oid = pathToOid.get(relPath);
    if (!oid) return null;
    return readRes.blobs.has(oid) ? readRes.blobs.get(oid) : null;
  };
  const allFiles = [...entries.keys()].sort();

  return {
    top,
    mode: effectiveMode,
    requestedBase,
    effectiveBase,
    headSha,
    snapshotDigest,
    entries,
    diffText,
    parsedDiff,
    deletedDiff,
    changedFiles,
    deletedFiles: [...deletedFiles].sort(),
    nonDeletedFiles,
    missingBlobs,
    unreadableBlobs,
    unmappedDiffPaths,
    binaryFiles,
    symlinks,
    readBlob,
    listFiles: () => allFiles,
  };
}

function scanDisabledTests(parsedDiff) {
  const hits = [];
  for (const f of parsedDiff || []) {
    if (!f || f.binary || f.status === 'deleted' || !f.path || !staticEvidence.isTest(f.path)) continue;
    for (const h of f.hunks || []) {
      for (const l of h.lines || []) {
        if (l.type !== '+') continue;
        for (const { re, label } of DISABLED_TEST_RULES) {
          if (re.test(l.text)) {
            hits.push({
              path: f.path,
              line: l.new_line,
              rule: 'arw.test.disabled',
              message: `${label} added on line ${l.new_line}; verify tests were not weakened or bypassed`,
              on_added_line: true,
            });
            break;
          }
        }
      }
    }
  }
  return hits;
}

const regular = entry => entry?.mode === '100644' || entry?.mode === '100755';
const REFERENCE_LIMITS = { reference_budget_ms: 600, pattern_batch_size: 128, arg_bytes: 16384, maxBuffer: 4 * 1024 * 1024 };

// -o reports a single non-overlapping match. Separate competing literals, even
// when they only overlap at a suffix/prefix (e.g. "a/b" and "b/c").
function competes(a, b, word) {
  // -w forbids a boundary within a plain identifier (Key vs KeyParser).
  if (word && /^\w+$/.test(a) && /^\w+$/.test(b)) return false;
  if (a.includes(b) || b.includes(a)) return true;
  for (let i = 1; i < Math.min(a.length, b.length); i++) {
    if (a.endsWith(b.slice(0, i)) || b.endsWith(a.slice(0, i))) return true;
  }
  return false;
}

function referenceBatches(sources, limits, skip, fail, expired) {
  const groups = new Map();
  const counts = new Map();
  for (const src of sources) {
    const name = path.posix.parse(src).name;
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  for (const src of sources) {
    const globs = require('./adapters').packForPath(src)?.testPatterns?.grepGlobs;
    const { word, patterns } = referencePatterns(src, {
      conservative: true, ambiguous: counts.get(path.posix.parse(src).name) > 1,
    });
    if (!globs?.length || patterns.some(p => !p || /[\r\n]/.test(p))) {
      skip(src, 'unsupported_pattern');
      continue;
    }
    if (!patterns.length) { skip(src, 'ambiguous_name'); continue; }
    const key = JSON.stringify([globs, word]);
    if (!groups.has(key)) groups.set(key, { globs, word, owners: new Map() });
    const { owners } = groups.get(key);
    for (const p of patterns) {
      if (!owners.has(p)) owners.set(p, []);
      owners.get(p).push(src);
    }
  }
  const batches = [];
  for (const { globs, word, owners } of groups.values()) {
    const pool = [];
    for (const [p, paths] of owners) {
      if (paths.length !== 1) { for (const src of paths) skip(src, 'ambiguous_name'); continue; }
      if (expired()) { fail(paths[0], 'budget_exceeded'); continue; }
      const bytes = Buffer.byteLength(p) + 6;
      if (bytes > limits.arg_bytes) { fail(paths[0], 'argument_limit'); continue; }
      let batch = pool.find(b => b.bytes + bytes <= limits.arg_bytes && b.owners.size < limits.pattern_batch_size
        && ![...b.owners.keys()].some(other => competes(p, other, word)));
      if (!batch) {
        batch = { globs, word, bytes: 0, owners: new Map() };
        pool.push(batch);
      }
      batch.bytes += bytes;
      batch.owners.set(p, paths[0]);
    }
    batches.push(...pool);
  }
  return batches;
}

// -z -n --column -o emits path NUL line NUL byte-column NUL literal LF. Paths can contain LF.
function parseReferences(raw, snapshot, owners, tests) {
  const hits = [];
  const prefix = snapshot.mode === 'staged' ? '' : snapshot.headSha + ':';
  if (!raw) return null;
  for (let i = 0; i < raw.length;) {
    const nul = raw.indexOf('\0', i);
    const lineEnd = raw.indexOf('\0', nul + 1);
    const colEnd = raw.indexOf('\0', lineEnd + 1);
    const end = raw.indexOf('\n', colEnd + 1);
    if (nul < 0 || lineEnd < 0 || colEnd < 0 || end < 0 || !raw.startsWith(prefix, i)) return null;
    const file = raw.slice(i + prefix.length, nul);
    const line = raw.slice(nul + 1, lineEnd);
    const start = Number(raw.slice(lineEnd + 1, colEnd));
    const literal = raw.slice(colEnd + 1, end);
    const src = owners.get(literal);
    if (!src || !snapshot.entries.has(file) || !/^[1-9]\d*$/.test(line) || !Number.isSafeInteger(start) || start < 1) return null;
    if (tests.has(file) && regular(snapshot.entries.get(file))) {
      hits.push({ src, file, literal, line, start, stop: start + Buffer.byteLength(literal) });
    }
    i = end + 1;
  }
  return hits;
}

// Git's ordinary wildcard pathspecs match across directory separators.
// Narrow Java only if every eligible snapshot test fits the pathspecs.
function javaTestGlobs(tests) {
  const dirs = ['test', 'tests', 'spec', '__tests__'];
  const suffixes = ['Test.java', 'Tests.java', 'IT.java'];
  for (const p of tests) {
    if (p.endsWith('.java') && !suffixes.some(s => p.endsWith(s)) && !p.split('/').some(d => dirs.includes(d))) {
      return ['*.java'];
    }
  }
  return [...suffixes.map(s => '*' + s), ...dirs.flatMap(d => [d + '/*.java', '*/' + d + '/*.java'])];
}

function scanReferences(snapshot, sources, tests, options = {}) {
  const limits = { ...REFERENCE_LIMITS, ...options };
  const { runner = (args, opts) => spawnSync('git', args, opts), now = () => performance.now() } = options;
  const deadline = now() + limits.reference_budget_ms;
  const skipped = new Map(), failed = new Map(), matches = new Map();
  const skip = (src, reason) => { if (!failed.has(src)) skipped.set(src, reason); };
  const fail = (src, reason) => {
    if (!skipped.has(src) && !failed.has(src)) failed.set(src, reason);
  };
  const batches = referenceBatches(sources, limits, skip, fail, () => now() >= deadline);
  const failedPatterns = new Set();
  const staged = snapshot.mode === 'staged';
  const env = offlineGitEnv();
  function invoke(args, input, reason) {
    const timeout = Math.floor(deadline - now());
    if (timeout <= 0) return { reason: 'budget_exceeded' };
    try {
      const r = runner(args, { cwd: snapshot.top, env, input, encoding: 'utf8', windowsHide: true,
        timeout, maxBuffer: limits.maxBuffer, stdio: ['pipe', 'pipe', 'pipe'] });
      if (r.error?.code === 'ETIMEDOUT' || now() > deadline) return { reason: 'budget_exceeded' };
      if (r.error?.code === 'ENOBUFS') return { reason: 'output_limit' };
      if (r.error || r.signal || (r.status !== 0 && !(reason === 'grep_error' && r.status === 1))) return { reason };
      return r;
    } catch { return { reason }; }
  }
  const lines = new Map();
  let tmp;
  try {
    let indexError;
    if (staged && batches.length) {
      const scratch = fs.realpathSync(os.tmpdir());
      const relative = path.relative(fs.realpathSync(snapshot.top), scratch);
      if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
        throw new Error('Temporary directory inside the repository');
      }
      tmp = fs.mkdtempSync(path.join(scratch, 'arw-reference-'));
      env.GIT_INDEX_FILE = path.join(tmp, 'index');
      const records = [];
      for (const [p, e] of snapshot.entries) {
        if (regular(e)) records.push(e.mode + ' ' + e.oid + '\t' + p + '\0');
      }
      indexError = invoke(['-c', 'core.splitIndex=false', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + tmp,
        'update-index', '-z', '--index-info'],
        records.join(''), 'index_error').reason;
    }
    for (const { owners, word, globs } of batches) {
      const paths = globs.length === 1 && globs[0] === '*.java' ? javaTestGlobs(tests) : globs;
      const args = ['grep', ...(staged ? ['--cached'] : []), '-I', '-z', '-o', '-n', '--column', '--no-color', '--no-textconv',
        ...(word ? ['-w'] : []), '-F', ...[...owners.keys()].flatMap(p => ['-e', p]),
        ...(staged ? [] : [snapshot.headSha]), '--', ...paths];
      const r = indexError ? { reason: indexError } : invoke(args, undefined, 'grep_error');
      if (r.status === 1) continue;
      const hits = r.reason ? null : parseReferences(r.stdout, snapshot, owners, tests);
      if (!hits) {
        for (const [pattern, src] of owners) {
          failedPatterns.add(pattern);
          fail(src, r.reason || 'invalid_output');
        }
        continue;
      }
      for (const hit of hits) {
        const key = hit.file + '\0' + hit.line;
        if (!lines.has(key)) lines.set(key, []);
        lines.get(key).push(hit);
      }
    }
    // A shorter token inside a longer token on the same line is not a
    // separate reference. Independent occurrences on that line still count.
    const unknown = [...failedPatterns];
    for (const hits of lines.values()) {
      let stop = 0;
      for (const hit of hits.sort((a, b) => a.start - b.start || b.stop - a.stop)) {
        if (hit.stop <= stop) continue;
        stop = hit.stop;
        // Only a failed grep batch could mask an actual shorter match.
        if (unknown.some(pattern => pattern.length > hit.literal.length && pattern.includes(hit.literal))) {
          fail(hit.src, 'incomplete_overlap');
          continue;
        }
        if (!matches.has(hit.src)) matches.set(hit.src, new Set());
        matches.get(hit.src).add(hit.file);
      }
    }
  } catch {
    for (const src of sources) fail(src, staged ? 'index_error' : 'grep_error');
  } finally {
    if (tmp) {
      try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 2 }); }
      catch { for (const src of sources) fail(src, 'cleanup_error'); }
    }
  }
  if (batches.length && now() > deadline && !failed.size) {
    for (const src of sources) fail(src, 'budget_exceeded');
  }
  // unscanned_sources tracks execution failures only. Policy skips retain their hints.
  const unscanned = [...failed.keys()].sort(), skippedSources = [...skipped.keys()].sort();
  for (const src of [...unscanned, ...skippedSources]) matches.delete(src);
  return { matches, coverage: {
    eligible_sources: sources.length, scanned_sources: sources.length - skipped.size - failed.size,
    skipped_sources: skippedSources, skipped: skippedSources.map(source => ({ source, reason: skipped.get(source) })),
    unscanned_sources: unscanned, budget_exceeded: [...failed.values()].includes('budget_exceeded'),
    failures: unscanned.map(source => ({ source, reason: failed.get(source) })),
  } };
}

function computeOfflineTestImpact(snapshot, options) {
  const tests = snapshot.listFiles().filter(f => regular(snapshot.entries.get(f)) && staticEvidence.isTest(f));
  const changedSet = new Set(snapshot.changedFiles);
  const sources = snapshot.nonDeletedFiles.filter(f => regular(snapshot.entries.get(f)) && !staticEvidence.isTest(f)
    && !snapshot.binaryFiles.has(f) && !snapshot.symlinks.has(f) && SOURCE_CODE_RE.test(f) && !/__init__\.py$/.test(f)).sort();
  const byName = new Map();
  for (const src of sources) {
    const pack = require('./adapters').packForPath(src);
    const matched = pack?.testPatterns?.matchByName(src, tests) || [];
    if (src.endsWith('.rs') && /#\[cfg\(test\)\]/.test(snapshot.readBlob(src) || '')) matched.push(src);
    if (matched.length) byName.set(src, matched);
  }
  const pending = sources.filter(src => !byName.has(src));
  const { matches, coverage } = scanReferences(snapshot, tests.length ? pending : [], new Set(tests), options);
  const references = [];
  for (const src of pending) {
    if (!matches.has(src)) continue;
    const paths = [...matches.get(src)].sort();
    references.push({ source: src, tests: paths.map(p => ({ path: p, how: 'reference', changed_in_pr: changedSet.has(p) })) });
    byName.set(src, paths);
  }
  return {
    changed_sources: sources,
    sources_without_matching_tests: sources.filter(src => !byName.has(src)),
    sources_without_changed_tests: sources.filter(src => !byName.get(src)?.some(t => changedSet.has(t))),
    tests_changed: snapshot.nonDeletedFiles.filter(f => staticEvidence.isTest(f)).sort(),
    reference_matches: references, reference_coverage: coverage,
  };
}

function leadTier(lead) {
  return lead.category === 'test-impact' && lead.rule === 'arw.test.no-matching-test' ? 'coverage_hint' : 'actionable';
}

function safeMaterialize(snapshot, files) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-check-snap-'));
  const cleanup = () => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  const written = [];
  try {
    for (const rel of files) {
      if (snapshot.symlinks.has(rel) || snapshot.binaryFiles.has(rel)) continue;
      const text = snapshot.readBlob(rel);
      if (text == null) continue;
      const dest = path.resolve(tmpRoot, rel);
      if (!dest.startsWith(tmpRoot + path.sep)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, text, 'utf8');
      written.push(rel);
    }
  } catch (err) {
    cleanup();
    throw err;
  }
  return { dir: tmpRoot, files: written, cleanup };
}

function probeBinaryVersion(bin) {
  const res = staticEvidence.run(bin, ['--version'], os.tmpdir(), 2000);
  if (res.missing) return { available: false, version: null };
  return { available: true, version: res.out ? redactText(String(res.out).trim().split(/\r?\n/)[0].slice(0, 100)) : null };
}

function normalizeRelPath(rawPath, dir) {
  const rel = path.relative(dir, path.isAbsolute(rawPath) ? rawPath : path.join(dir, rawPath));
  return rel.split(path.sep).join('/');
}

const UNSAFE_WIN_CMD_CHARS = /[&|<>^%!\r\n"]/;

function spawnLinter(bin, args, cwd, timeoutMs) {
  const opts = {
    cwd,
    env: { ...scrubbedEnv(), SEMGREP_SEND_METRICS: 'off' },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  };
  if (process.platform === 'win32' && /\.(bat|cmd)$/i.test(bin)) {
    if (args.some((a) => UNSAFE_WIN_CMD_CHARS.test(String(a)))) {
      return { status: null, stdout: '', stderr: '', error: new Error('refused unsafe argument for Windows batch wrapper'), signal: null };
    }
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', bin, ...args], opts);
  }
  return spawnSync(bin, args, opts);
}

function runOptionalOfflineLinters(snapshot, addedMap, { timeoutMs = DEFAULT_LINTER_TIMEOUT_MS, env = process.env } = {}) {
  // Count ALL non-deleted, non-binary, non-symlink source files as eligible so unreadable blobs
  // cannot silently drop eligible_files to 0 and hide a coverage gap.
  const candidateFiles = snapshot.nonDeletedFiles.filter((f) => !snapshot.symlinks.has(f) && !snapshot.binaryFiles.has(f));
  const pinnedSemgrep = staticEvidence.DEFAULT_SEMGREP_RULES;
  const defs = [
    {
      id: 'ruff',
      bin: env.ARW_RUFF_BIN || 'ruff',
      applies: (f) => f.endsWith('.py'),
      // Ruff exit codes: 0 = no violations, 1 = violations found, 2 = abnormal error.
      okExitCodes: new Set([0, 1]),
      args: (files) => ['check', '--output-format=json', '--no-cache', ...files.map((f) => `./${f}`)],
      parse: (out, dir, inSnap) => {
        const data = JSON.parse(out);
        if (!Array.isArray(data)) throw new Error('expected JSON array from ruff');
        const hits = data.map((h) => ({
          path: normalizeRelPath(h.filename, dir),
          line: h.location?.row ?? null,
          rule: `ruff.${h.code || 'check'}`,
          message: String(h.message || ''),
        }));
        return { hits, errors: [], scannedFiles: [...inSnap] };
      },
    },
    {
      id: 'semgrep',
      bin: env.ARW_SEMGREP_BIN || 'semgrep',
      applies: (f) => SOURCE_CODE_RE.test(f),
      ready: () => fs.existsSync(pinnedSemgrep),
      // Semgrep exit codes: 0 = clean, 1 = findings; >=2 = fatal/config/runtime error.
      okExitCodes: new Set([0, 1]),
      args: (files) => ['scan', '--json', '--quiet', '--metrics=off', '--disable-version-check', '--config', pinnedSemgrep, ...files.map((f) => `./${f}`)],
      parse: (out, dir, inSnap) => {
        const data = JSON.parse(out);
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('expected JSON object from semgrep');
        if (!Array.isArray(data.results) || !Array.isArray(data.errors) || !data.paths || !Array.isArray(data.paths.scanned)) {
          throw new Error('semgrep JSON missing required fields (results, errors, paths.scanned)');
        }
        const hits = data.results.map((h) => ({
          path: normalizeRelPath(h.path, dir),
          line: h.start?.line ?? null,
          rule: String(h.check_id || 'semgrep'),
          message: String(h.extra?.message || ''),
        }));
        const errors = data.errors.map((e) =>
          redactText(String(e?.message || e?.short_msg || e?.type || 'semgrep error').slice(0, 160)),
        );
        const scannedFiles = [...new Set(data.paths.scanned.map((p) => normalizeRelPath(p, dir)).filter((p) => inSnap.has(p)))];
        return { hits, errors, scannedFiles };
      },
    },
    {
      id: 'pmd',
      bin: env.ARW_PMD_BIN || 'pmd',
      applies: (f) => f.endsWith('.java'),
      // PMD exit codes: 0 = clean, 4 = violations found; other codes = error.
      okExitCodes: new Set([0, 4]),
      args: (files) => ['check', '--no-progress', '--no-cache', '-f', 'json', '-R', 'rulesets/java/quickstart.xml', '-d', files.map((f) => `./${f}`).join(',')],
      parse: (out, dir, inSnap) => {
        const data = JSON.parse(out);
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('expected JSON object from pmd');
        if (!Array.isArray(data.files)) {
          throw new Error('pmd JSON missing required field (files)');
        }
        const hits = data.files.flatMap((f) => (f.violations || []).map((v) => ({
          path: normalizeRelPath(f.filename, dir),
          line: v.beginline ?? null,
          rule: `pmd.${v.rule || 'violation'}`,
          message: String(v.description || ''),
        })));
        const procErrs = Array.isArray(data.processingErrors) ? data.processingErrors : [];
        const cfgErrs = Array.isArray(data.configurationErrors) ? data.configurationErrors : [];
        const errors = [...procErrs, ...cfgErrs].map((e) =>
          redactText(String(e?.message || e?.filename || e?.rule || 'pmd error').slice(0, 160)),
        );
        const erroredFiles = new Set(procErrs.map((e) => (e?.filename ? normalizeRelPath(e.filename, dir) : null)).filter(Boolean));
        const scannedFiles = [...inSnap].filter((p) => !erroredFiles.has(p));
        return { hits, errors, scannedFiles };
      },
    },
  ];

  const checks = [];
  const leads = [];
  const gaps = [];

  for (const def of defs) {
    const start = Date.now();
    const eligible = candidateFiles.filter(def.applies);
    if (!eligible.length) {
      checks.push({
        id: def.id, status: 'NOT_RUN', reason: 'not_applicable', version: null,
        elapsed_ms: Date.now() - start, leads_count: 0, total_leads: 0, truncated: false,
        coverage: { eligible_files: 0, scanned_files: 0 },
      });
      continue;
    }
    const readableEligible = eligible.filter((f) => snapshot.readBlob(f) != null);
    if (!readableEligible.length) {
      checks.push({
        id: def.id, status: 'NOT_RUN', reason: 'unreadable_snapshot', version: null,
        elapsed_ms: Date.now() - start, leads_count: 0, total_leads: 0, truncated: false,
        coverage: { eligible_files: eligible.length, scanned_files: 0 },
      });
      gaps.push({ check: def.id, reason: 'unreadable_snapshot', detail: `all ${eligible.length} eligible file(s) could not be read from snapshot` });
      continue;
    }
    if (def.ready && !def.ready()) {
      checks.push({
        id: def.id, status: 'NOT_RUN', reason: 'dependency_unavailable', version: null,
        elapsed_ms: Date.now() - start, leads_count: 0, total_leads: 0, truncated: false,
        coverage: { eligible_files: eligible.length, scanned_files: 0 },
      });
      gaps.push({ check: def.id, reason: 'dependency_unavailable', detail: `pinned ruleset missing for ${def.id}` });
      continue;
    }
    const probe = probeBinaryVersion(def.bin);
    if (!probe.available) {
      checks.push({
        id: def.id, status: 'NOT_RUN', reason: 'tool_missing', version: null,
        elapsed_ms: Date.now() - start, leads_count: 0, total_leads: 0, truncated: false,
        coverage: { eligible_files: eligible.length, scanned_files: 0 },
      });
      gaps.push({ check: def.id, reason: 'tool_missing', detail: `${def.id} binary not found on PATH (${eligible.length} eligible file(s) unchecked)` });
      continue;
    }

    const mat = safeMaterialize(snapshot, readableEligible);
    try {
      const r = spawnLinter(def.bin, def.args(mat.files), mat.dir, timeoutMs);

      if (r.error && (r.error.code === 'ETIMEDOUT' || r.signal === 'SIGTERM')) {
        checks.push({
          id: def.id, status: 'ERROR', reason: 'timeout', version: probe.version,
          elapsed_ms: Date.now() - start, leads_count: 0, total_leads: 0, truncated: false,
          coverage: { eligible_files: eligible.length, scanned_files: 0 },
        });
        gaps.push({ check: def.id, reason: 'timeout', detail: `${def.id} exceeded ${timeoutMs}ms timeout` });
        continue;
      }

      const rawOut = typeof r.stdout === 'string' ? r.stdout : '';
      const rawErr = typeof r.stderr === 'string' ? r.stderr : '';
      const exitOk = !r.error && r.signal == null && def.okExitCodes.has(r.status);
      const inSnap = new Set(mat.files);

      let parsedObj = null;
      let parseErr = null;
      if (rawOut.trim()) {
        try {
          parsedObj = def.parse(rawOut, mat.dir, inSnap);
        } catch (err) {
          parseErr = err.message.slice(0, 160);
        }
      } else {
        parseErr = `empty ${def.id} JSON output (exit ${r.status})`;
      }

      if (!parsedObj) {
        const detail = parseErr
          ? `invalid ${def.id} output: ${redactText(parseErr)}`
          : redactText((r.error && r.error.message) || rawErr.trim().split(/\r?\n/)[0] || `${def.id} exited ${r.status}`);
        checks.push({
          id: def.id, status: 'ERROR', reason: 'error', version: probe.version,
          elapsed_ms: Date.now() - start, leads_count: 0, total_leads: 0, truncated: false,
          coverage: { eligible_files: eligible.length, scanned_files: 0 },
        });
        gaps.push({ check: def.id, reason: 'error', detail: detail.slice(0, 200) });
        continue;
      }

      // Preserve valid leads even on partial/non-zero runs, while NEVER reporting clean EXECUTED if errors occurred.
      const filtered = parsedObj.hits
        .filter((h) => inSnap.has(h.path))
        .map((h) => ({
          category: 'linter',
          rule: h.rule,
          path: h.path,
          line: Number.isInteger(h.line) ? h.line : null,
          message: redactText(h.message),
          on_added_line: Number.isInteger(h.line) ? Boolean(addedMap.get(h.path)?.has(h.line)) : null,
        }));
      const truncated = filtered.length > MAX_LEADS_PER_CHECK;
      const kept = filtered.slice(0, MAX_LEADS_PER_CHECK);
      leads.push(...kept);

      const reportedScanned = Array.isArray(parsedObj.scannedFiles) ? parsedObj.scannedFiles.length : 0;
      const hasToolErrors = !exitOk || parsedObj.errors.length > 0;
      const incompleteCoverage = reportedScanned < eligible.length;

      if (hasToolErrors) {
        const reasonDetail = [
          !exitOk ? `${def.id} exited ${r.status}${r.signal ? ` (${r.signal})` : ''}` : null,
          ...parsedObj.errors.slice(0, 3),
        ].filter(Boolean).join('; ') || `${def.id} reported execution errors`;
        checks.push({
          id: def.id,
          status: 'ERROR',
          reason: parsedObj.errors.length ? 'tool_errors' : 'error',
          version: probe.version,
          elapsed_ms: Date.now() - start,
          leads_count: kept.length,
          total_leads: filtered.length,
          truncated,
          coverage: { eligible_files: eligible.length, scanned_files: reportedScanned },
        });
        gaps.push({ check: def.id, reason: 'error', detail: redactText(reasonDetail).slice(0, 240) });
      } else {
        checks.push({
          id: def.id,
          status: 'EXECUTED',
          reason: truncated ? 'truncated' : (incompleteCoverage ? 'partial_coverage' : null),
          version: probe.version,
          elapsed_ms: Date.now() - start,
          leads_count: kept.length,
          total_leads: filtered.length,
          truncated,
          coverage: { eligible_files: eligible.length, scanned_files: reportedScanned },
        });
        if (incompleteCoverage) {
          gaps.push({
            check: def.id,
            reason: 'partial_coverage',
            detail: `${def.id} scanned ${reportedScanned}/${eligible.length} eligible file(s)`,
          });
        }
      }
      if (truncated) {
        gaps.push({ check: def.id, reason: 'truncated', detail: `${def.id} reported ${filtered.length} hits; capped at ${MAX_LEADS_PER_CHECK}` });
      }
    } finally {
      mat.cleanup();
    }
  }
  return { checks, leads, gaps };
}

function addedLinesByFile(parsedDiff) {
  const out = new Map();
  for (const f of parsedDiff || []) {
    const set = new Set();
    for (const h of f.hunks || []) for (const l of h.lines || []) if (l.type === '+') set.add(l.new_line);
    out.set(f.path, set);
  }
  return out;
}

function runOfflineCheck({ dir, mode = 'branch', base = null, head = null, timeoutMs = DEFAULT_LINTER_TIMEOUT_MS, env = process.env, reference = {} } = {}) {
  const { toolDigest } = require('./freeze');
  const snapshot = captureSnapshot({ dir, mode, base, head });
  const addedMap = addedLinesByFile(snapshot.parsedDiff);
  const checks = [];
  const rawLeads = [];
  const gaps = [];

  for (const missingPath of snapshot.missingBlobs) {
    gaps.push({ check: 'snapshot', reason: 'missing_blob', detail: `unreadable or missing blob in snapshot: ${missingPath}` });
  }
  for (const u of snapshot.unreadableBlobs) {
    gaps.push({ check: 'snapshot', reason: u.reason, detail: u.detail });
  }
  for (const symPath of snapshot.symlinks) {
    gaps.push({ check: 'snapshot', reason: 'unsupported_snapshot', detail: `symlink skipped for offline safety: ${symPath}` });
  }
  for (const badPath of snapshot.unmappedDiffPaths || []) {
    gaps.push({ check: 'snapshot', reason: 'unmapped_diff_path', detail: `diff hunks could not be mapped to authoritative changed path: ${badPath}` });
  }

  // 1. Secrets scanner (zero snippets emitted; fixed safe messages)
  {
    const t0 = Date.now();
    const scannableSecrets = snapshot.nonDeletedFiles.filter((p) => !snapshot.binaryFiles.has(p) && !snapshot.symlinks.has(p));
    const mappedPaths = new Set(snapshot.parsedDiff.map((f) => f.path));
    const hits = staticEvidence.scanAddedSecrets(snapshot.parsedDiff, scannableSecrets);
    const truncated = hits.length > MAX_LEADS_PER_CHECK;
    const kept = hits.slice(0, MAX_LEADS_PER_CHECK);
    for (const h of kept) {
      rawLeads.push({
        category: 'secrets',
        rule: h.rule,
        path: h.path,
        line: h.line ?? null,
        message: h.message,
        on_added_line: true,
      });
    }
    const unmapped = (snapshot.unmappedDiffPaths || []).length > 0;
    const scannedSecrets = unmapped ? scannableSecrets.filter((p) => mappedPaths.has(p)).length : scannableSecrets.length;
    checks.push({
      id: 'secrets',
      status: 'EXECUTED',
      reason: truncated ? 'truncated' : (scannedSecrets < scannableSecrets.length ? 'partial_coverage' : null),
      version: 'builtin',
      elapsed_ms: Date.now() - t0,
      leads_count: kept.length,
      total_leads: hits.length,
      truncated,
      coverage: { eligible_files: scannableSecrets.length, scanned_files: scannedSecrets },
    });
    if (truncated) gaps.push({ check: 'secrets', reason: 'truncated', detail: `secrets reported ${hits.length} hits; capped at ${MAX_LEADS_PER_CHECK}` });
  }

  // 2. Structural & zero-token security leads (read strictly from immutable snapshot)
  {
    const t0 = Date.now();
    const eligibleStruct = snapshot.nonDeletedFiles.filter(
      (p) => SOURCE_CODE_RE.test(p) && !staticEvidence.isTest(p) && !snapshot.symlinks.has(p) && !snapshot.binaryFiles.has(p),
    );
    const rawCap = env.ARW_MAX_STRUCTURAL_LEADS !== undefined ? Number(env.ARW_MAX_STRUCTURAL_LEADS) : 15;
    const cap = Number.isFinite(rawCap) ? Math.floor(rawCap) : 15;
    if (cap <= 0 || env.ARW_STRUCTURAL_LEADS === 'off') {
      checks.push({
        id: 'structural', status: 'NOT_RUN', reason: 'disabled_by_config', version: 'builtin',
        elapsed_ms: Date.now() - t0, leads_count: 0, total_leads: 0, truncated: false,
        coverage: { eligible_files: eligibleStruct.length, scanned_files: 0 },
      });
      if (eligibleStruct.length > 0) {
        gaps.push({ check: 'structural', reason: 'disabled_by_config', detail: 'structural leads disabled by configuration' });
      }
    } else {
      const scannedStruct = eligibleStruct.filter((p) => snapshot.readBlob(p) != null);
      // Probe cap + 1 hits so exact-cap hit counts are not misclassified as truncated.
      const hits = scanStructuralLeads({
        checkout: null,
        parsed: snapshot.parsedDiff,
        files: scannedStruct,
        callees: null,
        env: { ...env, ARW_STRUCTURAL_LEADS: 'on', ARW_MAX_STRUCTURAL_LEADS: String(cap + 1) },
        readFile: snapshot.readBlob,
      });
      const truncated = hits.length > cap;
      const kept = truncated ? hits.slice(0, cap) : hits;
      for (const h of kept) {
        rawLeads.push({
          category: 'structural',
          rule: h.rule,
          path: h.path,
          line: h.line ?? null,
          message: redactText(h.message),
          on_added_line: Boolean(h.on_added_line),
        });
      }
      const partialCoverage = scannedStruct.length < eligibleStruct.length;
      checks.push({
        id: 'structural',
        status: 'EXECUTED',
        reason: truncated ? 'truncated' : (partialCoverage ? 'partial_coverage' : null),
        version: 'builtin',
        elapsed_ms: Date.now() - t0,
        leads_count: kept.length,
        total_leads: kept.length,
        truncated,
        coverage: { eligible_files: eligibleStruct.length, scanned_files: scannedStruct.length },
        note: 'diff-local and same-file rules executed; cross-file callee traits require full review',
      });
      if (truncated) gaps.push({ check: 'structural', reason: 'truncated', detail: `structural leads exceeded cap (${cap})` });
      if (partialCoverage) {
        gaps.push({
          check: 'structural',
          reason: 'partial_coverage',
          detail: `structural scanned ${scannedStruct.length}/${eligibleStruct.length} eligible file(s)`,
        });
      }
    }
  }

  // 3. Disabled / skipped tests detector
  {
    const t0 = Date.now();
    const testFiles = snapshot.nonDeletedFiles.filter((p) => staticEvidence.isTest(p) && !snapshot.binaryFiles.has(p) && !snapshot.symlinks.has(p));
    const hits = scanDisabledTests(snapshot.parsedDiff);
    const truncated = hits.length > MAX_LEADS_PER_CHECK;
    const kept = hits.slice(0, MAX_LEADS_PER_CHECK);
    for (const h of kept) {
      rawLeads.push({
        category: 'disabled-tests',
        rule: h.rule,
        path: h.path,
        line: h.line ?? null,
        message: h.message,
        on_added_line: true,
      });
    }
    checks.push({
      id: 'disabled-tests', status: 'EXECUTED', reason: truncated ? 'truncated' : null, version: 'builtin',
      elapsed_ms: Date.now() - t0, leads_count: kept.length, total_leads: hits.length, truncated,
      coverage: { eligible_files: testFiles.length, scanned_files: testFiles.length },
    });
    if (truncated) gaps.push({ check: 'disabled-tests', reason: 'truncated', detail: `disabled-tests reached cap (${MAX_LEADS_PER_CHECK})` });
  }

  // Deleted assertions point to the base side only. Keep deleted files out of head-side checks.
  {
    const t0 = Date.now();
    const files = [...snapshot.parsedDiff, ...snapshot.deletedDiff].filter(f =>
      !f.binary && !snapshot.symlinks.has(f.path) && /\.[cm]?[jt]sx?$/i.test(f.path) && staticEvidence.isTest(f.path));
    const hits = detectDeletedAssertions(files);
    const kept = hits.slice(0, MAX_LEADS_PER_CHECK);
    const truncated = kept.length < hits.length;
    for (const hit of kept) rawLeads.push({
      category: 'deleted-assertions', rule: 'arw.test.deleted-assertion', path: hit.path,
      line: null, on_added_line: false,
      message: 'Assertion removed at base line ' + hit.old_line + '. Verify equivalent coverage or helper extraction.',
    });
    checks.push({ id: 'deleted-assertions', status: files.length ? 'EXECUTED' : 'NOT_RUN',
      reason: truncated ? 'truncated' : files.length ? null : 'not_applicable', version: 'builtin',
      elapsed_ms: Date.now() - t0, leads_count: kept.length, total_leads: hits.length, truncated,
      coverage: { eligible_files: files.length, scanned_files: files.length } });
    if (truncated) gaps.push({ check: 'deleted-assertions', reason: 'truncated', detail: 'Lead cap ' + MAX_LEADS_PER_CHECK });
  }

  // 4. Test impact (changed sources with no matching / no changed tests)
  let testImpact;
  {
    const t0 = Date.now();
    // Reference work has its own deadline. Replay measures total latency separately.
    testImpact = computeOfflineTestImpact(snapshot, { ...reference,
      reference_budget_ms: reference.reference_budget_ms ?? REFERENCE_LIMITS.reference_budget_ms });
    const coverage = testImpact.reference_coverage;
    for (const reason of new Set(coverage.failures.map(f => f.reason))) {
      const count = coverage.failures.filter(f => f.reason === reason).length;
      gaps.push({ check: 'test-impact', reason, detail: count + ' source(s) without complete reference scan' });
    }
    for (const src of testImpact.sources_without_matching_tests) {
      rawLeads.push({
        category: 'test-impact',
        rule: 'arw.test.no-matching-test',
        path: src,
        line: null,
        message: `No matching test file found by naming convention for changed source ${src}`,
        on_added_line: null,
      });
    }
    checks.push({
      id: 'test-impact', status: 'EXECUTED', reason: coverage.failures.length ? 'incomplete_reference_scan' : null, version: 'builtin',
      elapsed_ms: Date.now() - t0,
      leads_count: testImpact.sources_without_matching_tests.length,
      total_leads: testImpact.sources_without_matching_tests.length,
      truncated: false,
      coverage: { eligible_files: testImpact.changed_sources.length, scanned_files: testImpact.changed_sources.length - coverage.unscanned_sources.length },
    });
  }

  // 5. Risk domains classification (on changed paths + non-secret diff text)
  const riskText = redactText([snapshot.changedFiles.join('\n'), snapshot.diffText.slice(0, 200000)].join('\n'));
  const riskDomains = [...new Set(risk.classifyDimensions(riskText).map((d) => d.domain))].sort();

  // 6. Optional isolated local linters
  const opt = runOptionalOfflineLinters(snapshot, addedMap, { timeoutMs, env });
  checks.push(...opt.checks);
  rawLeads.push(...opt.leads);
  gaps.push(...opt.gaps);

  // Deterministic ordering + IDs
  rawLeads.sort((a, b) =>
    String(a.path || '').localeCompare(String(b.path || ''))
    || ((a.line ?? -1) - (b.line ?? -1))
    || String(a.rule || '').localeCompare(String(b.rule || ''))
    || String(a.message || '').localeCompare(String(b.message || '')),
  );
  const leads = rawLeads.map((l, idx) => ({
    id: `LEAD-${idx + 1}`,
    kind: 'LEAD',
    ...l,
    tier: leadTier(l),
  }));

  const hints = leads.filter(l => l.tier === 'coverage_hint').length;
  const byCategory = {};
  for (const l of leads) byCategory[l.category] = (byCategory[l.category] || 0) + 1;

  const hasGapOrError = gaps.length > 0 || checks.some((c) => c.status === 'ERROR');
  const executionStatus = hasGapOrError ? 'PARTIAL' : 'COMPLETE';

  const result = redactDeep({
    schema_version: 'arw.check.v1',
    mode: 'offline',
    execution_status: executionStatus,
    approval: null,
    tool_sha256: toolDigest(),
    snapshot_digest: snapshot.snapshotDigest,
    repo: {
      path: snapshot.top,
      mode: snapshot.mode,
      requested_base: snapshot.requestedBase,
      effective_base: snapshot.effectiveBase,
      head: snapshot.headSha,
      changed_files: snapshot.changedFiles,
      deleted_files: snapshot.deletedFiles,
    },
    summary: {
      leads_total: leads.length,
      actionable_leads_total: leads.length - hints,
      coverage_hints_total: hints,
      by_category: byCategory,
      risk_domains: riskDomains,
      checks_executed: checks.filter((c) => c.status === 'EXECUTED').length,
      checks_not_run: checks.filter((c) => c.status === 'NOT_RUN').length,
      checks_error: checks.filter((c) => c.status === 'ERROR').length,
      gaps_total: gaps.length,
    },
    leads,
    checks,
    gaps,
    test_impact: testImpact,
  });

  return result;
}

function splitLeads(res) {
  const actionable = [], hints = [];
  for (const lead of res.leads || []) (leadTier(lead) === 'coverage_hint' ? hints : actionable).push(lead);
  return { actionable, hints };
}

function renderSummary(res, { includeHints = false } = {}) {
  const { actionable, hints } = splitLeads(res);
  const lines = [
    `arw check --offline (${res.execution_status}) · ${actionable.length} actionable lead(s) · ${hints.length} coverage hint(s) · ${res.summary.gaps_total} gap(s) · approval: none`,
    `repo: ${res.repo.path} [${res.repo.mode}] base=${res.repo.effective_base ? res.repo.effective_base.slice(0, 12) : 'none'} head=${res.repo.head ? res.repo.head.slice(0, 12) : 'staged'} (${res.repo.changed_files.length} changed file(s))`,
    `snapshot: ${res.snapshot_digest.slice(0, 16)} · risk domains: ${res.summary.risk_domains.length ? res.summary.risk_domains.join(', ') : 'none'}`,
  ];
  if (actionable.length) {
    lines.push('', 'Actionable Leads (verify before acting; never auto-approved findings):');
    for (const l of actionable) {
      const loc = l.line != null ? `${l.path}:${l.line}` : l.path;
      lines.push(`  - [${l.id}] ${loc} (${l.rule}) ${l.message}`);
    }
  }
  if (includeHints && hints.length) lines.push('', 'Test Coverage Hints', ...hints.map(l => '  - ' + l.path));
  lines.push('', 'Checks:');
  for (const c of res.checks) {
    lines.push(`  - ${c.id}: ${c.status}${c.reason ? ` (${c.reason})` : ''} · ${c.leads_count} lead(s) · ${c.coverage.scanned_files}/${c.coverage.eligible_files} files`);
  }
  if (res.gaps.length) {
    lines.push('', 'Coverage gaps:');
    for (const g of res.gaps) lines.push(`  - ${g.check} [${g.reason}]: ${g.detail}`);
  }
  return lines.join('\n') + '\n';
}

function renderGithubSummary(res) {
  // Encode table delimiters and active Markdown, including backslashes and links.
  const cell = value => redactText(String(value ?? '')).replace(/[\r\n]+/g, ' ')
    .replace(/[&<>|\\\x60*~!\[\]@]/g, c => '&#' + c.charCodeAt(0) + ';')
    .replaceAll('&#91;REDACTED&#93;', '[REDACTED]');
  // Keep control characters reversible without introducing Markdown lines.
  const hintPath = p => String(p ?? '').split(/([\r\n\t])/).map(part =>
    /^[\r\n\t]$/.test(part) ? '&#' + part.charCodeAt(0) + ';' : cell(part)).join('');
  const row = (...values) => '| ' + values.map(cell).join(' | ') + ' |';
  const { repo = {}, summary = {} } = res;
  const { actionable, hints } = splitLeads(res);
  const lines = [
    '## arw check --offline · ' + cell(res.execution_status) + ' · leads_total=' + cell(summary.leads_total ?? actionable.length + hints.length) + ' | actionable=' + actionable.length + ' | coverage_hints=' + hints.length + ' · gaps_total=' + cell(summary.gaps_total ?? res.gaps?.length ?? 0),
    '', 'Approval: none (advisory leads only — human verification required)', '',
    '- Repo: ' + cell(repo.path) + ' (' + cell(repo.mode) + ')',
    '- Base: ' + cell(repo.effective_base || 'none') + ' · Head: ' + cell(repo.head || 'staged'),
    '- Snapshot: ' + cell(res.snapshot_digest),
    '- Risk domains: ' + cell((summary.risk_domains || []).join(', ') || 'none'),
    '', '### Actionable Leads', '', '| ID | Location | Rule | Message |', '|---|---|---|---|',
    ...actionable.map(l => row(l.id, l.line == null ? l.path : l.path + ':' + l.line, l.rule, l.message)),
    ...(hints.length ? ['', '<details><summary>Test Coverage Hints (' + hints.length + ' files)</summary>', '',
      ...hints.map(l => '- ' + hintPath(l.path)), '', '</details>'] : []),
    '', '### Checks & Blind Spots', '', '| Check | Status | Reason | Leads |', '|---|---|---|---|',
    ...(res.checks || []).map(c => row(c.id, c.status, c.reason, c.leads_count)),
    '', 'Offline checks do not establish cross-file callers, interprocedural semantics or runtime verification. Use arw review and verify behavior with tests.',
  ];
  if (res.gaps?.length) lines.push('', '### Coverage Gaps', '', '| Check | Reason | Detail |', '|---|---|---|',
    ...res.gaps.map(g => row(g.check, g.reason, g.detail)));
  return lines.join('\n') + '\n';
}

function runCheckCli(argv) {
  const args = parseArgs(argv, ['offline']);
  if (!args.offline) {
    throw new Error('`arw check` currently requires `--offline` (usage: arw check --offline --local [<repo dir>] [--base <ref>] [--head <sha>] [--mode branch|staged] [--format summary|agent-json|github-summary]); for model-assisted review use `arw review`');
  }
  const format = args.format || 'summary';
  if (!['summary', 'agent-json', 'github-summary'].includes(format)) {
    throw new Error(`unsupported --format "${format}" (expected summary, agent-json or github-summary)`);
  }
  const dir = args.local === true || args.local === undefined ? process.cwd() : String(args.local);
  const mode = args.mode ? String(args.mode) : 'branch';
  const base = args.base ? String(args.base) : null;
  const head = args.head ? String(args.head) : null;
  const res = runOfflineCheck({ dir, mode, base, head });
  if (format === 'agent-json') {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    process.stdout.write(format === 'github-summary' ? renderGithubSummary(res) : renderSummary(res));
  }
  return res.execution_status === 'PARTIAL' ? 3 : 0;
}

module.exports = { leadTier, computeOfflineTestImpact, runOfflineCheck, renderSummary, renderGithubSummary, runCheckCli, captureSnapshot, parseNameStatusZ, unquoteGitPath, redactText };
