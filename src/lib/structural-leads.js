'use strict';
// Zero-token deterministic structural & contract lead scanner (trusted runtime).
// Produces high-precision added-line leads fed into lead-checks.js (L1..Ln)
// for explicit LLM reachability triage — never findings directly.
const fs = require('node:fs');
const path = require('node:path');
const git = require('./git');
const { envInt } = require('./util');

const SOURCE_RE = /\.(java|kt|py|tsx?|jsx?|mjs|cjs|go|rs|swift)$/i;
const TEST_RE = /(?:^|\/)(?:test|tests|__tests__|spec|specs|fixtures|testdata|testsuite)\/|(?:Tests?|IT)\.(?:java|kt|swift)$|(^|\/)test_[^/]*\.py$|_test\.(?:py|go|rs)$|\.(?:test|spec)\.[jt]sx?$/i;
const JVM_SERIAL_HOOKS = new Set(['readObject', 'writeObject', 'readResolve', 'writeReplace', 'readObjectNoData']);
const NUMERIC_KEY_RE = /(?:timestamp|age|count|index|offset|limit|amount|price|qty|timeout|delay|port|retries|attempts|size|length|depth|ttl)/i;
const JAVA_CTRL = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'throw', 'super', 'this', 'synchronized', 'assert', 'else']);
const PY_GLOBAL_SKIP = new Set(['self', 'cls', 'None', 'os', 'sys', 're', 'json', 'math', 'time', 'logging', 'logger', 'settings', 'config', 'typing', 'Optional']);

// Extract [{ name, arg }] for the first argument of calls whose name matches `nameRe`
// on a single comment/string-stripped line (linear scan, ReDoS-free, nested-paren safe).
function extractFirstCallArgs(clean, nameRe) {
  const out = [];
  const callRe = new RegExp(nameRe.source, nameRe.flags.includes('g') ? nameRe.flags : `${nameRe.flags}g`);
  let m;
  while ((m = callRe.exec(clean)) !== null) {
    const fn = m[1];
    let i = m.index + m[0].length;
    while (i < clean.length && /\s/.test(clean[i])) i += 1;
    if (clean[i] !== '(') continue;
    let depth = 0;
    let argEnd = -1;
    const argStart = i + 1;
    for (let j = i; j < clean.length; j += 1) {
      const ch = clean[j];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) { argEnd = j; break; }
      } else if (ch === ',' && depth === 1) {
        argEnd = j;
        break;
      }
    }
    if (argEnd > argStart) {
      const arg = clean.slice(argStart, argEnd).trim();
      if (arg) out.push({ fn, arg });
    }
  }
  return out;
}

function scanJavaTxMethods(srcLines) {
  let classHasTx = false;
  for (let i = 0; i < srcLines.length; i += 1) {
    if (/\b(?:class|service|component)\b/.test(srcLines[i]) && /\bclass\s+[A-Z]\w*/.test(srcLines[i])) {
      const aboveClass = srcLines.slice(Math.max(0, i - 8), i + 1).join('\n');
      if (/@Transactional\b/.test(aboveClass)) classHasTx = true;
      break;
    }
  }
  const methods = [];
  for (let i = 0; i < srcLines.length; i += 1) {
    const l = srcLines[i];
    const mm = /^\s*(?:(?:public|protected|private|static|final|abstract|synchronized|override|suspend)\s+)*(?:<[^>]+>\s+)?[\w<>[\], ?]+\s+([a-z][A-Za-z0-9_]*)\s*\(/.exec(l);
    if (!mm || JAVA_CTRL.has(mm[1]) || /;\s*$/.test(l.trim())) continue;
    // Find method body brace span (best-effort)
    let openLine = i;
    while (openLine < Math.min(srcLines.length, i + 4) && !srcLines[openLine].includes('{')) {
      if (/;\s*$/.test(srcLines[openLine].trim())) { openLine = -1; break; }
      openLine += 1;
    }
    if (openLine < 0 || openLine >= srcLines.length || !srcLines[openLine].includes('{')) continue;
    let depth = 0;
    let end = openLine;
    for (let j = openLine; j < srcLines.length; j += 1) {
      depth += (srcLines[j].match(/\{/g) || []).length - (srcLines[j].match(/\}/g) || []).length;
      end = j;
      if (depth <= 0 && srcLines[j].includes('}')) break;
    }
    const above = srcLines.slice(Math.max(0, i - 6), i + 1).join('\n');
    methods.push({
      name: mm[1],
      start: i + 1,
      end: end + 1,
      hasTx: /@Transactional\b/.test(above),
      requiresNew: /@Transactional\s*\([^)]*REQUIRES_NEW/.test(above),
      hasAsync: /@Async\b/.test(above),
    });
  }
  return { classHasTx, methods };
}

function pyNullableVarsAt(srcLines, lineNo, fPath, nullableAt, nullableByFile) {
  const idx = lineNo - 1;
  if (idx < 0 || idx >= srcLines.length) return null;
  let curIndent = (/^\s*/.exec(srcLines[idx]) || [''])[0].length;
  let defIdx = -1;
  let defIndent = -1;
  for (let i = idx - 1; i >= Math.max(0, idx - 60); i -= 1) {
    const raw = srcLines[i];
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const ind = (/^\s*/.exec(raw) || [''])[0].length;
    if (ind < curIndent) {
      if (/^\s*(?:async\s+)?def\s+[a-zA-Z_]\w*\s*\(/.test(raw)) {
        defIdx = i;
        defIndent = ind;
        break;
      }
      curIndent = ind;
    }
  }
  if (defIdx < 0) return null;
  // Collect multi-line def signature through closing ':'
  const sigLines = [];
  let sigEnd = defIdx;
  for (let i = defIdx; i < Math.min(idx, defIdx + 8); i += 1) {
    sigLines.push(srcLines[i]);
    sigEnd = i;
    if (/:\s*(?:#.*)?$/.test(srcLines[i].trim())) break;
  }
  const nullable = new Map(); // varName -> declLine (1-based)
  const sigText = sigLines.join(' ').replace(/^[^()]*\(/, '').replace(/\)\s*(?:->[^:]*)?:.*$/, '');
  for (const param of sigText.split(',')) {
    const pm = /^\s*\*?\*?([a-zA-Z_]\w*)(?:\s*:\s*([^=]+))?(?:\s*=\s*(.+))?$/.exec(param);
    if (!pm || PY_GLOBAL_SKIP.has(pm[1])) continue;
    const ann = pm[2] || '';
    const dflt = (pm[3] || '').trim();
    if (/Optional\s*\[|\|\s*None\b|\bNone\s*\|/.test(ann) || dflt === 'None') {
      nullable.set(pm[1], defIdx + 1);
    }
  }
  const fileNulls = nullableByFile.get(fPath);
  for (let i = sigEnd + 1; i < idx; i += 1) {
    const raw = srcLines[i];
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const ind = (/^\s*/.exec(raw) || [''])[0].length;
    if (ind <= defIndent) break;
    const annVar = /^\s*([a-zA-Z_]\w*)\s*:\s*([^=]+)/.exec(raw);
    if (annVar && !PY_GLOBAL_SKIP.has(annVar[1]) && (/Optional\s*\[|\|\s*None\b|\bNone\s*\|/.test(annVar[2]))) {
      nullable.set(annVar[1], i + 1);
      continue;
    }
    const assignVar = /^\s*([a-zA-Z_]\w*)\s*=\s*(.+)$/.exec(raw);
    if (!assignVar || PY_GLOBAL_SKIP.has(assignVar[1])) continue;
    const rhs = assignVar[2].trim();
    // Plain non-null literal or truthy fallback clears nullable tracking
    if (/\bor\b\s+[^#]+$/.test(rhs)) {
      nullable.delete(assignVar[1]);
      continue;
    }
    const lineNo1 = i + 1;
    const hasGetNoDefault = /\.(?:get)\s*\(\s*[^,()]+?\s*\)/.test(rhs) && !/\.get\s*\([^,]+,/.test(rhs);
    const cm = /(?:[\w$.]+\.)?([a-zA-Z_]\w*)\s*\(/.exec(rhs);
    const callName = cm ? cm[1] : null;
    const callNullable = Boolean(
      callName &&
      (((nullableAt.get(`${fPath}\0${lineNo1}`) || []).some((t) => t.name === callName)) ||
        (fileNulls && [...fileNulls.values()].some((t) => t.name === callName))),
    );
    if (hasGetNoDefault || callNullable) {
      nullable.set(assignVar[1], lineNo1);
    } else if (/^[\[{("'\d]|^[A-Z]\w*\(/.test(rhs)) {
      nullable.delete(assignVar[1]);
    }
  }
  return { defStart: defIdx + 1, nullable };
}

function isTestPath(p) {
  return TEST_RE.test(String(p || ''));
}

// Find enclosing Python class body (by indentation) and any file-local base classes.
function pythonClassScope(srcLines, lineNo) {
  const idx = lineNo - 1;
  if (idx < 0 || idx >= srcLines.length) return null;
  let classIdx = -1;
  let classIndent = -1;
  let bases = [];
  for (let i = idx; i >= 0; i -= 1) {
    const m = /^(\s*)class\s+([A-Za-z_]\w*)(?:\s*\(([^)]*)\))?\s*:/.exec(srcLines[i]);
    if (!m) continue;
    const indent = m[1].length;
    const lineIndent = (/^\s*/.exec(srcLines[idx]) || [''])[0].length;
    if (indent < lineIndent) {
      classIdx = i;
      classIndent = indent;
      bases = (m[3] || '')
        .split(',')
        .map((s) => s.trim().split('.').pop())
        .filter((s) => /^[A-Z]\w*$/.test(s));
      break;
    }
  }
  if (classIdx < 0) return null;
  const collectBlock = (startIdx, indent) => {
    const block = [srcLines[startIdx]];
    for (let i = startIdx + 1; i < srcLines.length; i += 1) {
      const l = srcLines[i];
      if (!l.trim()) {
        block.push(l);
        continue;
      }
      const ind = (/^\s*/.exec(l) || [''])[0].length;
      if (ind <= indent) break;
      block.push(l);
    }
    return block.join('\n');
  };
  const blocks = [collectBlock(classIdx, classIndent)];
  for (const baseName of bases) {
    const baseRe = new RegExp(`^(\\s*)class\\s+${baseName}\\b`);
    const bi = srcLines.findIndex((l) => baseRe.test(l));
    if (bi >= 0) {
      const bIndent = (/^\s*/.exec(srcLines[bi]) || [''])[0].length;
      blocks.push(collectBlock(bi, bIndent));
    }
  }
  return blocks.join('\n');
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasNullGuard(varName, nextLines) {
  const v = escapeRe(varName);
  const re = new RegExp(
    `\\b${v}\\s*(?:===?|!==?)\\s*(?:null|undefined)\\b` +
      `|\\b${v}\\s+is\\s+(?:not\\s+)?None\\b` +
      `|Objects\\.(?:isNull|nonNull|requireNonNull)\\s*\\(\\s*${v}\\b` +
      `|Optional\\.ofNullable\\s*\\(\\s*${v}\\b` +
      `|\\b${v}\\s*\\?\\.` +
      `|\\b${v}\\s*\\?\\?` +
      `|\\bif\\s*(?:\\(\\s*!\\s*${v}\\s*\\)|\\(\\s*${v}\\s*\\)|(?:not\\s+)?${v}\\s*:)`,
  );
  return re.test(nextLines);
}

// Safe Optional/Option combinator methods that operate on the wrapper itself
// rather than dereferencing a nullable reference.
const SAFE_OPTIONAL_METHODS = new Set([
  'isPresent', 'isEmpty', 'orElse', 'orElseGet', 'orElseThrow',
  'map', 'flatMap', 'filter', 'ifPresent', 'ifPresentOrElse', 'stream',
  'is_some', 'is_none', 'unwrap_or', 'unwrap_or_else', 'unwrap_or_default',
  'and_then', 'ok_or', 'ok_or_else', 'or_else',
]);

// Strip string/char literals and trailing line comments from a single source
// line so braces, `.orElse(null).`, or calls inside strings/comments are ignored.
function stripStringsAndLineComments(line, isPython = false) {
  const s = String(line || '');
  let out = '';
  let quote = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
        out += '"';
      }
      continue;
    }
    if (!isPython && ch === '/' && s[i + 1] === '/') break;
    if (isPython && ch === '#') break;
    if (ch === '"' || ch === '`') {
      quote = ch;
      out += '"';
    } else if (ch === "'") {
      // Only treat `'` as a quote if a closing `'` appears on the line (avoids Rust lifetimes `'a`).
      let closed = false;
      for (let j = i + 1; j < s.length; j += 1) {
        if (s[j] === '\\') { j += 1; continue; }
        if (s[j] === "'") { closed = true; break; }
      }
      if (closed) {
        quote = "'";
        out += '"';
      } else {
        out += ch;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

// Check if `clean` is a single-line braceless `for (...)` / `while (...)` header
// (handling nested parentheses such as `for (String k : params.keySet())`).
function isBracelessLoopHeader(clean) {
  const m = /\b(?:for|while)\s*\(/.exec(clean);
  if (!m) return false;
  const openIdx = clean.indexOf('(', m.index);
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < clean.length; i += 1) {
    if (clean[i] === '(') depth += 1;
    else if (clean[i] === ')') {
      depth -= 1;
      if (depth === 0) { closeIdx = i; break; }
    }
  }
  return closeIdx >= 0 && clean.slice(closeIdx + 1).trim() === '';
}

// Determine whether 1-based `lineNo` lies inside an enclosing for/while loop
// within the preceding `lookback` lines (ignoring already-closed sibling loops).
function isInsideEnclosingLoop(srcLines, lineNo, isPython, lookback = 18) {
  const idx = lineNo - 1;
  if (idx < 0 || idx >= srcLines.length) return false;
  // Same-line loop: `for (String k : keys) q = q.replace(k, v);`
  const curClean = stripStringsAndLineComments(srcLines[idx], isPython);
  if (/\b(?:for|while)\s*\([^;]*\)\s*[a-zA-Z_$]/.test(curClean)) return true;
  if (idx === 0) return false;
  const floor = Math.max(0, idx - lookback);
  if (isPython) {
    let curIndent = (/^\s*/.exec(srcLines[idx]) || [''])[0].length;
    for (let i = idx - 1; i >= floor; i -= 1) {
      const l = srcLines[i];
      if (!l.trim() || /^\s*#/.test(l)) continue;
      const ind = (/^\s*/.exec(l) || [''])[0].length;
      if (ind < curIndent) {
        if (/^\s*(?:async\s+)?(?:for|while)\b/.test(l)) return true;
        curIndent = ind;
        if (curIndent === 0) break;
      }
    }
    return false;
  }
  let depth = 0;
  for (let i = idx - 1; i >= floor; i -= 1) {
    const raw = srcLines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
    const clean = stripStringsAndLineComments(raw, false);
    const hasBrace = clean.includes('{') || clean.includes('}');
    if (!hasBrace) {
      if (i === idx - 1 && depth === 0 && isBracelessLoopHeader(clean)) return true;
      continue;
    }
    // Walk right-to-left so `} else {` exits `{` (resetting depth) before entering `}`.
    for (let j = clean.length - 1; j >= 0; j -= 1) {
      const ch = clean[j];
      if (ch === '}') {
        depth += 1;
      } else if (ch === '{') {
        depth -= 1;
        if (depth < 0) {
          const before = clean.slice(0, j);
          const prev = i > 0 ? stripStringsAndLineComments(srcLines[i - 1], false) : '';
          if (/\b(?:for|while)\s*\(/.test(before) || (before.trim() === '' && /\b(?:for|while)\s*\(/.test(prev))) return true;
          depth = 0;
        }
      }
    }
  }
  return false;
}

// Check whether `callName(...)` on `text` is immediately dereferenced via
// `.member` (without optional chaining `?.` and excluding safe Optional combinators).
function hasChainedDerefAfterCall(text, callName, { receiver = null, sameFile = false, isPython = false } = {}) {
  const trimmed = String(text || '').trim();
  if (!trimmed || /^(?:\/\/|\/\*|\*|#)/.test(trimmed)) return false;
  const clean = stripStringsAndLineComments(text, isPython);
  const re = new RegExp(`(?:^|[^\\w$])(${escapeRe(callName)})\\s*\\(`, 'g');
  let m;
  while ((m = re.exec(clean)) !== null) {
    const nameStart = m.index + m[0].indexOf(m[1]);
    const prefix = clean.slice(0, nameStart).trimEnd();
    if (/\b(?:def|function|class|public|protected|private|static|final|void|override|fun)\s*$/.test(prefix)) continue;
    if (sameFile && /(?:\.|::)$/.test(prefix)) {
      if (!/(?:^|[^\w$])(?:this|self)\s*(?:\.|::)$/.test(prefix)) continue;
    } else if (receiver) {
      const recvMatch = new RegExp(`(?:^|[^\\w$])${escapeRe(receiver)}\\s*(?:\\.|::)$`);
      if (!recvMatch.test(prefix)) continue;
    }
    const openIdx = clean.indexOf('(', nameStart);
    if (openIdx < 0) continue;
    let depth = 0;
    let closeIdx = -1;
    for (let i = openIdx; i < clean.length; i += 1) {
      if (clean[i] === '(') depth += 1;
      else if (clean[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    if (closeIdx < 0) continue;
    const after = clean.slice(closeIdx + 1).trimStart();
    const member = /^\.(?!\.)\s*([a-zA-Z_$]\w*)/.exec(after);
    if (member && !SAFE_OPTIONAL_METHODS.has(member[1])) return true;
  }
  return false;
}

function scanStructuralLeads({ checkout, head = 'HEAD', parsed = [], files = null, callees = null, env = process.env, readFile = null }) {
  if (env.ARW_STRUCTURAL_LEADS === 'off') return [];
  const rawCap = env && env.ARW_MAX_STRUCTURAL_LEADS !== undefined ? Number(env.ARW_MAX_STRUCTURAL_LEADS) : envInt('ARW_MAX_STRUCTURAL_LEADS', 15);
  const cap = Number.isFinite(rawCap) ? Math.floor(rawCap) : 15;
  if (cap <= 0) return [];

  const allowed = files ? new Set(files) : null;
  const eligible = (parsed || []).filter((f) => {
    if (!f || f.binary || !f.path) return false;
    if (allowed && !allowed.has(f.path)) return false;
    return SOURCE_RE.test(f.path) && !isTestPath(f.path);
  });
  if (!eligible.length) return [];

  // Batch-read head blobs in a single git cat-file --batch call unless a snapshot reader was supplied.
  const blobs = (!readFile && checkout) ? git.readBlobs(checkout, head, eligible.map((f) => f.path)) : new Map();
  const readSrc = (rel) => {
    if (readFile) return readFile(rel);
    if (blobs.has(rel)) return blobs.get(rel);
    if (checkout && fs.existsSync(path.join(checkout, rel))) {
      try {
        return fs.readFileSync(path.join(checkout, rel), 'utf8');
      } catch {
        return null;
      }
    }
    return null;
  };

  // Index nullable callees per (file, line) and per file from callees.traitsByCall
  // (callees.extractAddedCalls deduplicates per file+receiver+name, so file-level
  // lookup catches 2nd+ occurrences of the same nullable callee on later lines).
  const nullableAt = new Map();
  const nullableByFile = new Map();
  for (const t of (callees && callees.traitsByCall) || []) {
    if (!t || !t.traits || !t.traits.returns_null) continue;
    const key = `${t.file}\0${t.line}`;
    if (!nullableAt.has(key)) nullableAt.set(key, []);
    nullableAt.get(key).push(t);
    if (!nullableByFile.has(t.file)) nullableByFile.set(t.file, new Map());
    const fkey = `${t.receiver || ''}\0${t.name}`;
    if (!nullableByFile.get(t.file).has(fkey)) nullableByFile.get(t.file).set(fkey, t);
  }

  const hits = [];
  const seen = new Set();
  const pushHit = (hit) => {
    const k = `${hit.rule}\0${hit.path}\0${hit.line}`;
    if (seen.has(k)) return;
    seen.add(k);
    hits.push({ ...hit, on_added_line: true });
  };

  for (const f of eligible) {
    const src = readSrc(f.path);
    if (!src) continue;
    const srcLines = src.replace(/\r\n/g, '\n').split('\n');
    const added = [];
    for (const h of f.hunks || []) {
      for (const l of h.lines || []) {
        if (l.type === '+') added.push({ line: l.new_line, text: l.text });
      }
    }
    if (!added.length) continue;

    // Collect same-file methods that explicitly return null/None as fallback when callees was not passed.
    const sameFileNullable = new Set();
    let javaTxInfo = null;
    const javaStartLines = new Set();
    if (/\.(java|kt)$/.test(f.path)) {
      javaTxInfo = scanJavaTxMethods(srcLines);
      for (const m of javaTxInfo.methods) javaStartLines.add(m.start);
      let curMethod = null;
      let depth = 0;
      for (const sl of srcLines) {
        const mm = /^\s*(?:public|protected|private)\s+(?:static\s+)?(?:final\s+)?[\w<>[\], ?]+\s+([a-z][A-Za-z0-9_]*)\s*\(/.exec(sl);
        if (mm && !/;\s*$/.test(sl)) {
          curMethod = mm[1];
          depth = 0;
        }
        if (curMethod) {
          if (/\breturn\s+null\s*;/.test(sl)) sameFileNullable.add(curMethod);
          depth += (sl.match(/\{/g) || []).length - (sl.match(/\}/g) || []).length;
          if (depth <= 0 && sl.includes('}')) curMethod = null;
        }
      }
    }

    for (const { line, text } of added) {
      // 1. Regex nested quantifier / catastrophic backtracking (ReDoS).
      if (/(?:Pattern\.compile|re\.compile|new RegExp|REGEX)/i.test(text)) {
        if (/\([^)]*[+*][^)]*\)[+*]/.test(text) || /\[[^\]]+\][+*][^)]*\)[+*]/.test(text)) {
          pushHit({
            path: f.path,
            line,
            rule: 'arw.struct.regex-backtrack',
            message: 'Regex contains nested quantifiers that may trigger catastrophic backtracking (ReDoS) on adversarial input',
          });
        }
      }

      // 2. Whole-string replace/replaceAll inside a loop (O(n^2) rescan).
      // Fires for any replace*(...) inside while(...find()), or in-place
      // `<var> = <var>.replace*(...)` inside an enclosing for/while loop.
      if (/\.(?:replace|replaceAll|replaceFirst)\s*\(/.test(text)) {
        const ctx = srcLines.slice(Math.max(0, line - 14), line).join('\n');
        if (/\bwhile\s*\([^)]*\.find\s*\(/.test(ctx)) {
          pushHit({
            path: f.path,
            line,
            rule: 'arw.struct.loop-string-rescan',
            message: 'Whole-string replace() inside while(matcher.find()) rescans the entire input per match (O(n^2) and may mutate unrelated occurrences)',
          });
        } else {
          const selfMut = /\b([a-zA-Z_$]\w*)\s*=\s*\1\.(?:replace|replaceAll|replaceFirst)\s*\(/.exec(text);
          if (selfMut && isInsideEnclosingLoop(srcLines, line, f.path.endsWith('.py'), 18)) {
            pushHit({
              path: f.path,
              line,
              rule: 'arw.struct.loop-string-rescan',
              message: `In-place ${selfMut[1]} = ${selfMut[1]}.replace*() inside a loop rescans the entire string each iteration (O(n^2) and may re-substitute replacement values)`,
            });
          }
        }
      }

      // 3. Newly added private method with zero references elsewhere in file (Java/Kotlin).
      if (/\.(java|kt)$/.test(f.path)) {
        const pm = /^\s*private\s+(?:static\s+)?(?:final\s+)?[\w<>[\], ?]+\s+([a-z][A-Za-z0-9_]*)\s*\(/.exec(text);
        if (pm && !JVM_SERIAL_HOOKS.has(pm[1])) {
          const name = pm[1];
          const refs = src.match(new RegExp(`\\b${escapeRe(name)}\\b`, 'g')) || [];
          if (refs.length <= 1) {
            pushHit({
              path: f.path,
              line,
              rule: 'arw.struct.unused-private-method',
              message: `Newly added private method ${name}() has no callers in ${f.path}`,
            });
          }
        }
      }

      // 4. Nullable callee assigned and used without a null/None check in next 6 lines.
      const assign = /\b([a-zA-Z_$]\w*)\s*=\s*(?:[\w$.]+\.)?([a-z][A-Za-z0-9_]*)\s*\(/.exec(text);
      if (assign) {
        const varName = assign[1];
        const callName = assign[2];
        const atLine = nullableAt.get(`${f.path}\0${line}`) || [];
        const matchedNull = atLine.find((t) => t.name === callName) || (sameFileNullable.has(callName) ? { name: callName, location: `${f.path}` } : null);
        if (matchedNull) {
          const next6 = srcLines.slice(line, line + 6).join('\n');
          const usedRe = new RegExp(`\\b${escapeRe(varName)}\\s*(?:\\.|\\)|,)`);
          if (usedRe.test(next6) && !hasNullGuard(varName, next6)) {
            pushHit({
              path: f.path,
              line,
              rule: 'arw.struct.nullable-callee-unchecked',
              message: `${varName} = ${callName}(...) may return null/None (see ${matchedNull.location}) and is used without a null guard`,
            });
          }
        }
      }

      // 8. Chained dereference directly on a [RETURNS_NULL] callee or .orElse(null)
      // without optional chaining (?.) or an intermediate null check.
      const isPy = f.path.endsWith('.py');
      const cleanText = stripStringsAndLineComments(text, isPy);
      if (/\.orElse\s*\(\s*null\s*\)\s*\.(?!\.)\s*[a-zA-Z_$]\w*/.test(cleanText) && !/^\s*(?:\/\/|\/\*|\*|#)/.test(text)) {
        pushHit({
          path: f.path,
          line,
          rule: 'arw.struct.chained-nullable-deref',
          message: 'Immediate dereference chained onto .orElse(null) will throw NullPointerException when the Optional is empty',
        });
      } else {
        const atLine = nullableAt.get(`${f.path}\0${line}`) || [];
        const fileCands = nullableByFile.has(f.path) ? [...nullableByFile.get(f.path).values()] : [];
        const seenCand = new Set();
        const candidates = [];
        for (const t of [...atLine, ...fileCands]) {
          const ck = `${t.receiver || ''}\0${t.name}`;
          if (seenCand.has(ck)) continue;
          seenCand.add(ck);
          candidates.push({
            name: t.name,
            receiver: t.receiver || null,
            location: t.location,
            sameFile: !t.receiver || t.receiver === 'this' || t.receiver === 'self',
          });
        }
        for (const name of sameFileNullable) {
          candidates.push({ name, receiver: null, location: f.path, sameFile: true });
        }
        for (const cand of candidates) {
          if (hasChainedDerefAfterCall(text, cand.name, { receiver: cand.receiver, sameFile: cand.sameFile, isPython: isPy })) {
            pushHit({
              path: f.path,
              line,
              rule: 'arw.struct.chained-nullable-deref',
              message: `Immediate dereference chained onto ${cand.name}(...) which may return null/None (see ${cand.location})`,
            });
            break;
          }
        }
      }

      // 8. Zero-token security leads on added non-test lines (routed to LLM reachability triage).
      const trimmedRaw = String(text || '').trim();
      const isComment = isPy ? trimmedRaw.startsWith('#') : trimmedRaw.startsWith('//') || trimmedRaw.startsWith('*') || trimmedRaw.startsWith('/*');
      if (!isComment) {
        const clean = stripStringsAndLineComments(text, isPy);
        // 8a. SQL query string concatenation or interpolation (f-string / template literal / + / % / .format).
        const hasSqlVerb = /\b(?:SELECT\s+.+?\s+FROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM)\b/i.test(text);
        if (hasSqlVerb) {
          const hasSqlInterp =
            /\bf["'`][^"'`]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^"'`]*\{[^}]+\}/i.test(text) ||
            /`[^`]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^`]*\$\{[^}]+\}/i.test(text) ||
            /["'][^"']*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^"']*["']\s*(?:\+\s*[A-Za-z_]|%\s*[A-Za-z_(]|\.format\s*\()/i.test(text);
          if (hasSqlInterp) {
            pushHit({
              path: f.path,
              line,
              rule: 'arw.sec.sql-concat',
              message: 'SQL query built via string concatenation/interpolation; verify whether user-controlled input reaches it instead of bound parameters',
            });
          }
        }

        // 8b. OS command / shell execution with dynamic input.
        const pyShellDyn =
          isPy &&
          ((/\bsubprocess\.(?:run|Popen|call|check_call|check_output)\s*\([^)]*shell\s*=\s*True/.test(text) &&
            !/\bsubprocess\.(?:run|Popen|call|check_call|check_output)\s*\(\s*["'][^"'{}]+["']\s*,/.test(text)) ||
            /\bos\.(?:system|popen)\s*\(\s*(?:f["']|[A-Za-z_]\w*|["'][^"']*["']\s*(?:\+|%|\.format))/.test(text));
        const jsShellDyn =
          /\.(?:[jt]sx?|mjs|cjs)$/i.test(f.path) &&
          /\b(?:child_process\.)?exec(?:Sync)?\s*\(\s*(?:`[^`]*\$\{|[^"'`\s)]+\s*(?:\+|,)|["'][^"']*["']\s*\+)/.test(text);
        const javaShellDyn =
          /\.(?:java|kt)$/i.test(f.path) &&
          /\bRuntime\.getRuntime\(\)\.exec\s*\([^)]*(?:\+|String\.format\s*\()/.test(text);
        if (pyShellDyn || jsShellDyn || javaShellDyn) {
          pushHit({
            path: f.path,
            line,
            rule: 'arw.sec.cmd-injection',
            message: 'Shell/OS command execution with dynamic input; check for command injection or use argv array without shell=True',
          });
        }

        // 8c. Insecure TLS certificate verification disabled in production code.
        const tlsDisabled =
          (isPy && (/\bverify\s*=\s*False\b/.test(clean) || /\bssl\._create_unverified_context\b/.test(clean) || /\bcheck_hostname\s*=\s*False\b/.test(clean) || /\bCERT_NONE\b/.test(clean))) ||
          (/\.(?:[jt]sx?|mjs|cjs)$/i.test(f.path) && (/\brejectUnauthorized\s*:\s*false\b/.test(clean) || /NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']0["']/.test(text))) ||
          (/\.(?:java|kt)$/i.test(f.path) && /\b(?:TrustAllStrategy|NoopHostnameVerifier|ALLOW_ALL_HOSTNAME_VERIFIER)\b/.test(clean)) ||
          (/\.go$/i.test(f.path) && /\bInsecureSkipVerify\s*:\s*true\b/.test(clean));
        if (tlsDisabled) {
          pushHit({
            path: f.path,
            line,
            rule: 'arw.sec.tls-verify-disabled',
            message: 'TLS certificate/hostname verification appears disabled; verify this cannot run in production traffic',
          });
        }

        // 9. Semantic argument mismatch on *ById / *ByName|Email|Slug|Username helpers.
        for (const { fn, arg } of extractFirstCallArgs(clean, /\b([a-zA-Z_$]\w*ById)\b/g)) {
          if (/\.(?:get(?:Name|Email|Slug|Title|Username|Login|Code)\s*\(|(?:name|email|slug|title|username|login)\b)/i.test(arg) && !/id/i.test(arg)) {
            pushHit({
              path: f.path,
              line,
              rule: 'arw.struct.semantic-arg-mismatch',
              message: `${fn}(${arg}) appears to pass a non-ID field (name/email/slug) where an ID is expected`,
            });
            break;
          }
        }
        for (const { fn, arg } of extractFirstCallArgs(clean, /\b([a-zA-Z_$]\w*By(?:Name|Email|Slug|Username))\b/g)) {
          if (/\.(?:getId\s*\(\s*\)|id\b)/.test(arg) && !/name|email|slug|username/i.test(arg)) {
            pushHit({
              path: f.path,
              line,
              rule: 'arw.struct.semantic-arg-mismatch',
              message: `${fn}(${arg}) appears to pass an ID where a name/email/slug/username is expected`,
            });
            break;
          }
        }

        // 10. Spring proxy self-invocation of @Transactional / @Async methods (Java/Kotlin).
        if (javaTxInfo && !javaStartLines.has(line)) {
          const enc = javaTxInfo.methods.find((m) => m.start < line && line <= m.end);
          if (enc) {
            const selfCallRe = /(?:^|[^\w$.:])(?:this\s*\.\s*)?([a-z][A-Za-z0-9_]*)\s*\(/g;
            let cm;
            while ((cm = selfCallRe.exec(clean)) !== null) {
              const targetName = cm[1];
              if (JAVA_CTRL.has(targetName) || targetName === enc.name) continue;
              const target = javaTxInfo.methods.find((m) => m.name === targetName && (m.hasTx || m.hasAsync));
              if (!target) continue;
              if (target.hasAsync) {
                pushHit({
                  path: f.path,
                  line,
                  rule: 'arw.struct.spring-tx-self-call',
                  message: `Direct self-invocation ${targetName}() from ${enc.name}() bypasses the Spring proxy so @Async runs synchronously`,
                });
                break;
              }
              if (target.hasTx && (target.requiresNew || (!javaTxInfo.classHasTx && !enc.hasTx))) {
                pushHit({
                  path: f.path,
                  line,
                  rule: 'arw.struct.spring-tx-self-call',
                  message: `Direct self-invocation ${targetName}() from ${enc.name}() bypasses the Spring proxy so @Transactional${target.requiresNew ? '(REQUIRES_NEW)' : ''} will not apply`,
                });
                break;
              }
            }
          }
        }
      }

      // Python-specific high-precision detectors.
      if (f.path.endsWith('.py')) {
        // 5. Falsy-zero truthiness check on .get("<numeric_key>").
        const gm = /\bif\b[^#\n]*\.get\(\s*["']([^"']+)["']\s*\)/.exec(text);
        if (gm && NUMERIC_KEY_RE.test(gm[1]) && !/\bis\s+(?:not\s+)?None\b|!=|==|<|>/.test(text)) {
          pushHit({
            path: f.path,
            line,
            rule: 'arw.struct.falsy-zero-get',
            message: `Truthiness check on .get("${gm[1]}") treats 0 as absent; check "${gm[1]}" in dict or "is not None"`,
          });
        }

        // 6. zip(..., <dict>.values()) assuming dict values align with a separate key sequence.
        if (/\bzip\s*\([^)]*\.values\(\)/.test(text)) {
          pushHit({
            path: f.path,
            line,
            rule: 'arw.struct.zip-dict-values',
            message: 'zip(..., dict.values()) assumes mapping iteration order and completeness match the parallel key sequence',
          });
        }

        // 7. validated_data.get("k") / validated_data["k"] where "k" is not declared in enclosing class or file-local base.
        const vm = /\bvalidated_data(?:\.get\(\s*|\[\s*)["']([a-zA-Z_][a-zA-Z0-9_]*)["']/.exec(text);
        if (vm) {
          const key = vm[1];
          const scope = pythonClassScope(srcLines, line);
          if (scope) {
            const declRe = new RegExp(`^\\s*${escapeRe(key)}\\s*=|["']${escapeRe(key)}["']\\s*(?:,|\\]|\\)|:)`, 'm');
            // Ignore self-match on the exact validated_data access line itself by stripping validated_data[...] calls.
            const stripped = scope.replace(/\bvalidated_data(?:\.get\(\s*|\[\s*)["'][a-zA-Z_][a-zA-Z0-9_]*["']/g, '');
            if (!declRe.test(stripped)) {
              pushHit({
                path: f.path,
                line,
                rule: 'arw.struct.undeclared-serializer-key',
                message: `validated_data key "${key}" is not declared on the enclosing serializer/validator class`,
              });
            }
          }
        }

        // 11. Python Optional / nullable local variable attribute dereference without a None guard.
        if (!isComment) {
          const pyInfo = pyNullableVarsAt(srcLines, line, f.path, nullableAt, nullableByFile);
          if (pyInfo && pyInfo.nullable.size) {
            const cleanLine = stripStringsAndLineComments(text, true);
            const lhsAssign = /^\s*([a-zA-Z_]\w*)\s*=[^=]/.exec(cleanLine);
            const attrRe = /\b([a-zA-Z_]\w*)\.([a-zA-Z_]\w*)\b/g;
            let am;
            while ((am = attrRe.exec(cleanLine)) !== null) {
              const v = am[1];
              if (!pyInfo.nullable.has(v)) continue;
              if (lhsAssign && lhsAssign[1] === v && am.index < cleanLine.indexOf('=')) continue;
              const declLine = pyInfo.nullable.get(v);
              const fromIdx = Math.max(pyInfo.defStart - 1, declLine - 1);
              const bodyWindow = srcLines.slice(fromIdx, line).join('\n');
              const guardRe = new RegExp(
                `\\bassert\\s+${escapeRe(v)}\\b` +
                  `|\\bif\\s+(?:not\\s+)?${escapeRe(v)}\\b` +
                  `|\\b${escapeRe(v)}\\s+is\\s+(?:not\\s+)?None\\b` +
                  `|\\b${escapeRe(v)}\\s+and\\s+${escapeRe(v)}\\.`,
              );
              if (hasNullGuard(v, bodyWindow) || guardRe.test(bodyWindow)) continue;
              if (seen.has(`arw.struct.nullable-callee-unchecked\0${f.path}\0${declLine}`)) continue;
              pushHit({
                path: f.path,
                line,
                rule: 'arw.struct.py-optional-attr',
                message: `Attribute dereference ${v}.${am[2]} on Optional/nullable variable "${v}" without a visible None guard`,
              });
              break;
            }
          }
        }
      }
    }
  }

  return hits.slice(0, cap);
}

module.exports = { scanStructuralLeads, isTestPath, pythonClassScope };
