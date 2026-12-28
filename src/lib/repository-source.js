'use strict';
// A repository review has one Git tree. No merge base, worktree, checkout
// filters or build commands. Only the host resolves names to immutable blobs.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { redactSecrets, scanInjection, SECRET_PATTERNS } = require('./guard');
const { restricted } = require('./payment-data');
const { samePath, sha256Value } = require('./util');

const BLOB_LIMIT = 16 * 1024 * 1024;
const PART_BYTES = 32 * 1024;
const UNIT_BYTES = 64 * 1024;
const PART_LINES = 480;
const UNIT_PARTS = 8;
const CONTEXT_LINES = 24;
const CONTEXT_BYTES = 4096;

function git(dir, args, input, maxBuffer = 128 * 1024 * 1024) {
  const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  // Do not inherit a parent Git hook's repository identity.
  for (const k of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR','GIT_PREFIX','GIT_OBJECT_DIRECTORY','GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[k];
  return execFileSync('git', ['--no-replace-objects', '--no-pager', '-c', 'core.fsmonitor=false', ...args], {
    cwd: dir, windowsHide: true, input, maxBuffer, env, stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function revision(dir, ref) {
  if (typeof ref !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(ref) || ref.includes('..')) throw Error('Invalid local Git ref');
  let sha;
  try { sha = git(dir, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).toString().trim(); }
  catch { throw Error('Cannot resolve the revision in the local repository'); }
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw Error('Invalid Git revision');
  return sha;
}

function list(dir, sha) {
  const raw = git(dir, ['ls-tree', '-r', '-l', '-z', '--full-tree', sha]);
  const files = [];
  for (let i = 0; i < raw.length;) {
    const end = raw.indexOf(0, i);
    if (end < 0) throw Error('Incomplete Git tree listing');
    const entry = raw.subarray(i, end);
    const tab = entry.indexOf(9);
    const meta = /^([0-7]{6}) (blob|commit) ([0-9a-f]{40,64}) +(\d+|-)$/.exec(entry.subarray(0, tab).toString());
    if (!meta || tab < 0) throw Error('Unsupported Git tree entry');
    const name = entry.subarray(tab + 1);
    const file = name.toString('utf8');
    const displayable = Buffer.from(file).equals(name) && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(file);
    const protectedName = displayable && redactSecrets(file).redactions.length > 0;
    files.push({
      path: displayable && !protectedName ? file : '[withheld path ' + (files.length + 1) + ']',
      mode: meta[1], oid: meta[3], bytes: meta[4] === '-' ? null : Number(meta[4]),
      state: 'pending', reason: protectedName ? 'protected_path' : displayable ? null : 'unsupported_path',
    });
    i = end + 1;
  }
  return files;
}

// Request only OIDs. No file name is used as a command option, rev:path,
// batch separator or host filesystem path. Reject incomplete object reads.
function blobs(dir, entries) {
  const bytes = entries.reduce((n,e) => n + e.bytes + 128, 0);
  const buffer = git(dir, ['cat-file', '--batch'], entries.map(e => e.oid + '\n').join(''), bytes);
  let pos = 0;
  return entries.map(e => {
    const nl = buffer.indexOf(10, pos);
    if (nl < 0 || buffer.subarray(pos, nl).toString() !== e.oid + ' blob ' + e.bytes) throw Error('Git blob metadata changed or is missing');
    const content = buffer.subarray(nl + 1, nl + 1 + e.bytes);
    pos = nl + 2 + e.bytes;
    const hash = crypto.createHash(e.oid.length === 40 ? 'sha1' : 'sha256').update('blob ' + e.bytes + '\0').update(content).digest('hex');
    if (buffer[pos - 1] !== 10 || hash !== e.oid) throw Error('Git blob integrity check failed');
    return content;
  });
}

function split(text) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function pathReason(e) {
  if (e.reason) return e.reason;
  if (e.mode === '160000') return 'submodule';
  if (e.mode === '120000') return 'symlink';
  if (!['100644','100755'].includes(e.mode)) return 'unsupported_mode';
  if (/(^|\/)(?:\.env(?:\..*)?|\.envrc|\.npmrc|\.pypirc|\.netrc|\.ssh|\.aws|\.gnupg|\.kube|\.docker|id_(?:rsa|ecdsa|ed25519)|credentials(?:\..*)?|secrets?(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore))($|\/)/i.test(e.path)) return 'protected_path';
  if (Buffer.byteLength(JSON.stringify(e.path)) > CONTEXT_BYTES) return 'oversize_path';
  if (/(^|\/)(?:agents(?:\.override)?\.md|claude\.md|gemini\.md|copilot-instructions\.md|\.agents|\.claude|\.codex|\.cursor)($|\/)/i.test(e.path)) return 'instructions';
  if (e.bytes === 0) return 'empty';
  if (e.bytes > BLOB_LIMIT) return 'oversize_blob';
  return null;
}

function omit(e, reason) {
  e.state = ['binary', 'empty', 'instructions', 'excluded_by_user'].includes(reason) ? 'excluded' : 'gap';
  e.reason = reason;
}

function ranges(file, data) {
  if (data.includes(0)) {
    const utf16 = [0xfffe,0xfeff].includes(data.length > 1 && data.readUInt16BE(0));
    return omit(file, utf16 ? 'unsupported_encoding' : 'binary');
  }
  const text = data.toString('utf8');
  if (!Buffer.from(text).equals(data)) return omit(file, 'unsupported_encoding');
  if (!text.trim()) return omit(file, 'empty');
  if (text.startsWith('version https://git-lfs.github.com/spec/v1')) return omit(file, 'lfs_pointer');
  const filtered = redactSecrets(text);
  // Keep the full-file credential policy even when a payment row also
  // contains part of a multi-line secret. Never derive offsets from a mask.
  const partial = filtered.redactions.length > 0;
  if ((partial && (!restricted() || /\r(?!\n)/.test(text) ||
      filtered.redactions.some(r => !r.kind.startsWith('payment-')) ||
      SECRET_PATTERNS.some(([, re]) => new RegExp(re).test(text)))) ||
      /["'](?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)["']\s*[:=]\s*["'][^"'\r\n]+["']/i.test(text)) {
    return omit(file, 'protected_content');
  }
  // Keep offsets in the decoded string. A very large file of short lines
  // should never produce millions of live JS strings or warning records.
  const parts = [], withheld = [];
  const safe = partial ? filtered.text.split(/\r?\n/) : null;
  let hasSource = false;
  let start = 1, size = 0, from = 0, line = 0, warnings = 0, rows = [];
  // Keep the original byte/line boundaries. Dense gaps otherwise turn a
  // single source window into hundreds of tiny review jobs.
  function partialWindow() {
    const spans = [];
    for (const r of rows) {
      if (r.hidden) continue;
      const prev = spans.at(-1);
      if (prev && prev.end + 1 === r.line) {
        prev.end = r.line;
        prev.to = r.to;
        prev.size += r.width;
      } else spans.push({ start:r.line, end:r.line, from:r.from, to:r.to, size:r.width });
    }
    // Two contiguous excerpts need no placeholder metadata. More fragments
    // can exhaust the eight-range unit budget across several short windows.
    function pack(group) {
      if (group.length <= 2) {
        parts.push(...group);
        return;
      }
      const first = group[0], last = group.at(-1);
      const omitted = rows.filter(r=>r.hidden && r.line>first.start && r.line<last.end).map(r=>r.line);
      const bytes = group.reduce((n,r)=>n+r.size,0) + 3 * omitted.length +
        Buffer.byteLength(JSON.stringify({omitted}));
      if (bytes <= PART_BYTES) {
        parts.push({start:first.start,end:last.end,from:first.from,to:last.to,size:bytes,omitted});
        return;
      }
      // The index itself can push an otherwise full window over the limit.
      // Split only at a withheld boundary, never through visible source.
      const mid = Math.floor(group.length / 2);
      pack(group.slice(0,mid));
      pack(group.slice(mid));
    }
    pack(spans);
  }
  function close(to) {
    if (safe) partialWindow();
    else parts.push({start, end:line, from, to, size});
    warnings += scanInjection([{where:file.path,lines:rows}]).length;
    rows = [];
    start = line + 1;
    size = 0;
    from = to;
  }
  for (let pos = 0; pos < text.length;) {
    const nl = text.indexOf('\n',pos);
    const end = nl < 0 ? text.length : nl;
    const value = text.slice(pos,nl >= 0 && end > pos && text[end-1]==='\r' ? end-1 : end);
    const hidden = safe && value !== safe[line];
    if (hidden) {
      const last = withheld.at(-1);
      if (last && last.end === line) last.end++;
      else withheld.push({start:line+1,end:line+1});
    }
    if (!hidden && value.trim()) hasSource = true;
    const width = Buffer.byteLength(JSON.stringify(value)) + 1;
    if (width > PART_BYTES) return omit(file, 'oversize_line');
    if (size + width > PART_BYTES || rows.length >= PART_LINES) close(pos);
    rows.push(safe ? {line:++line,text:hidden ? '' : value,hidden,from:pos,to:Math.min(end+1,text.length),width}
      : {line:++line,text:value});
    size += width;
    pos = end + 1;
  }
  if (rows.length) close(text.length);
  if (safe) {
    if (!hasSource || !withheld.length || line !== safe.length - Number(text.endsWith('\n'))) {
      return omit(file, 'protected_content');
    }
    file.withheld = withheld;
    file.reason = 'protected_content';
  }
  file.state = 'included';
  file.lines = line;
  file.warnings = warnings;
  return parts;
}

// Exact, unique basename matches only. A shared unit gives a reviewer context,
// never proof that a test exercises this code or that it passed.
function organize(files, parts) {
  const implementations = new Map(), tests = [], pairs = [];
  for (const [i, file] of files.entries()) {
    if (!parts.has(i)) continue;
    const {name,ext} = path.posix.parse(file.path);
    const stem = name.replace(/^(?:test[_-]|Test(?=[A-Z]))|(?:[._-](?:tests?|spec)|Tests?|Spec)$/,'');
    if (stem && stem !== name) tests.push([i,stem+ext]);
    else implementations.set(name+ext, implementations.has(name+ext) ? null : i);
  }
  const batches = new Map(), joined = new Set();
  const fits = items => items.length<=UNIT_PARTS && items.reduce((n,r)=>n+r.size,0)<=UNIT_BYTES;
  for (const [test,key] of tests) {
    const source = implementations.get(key);
    if (source == null) continue;
    const group = [...(batches.get(source) || parts.get(source)), ...parts.get(test)];
    const together = fits(group);
    pairs.push({source,test,together});
    if (together) {
      batches.set(source,group);
      joined.add(test);
    }
  }
  const units = [];
  let unit, seq = 0;
  for (const [i, ranges] of parts) {
    if (joined.has(i)) continue;
    const group = batches.get(i) || ranges;
    if (batches.has(i) && unit && !fits([...unit.ranges, ...group])) unit = null;
    for (const part of group) {
      if (!unit || unit.bytes + part.size > UNIT_BYTES || unit.ranges.length >= UNIT_PARTS) {
        unit = {id:'U'+(units.length+1),bytes:0,ranges:[]};
        units.push(unit);
      }
      unit.ranges.push({...part,id:'R'+(++seq)});
      unit.bytes += part.size;
    }
  }
  return { units, pairs };
}

function planRepository({ dir, head = 'HEAD', exclude = [] }) {
  const root = fs.realpathSync(path.resolve(dir));
  let top;
  try { top = fs.realpathSync(git(root, ['rev-parse', '--show-toplevel']).toString().trimEnd()); }
  catch { throw Error('Expected a local Git repository root'); }
  if (!samePath(root, top)) throw Error('Specify the repository root to review all source');
  const sha = revision(root, head);
  const prefixes = [...new Set(exclude.map(p => {
    if (typeof p !== 'string' || /[\\\x00-\x1f]/.test(p)) throw Error('Invalid --exclude path');
    const normalized = p.replace(/\/$/, '');
    if (normalized.split('/').some(part => !part || part === '.' || part === '..')) throw Error('Invalid --exclude path');
    return normalized;
  }))].sort();
  const matched = new Set();
  const files = list(root, sha);
  const parts = new Map();
  let batch = [], total = 0;
  function consume() {
    if (!batch.length) return;
    const contents = blobs(root, batch.map(i=>files[i]));
    for (const [index, i] of batch.entries()) {
      const file = files[i];
      const segments = ranges(file,contents[index]);
      if (segments) parts.set(i, segments.map(p=>({...p,file:i,size:p.size+Buffer.byteLength(JSON.stringify(file.path))+100})));
    }
    batch = [];
    total = 0;
  }
  for (const [i, file] of files.entries()) {
    const selected = prefixes.filter(p => file.path === p || file.path.startsWith(p + '/'));
    for (const p of selected) matched.add(p);
    const reason = selected.length ? 'excluded_by_user' : pathReason(file);
    if (reason) { omit(file, reason); continue; }
    if (batch.length >= 512 || total + file.bytes > BLOB_LIMIT) consume();
    batch.push(i);
    total += file.bytes;
  }
  consume();
  if (matched.size !== prefixes.length) throw Error('An --exclude path did not match the selected tree');
  const plan = { version: 1, root, sha, ref: head, exclude: prefixes, files, ...organize(files,parts) };
  return { ...plan, digest: sha256Value(plan) };
}

// A small read-only window for a function or branch that crosses a boundary.
// Only primary ranges can receive coverage credit or be cited as evidence.
function adjacent(text, r, before) {
  const lines = [];
  let pos = before ? r.from : r.to, bytes = 0;
  while (lines.length < CONTEXT_LINES && (before ? pos > 0 : pos < text.length)) {
    const from = before ? (pos < 2 ? 0 : text.lastIndexOf('\n',pos-2)+1) : pos;
    const nl = text.indexOf('\n',from);
    const to = nl < 0 ? text.length : nl+1;
    const value = text.slice(from,to).replace(/\r?\n$/,'');
    bytes += Buffer.byteLength(JSON.stringify(value))+1;
    if (bytes > CONTEXT_BYTES) break;
    if (before) lines.unshift(value);
    else lines.push(value);
    pos = before ? from : to;
  }
  return lines.length ? {start:before ? r.start-lines.length : r.end+1,lines} : undefined;
}

function readUnit(plan, unit) {
  const indices = [...new Set(unit.ranges.map(r => r.file))];
  const entries = indices.map(i => plan.files[i]);
  if (entries.some(e => !e || e.state !== 'included')) throw Error('Range outside review scope');
  const contents = blobs(plan.root, entries);
  const byFile = new Map(indices.map((i,j) => [i, contents[j].toString('utf8')]));
  return unit.ranges.map((r,index) => {
    const { path, lines, withheld } = plan.files[r.file];
    if (r.start < 1 || r.end > lines || r.start > r.end) throw Error('Invalid source range');
    const text=byFile.get(r.file);
    const row = { id:r.id, path, start:r.start, end:r.end, lines:split(text.slice(r.from,r.to)) };
    if (row.lines.length !== r.end-r.start+1) throw Error('Source range changed');
    if (r.omitted) {
      row.omitted = r.omitted;
      for (const n of r.omitted) row.lines[n-r.start] = '';
    }
    // A neighbouring range may be protected. Only send the exact approved
    // slices of partial files, including on repair and assessment.
    if (!withheld) {
      if (!index && r.start>1) row.before = adjacent(text,r,true);
      if (index===unit.ranges.length-1 && r.end<lines) row.after = adjacent(text,r,false);
    }
    return row;
  });
}

module.exports = { planRepository, readUnit, revision };
