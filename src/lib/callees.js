'use strict';
// Zero-build Callee Contract Cards (~12-15 lines each) for key external or
// cross-file callees invoked on added/modified lines of a PR.
// Sources (strict priority & strict total budget to prevent context rot):
//   1. Same-repo and upstream related-repo FileIndex entries
//   2. Java ~/.m2 local repository (-sources.jar via built-in zlib ZIP reader,
//      or `javap -p` fallback) using deterministic Maven coordinates only
//   3. Workspace .d.ts / .pyi type stub declarations
//   4. Repo wire schemas (.proto, .graphql, openapi*.yml/json)
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const { envInt } = require('./util');
const git = require('./git');
const { scrubbedEnv } = require('./worker-env');

const MAX_LINES_PER_CARD = 14;
const MAX_CHARS_PER_CARD = 800;
const MAX_TOTAL_CHARS = 8000;
const MAX_EXTERNAL_M2 = 5;

const SKIP_CALLS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'throw', 'super', 'this', 'assert', 'print', 'println',
  'format', 'valueOf', 'toString', 'equals', 'hashCode', 'get', 'set', 'add', 'put', 'size', 'length', 'isEmpty',
  'map', 'filter', 'forEach', 'reduce', 'push', 'pop', 'slice', 'split', 'join', 'trim', 'len', 'str', 'int', 'float',
  'bool', 'list', 'dict', 'tuple', 'range', 'append', 'extend', 'info', 'debug', 'warn', 'error', 'log',
  'run', 'call', 'apply', 'test', 'expect', 'describe', 'mock', 'patch', 'render', 'open', 'close', 'read', 'write',
]);

// Minimal zero-dependency ZIP entry reader (supports store=0 and deflate=8).
function readZipEntry(zipPath, targetEntry) {
  if (!fs.existsSync(zipPath)) return null;
  let buf;
  try {
    buf = fs.readFileSync(zipPath);
  } catch {
    return null;
  }
  const want = targetEntry.replace(/\\/g, '/').replace(/^\//, '');
  // Find End of Central Directory (0x06054b50) scanning from end (max 64KB comment).
  const minPos = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minPos; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const cdSize = buf.readUInt32LE(eocd + 12);
  let pos = cdOffset;
  const end = Math.min(buf.length, cdOffset + cdSize);
  while (pos + 46 <= end && buf.readUInt32LE(pos) === 0x02014b50) {
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (name === want) {
      if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) return null;
      const lNameLen = buf.readUInt16LE(localOffset + 26);
      const lExtraLen = buf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + lNameLen + lExtraLen;
      const data = buf.subarray(dataStart, dataStart + compSize);
      try {
        if (method === 0) return data.toString('utf8');
        if (method === 8) return zlib.inflateRawSync(data).toString('utf8');
      } catch {
        return null;
      }
      return null;
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

function extractContractTraits(rawText, startLine, endLine) {
  const all = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const bodyStart = Math.max(0, startLine - 1);
  const to = Math.min(all.length, Math.max(startLine, Math.min(endLine || startLine + 40, startLine + 200)));
  const body = all.slice(bodyStart, to).join('\n');
  // Collect contiguous annotations / doc comments directly above startLine
  // plus the full function signature (up to 6 lines until `{` or `:`) so a
  // previous method's `return null;` never bleeds in while multi-line return
  // type signatures (`-> Optional[...]`, `): T | null {`, `-> Option<T>`) are kept.
  const annos = [];
  for (let i = bodyStart - 1; i >= Math.max(0, bodyStart - 3); i -= 1) {
    const l = (all[i] || '').trim();
    if (!l || l.startsWith('@') || l.startsWith('*') || l.startsWith('//') || l.startsWith('/*')) annos.unshift(l);
    else break;
  }
  const sigLines = [];
  for (let i = bodyStart; i < Math.min(to, bodyStart + 6); i += 1) {
    const l = all[i] || '';
    sigLines.push(l);
    if (l.includes('{') || /:\s*(?:#.*)?$/.test(l.trim())) break;
  }
  const annoAndSig = `${annos.join('\n')}\n${sigLines.join('\n')}`;
  const returns_null =
    /\breturn\s+null\s*;/.test(body) ||
    /\breturn\s+None\b/.test(body) ||
    /@(?:Nullable|CheckForNull)\b/.test(annoAndSig) ||
    /\bOptional\.empty\s*\(/.test(body) ||
    /->\s*Optional\[/.test(annoAndSig) ||
    /\|\s*(?:null|undefined)\b/.test(annoAndSig) ||
    /\bOption<[^>\n]+>/.test(annoAndSig);
  const throws = /\bthrow\s+new\b|\bthrows\s+[A-Z]|\braise\s+[A-Z]/.test(body);
  const empty_fallback = /Collections\.empty|\breturn\s+(?:\[\s*\]|\{\s*\}|List\.of\(\)|Map\.of\(\)|Set\.of\(\))/.test(body);
  return { returns_null, throws, empty_fallback };
}

function compactSnippet(rawText, startLine, endLine) {
  const all = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const from = Math.max(1, startLine - 2);
  const to = Math.min(all.length, endLine);
  const slice = [];
  // Keep up to 2 lines of leading annotations/doc comment directly above startLine.
  for (let i = startLine - 2; i >= Math.max(0, startLine - 3); i -= 1) {
    const l = (all[i] || '').trim();
    if (/^(@|\/\*|\*|\/\/|#)/.test(l)) slice.unshift(all[i]);
    else break;
  }
  const body = all.slice(startLine - 1, to);
  if (slice.length + body.length <= MAX_LINES_PER_CARD) {
    slice.push(...body);
  } else {
    // Signature + first 5 lines + guard/throw/return lines within cap.
    const head = body.slice(0, 6);
    const guards = body.slice(6).filter((l) => /\b(throw|raise|return|if\s*\(|null|None|Error|Exception|assert|require|check)\b/.test(l));
    slice.push(...head, ...guards.slice(0, Math.max(0, MAX_LINES_PER_CARD - slice.length - head.length)));
  }
  const clipped = slice.slice(0, MAX_LINES_PER_CARD).map((l) => l.slice(0, 140));
  while (clipped.join('\n').length > MAX_CHARS_PER_CARD && clipped.length > 2) clipped.pop();
  return clipped;
}

function extractAddedCalls(parsed) {
  const calls = [];
  const seen = new Set();
  for (const f of parsed || []) {
    if (!f || f.binary) continue;
    for (const h of f.hunks || []) {
      for (const l of h.lines || []) {
        if (l.type !== '+') continue;
        // Qualified calls: receiver.method( or Type::method(
        for (const m of l.text.matchAll(/\b([A-Za-z_$][\w$]*)\s*(?:\.|::)\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
          const recv = m[1];
          const name = m[2];
          if (SKIP_CALLS.has(name) || name.length < 3) continue;
          const k = `${f.path}\0${recv}.${name}`;
          if (!seen.has(k)) { seen.add(k); calls.push({ file: f.path, line: l.new_line, receiver: recv, name }); }
        }
        // Unqualified calls: fn(
        for (const m of l.text.matchAll(/(^|[^\w$.:])([A-Za-z_$][\w$]*)\s*\(/g)) {
          const name = m[2];
          if (SKIP_CALLS.has(name) || name.length < 3 || /^[A-Z]/.test(name)) continue;
          const k = `${f.path}\0.${name}`;
          if (!seen.has(k)) { seen.add(k); calls.push({ file: f.path, line: l.new_line, receiver: null, name }); }
        }
      }
    }
  }
  return calls;
}

function extractAddedTypes(parsed) {
  const names = new Set();
  for (const f of parsed || []) {
    if (!f || f.binary) continue;
    for (const h of f.hunks || []) {
      for (const l of h.lines || []) {
        if (l.type !== '+') continue;
        for (const m of l.text.matchAll(/\b([A-Z][A-Za-z0-9_]{3,})\b/g)) names.add(m[1]);
      }
    }
  }
  return [...names];
}

function resolveM2Contract({ fqn, methodName, deps, m2Repo, cwd = null }) {
  const entry = `${fqn.replace(/\./g, '/')}.java`;
  const classEntry = `${fqn.replace(/\./g, '/')}.class`;
  for (const d of deps || []) {
    if (!d.groupId || !d.artifactId || !d.version) continue;
    const baseDir = path.join(m2Repo, ...d.groupId.split('.'), d.artifactId, d.version);
    const srcJar = path.join(baseDir, `${d.artifactId}-${d.version}-sources.jar`);
    const srcText = readZipEntry(srcJar, entry);
    if (srcText) {
      const lines = srcText.replace(/\r\n/g, '\n').split('\n');
      const idx = lines.findIndex((l) => new RegExp(`\\b${methodName}\\s*\\(`).test(l));
      if (idx >= 0) {
        return {
          source: 'm2-sources',
          location: `${d.artifactId}-${d.version}-sources.jar!/${entry}:${idx + 1}`,
          lines: compactSnippet(srcText, idx + 1, Math.min(lines.length, idx + 12)),
          traits: extractContractTraits(srcText, idx + 1, Math.min(lines.length, idx + 40)),
        };
      }
    }
    const binJar = path.join(baseDir, `${d.artifactId}-${d.version}.jar`);
    if (fs.existsSync(binJar) && readZipEntry(binJar, classEntry) != null) {
      try {
        const jdk = require('./java-ast').resolveJava({ cwd });
        const javapBin = jdk && jdk.home ? path.join(jdk.home, 'bin', process.platform === 'win32' ? 'javap.exe' : 'javap') : 'javap';
        const out = execFileSync(javapBin, ['-p', '-cp', binJar, fqn], { encoding: 'utf8', env: scrubbedEnv(), timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        const matched = out.split(/\r?\n/).filter((l) => new RegExp(`\\b${methodName}\\s*\\(`).test(l)).map((l) => l.trim());
        if (matched.length) {
          return { source: 'm2-javap', location: `${d.artifactId}-${d.version}.jar!/${fqn}`, lines: matched.slice(0, MAX_LINES_PER_CARD) };
        }
      } catch {
        /* javap unavailable or failed */
      }
    }
  }
  return null;
}

function buildCalleeCards({ cwd, head = 'HEAD', parsed = [], indexes = [], upstream = [], discovery = null, m2Repo = null, maxCards = null }) {
  const cap = maxCards != null ? maxCards : envInt('ARW_MAX_CALLEE_CARDS', 12);
  if (!cap || cap <= 0) return { cards: [], truncated: false, traitsByCall: [] };

  const cards = [];
  const traitsByCall = [];
  const seenCard = new Set();
  let totalChars = 0;
  let truncated = false;
  const pushCard = (card) => {
    if (seenCard.has(card.symbol)) return false;
    const size = card.lines.join('\n').length + card.symbol.length + (card.location || '').length + 32;
    if (cards.length >= cap || totalChars + size > MAX_TOTAL_CHARS) {
      truncated = true;
      return false;
    }
    seenCard.add(card.symbol);
    totalChars += size;
    cards.push(card);
    return true;
  };

  const byPath = new Map((indexes || []).map((i) => [i.path, i]));
  // O(1) method-name index across all repo files (avoids O(addedCalls * files) scans on giant repos).
  const methodsByName = new Map();
  for (const idx of indexes || []) {
    for (const m of idx.methods || []) {
      let arr = methodsByName.get(m.name);
      if (!arr) {
        arr = [];
        methodsByName.set(m.name, arr);
      }
      arr.push({ idx, m });
    }
  }
  const addedCalls = extractAddedCalls(parsed);
  const rawFileCache = new Map();
  // Pre-batch local blobs for all candidate callee files (1 git cat-file --batch call).
  const candidateFiles = new Set();
  const MAX_TRAIT_CALLS = 80;
  for (const call of addedCalls.slice(0, MAX_TRAIT_CALLS)) {
    const callerIdx = byPath.get(call.file);
    if (callerIdx) candidateFiles.add(callerIdx.path);
    const matches = methodsByName.get(call.name) || [];
    for (const hit of matches.slice(0, 4)) candidateFiles.add(hit.idx.path);
  }
  if (candidateFiles.size) {
    for (const [rel, text] of git.readBlobs(cwd, head, [...candidateFiles]).entries()) {
      rawFileCache.set(rel, text);
    }
  }
  const readLocal = (rel) => {
    if (!rawFileCache.has(rel)) rawFileCache.set(rel, git.showFile(cwd, head, rel) || (fs.existsSync(path.join(cwd, rel)) ? fs.readFileSync(path.join(cwd, rel), 'utf8') : null));
    return rawFileCache.get(rel);
  };

  // Index upstream repos once (batched + cached via impact.indexAll).
  const upstreamByName = new Map();
  const impactMod = require('./impact');
  for (const u of (upstream || []).filter((x) => x && x.dir && fs.existsSync(x.dir))) {
    const sha = u.sha || git.revParse(u.dir, 'HEAD');
    const files = require('./related').filesAt(u.dir, sha);
    const done = impactMod.indexAll(u.dir, process.env, { files, rev: sha });
    for (const idx of done.indexes) {
      for (const m of idx.methods || []) {
        let arr = upstreamByName.get(m.name);
        if (!arr) {
          arr = [];
          upstreamByName.set(m.name, arr);
        }
        arr.push({ repo: u.name, dir: u.dir, sha, idx, m });
      }
    }
  }

  // 1. Same-repo & upstream-repo method lookups (O(1) by method name).
  const m2Root = m2Repo || path.join(os.homedir(), '.m2', 'repository');
  let m2Checks = 0;
  for (const call of addedCalls.slice(0, MAX_TRAIT_CALLS)) {
    const callerIdx = byPath.get(call.file);
    // Resolve declared receiver type when available.
    const wantedTypes = new Set();
    if (call.receiver) {
      if (/^[A-Z]/.test(call.receiver)) wantedTypes.add(call.receiver);
      else if (callerIdx && callerIdx.vars && callerIdx.vars.get(call.receiver)) {
        for (const t of callerIdx.vars.get(call.receiver)) wantedTypes.add(t);
      }
    }

    // 1a. Same file traits (never emitted as a prompt card since reviewer reads the file,
    //     but tracked in traitsByCall for structural-leads nullability checks).
    if (callerIdx && (!call.receiver || call.receiver === 'this' || call.receiver === 'self')) {
      const sameM = (callerIdx.methods || []).find((x) => x.name === call.name);
      if (sameM) {
        const raw = readLocal(callerIdx.path);
        if (raw) {
          const traits = extractContractTraits(raw, sameM.start, sameM.end);
          traitsByCall.push({ file: call.file, line: call.line, receiver: call.receiver, name: call.name, location: `${callerIdx.path}:${sameM.start}-${sameM.end}`, traits });
          continue;
        }
      }
    }

    // 1b. Same repo cross-file lookup (O(1) via methodsByName).
    let matched = false;
    for (const { idx, m } of methodsByName.get(call.name) || []) {
      if (idx.path === call.file) continue;
      if (wantedTypes.size && (!m.owner || !wantedTypes.has(m.owner))) continue;
      const raw = readLocal(idx.path);
      if (!raw) continue;
      const sym = m.owner ? `${m.owner}.${m.name}` : m.name;
      const location = `${idx.path}:${m.start}-${m.end}`;
      const traits = extractContractTraits(raw, m.start, m.end);
      traitsByCall.push({ file: call.file, line: call.line, receiver: call.receiver, name: call.name, location, traits });
      if (cards.length < cap) pushCard({ symbol: sym, source: 'repo', location, lines: compactSnippet(raw, m.start, m.end), traits });
      else truncated = true;
      matched = true;
      break;
    }
    if (matched) continue;

    // 1c. Upstream related repos (O(1) via upstreamByName).
    for (const u of upstreamByName.get(call.name) || []) {
      const m = u.m;
      if (wantedTypes.size && (!m.owner || !wantedTypes.has(m.owner))) continue;
      const raw = git.showFile(u.dir, u.sha, u.idx.path);
      if (!raw) continue;
      const sym = m.owner ? `${m.owner}.${m.name}` : m.name;
      const location = `[${u.repo} @ ${u.sha.slice(0, 12)}] ${u.idx.path}:${m.start}-${m.end}`;
      const traits = extractContractTraits(raw, m.start, m.end);
      traitsByCall.push({ file: call.file, line: call.line, receiver: call.receiver, name: call.name, location, traits });
      if (cards.length < cap) pushCard({ symbol: sym, source: `upstream:${u.repo}`, location, lines: compactSnippet(raw, m.start, m.end), traits });
      else truncated = true;
      matched = true;
      break;
    }
    if (matched) continue;

    // 2. Java ~/.m2 local cache (direct deterministic coordinate path only).
    if (cards.length < cap && callerIdx && callerIdx.lang === 'java' && wantedTypes.size && discovery && Array.isArray(discovery.dependencies) && m2Checks < MAX_EXTERNAL_M2) {
      for (const typeName of wantedTypes) {
        const fqn = (callerIdx.imports || []).find((imp) => imp.endsWith(`.${typeName}`));
        if (!fqn) continue;
        m2Checks += 1;
        const m2Card = resolveM2Contract({ fqn, methodName: call.name, deps: discovery.dependencies, m2Repo: m2Root, cwd });
        if (m2Card) {
          if (m2Card.traits) traitsByCall.push({ file: call.file, line: call.line, receiver: call.receiver, name: call.name, location: m2Card.location, traits: m2Card.traits });
          pushCard({ symbol: `${typeName}.${call.name}`, ...m2Card });
          matched = true;
          break;
        }
      }
    }
  }

  // 3. Workspace .d.ts and .pyi stubs (tracked files only; never walks node_modules).
  const tracked = String(git.git(cwd, ['ls-tree', '-r', '--name-only', '-z', head], { allowFail: true }) || '').split('\0').filter(Boolean);
  const stubs = tracked.filter((f) => /\.(d\.ts|pyi)$/i.test(f) && !/(^|\/)node_modules\//.test(f)).slice(0, 40);
  if (stubs.length && cards.length < cap) {
    const blobs = git.readBlobs(cwd, head, stubs);
    const callNames = new Set(addedCalls.map((c) => c.name));
    for (const [rel, text] of blobs.entries()) {
      const lines = text.replace(/\r\n/g, '\n').split('\n');
      for (const name of callNames) {
        if (seenCard.has(name)) continue;
        const idx = lines.findIndex((l) => new RegExp(`\\b(?:function|def|const|class|interface)\\s+${name}\\b`).test(l));
        if (idx >= 0) {
          pushCard({ symbol: name, source: rel.endsWith('.pyi') ? 'pyi' : 'dts', location: `${rel}:${idx + 1}`, lines: compactSnippet(text, idx + 1, Math.min(lines.length, idx + 8)) });
        }
      }
    }
  }

  // 4. Wire schemas (.proto, .graphql/.gql, openapi*.yml/json) matching added type names.
  const wires = tracked.filter((f) => /\.(proto|graphql|gql)$|(openapi|swagger)[^/]*\.(ya?ml|json)$/i.test(f)).slice(0, 30);
  if (wires.length && cards.length < cap) {
    const blobs = git.readBlobs(cwd, head, wires);
    const typeNames = extractAddedTypes(parsed);
    for (const [rel, text] of blobs.entries()) {
      const lines = text.replace(/\r\n/g, '\n').split('\n');
      for (const t of typeNames) {
        if (seenCard.has(t)) continue;
        const idx = lines.findIndex((l) => new RegExp(`^\\s*(?:message|enum|service|type|input|interface)\\s+${t}\\b|^\\s*["']?${t}["']?\\s*:`).test(l));
        if (idx >= 0) {
          pushCard({ symbol: t, source: 'wire', location: `${rel}:${idx + 1}`, lines: compactSnippet(text, idx + 1, Math.min(lines.length, idx + 12)) });
        }
      }
    }
  }

  return { cards, truncated, traitsByCall };
}

function formatTraitTags(traits) {
  if (!traits) return '';
  const tags = [];
  if (traits.returns_null) tags.push('[RETURNS_NULL]');
  if (traits.throws) tags.push('[THROWS]');
  if (traits.empty_fallback) tags.push('[EMPTY_FALLBACK]');
  return tags.length ? ` ${tags.join(' ')}` : '';
}

function renderCalleeCards(res) {
  if (!res || !res.cards || !res.cards.length) return '';
  const out = ['', `## Callee contract cards (${res.cards.length}; zero-build signatures, guards & wire contracts)`];
  for (const c of res.cards) {
    out.push(`### ${c.symbol} [${c.source}]${formatTraitTags(c.traits)} (${c.location})`);
    for (const l of c.lines) out.push(`  ${l}`);
  }
  if (res.truncated) out.push('(additional callee cards omitted to stay within context budget; ARW_MAX_CALLEE_CARDS)');
  return `${out.join('\n')}\n`;
}

module.exports = { buildCalleeCards, renderCalleeCards, readZipEntry, extractAddedCalls, extractContractTraits };
