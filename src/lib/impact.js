'use strict';
// Impact analysis without a parser dependency: a light structural index of
// Java and Python sources (declarations with line ranges, imports), built on
// text with comments and string literals blanked out, so a mention in a
// comment or a log message is not a call. From the declarations a PR
// changes, it finds call sites and the method that contains each, two levels
// up, and says how sure it is:
//   resolved   the caller imports (or shares the package of) the declaring
//              type or module, or calls within the same class/file
//   name-only  only the name matches; another type may own a method of that name
// Dynamic dispatch, reflection, DI wiring and other repositories stay unknown.
const fs = require('node:fs');
const path = require('node:path');
const { envInt, sha256 } = require('./util');
const git = require('./git');
const indexCache = require('./index-cache');
const polyglot = require('./polyglot-index');
const graphIndex = require('./graph/graph-index');

const ENTRYPOINT_HINT_RE = /@(?:Path|GET|POST|PUT|DELETE|PATCH|RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|KafkaListener|RabbitListener|JmsListener|EventListener|Scheduled)\b/;
const NOISE_METHOD_NAMES = new Set(['equals', 'hashCode', 'toString', 'compareTo', 'realmId', 'getId']);

const MAX_FILE_BYTES = 400 * 1024;
const COMMON_NAMES = new Set(['get', 'set', 'add', 'put', 'run', 'call', 'apply', 'accept', 'test', 'main', 'init', 'equals', 'hashCode', 'toString', 'compareTo', 'close', 'build', 'of', 'size', 'isEmpty', 'contains', 'remove', 'clear', 'update', 'save', 'find', 'execute', 'handle', 'process', 'create', 'delete', 'read', 'write', 'start', 'stop', '__init__', '__str__', '__repr__', '__eq__', 'setUp', 'tearDown']);
const JAVA_NOT_METHODS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'throw', 'synchronized', 'else', 'do', 'try', 'super', 'this', 'assert']);

// ---------- blanking comments and literals (positions and newlines kept) ----------
function blank(s) {
  return s.replace(/[^\n]/g, ' ');
}

function stripJava(text) {
  const chunks = [];
  let run = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') {
      if (i > run) chunks.push(text.slice(run, i));
      const j = text.indexOf('\n', i);
      const end = j === -1 ? n : j;
      chunks.push(blank(text.slice(i, end)));
      i = end;
      run = i;
    } else if (c === '/' && d === '*') {
      if (i > run) chunks.push(text.slice(run, i));
      const j = text.indexOf('*/', i + 2);
      const end = j === -1 ? n : j + 2;
      chunks.push(blank(text.slice(i, end)));
      i = end;
      run = i;
    } else if (c === '"' && text.startsWith('"""', i)) {
      if (i > run) chunks.push(text.slice(run, i));
      const j = text.indexOf('"""', i + 3);
      const end = j === -1 ? n : j + 3;
      chunks.push(`"${blank(text.slice(i + 1, end - 1))}"`);
      i = end;
      run = i;
    } else if (c === '"' || c === "'") {
      if (i > run) chunks.push(text.slice(run, i));
      let j = i + 1;
      while (j < n && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      const closed = j < n && text[j] === c;
      const end = closed ? j + 1 : Math.min(j, n);
      chunks.push(c, blank(text.slice(i + 1, closed ? j : end)), closed ? c : '');
      i = end;
      run = i;
    } else {
      i += 1;
    }
  }
  if (run < n) chunks.push(text.slice(run));
  return chunks.join('');
}

function stripPython(text) {
  const chunks = [];
  let run = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '#') {
      if (i > run) chunks.push(text.slice(run, i));
      const j = text.indexOf('\n', i);
      const end = j === -1 ? n : j;
      chunks.push(blank(text.slice(i, end)));
      i = end;
      run = i;
    } else if (c === '"' || c === "'") {
      if (i > run) chunks.push(text.slice(run, i));
      const triple = text.startsWith(c.repeat(3), i);
      const q = triple ? c.repeat(3) : c;
      let j = i + q.length;
      while (j < n && !text.startsWith(q, j) && (triple || text[j] !== '\n')) j += text[j] === '\\' ? 2 : 1;
      const closed = j < n && text.startsWith(q, j);
      const end = closed ? j + q.length : Math.min(j, n);
      chunks.push(q, blank(text.slice(i + q.length, closed ? j : end)), closed ? q : '');
      i = end;
      run = i;
    } else {
      i += 1;
    }
  }
  if (run < n) chunks.push(text.slice(run));
  return chunks.join('');
}

// Group 1 captures the delimiter before the identifier. Matches arrive
// in order, so count each newline at most once without retaining the text.
function* matchedLines(text, re) {
  let line = 1;
  let newline;
  for (const match of text.matchAll(re)) {
    const at = match.index + match[1].length;
    if (newline === undefined) newline = text.indexOf('\n');
    while (newline !== -1 && newline < at) {
      line += 1;
      newline = text.indexOf('\n', newline + 1);
    }
    yield { at, line };
  }
}

// Index of the brace that closes the one at `open`, in stripped text.
function closeBrace(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return text.length - 1;
}

// ---------- Java ----------
function indexJava(rel, raw) {
  const text = stripJava(raw);
  // Java declarations query offsets out of order. Keep the lazy table
  // only for the duration of this file's parse.
  let starts;
  function lineAt(index) {
    if (!starts) {
      starts = [0];
      for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    }
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }
  const pkg = (/\bpackage\s+([\w.]+)\s*;/.exec(text) || [])[1] || '';
  const imports = [...text.matchAll(/\bimport\s+(?:static\s+)?([\w.]+(?:\.\*)?)\s*;/g)].map((m) => m[1]);
  const types = [];
  const fields = [];
  for (const m of text.matchAll(/\b(class|interface|enum|record)\s+(\w+)([^{;]*)\{/g)) {
    const open = m.index + m[0].length - 1;
    // Supertypes from "extends A implements B, C" (generic arguments dropped).
    const header = m[3].replace(/<[^<>]*(?:<[^<>]*>[^<>]*)*>/g, '');
    const supers = [...header.matchAll(/\b(?:extends|implements)\s+([\w$.\s,]+)/g)].flatMap((x) => x[1].split(',').map((s) => s.trim().split('.').pop()).filter((s) => /^[A-Z]/.test(s)));
    const end = lineAt(closeBrace(text, open));
    types.push({ name: m[2], kind: m[1], start: lineAt(m.index), end, open, supers, header: m[3] });
  }
  // Declared types of fields, parameters and locals: name -> Set(simple type).
  // Scope-insensitive on purpose: a name's types in one file rarely collide.
  const vars = new Map();
  const addVar = (name, type) => {
    if (!vars.has(name)) vars.set(name, new Set());
    vars.get(name).add(type);
  };
  for (const m of text.matchAll(/\b([A-Z][\w$]*)(?:\s*<[^;(){}=]*?>)?(?:\s*\[\s*\])*\s+([a-z_$][\w$]*)\s*(?=[;=,):])/g)) addVar(m[2], m[1]);
  for (const m of text.matchAll(/\bvar\s+([a-z_$][\w$]*)\s*=\s*new\s+([A-Z][\w$]*)/g)) addVar(m[1], m[2]);
  const typeAt = (line) => types.filter((t) => t.start <= line && line <= t.end).sort((a, b) => b.start - a.start)[0];
  // A declaration is `name(...)` followed by an optional throws clause and a
  // body, and preceded by a return type or modifier (a word, `>` or `]`); a
  // constructor is preceded by a modifier or a statement boundary and named
  // like its type. Calls never have both.
  const methods = [];
  for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = m[1];
    if (JAVA_NOT_METHODS.has(name)) continue;
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let i = open; i < text.length && i < open + 4000; i += 1) {
      if (text[i] === '(') depth += 1;
      else if (text[i] === ')' && --depth === 0) {
        close = i;
        break;
      }
    }
    if (close < 0) continue;
    const after = /^\s*(?:throws\s+[\w$.,\s]+?)?\s*\{/.exec(text.slice(close + 1, close + 400));
    if (!after) continue;
    const before = text.slice(Math.max(0, m.index - 200), m.index);
    const prevWord = (/([\w$]+)\s*$/.exec(before) || [])[1];
    const prevChar = (/(\S)\s*$/.exec(before) || [])[1] || '';
    const line = lineAt(m.index);
    const type = typeAt(line);
    const isCtor = type && type.name === name && (/[{};]/.test(prevChar) || /^(public|protected|private)$/.test(prevWord || ''));
    const hasType = (/[\w$>\]]/.test(prevChar)) && !/^(new|return|else|throw|case|yield|await)$/.test(prevWord || '') && prevChar !== '.';
    if (!isCtor && !hasType) continue;
    const bodyOpen = close + 1 + after[0].length - 1;
    // Parameter count (top-level commas), to tell overloads apart with javac.
    let params = 0;
    let level = 0;
    const inner = text.slice(open + 1, close);
    if (inner.trim()) {
      params = 1;
      for (const ch of inner) {
        if (ch === '<' || ch === '(') level += 1;
        else if (ch === '>' || ch === ')') level -= 1;
        else if (ch === ',' && level === 0) params += 1;
      }
    }
    methods.push({ name, owner: type ? type.name : null, start: line, end: lineAt(closeBrace(text, bodyOpen)), params, varargs: inner.includes('...') });
  }
  const inMethod = (line) => methods.some((m) => m.start <= line && line <= m.end);
  // Record components generate 0-arg accessor methods and fields.
  for (const t of types) {
    if (t.kind === 'record') {
      const paren = /\(([^)]*)\)/.exec(t.header || '');
      if (paren && paren[1].trim()) {
        for (const comp of paren[1].split(',')) {
          const clean = comp.replace(/@\w+(?:\([^)]*\))?\s*/g, '').replace(/<[^<>]*>/g, '').trim();
          const cm = /\b([A-Za-z_$][\w$]*)$/.exec(clean);
          if (!cm) continue;
          const cname = cm[1];
          if (!methods.some((x) => x.owner === t.name && x.name === cname)) {
            methods.push({ name: cname, owner: t.name, start: t.start, end: t.start, params: 0, varargs: false });
          }
          fields.push({ name: cname, owner: t.name, kind: 'field', start: t.start, end: t.start });
        }
      }
    } else if (t.kind === 'enum') {
      const bodyEnd = closeBrace(text, t.open);
      const body = text.slice(t.open + 1, bodyEnd);
      const semi = body.indexOf(';');
      const constSection = semi >= 0 ? body.slice(0, semi) : body;
      let depth = 0;
      let curStart = 0;
      for (let i = 0; i <= constSection.length; i += 1) {
        const ch = constSection[i] || ',';
        if (ch === '(' || ch === '{') depth += 1;
        else if (ch === ')' || ch === '}') depth -= 1;
        else if (ch === ',' && depth === 0) {
          const seg = constSection.slice(curStart, i);
          const em = /(?:^|[\s}])([A-Za-z_$][\w$]*)\s*(?:\(|{|$)/.exec(seg.replace(/@\w+(?:\([^)]*\))?/g, ''));
          if (em && !JAVA_NOT_METHODS.has(em[1])) {
            const pos = t.open + 1 + curStart + seg.indexOf(em[1]);
            const line = lineAt(pos);
            fields.push({ name: em[1], owner: t.name, kind: 'enum_const', start: line, end: line });
          }
          curStart = i + 1;
        }
      }
    }
  }
  // Class-level fields (outside methods).
  for (const m of text.matchAll(/(?:^|\n)[ \t]*(?:(?:public|protected|private|static|final|volatile|transient)\s+)+(?:[\w$]+(?:\s*<[^;(){}=]*?>)?(?:\s*\[\s*\])*)\s+([A-Za-z_$][\w$]*)\s*(?:=|;)/g)) {
    const name = m[1];
    if (JAVA_NOT_METHODS.has(name)) continue;
    const line = lineAt(m.index + m[0].indexOf(name));
    if (inMethod(line)) continue;
    const owner = typeAt(line);
    if (!owner) continue;
    if (!fields.some((f) => f.owner === owner.name && f.name === name && f.start === line)) {
      fields.push({ name, owner: owner.name, kind: 'field', start: line, end: line });
    }
  }
  return { lang: 'java', path: rel, text, pkg, imports, types: types.map(({ header, ...t }) => t), methods, fields, vars };
}

// ---------- Python ----------
function indexPython(rel, raw) {
  const text = stripPython(raw);
  const lines = text.split('\n');
  const module = rel.replace(/\.py$/, '').replace(/\/__init__$/, '').replace(/\//g, '.');
  const imports = [];
  for (const m of text.matchAll(/^\s*from\s+([\w.]+)\s+import\s+([^\n]+)/gm)) imports.push({ from: m[1], names: m[2].replace(/[()\\]/g, ' ').split(',').map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean) });
  for (const m of text.matchAll(/^\s*import\s+([^\n]+)/gm)) for (const x of m[1].split(',')) imports.push({ module: x.trim().split(/\s+as\s+/)[0] });
  const defs = [];
  lines.forEach((l, i) => {
    const m = /^(\s*)(?:async\s+)?(def|class)\s+(\w+)/.exec(l);
    if (!m) return;
    const indent = m[1].length;
    let end = i;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (!lines[j].trim()) continue;
      if (lines[j].length - lines[j].trimStart().length <= indent) break;
      end = j;
    }
    defs.push({ kind: m[2], name: m[3], indent, start: i + 1, end: end + 1 });
  });
  const classes = defs.filter((d) => d.kind === 'class').map((d) => {
    const bases = (new RegExp(`^\\s*class\\s+${d.name}\\s*\\(([^)]*)\\)`).exec(lines[d.start - 1]) || [])[1] || '';
    return { name: d.name, start: d.start, end: d.end, supers: bases.split(',').map((s) => s.trim().split('.').pop()).filter((s) => /^[A-Z]/.test(s)) };
  });
  const methods = defs.filter((d) => d.kind === 'def').map((d) => {
    const owner = classes.filter((c) => c.start < d.start && d.end <= c.end).sort((a, b) => b.start - a.start)[0];
    return { name: d.name, owner: owner ? owner.name : null, start: d.start, end: d.end };
  });
  const inMethod = (line) => methods.some((m) => m.start <= line && line <= m.end);
  const fields = [];
  lines.forEach((l, i) => {
    const line = i + 1;
    if (inMethod(line)) return;
    const m = /^(\s*)([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=/.exec(l);
    if (!m) return;
    const owner = classes.filter((c) => c.start < line && line <= c.end).sort((a, b) => b.start - a.start)[0];
    fields.push({ name: m[2], owner: owner ? owner.name : null, kind: 'field', start: line, end: line });
  });
  // x = Cls(...), self.x = Cls(...), x: Cls (parameters and annotations).
  const vars = new Map();
  const addVar = (name, type) => {
    if (!vars.has(name)) vars.set(name, new Set());
    vars.get(name).add(type);
  };
  for (const m of text.matchAll(/(?:\bself\.)?\b([a-z_]\w*)\s*(?::\s*[\w.]*?\.?([A-Z]\w*)[^=\n,)]*)?=\s*(?:[\w.]*?\.)?([A-Z]\w*)\s*\(/g)) addVar(m[1], m[3]);
  for (const m of text.matchAll(/\b([a-z_]\w*)\s*:\s*(?:[\w.]*\.)?([A-Z]\w*)\b/g)) addVar(m[1], m[2]);
  return { lang: 'python', path: rel, text, module, imports, types: classes, methods, fields, vars };
}

function indexFile(rel, raw) {
  if (rel.endsWith('.java')) return indexJava(rel, raw);
  if (rel.endsWith('.py')) return indexPython(rel, raw);
  return polyglot.indexPolyglot(rel, raw);
}

// ---------- resolution ----------
function enclosing(index, line) {
  return index.methods.filter((m) => m.start <= line && line <= m.end).sort((a, b) => b.start - a.start)[0] || null;
}

function javaResolves(caller, callee, sameType) {
  if (sameType) return true;
  const owner = callee.owner;
  if (!owner) return false;
  const fqn = callee.index.pkg ? `${callee.index.pkg}.${owner}` : owner;
  if (caller.pkg === callee.index.pkg) return new RegExp(`\\b${owner}\\b`).test(caller.text);
  return caller.imports.some((i) => i === fqn || i === `${callee.index.pkg}.*` || i === `${fqn}.*` || i.startsWith(`${fqn}.`));
}

function pythonResolves(caller, callee, sameFile) {
  if (sameFile) return true;
  const mod = callee.index.module;
  const parent = mod.includes('.') ? mod.slice(0, mod.lastIndexOf('.')) : '';
  const leaf = mod.split('.').pop();
  return caller.imports.some((i) => (i.module && (i.module === mod || mod.startsWith(`${i.module}.`)))
    || (i.from === mod && (i.names.includes(callee.name) || i.names.includes('*') || (callee.owner && i.names.includes(callee.owner))))
    || (i.from === parent && i.names.includes(leaf))
    || (i.from && i.from.startsWith('.') && mod.endsWith(i.from.replace(/^\.+/, '')) && (i.names.includes(callee.name) || (callee.owner && i.names.includes(callee.owner)))));
}

// Type hierarchy across all indexed files: simple name -> Set(supertypes).
function hierarchyOf(indexes) {
  const h = new Map();
  for (const idx of indexes) {
    for (const t of idx.types) {
      if (!h.has(t.name)) h.set(t.name, new Set());
      for (const s of t.supers || []) h.get(t.name).add(s);
    }
  }
  return h;
}

// Is `type` the same as, or a subtype of, `ancestor`?
function isSubtype(hierarchy, type, ancestor) {
  const seen = new Set();
  const stack = [type];
  while (stack.length) {
    const t = stack.pop();
    if (t === ancestor) return true;
    if (seen.has(t)) continue;
    seen.add(t);
    for (const s of hierarchy.get(t) || []) stack.push(s);
  }
  return false;
}

// The static type of the receiver before ".name(" when it can be told:
// a typed variable (field, parameter, local), `new T(...)` or `T(...)`.
function receiverTypes(idx, prev) {
  const ctor = idx.lang === 'java' ? /new\s+([A-Z][\w$]*)\s*(?:<[^<>()]*>)?\s*\([^()]*\)\s*\.\s*$/.exec(prev) : /\b([A-Z]\w*)\s*\([^()]*\)\s*\.\s*$/.exec(prev);
  if (ctor) return new Set([ctor[1]]);
  const r = (/([A-Za-z_$][\w$]*)\s*\.\s*$/.exec(prev) || [])[1];
  if (!r || /^[A-Z]/.test(r) || r === 'this' || r === 'self' || r === 'super') return null;
  return idx.vars && idx.vars.get(r) ? idx.vars.get(r) : null;
}

// Look ahead only at short lists that callSites will scan in full. Preserve
// per-target filtering, gap accounting and lazy retries on a batch miss.
const CALLER_WINDOW = 16;
const UNFILTERED_CALLERS = 150;
function prefetchCallers(frontier, start, indexes, inverted) {
  const pending = new Set();
  let lists = 0;
  for (let i = start; i < Math.min(start + CALLER_WINDOW, frontier.length); i += 1) {
    const target = frontier[i];
    if (target.kind === 'field' || target.kind === 'enum_const') continue;
    const raw = inverted.lookup(target.name);
    if (raw === indexes || raw.length > UNFILTERED_CALLERS) continue;
    const add = raw.filter(idx => idx?._blobRef?.rev && !idx._hydrated && !pending.has(idx)
      && !/[\r\n\0]/.test(idx._blobRef.rel) && polyglot.sameLangFamily(idx.lang, target.index.lang));
    // Never split a list to fill a batch. 32 x 400 KiB fits in 16 MiB.
    if (!add.length || pending.size + add.length > 32) continue;
    for (const idx of add) pending.add(idx);
    lists += 1;
  }
  if (lists > 1) require('./repo-brain').hydrateTexts([...pending], { prefetch: true });
}

// Bounded candidate filtering before hydrating blobs on mega-repos:
// keeps 100% of same-package/importing/typed/AST files and caps name-only overflow.
function filterAndHydrateCandidates(rawCandidates, target, indexes, ast = null, gaps = null) {
  const family = rawCandidates.filter((idx) => idx && polyglot.sameLangFamily(idx.lang, target.index.lang));
  let chosen = family;
  if (family.length > UNFILTERED_CALLERS) {
    const tOwner = target.owner || '';
    const tPkg = target.index && target.index.pkg ? target.index.pkg : '';
    const likely = [];
    const rest = [];
    for (const idx of family) {
      const impMatch = tOwner && (idx.imports || []).some((im) => {
        const s = typeof im === 'string' ? im : (im && (im.from || im.module || (Array.isArray(im.names) ? im.names.join(',') : '')));
        return s && (s.includes(tOwner) || (tPkg && s.startsWith(tPkg)));
      });
      const varMatch = tOwner && idx.vars && typeof idx.vars.values === 'function' && [...idx.vars.values()].some((s) => s && s.has(tOwner));
      const samePkg = Boolean(tPkg && idx.pkg === tPkg);
      const astHit = Boolean(ast && ast.types && idx.lang === 'java' && (samePkg || impMatch));
      if (idx === target.index || samePkg || impMatch || varMatch || astHit) likely.push(idx);
      else if (!TEST_PATH.test(idx.path)) rest.push(idx);
    }
    const extraCap = COMMON_NAMES.has(target.name) ? 0 : 120;
    chosen = [...likely, ...rest.slice(0, extraCap)];
    if(chosen.length<family.length) gaps?.push({reason:'CALLER_SCOPE_LIMIT',seed:label(target),dropped:family.length-chosen.length});
  }
  if (chosen !== indexes && chosen.length) require('./repo-brain').hydrateTexts(chosen);
  return chosen;
}

// A stop word (or no inverted index) requires an exhaustive scan. Batch
// only the git reads. Keep working-tree reads and any missing blobs lazy.
function exhaustiveCandidates(indexes, lang) {
  const family = indexes.filter(idx => polyglot.sameLangFamily(idx.lang, lang));
  const pending = family.filter(idx => !idx._hydrated && idx._blobRef?.rev && !/[\r\n]/.test(idx._blobRef.rel));
  for (let i = 0; i < pending.length; i += 512)
    require('./repo-brain').hydrateTexts(pending.slice(i, i + 512));
  return family;
}

// Reference sites of a changed field or enum constant across `indexes`.
function referenceSites(target, indexes, hierarchy = hierarchyOf(indexes), graphCtx = null) {
  const out = [];
  if (!target.name || target.name.length < 3 || COMMON_NAMES.has(target.name)) return out;
  const re = new RegExp(`(^|[^\\w$])(${target.name})(?![\\w$(])`, 'g');
  const rawCandidates = graphCtx && graphCtx.inverted ? graphCtx.inverted.lookup(target.name) : indexes;
  const candidates = rawCandidates === indexes
    ? exhaustiveCandidates(indexes, target.index.lang)
    : filterAndHydrateCandidates(rawCandidates, target, indexes, null, graphCtx?.gaps);
  for (const idx of candidates) {
    for (const { at, line } of matchedLines(idx.text, re)) {
      if (idx.path === target.path && line >= target.start && line <= target.end) continue;
      if ((idx.fields || []).some((f) => f.name === target.name && f.start === line)) continue;
      const prev = idx.text.slice(Math.max(0, at - 200), at);
      const receiver = (/([A-Za-z_$][\w$]*)\s*(?:\.|::)\s*$/.exec(prev) || [])[1];
      const caller = enclosing(idx, line);
      const site = { file: idx.path, line, caller: caller ? { name: caller.name, owner: caller.owner, start: caller.start, end: caller.end } : null };
      if (receiver && target.owner && receiver === target.owner) {
        out.push({ ...site, confidence: 'typed' });
        continue;
      }
      if (receiver && /^[A-Z]/.test(receiver) && target.owner && receiver !== target.owner && !/^[A-Z0-9_]+$/.test(receiver)) continue;
      const types = target.owner
        ? (receiverTypes(idx, prev) || (graphCtx ? graphIndex.resolveChainedReceiver(idx, prev, graphCtx.returnTypes, graphCtx.hierarchyMaps, caller ? caller.owner : null) : null))
        : null;
      if (types) {
        const isSub = (anc) => (graphCtx && graphCtx.hierarchyMaps ? graphCtx.hierarchyMaps.ancestorsOf(target.owner).has(anc) : isSubtype(hierarchy, target.owner, anc));
        if (types.has(target.owner)) out.push({ ...site, confidence: 'typed' });
        else if ([...types].some(isSub)) out.push({ ...site, confidence: 'interface', via: [...types].find(isSub) });
        continue;
      }
      const sameScope = idx === target.index && (!target.owner || (caller && caller.owner === target.owner));
      const qualified = /(?:\.|::)\s*$/.test(prev);
      const ok = idx.lang === 'java'
        ? javaResolves(idx, target, sameScope && !qualified)
        : idx.lang === 'python'
          ? pythonResolves(idx, target, idx === target.index)
          : polyglot.polyglotResolves(idx.lang, idx, target, sameScope && !qualified);
      if (ok) out.push({ ...site, confidence: 'resolved' });
    }
  }
  const seen = new Set();
  return out.filter((s) => { const k = `${s.file}:${s.line}:${s.confidence}`; return !seen.has(k) && seen.add(k); });
}

// Call sites of `target` (a method in `target.index`) across `indexes`.
// Confidence: typed (receiver's declared type is the owner), interface (it
// is a supertype of the owner: dispatch, as with injected interfaces),
// resolved (import/package/module or same class), name-only.
function callSites(target, indexes, hierarchy = hierarchyOf(indexes), ast = null, graphCtx = null) {
  if (target.kind === 'field' || target.kind === 'enum_const') return referenceSites(target, indexes, hierarchy, graphCtx);
  const out = [];
  const re = new RegExp(`(^|[^\\w$])(${target.name})\\s*\\(`, 'g');
  const javaAst = require('./java-ast');
  const targetFqn = ast && target.index.lang === 'java' && target.owner ? javaAst.fqnOf(ast, target.path, target.owner) : null;
  const rawCandidates = graphCtx && graphCtx.inverted ? graphCtx.inverted.lookup(target.name) : indexes;
  const candidates = rawCandidates === indexes
    ? exhaustiveCandidates(indexes, target.index.lang)
    : filterAndHydrateCandidates(rawCandidates, target, indexes, ast, graphCtx?.gaps);
  for (const idx of candidates) {
    for (const { at, line } of matchedLines(idx.text, re)) {
      if (idx.methods.some((d) => d.name === target.name && d.start === line)) continue; // a declaration, not a call
      const prev = idx.text.slice(Math.max(0, at - 200), at);
      if (/\b(def|function|func|fun|fn)\s+$/.test(prev)) continue;
      // `Type name(` is a declaration (abstract and interface methods have no
      // body, so the index does not list them); calls follow `.`, `(`, `=`...
      if (idx.lang === 'java' && /[\w$>\]]\s+$/.test(prev) && !/\b(return|new|else|throw|case|yield|await|assert)\s+$/.test(prev)) continue;
      // `Other.name(` with a type-like receiver other than the owner is a
      // different method (static call or a class of the same method name).
      const receiver = (/([A-Za-z_$][\w$]*)\s*(?:\.|::)\s*$/.exec(prev) || [])[1];
      if (receiver && /^[A-Z]/.test(receiver) && receiver !== target.owner && !/^[A-Z0-9_]+$/.test(receiver)) continue;
      const caller = enclosing(idx, line);
      const site = { file: idx.path, line, caller: caller ? { name: caller.name, owner: caller.owner, start: caller.start, end: caller.end } : null };
      // javac resolved the calls on this line: it decides. The changed method
      // itself (same owner and parameter count), or a supertype's method the
      // changed one overrides (dispatch), or another method: dropped.
      if (targetFqn) {
        const resolved = (ast.calls.get(`${idx.path}:${line}`) || []).filter((c) => c.name === target.name);
        if (resolved.length) {
          const same = (c) => target.params === undefined || c.params === target.params;
          const exact = resolved.find((c) => c.owner === targetFqn && same(c));
          const dispatch = !exact && resolved.find((c) => c.owner !== targetFqn && javaAst.isSubtypeFqn(ast, targetFqn, c.owner) && same(c));
          if(exact&&graphCtx?.accepts?.(idx.path,line,target)===false) continue;
          if (exact) out.push({ ...site, confidence: 'ast' });
          else if (dispatch) out.push({ ...site, confidence: 'ast-dispatch', via: dispatch.owner.split('.').pop() });
          continue;
        }
      }
      const types = target.owner
        ? (receiverTypes(idx, prev) || (graphCtx ? graphIndex.resolveChainedReceiver(idx, prev, graphCtx.returnTypes, graphCtx.hierarchyMaps, caller ? caller.owner : null) : null))
        : null;
      if (types) {
        const isSub = (anc) => (graphCtx && graphCtx.hierarchyMaps ? graphCtx.hierarchyMaps.ancestorsOf(target.owner).has(anc) : isSubtype(hierarchy, target.owner, anc));
        if (types.has(target.owner)) out.push({ ...site, confidence: 'typed' });
        else if ([...types].some(isSub)) out.push({ ...site, confidence: 'interface', via: [...types].find(isSub) });
        // otherwise the receiver is declared as an unrelated type: another method
        continue;
      }
      const sameScope = idx === target.index && (!target.owner || (caller && caller.owner === target.owner));
      const qualified = /(?:\.|::)\s*$/.test(prev);
      const ok = idx.lang === 'java'
        ? javaResolves(idx, target, sameScope && !qualified)
        : idx.lang === 'python'
          ? pythonResolves(idx, target, idx === target.index)
          : polyglot.polyglotResolves(idx.lang, idx, target, sameScope && !qualified);
      out.push({ ...site, confidence: ok ? 'resolved' : 'name-only' });
    }
  }
  // One site per line and confidence (javac resolves by line).
  const seen = new Set();
  return out.filter((s) => { const k = `${s.file}:${s.line}:${s.confidence}`; return !seen.has(k) && seen.add(k); });
}

// Arguments of the call whose '(' is at text[open]: top-level commas, with
// generic type arguments (`new Map<K, V>()`) and nested calls skipped.
function callArity(text, open) {
  let depth = 0;
  let angle = 0;
  let commas = 0;
  let any = false;
  for (let i = open; i < text.length && i < open + 4000; i += 1) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) return any ? commas + 1 : 0;
    } else if (depth === 1) {
      if (ch === '<' && /[\w$]/.test(text[i - 1] || '') && /^\s*[A-Z?]/.test(text.slice(i + 1, i + 40))) angle += 1;
      else if (ch === '>' && angle > 0) angle -= 1;
      else if (ch === ',' && angle === 0) commas += 1;
      else if (!/\s/.test(ch)) any = true;
    }
  }
  return null;
}

// A Java declaration whose parameter count changed, and a call of that name
// whose argument count no declaration of the name accepts: the call no longer
// compiles (or calls something else). Text-based: an overload anywhere in the
// repository with that count, or varargs, silences it.
const MAX_MISMATCHES = 30;
function signatureMismatches(indexes, changed, baseIndexes, graphCtx = null) {
  const java = indexes.filter((i) => i.lang === 'java');
  const out = [];
  const done = new Set();
  for (const m of changed) {
    if (m.index.lang !== 'java' || done.has(m.name)) continue;
    const base = baseIndexes.get(m.path);
    const before = new Set(base ? base.methods.filter((x) => x.name === m.name && x.owner === m.owner).map((x) => x.params) : []);
    const decls = java.flatMap((i) => i.methods.filter((x) => x.name === m.name));
    const after = new Set(decls.filter((x) => x.owner === m.owner).map((x) => x.params));
    if (!before.size || [...before].every((p) => after.has(p))) continue;
    done.add(m.name);
    if (decls.some((x) => x.varargs)) continue;
    const accepted = new Set(decls.map((x) => x.params));
    const re = new RegExp(`(^|[^\\w$])(${m.name})\\s*\\(`, 'g');
    const rawCands = graphCtx && graphCtx.inverted ? graphCtx.inverted.lookup(m.name).filter((i) => i.lang === 'java') : java;
    const candidates = rawCands.length > 150 ? [...rawCands.filter((i) => !TEST_PATH.test(i.path)), ...rawCands.filter((i) => TEST_PATH.test(i.path))].slice(0, 150) : rawCands;
    if (candidates.length && candidates !== indexes) require('./repo-brain').hydrateTexts(candidates);
    for (const idx of candidates) {
      for (const { at, line } of matchedLines(idx.text, re)) {
        if (idx.methods.some((d) => d.name === m.name && d.start === line)) continue;
        const prev = idx.text.slice(Math.max(0, at - 200), at);
        if (/[\w$>\]]\s+$/.test(prev) && !/\b(return|new|else|throw|case|yield|await|assert)\s+$/.test(prev)) continue;
        const args = callArity(idx.text, idx.text.indexOf('(', at));
        if (args == null || accepted.has(args)) continue;
        out.push({ path: idx.path, line, name: m.name, args, declared: [...accepted].sort((a, b) => a - b) });
        if (out.length >= MAX_MISMATCHES) return out;
      }
    }
  }
  return out;
}

// Batched config/reflection lookup across all changed Java/Python methods in
// at most 3 `git grep` subprocesses (instead of O(N) spawns per changed symbol,
// which hung on 100+ declaration PRs in 13k-file monorepos).
function configAndReflectionAll(cwd, targets) {
  const out = [];
  const allJp = (targets || []).filter((t) => (t.index.lang === 'java' || t.index.lang === 'python') && !t.kind);
  const jpTargets = allJp.length > 40
    ? [...allJp.filter((t) => !TEST_PATH.test(t.path)), ...allJp.filter((t) => TEST_PATH.test(t.path))].slice(0, 40)
    : allJp;
  if (!jpTargets.length) return out;
  const parseGrep = (raw) => String(raw || '').split('\n').filter(Boolean)
    .map((l) => { const m = /^(.*?):(\d+):(.*)$/.exec(l); return m ? { file: m[1], line: Number(m[2]), text: m[3] } : null; }).filter(Boolean);
  const batchGrep = (patterns, globs) => {
    const uniq = [...new Set(patterns)].filter(Boolean);
    if (!uniq.length) return [];
    const hits = [];
    const CHUNK = 60;
    for (let i = 0; i < uniq.length; i += CHUNK) {
      const args = ['grep', '-n', '-F'];
      for (const p of uniq.slice(i, i + CHUNK)) args.push('-e', p);
      args.push('--', ...globs);
      hits.push(...parseGrep(git.git(cwd, args, { allowFail: true })));
    }
    return hits;
  };
  const CONFIG = ['*.xml', '*.yml', '*.yaml', '*.properties', '*.json', '*.conf', '*.cfg', '*.ini', '*.toml'];
  const fqnTargets = [];
  for (const t of jpTargets) {
    const fqn = t.index.lang === 'java' ? [t.index.pkg, t.owner].filter(Boolean).join('.') : [t.index.module, t.owner].filter(Boolean).join('.');
    if (t.owner && fqn.includes('.')) fqnTargets.push({ target: t, fqn });
  }
  if (fqnTargets.length) {
    const cfgHits = batchGrep(fqnTargets.map((x) => x.fqn), CONFIG);
    for (const { target, fqn } of fqnTargets) {
      const matched = cfgHits.filter((h) => h.text.includes(fqn)).slice(0, 20);
      for (const hit of matched) {
        const named = parseGrep(git.git(cwd, ['grep', '-n', '-F', `"${target.name}"`, '--', hit.file], { allowFail: true }))
          .find((h) => /\bid\s*=|method|name\s*=/.test(h.text));
        out.push({ target, file: hit.file, line: named ? named.line : hit.line, caller: null, confidence: 'config', note: named ? `names ${target.name}` : `names ${fqn}` });
      }
    }
  }
  const REFL_RE = /getMethod|getDeclaredMethod|\.invoke\(|MethodHandles|getattr|setattr|hasattr|methodcaller|importlib/;
  for (const [lang, globs] of [['java', ['*.java']], ['python', ['*.py']]]) {
    const mine = jpTargets.filter((t) => t.index.lang === lang && !COMMON_NAMES.has(t.name) && t.name.length >= 4);
    if (!mine.length) continue;
    const patterns = mine.flatMap((t) => (lang === 'java' ? [`"${t.name}"`] : [`"${t.name}"`, `'${t.name}'`]));
    const hits = batchGrep(patterns, globs).filter((h) => REFL_RE.test(h.text));
    for (const target of mine) {
      const qs = lang === 'java' ? [`"${target.name}"`] : [`"${target.name}"`, `'${target.name}'`];
      let count = 0;
      for (const hit of hits) {
        if (!qs.some((q) => hit.text.includes(q))) continue;
        out.push({ target, file: hit.file, line: hit.line, caller: null, confidence: 'reflection', note: hit.text.trim().slice(0, 120) });
        if (++count >= 20) break;
      }
    }
  }
  return out;
}

// REST paths a changed handler serves (delegated to language packs: Spring,
// Flask/FastAPI, Express/Nest, etc.).
function endpointsOf(rawText, target) {
  return require('./adapters').endpointsFor(target.path, rawText, target);
}

// Changed declarations: methods, record accessors, fields and enum constants
// whose head range holds an added line, or whose base range held a removed line.
function changedMethods(indexes, parsed, baseIndexes) {
  const byPath = new Map(indexes.map((i) => [i.path, i]));
  const out = [];
  const seen = new Set();
  const add = (idx, m) => {
    const key = `${idx.path}#${m.kind || 'method'}#${m.owner || ''}.${m.name}#${m.start}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ...m, index: idx, path: idx.path });
  };
  for (const f of parsed) {
    const idx = byPath.get(f.path);
    if (!idx) continue;
    const added = f.hunks.flatMap((h) => h.lines.filter((l) => l.type === '+').map((l) => l.new_line));
    for (const line of added) {
      const m = enclosing(idx, line);
      if (m) {
        add(idx, m);
        // Record header lines declare multiple 1-line component accessors on the same line.
        if (m.start === line && m.end === line) {
          for (const extra of idx.methods) if (extra !== m && extra.start === line && extra.end === line) add(idx, extra);
        }
      }
      for (const fld of idx.fields || []) {
        if (fld.start <= line && line <= fld.end) add(idx, fld);
      }
    }
    const base = baseIndexes.get(f.old_path || f.path);
    if (base) {
      const removed = f.hunks.flatMap((h) => h.lines.filter((l) => l.type === '-').map((l) => l.old_line));
      for (const line of removed) {
        const bm = enclosing(base, line);
        const matches=bm ? idx.methods.filter(x=>x.name===bm.name&&x.owner===bm.owner) : [];
        const hm=matches.length===1?matches[0]:matches.find(x=>x.params===bm.params&&x.start===bm.start);
        if (hm) add(idx, hm);
        for (const bf of base.fields || []) {
          if (bf.start <= line && line <= bf.end) {
            const hf = (idx.fields || []).find((x) => x.name === bf.name && x.owner === bf.owner);
            if (hf) add(idx, hf);
          }
        }
      }
    }
  }
  return out;
}

// No cap by default (incident: a silent 6000-file cap dropped ~700 keycloak
// and ~620 sentry files, mostly tests). ARW_IMPACT_MAX_FILES caps it when a
// run must be cheaper; what it drops is reported, never silent.
function maxFiles(env = process.env) {
  const n = Number(env.ARW_IMPACT_MAX_FILES);
  return Number.isInteger(n) && n > 0 ? n : Infinity;
}

// Call sites kept per level: 40 by default, the surest first (see the
// loop); ARW_IMPACT_MAX_EDGES=0 keeps all. Uncapped, a widely called method
// lists thousands (mindustry-bfa31bf1: 24,886 sites, 783 caller checks), so
// what the cap drops is counted and said instead.
function maxEdges(env = process.env) {
  if (env.ARW_IMPACT_MAX_EDGES === '0') return Infinity;
  const n = Number(env.ARW_IMPACT_MAX_EDGES);
  return Number.isInteger(n) && n > 0 ? n : 40;
}

const CONFIDENCE_RANK = { ast: 0, 'ast-dispatch': 1, typed: 2, interface: 3, resolved: 4, 'name-only': 8 };
const TEST_PATH = /(^|\/)(test|tests|__tests__|spec|testsuite)\/|Tests?\.(java|kt|swift)$|(^|\/)test_[^/]*\.py$|_test\.(py|go|rs)$|\.(test|spec)\.[jt]sx?$/;
const INDEXABLE_RE = /\.(java|py|tsx?|jsx?|mjs|cjs|go|kts?|swift|rs)$/i;

function sourceFiles(cwd) {
  return String(git.git(cwd, ['ls-files', '--', '*.java', '*.py', ...polyglot.POLYGLOT_GLOBS], { allowFail: true }) || '').split('\n').filter(Boolean);
}

// { index, reason }: reason is 'too_large' or 'unreadable' when there is no index.
function readIndex(cwd, rel) {
  const file = path.join(cwd, rel);
  try {
    const st = fs.statSync(file);
    if (st.size > MAX_FILE_BYTES) return { index: null, reason: 'too_large' };
    return { index: indexFile(rel, fs.readFileSync(file, 'utf8')), reason: null };
  } catch {
    return { index: null, reason: 'unreadable' };
  }
}

const dirOf = (rel) => (rel.includes('/') ? rel.split('/').slice(0, 2).join('/').replace(/\/[^/]*\.\w+$/, '') : '.');

// Index the source files of a checkout and account for every one left out.
// Uses git.treeEntries + git.readBlobs + index-cache for clean tracked files
// and pinned revisions (`rev`), falling back to disk for dirty/untracked files.
function indexAll(cwd, env = process.env, { files = null, read = null, rev = null } = {}) {
  const all = files || sourceFiles(cwd);
  const max = maxFiles(env);
  const indexes = [];
  const skipped = { count: 0, cap: 0, too_large: 0, unreadable: 0, by_dir: [] };
  const dirs = new Map();
  const skip = (rel, reason) => {
    skipped.count += 1;
    skipped[reason] += 1;
    const d = dirOf(rel);
    dirs.set(d, (dirs.get(d) || 0) + 1);
  };

  if (read) {
    all.forEach((rel, i) => {
      if (i >= max) return skip(rel, 'cap');
      const { index, reason } = read(rel);
      if (index) indexes.push(index);
      else skip(rel, reason);
    });
    skipped.by_dir = [...dirs].map(([dir, n]) => ({ dir, n })).sort((a, b) => b.n - a.n || a.dir.localeCompare(b.dir));
    return { indexes, index: { total: all.length, indexed: indexes.length, skipped }, max };
  }

  const targetRev = rev || 'HEAD';
  const tree = git.treeEntries(cwd, targetRev);
  const dirty = rev ? new Set() : git.dirtyFiles(cwd);
  const useCache = indexCache.enabled(env);
  const repoBrain = useCache ? require('./repo-brain') : null;
  // Git commonly returns ".git". Resolve it in the checkout so linked
  // worktrees share a namespace without merging unrelated repositories.
  const common = useCache && git.git(cwd, ['rev-parse', '--git-common-dir'], { allowFail: true })?.trimEnd();
  const repoId = useCache && fs.realpathSync.native(path.resolve(cwd, common || '.'));
  const session = useCache ? repoBrain.openBrainSession(repoId, { env }) : null;

  const kept = [];
  const needBlob = [];
  const needDisk = [];
  const shaToIndexes = new Map();
  const registerShaIdx = (sha, idx) => {
    let list = shaToIndexes.get(sha);
    if (!list) { list = []; shaToIndexes.set(sha, list); }
    list.push(idx);
  };
  let cacheHits = 0;

  try {
    const cleanEntries = [];
    all.forEach((rel, i) => {
      if (i >= max) {
        skip(rel, 'cap');
        return;
      }
      const entry = !dirty.has(rel) ? tree.get(rel) : null;
      if (entry) {
        if (entry.bytes > MAX_FILE_BYTES) {
          skip(rel, 'too_large');
          return;
        }
        // Identical bytes can have different languages, modules and path flags.
        // Keep the original blob SHA for lazy source reads.
        const key = useCache ? sha256(entry.sha + '\0' + rel) : null;
        cleanEntries.push({ rel, entry, key });
      } else if (rev) {
        skip(rel, 'unreadable');
      } else {
        needDisk.push(rel);
      }
    });

    const cachedMap = useCache && cleanEntries.length
      ? session.getBlobs(cleanEntries.map(x => x.key))
      : new Map();

    for (const { rel, entry, key } of cleanEntries) {
      const hit = cachedMap.get(key);
      if (hit && hit.record) {
        cacheHits += 1;
        const idx = repoBrain.hydrateIndex(hit.record, rel, { cwd, rev: targetRev, rel, sha: entry.sha }, null);
        if (idx) {
          if (hit.tokensText) Object.defineProperty(idx, '_tokensText', { value: hit.tokensText, enumerable: false, configurable: true });
          kept.push({ rel, index: idx });
        } else {
          needBlob.push({ rel, sha: entry.sha, key });
        }
      } else {
        needBlob.push({ rel, sha: entry.sha, key });
      }
    }

    const keepInlineText = all.length <= 500;
    const CHUNK = 500;
    for (let i = 0; i < needBlob.length; i += CHUNK) {
      const batch = needBlob.slice(i, i + CHUNK);
      const blobs = git.readBlobs(cwd, targetRev, batch.map((x) => x.rel));
      const toPut = [];
      for (const { rel, sha, key } of batch) {
        const text = blobs.get(rel);
        if (text == null) {
          skip(rel, 'unreadable');
          continue;
        }
        if (Buffer.byteLength(text) > MAX_FILE_BYTES) {
          skip(rel, 'too_large');
          continue;
        }
        const idx = indexFile(rel, text);
        if (!idx) {
          skip(rel, 'unreadable');
          continue;
        }
        const rawText = idx.text || '';
        if (useCache) {
          const flags = repoBrain.extractFlags(rel, rawText);
          const returnTypes = repoBrain.extractReturnTypesForFile(idx);
          const tokensText = repoBrain.extractTokens(rawText).join(' ');
          const rec = repoBrain.compactRecord(idx, { flags, returnTypes });
          toPut.push({ sha: key, record: rec, tokensText });
          idx.flags = flags;
          idx.return_types = returnTypes;
          Object.defineProperty(idx, '_tokensText', { value: tokensText, enumerable: false, configurable: true });
          repoBrain.attachLazyText(idx, { cwd, rev: targetRev, rel, sha }, keepInlineText ? rawText : null);
        }
        kept.push({ rel, index: idx });
      }
      if (useCache && toPut.length) session.putBlobs(toPut);
    }

    for (const rel of needDisk) {
      const { index, reason } = readIndex(cwd, rel);
      if (index) {
        if (repoBrain && index.text) {
          index.flags = repoBrain.extractFlags(rel, index.text);
          index.return_types = repoBrain.extractReturnTypesForFile(index);
          Object.defineProperty(index, '_tokens', { value: repoBrain.extractTokens(index.text), enumerable: false, configurable: true });
        }
        kept.push({ rel, index });
      } else {
        skip(rel, reason);
      }
    }

    const byRel = new Map(kept.map((x) => [x.rel, x.index]));
    for (const rel of all) if (byRel.has(rel)) indexes.push(byRel.get(rel));

    if (useCache && session) {
      Object.defineProperty(indexes, '_brainStats', {
        value: { backend: session.backend, cache_hits: cacheHits, cache_misses: needBlob.length, dirty: needDisk.length, total: indexes.length },
        enumerable: false,
        configurable: true,
      });
    }
  } finally {
    if (session) session.close();
  }
  skipped.by_dir = [...dirs].map(([dir, n]) => ({ dir, n })).sort((a, b) => b.n - a.n || a.dir.localeCompare(b.dir));
  return { indexes, index: { total: all.length, indexed: indexes.length, skipped }, max };
}

function skippedText(index, max) {
  const s = index.skipped;
  const why = [s.cap ? `ARW_IMPACT_MAX_FILES=${max}: ${s.cap}` : null, s.too_large ? `larger than ${MAX_FILE_BYTES / 1024} KB: ${s.too_large}` : null, s.unreadable ? `unreadable: ${s.unreadable}` : null].filter(Boolean).join('; ');
  const where = s.by_dir.slice(0, 5).map((d) => `${d.dir} (${d.n})`).join(', ') + (s.by_dir.length > 5 ? `, and ${s.by_dir.length - 5} more director(ies)` : '');
  return `Not indexed: ${s.count} file(s) (${why}), in ${where}: callers there are not searched.`;
}

const label = (m) => `${m.owner ? `${m.owner}.` : ''}${m.name}`;

const FOLLOW = new Set(['ast', 'ast-dispatch', 'typed', 'resolved', 'interface']);

function computeTiers(indexes, parsed, { hasJavac = false, cliTiers = {} } = {}) {
  const tiers = {};
  const seenLangs = new Set(indexes.map((i) => i.lang));
  for (const lang of seenLangs) {
    if (lang === 'java' && hasJavac) tiers[lang] = 'T3';
    else if (cliTiers[lang]) tiers[lang] = cliTiers[lang];
    else tiers[lang] = 'T0';
  }
  const hasUnindexedSource = (parsed || []).some((f) => {
    const p = f.path || '';
    return /\.(rb|php|cs|scala|groovy|cpp|c|h)$/i.test(p) && !INDEXABLE_RE.test(p);
  });
  if (hasUnindexedSource) tiers.other = 'X';
  return tiers;
}

function useScopedJava(mode, count, max, scopeMax, advanced) {
  return mode === 'scoped' || (mode === 'auto' && count > (advanced ? Math.min(max, scopeMax) : max));
}

function runJavaAttempts({ files, scoped, select, run }) {
  const attempts = [];
  let error = 'EMPTY_SCOPE';
  for (const closure of scoped ? [true] : [false, true]) {
    const target = closure ? select() : files;
    if (!target.length || (attempts.length && target.length >= files.length)) break;
    let graph;
    try { graph = run(target); }
    catch (e) { graph = { error: String(e.message || e).slice(0,300), code: e.code }; }
    const scope = target.length < files.length ? 'scoped' : 'all';
    const warnings = [...(graph.warnings || [])];
    if (graph.cache_warning) warnings.push(graph.cache_warning);
    attempts.push({ scope, selected: target.length, reason: graph.error ? graph.code || 'JAVAC_FAILED' : 'OK',
      ...(warnings.length ? { warnings } : {}), ...graph.metrics });
    if (!graph.error) return { graph, attempts };
    error = graph.error;
    if (['JDK_UNAVAILABLE','ENOENT','ENOSPC','EACCES','EPERM'].includes(graph.code)) break;
  }
  return { graph: null, error, attempts };
}

// { changed: [...], edges: [...], truncated, scanned, related, tiers }
// related: [{ name, dir, sha?, role?, resolved_refs? }]
function analyzeImpact({ cwd, base, parsed, depth = 3, related = [], onIndexes = null, onJava = null, retainDirect = false }) {
  const { indexes, index, max } = indexAll(cwd);
  if (typeof onIndexes === 'function') onIndexes(indexes);
  const inverted = graphIndex.buildInvertedIndex(indexes);
  const hierarchyMaps = graphIndex.buildHierarchyMaps(indexes);
  const returnTypes = graphIndex.buildMethodReturnTypes(indexes);
  const hierarchy = hierarchyMaps.supers;
  const graphCtx = { inverted, hierarchyMaps, returnTypes };
  const baseIndexes = new Map();
  const basePaths = [...new Set((parsed || []).map((f) => f.old_path || f.path).filter((rel) => INDEXABLE_RE.test(rel || '')))];
  const baseBlobs = git.readBlobs(cwd, base, basePaths);
  for (const rel of basePaths) {
    const text = baseBlobs.get(rel);
    if (text != null) baseIndexes.set(rel, indexFile(rel, text));
  }
  const changed = changedMethods(indexes, parsed, baseIndexes);

  // javac's call graph for the Java files, when a JDK 11+ is available.
  // When repo exceeds ARW_JAVA_AST_MAX_FILES (or ARW_JAVA_AST_SCOPE=scoped),
  // compile only the PR-scoped closure instead of aborting to T0 regex.
  const javaAst = require('./java-ast');
  let ast = null;
  let engine = 'structural';
  let astError = null;
  let javacScopeMode = 'none';
  let javacScopedFiles = 0;
  let javacCached = false;
  let usedJdkVersion = null;
  let usedJdkSource = null;
  const javaFiles = indexes.filter((i) => i.lang === 'java').map((i) => i.path);
  const astNotes = [];
  const scopePref = String(process.env.ARW_JAVA_AST_SCOPE || 'auto').trim().toLowerCase();
  let attempts = [];
  if (javaFiles.length && process.env.ARW_JAVA_AST !== 'off') {
    try {
      const max = envInt('ARW_JAVA_AST_MAX_FILES', 8000);
      const scopeMax = envInt('ARW_JAVA_AST_SCOPE_MAX', 1500);
      const advanced = require('./java-capabilities').features().level !== 'legacy';
      const result = runJavaAttempts({
        files: javaFiles,
        scoped: max > 0 && useScopedJava(scopePref, javaFiles.length, max, scopeMax, advanced),
        select: () => max <= 0 ? [] : javaAst.selectScopedJavaFiles({
          indexes, changedFiles: (parsed || []).map(f => f.path).filter(Boolean),
          changedDecls: changed, graphCtx, maxFiles: Math.min(max, scopeMax),
        }).files.slice(0, max),
        run: files => javaAst.javaCallGraph(cwd, files),
      });
      attempts = result.attempts;
      ast = result.graph;
      astError = result.error || null;
      if (ast) {
        javacScopeMode = attempts.at(-1).scope;
        javacScopedFiles = attempts.at(-1).selected;
        javacCached = Boolean(ast.cached);
        usedJdkVersion = ast.jdkVersion || javaAst.javaVersion({ cwd });
        usedJdkSource = ast.jdkSource || null;
        const tag = javacScopeMode === 'scoped' ? 'javac-scoped (' + javacScopedFiles + '/' + javaFiles.length + ')' : 'javac';
        engine = tag + ' (JDK ' + usedJdkVersion + ', ' + ast.ms + ' ms) + structural';
      }
      // The legacy javac rows identify only owner + arity. Never transfer a
      // binding across two same-arity overloads when full signatures exist.
      if(ast?.analysis && require('./java-capabilities').features().context) {
        const decls=new Map(),calls=new Map();
        for(const f of ast.analysis.facts) {
          if(f.kind==='DECLARATION'&&!f.symbol&&f.resolution==='RESOLVED') decls.set(f.method,f);
          if(f.kind==='CALL'&&f.resolution==='RESOLVED') {
            const key=JSON.stringify([f.file,f.line,f.operation]);
            if(!calls.has(key)) calls.set(key,[]);
            calls.get(key).push(f.target);
          }
        }
        graphCtx.accepts=(file,line,target)=>{
          const names=calls.get(JSON.stringify([file,line,target.name]));
          if(!names) return null;
          const resolved=names.map(name=>decls.get(name));
          if(resolved.some(d=>!d||d.file!==target.path)) return null;
          return resolved.some(d=>d.line<=target.start&&d.end>=target.start);
        };
      }
      if (ast) {
        const level = javaAst.projectJavaLevel(cwd);
        if (level && usedJdkVersion && level > usedJdkVersion) astNotes.push(`the project builds with Java ${level} but javac is JDK ${usedJdkVersion}: newer syntax cannot be read (set ARW_JAVA_HOME to a JDK ${level}+)`);
        if (ast.parseErrors.length) astNotes.push(`javac could not parse ${ast.parseErrors.length} file(s); their calls use the structural match: ${ast.parseErrors.slice(0, 5).map((e) => `${e.file}:${e.line} (${e.msg})`).join('; ')}${ast.parseErrors.length > 5 ? '; ...' : ''}`);
        if (ast.ambiguous.size) astNotes.push(`declared in more than one file, so javac's answer is not used for them: ${[...ast.ambiguous].slice(0, 5).join(', ')}${ast.ambiguous.size > 5 ? ', ...' : ''}`);
      }
    } catch (err) {
      astError = String(err.message || err).slice(0, 300);
      delete graphCtx.accepts;
      ast = usedJdkSource = usedJdkVersion = null;
      javacScopeMode = 'none';
      javacScopedFiles = 0;
      javacCached = false;
      engine = 'structural';
    }
  }
  if (onJava) onJava(ast);
  const cliRefined = require('./ast-cli').refineWithCli({
    cwd,
    indexes,
    targetFiles: (parsed || []).map((f) => f.path).filter(Boolean),
  });
  const tiers = computeTiers(indexes, parsed, { hasJavac: Boolean(ast), cliTiers: cliRefined.tiers });
  if (cliRefined.tool && Object.keys(cliRefined.tiers).length) {
    engine = `${engine} + ${cliRefined.tool}`;
  }
  const mismatches = signatureMismatches(indexes, changed, baseIndexes, graphCtx);
  const edges = [];
  let truncated = false;
  let dropped = 0;
  let droppedSure = 0;
  const edgeCap = maxEdges();
  const extraCallers=[];
  function retain(target,s) {
    const edge={level:1,to:{path:target.path,symbol:label(target)},from:{path:s.file,line:s.line,
      symbol:s.caller?label(s.caller):'(top level)'},confidence:s.confidence,...(s.via?{via:s.via}:{})};
    if(require('./impact-checks').isAsked(edge)) extraCallers.push(edge);
  }
  const entryHintMemo = new Map();
  const isEntryFile = (filePath) => {
    if (entryHintMemo.has(filePath)) return entryHintMemo.get(filePath);
    const fidx = inverted.byPath.get(filePath);
    const hit = Boolean(fidx && (fidx.flags ? fidx.flags.entry : (fidx.text && ENTRYPOINT_HINT_RE.test(fidx.text))));
    entryHintMemo.set(filePath, hit);
    return hit;
  };
  graphCtx.gaps=[];
  let frontier = changed;
  let frontierCapped = 0;
  if (changed.length > 60) {
    const scoreDecl = (m) => {
      const testPen = TEST_PATH.test(m.path) ? 10 : 0;
      const accessorPen = (m.start === m.end || m.kind === 'field') ? 4 : 0;
      const commonPen = COMMON_NAMES.has(m.name) ? 2 : 0;
      return testPen + accessorPen + commonPen;
    };
    frontier = [...changed].sort((a, b) => scoreDecl(a) - scoreDecl(b)).slice(0, 60);
    frontierCapped = changed.length - 60;
    // An explicit unlimited Reviewer search also checks the remaining
    // declarations directly. Keep the ordinary transitive graph bounded.
    if(retainDirect && !Number.isFinite(edgeCap)) {
      const selected=new Set(frontier);
      for(const target of changed) if(!selected.has(target))
        for(const site of callSites(target,indexes,hierarchy,ast,graphCtx)) retain(target,site);
    }
  }
  const visited = new Set(frontier.map((m) => `${m.path}#${label(m)}@${m.start}`));
  for (let level = 1; level <= depth && frontier.length; level += 1) {
    if (typeof graphCtx.inverted.prefetch === 'function') graphCtx.inverted.prefetch(frontier.map((t) => t.name));
    const next = [];
    // Rank production callers strictly ahead of tests, favor entrypoint-annotated
    // files, and prevent single-target boilerplate noise from crowding out real flows.
    const level_sites = [];
    for (let i = 0; i < frontier.length; i += 1) {
      if (i % CALLER_WINDOW === 0 && i + 1 < frontier.length) prefetchCallers(frontier, i, indexes, graphCtx.inverted);
      const target = frontier[i];
      for (const s of callSites(target, indexes, hierarchy, ast, graphCtx)) {
        if (!(COMMON_NAMES.has(target.name) && s.confidence === 'name-only')) level_sites.push({ target, s });
      }
    }
    const rank = ({ target, s }) => {
      const isTest = TEST_PATH.test(s.file) ? 100 : 0;
      const confScore = (CONFIDENCE_RANK[s.confidence] ?? 9) * 4;
      const entryBonus = !isTest && isEntryFile(s.file) ? -1 : 0;
      const noisePen = !isTest && (NOISE_METHOD_NAMES.has(target.name) || target.kind === 'field') ? 2 : 0;
      return isTest + confScore + entryBonus + noisePen;
    };
    level_sites.forEach((x, i) => { x.i = i; });
    level_sites.sort((a, b) => rank(a) - rank(b) || a.i - b.i);

    let ordered = level_sites;
    if (Number.isFinite(edgeCap) && level_sites.length > edgeCap && edgeCap >= 10) {
      const targetKeys = new Set(level_sites.map((x) => `${x.target.path}#${label(x.target)}`));
      const softPerTarget = Math.max(3, Math.floor(edgeCap / Math.max(1, targetKeys.size)));
      const perTarget = new Map();
      const chosen = new Set();
      const priority = [];
      const rest = [];
      // Pass 1: Keep all entrypoint-file FOLLOW edges and a fair per-target share of prod FOLLOW edges.
      for (const item of level_sites) {
        const isTest = TEST_PATH.test(item.s.file);
        const tk = `${item.target.path}#${label(item.target)}`;
        const used = perTarget.get(tk) || 0;
        const mustEntry = !isTest && FOLLOW.has(item.s.confidence) && isEntryFile(item.s.file);
        if (!isTest && FOLLOW.has(item.s.confidence) && (mustEntry || used < softPerTarget) && priority.length < edgeCap) {
          chosen.add(item);
          perTarget.set(tk, used + 1);
          priority.push(item);
        }
      }
      for (const item of level_sites) {
        if (!chosen.has(item)) rest.push(item);
      }
      ordered = [...priority, ...rest];
    }

    for (const [k, { target, s }] of ordered.entries()) {
      if (k >= edgeCap) {
        truncated = true;
        dropped += 1;
        if (FOLLOW.has(s.confidence)) droppedSure += 1;
        if(retainDirect && level===1) retain(target,s);
        continue;
      }
      const overloaded=target.index.methods.filter(m=>m.name===target.name&&m.owner===target.owner);
      const knownStart=overloaded.length>1&&s.confidence==='ast'&&
        (overloaded.filter(m=>m.params===target.params).length===1||graphCtx.accepts?.(s.file,s.line,target)===true);
      edges.push({ level, to: { path: target.path, symbol: label(target), ...(knownStart?{start:target.start}:{}) }, from: { path: s.file, line: s.line, symbol: s.caller ? label(s.caller) : '(top level)' }, confidence: s.confidence, ...(s.via ? { via: s.via } : {}) });
      if (s.caller && FOLLOW.has(s.confidence)) {
        const key = `${s.file}#${label(s.caller)}@${s.caller.start}`;
        if (!visited.has(key)) {
          visited.add(key);
          const idx = inverted.byPath.get(s.file);
          next.push({ ...s.caller, index: idx, path: s.file });
        }
      }
    }
    frontier = next;
  }
  // References by name: configuration files and reflection (batched).
  for (const s of configAndReflectionAll(cwd, changed)) {
    edges.push({ level: 1, to: { path: s.target.path, symbol: label(s.target) }, from: { path: s.file, line: s.line, symbol: `(${s.confidence})` }, confidence: s.confidence, note: s.note });
  }
  // Other repositories: downstream repos are searched for callers at their
  // pinned revision using batched readBlobs + index-cache; upstream repos are
  // libraries consumed by this repo (used for callee contract cards, not callers).
  const scannedRepos = [];
  const shaOf = (r) => r.sha || String(git.git(r.dir, ['rev-parse', 'HEAD'], { allowFail: true }) || '').trim();
  const downstreamRelated = [];
  for (const r of related) {
    if (!r || !r.dir || !fs.existsSync(r.dir)) continue;
    const sha = shaOf(r);
    const role = r.role || 'downstream';
    const refMeta = r.resolved_refs && r.resolved_refs.length ? { resolved_refs: r.resolved_refs } : {};
    if (role === 'upstream') {
      scannedRepos.push({ name: r.name, sha, role: 'upstream', files: 0, skipped_reason: 'upstream', ...refMeta });
      continue;
    }
    downstreamRelated.push(r);
    const done = indexAll(r.dir, process.env, {
      files: require('./related').filesAt(r.dir, sha),
      rev: sha,
    });
    const other = done.indexes;
    scannedRepos.push({
      name: r.name,
      sha,
      ...(r.role ? { role: r.role } : {}),
      files: other.length,
      ...refMeta,
      ...(done.index.skipped.count ? { not_indexed: done.index.skipped.count, note: skippedText(done.index, done.max) } : {}),
    });
    const relInv = graphIndex.buildInvertedIndex(other);
    const relHierarchyMaps = graphIndex.buildHierarchyMaps([...indexes, ...other]);
    const relReturnTypes = graphIndex.buildMethodReturnTypes([...indexes, ...other]);
    const relCtx = { inverted: relInv, hierarchyMaps: relHierarchyMaps, returnTypes: relReturnTypes };
    const h = relHierarchyMaps.supers;
    for (const target of changed) {
      // Across repositories only resolvable calls count: name-only is noise there.
      for (const s of callSites(target, other, h, null, relCtx).filter((x) => FOLLOW.has(x.confidence))) {
        edges.push({ level: 1, repo: r.name, to: { path: target.path, symbol: label(target) }, from: { path: s.file, line: s.line, symbol: s.caller ? label(s.caller) : '(top level)' }, confidence: s.confidence, ...(s.via ? { via: s.via } : {}) });
      }
    }
  }
  for (const target of changed) {
    let raw = null;
    try {
      raw = fs.readFileSync(path.join(cwd, target.path), 'utf8');
    } catch {
      continue;
    }
    for (const endpoint of endpointsOf(raw, target)) {
      const literal = endpoint.split(/[{:<]/)[0].replace(/\/$/, '');
      if (literal.length < 4) continue;
      for (const r of [{ name: null, dir: cwd }, ...downstreamRelated]) {
        // A related repository is searched at its frozen revision ("<sha>:path:line:text").
        const sha = r.name === null ? null : shaOf(r);
        const hits = String(git.git(r.dir, ['grep', '-n', '-F', literal, ...(sha ? [sha] : [])], { allowFail: true }) || '').split('\n').filter(Boolean).slice(0, 15);
        for (const rawHit of hits) {
          const l = sha && rawHit.startsWith(`${sha}:`) ? rawHit.slice(sha.length + 1) : rawHit;
          const m = /^(.*?):(\d+):(.*)$/.exec(l);
          if (!m || (r.name === null && m[1] === target.path)) continue;
          if (r.name === null && /(^|\/)(src\/main\/java|.*\.py$)/.test(m[1]) && /Mapping|\.route|\.get\(|\.post\(/.test(m[3])) continue; // another handler, not a client
          edges.push({ level: 1, ...(r.name ? { repo: r.name } : {}), to: { path: target.path, symbol: label(target) }, from: { path: m[1], line: Number(m[2]), symbol: '(http client)' }, confidence: 'http', note: `${endpoint}: ${m[3].trim().slice(0, 100)}` });
        }
      }
    }
  }
  const gaps=graphCtx.gaps;
  if(frontier.length) gaps.push({reason:'DEPTH_LIMIT',depth,remaining:frontier.map(m=>({path:m.path,symbol:label(m)}))});
  if(frontierCapped) gaps.push({reason:'SEED_LIMIT',dropped:frontierCapped});
  if(truncated) gaps.push({reason:'EDGE_LIMIT',dropped});
  if(index.skipped.count||javacScopeMode==='scoped') gaps.push({reason:'INDEX_SCOPE_LIMIT',skipped:index.skipped.count});
  if(astError||astNotes.length) gaps.push({reason:'UNRESOLVED_BINDING'});
  return {
    coverage:{status:gaps.length?'PARTIAL':'COMPLETE_WITHIN_SCOPE',gaps},
    scanned: indexes.length,
    index,
    ...(index.skipped.count ? { index_note: skippedText(index, max) } : {}),
    engine,
    tiers,
    javac_total: javaFiles.length,
    javac_requested: scopePref,
    javac_attempts: attempts,
    javac_scope_mode: javacScopeMode,
    javac_scoped_files: javacScopedFiles,
    javac_cached: javacCached,
    ...(usedJdkVersion ? { javac_jdk_version: usedJdkVersion } : {}),
    ...(usedJdkSource ? { javac_jdk_source: usedJdkSource } : {}),
    ...(astError ? { ast_error: astError } : {}),
    ...(astNotes.length ? { ast_notes: astNotes } : {}),
    related: scannedRepos,
    changed: changed.map((m) => ({ path: m.path, symbol: label(m), lines: [m.start, m.end], ...(m.kind ? { kind: m.kind } : {}) })),
    ...(frontierCapped ? { frontier_capped: frontierCapped } : {}),
    ...(frontierCapped && retainDirect && !Number.isFinite(edgeCap) ? {direct_seeds_complete:true} : {}),
    edges,
    mismatches,
    truncated,
    ...(extraCallers.length?{extra_callers:extraCallers}:{}),
    ...(truncated ? { dropped_edges: dropped, dropped_resolved: droppedSure, max_edges: edgeCap } : {}),
  };
}

function renderTiers(tiers) {
  if (!tiers || !Object.keys(tiers).length) return '';
  return Object.entries(tiers).sort((a, b) => a[0].localeCompare(b[0])).map(([l, t]) => `${l}[${t}]`).join(', ');
}

function renderImpact(r) {
  const of = r.index && r.index.total !== r.scanned ? `${r.scanned} of ${r.index.total}` : `${r.scanned}`;
  const tierText = renderTiers(r.tiers);
  const langs = Object.keys(r.tiers || {});
  const onlyJp = !langs.length || langs.every((l) => l === 'java' || l === 'python');
  const fileKind = onlyJp ? 'Java/Python files' : 'source files';
  const lines = ['', `## Impact: call sites of changed declarations (${r.engine || 'structural'} index of ${of} ${fileKind}${tierText ? `; tiers: ${tierText}` : ''}; comments and strings ignored)`];
  if (r.index_note) lines.push(r.index_note);
  for (const x of r.related || []) if (x.note) lines.push(`[${x.name}] ${x.note}`);
  if (r.ast_error) lines.push(`(javac call graph unavailable: ${r.ast_error}; structural matching only)`);
  for (const n of r.ast_notes || []) lines.push(`(${n})`);
  if (!r.changed.length) {
    lines.push('(no changed method, function, field or constant found)');
    return `${lines.join('\n')}\n`;
  }
  if (r.mismatches && r.mismatches.length) {
    lines.push('', 'Signature mismatches (a changed declaration no longer takes this many arguments; the call most likely does not compile):');
    for (const x of r.mismatches) lines.push(`- ${x.path}:${x.line} calls ${x.name} with ${x.args} argument(s); declarations take ${x.declared.join(' or ')}`);
    lines.push('');
  }
  lines.push(`Changed: ${r.changed.map((c) => `${c.symbol} (${c.path}:${c.lines[0]}-${c.lines[1]})`).join(', ')}`);
  const byName = new Set(['config', 'reflection', 'http']);
  const fmt = (e) => `- ${e.repo ? `[${e.repo}] ` : ''}${e.from.symbol} at ${e.from.path}:${e.from.line} -> ${e.to.symbol} [${e.confidence}${e.via ? ` via ${e.via}` : ''}]${e.note ? ` ${e.note}` : ''}`;
  const local = r.edges.filter((e) => !e.repo && !byName.has(e.confidence));
  for (const level of [1, 2, 3]) {
    const es = local.filter((e) => e.level === level);
    if (!es.length) continue;
    lines.push(['', 'Direct callers:', 'Callers of those callers:', 'Third level:'][level]);
    for (const e of es) lines.push(fmt(e));
  }
  const named = r.edges.filter((e) => !e.repo && byName.has(e.confidence));
  if (named.length) lines.push('Referenced by name (configuration, reflection, HTTP clients):', ...named.map(fmt));
  const other = r.edges.filter((e) => e.repo);
  const named2 = (x) => {
    const refs = Array.isArray(x.resolved_refs) && x.resolved_refs.length
      ? ` (${x.resolved_refs.map((rr) => (typeof rr === 'string' ? rr : rr.ref)).join(', ')})`
      : '';
    const roleTag = x.role === 'upstream' ? ' [upstream]' : '';
    return `${x.name}${x.sha ? ` @ ${x.sha.slice(0, 12)}` : ''}${refs}${roleTag}`;
  };
  const downstreamList = (r.related || []).filter((x) => x.role !== 'upstream');
  if (other.length) lines.push(`Other repositories (${downstreamList.map(named2).join(', ')}); quote them with "repo": "<name>":`, ...other.map(fmt));
  else if (downstreamList.length) lines.push(`Other repositories searched (${downstreamList.map(named2).join(', ')}): no callers or clients found.`);
  if (!r.edges.length) lines.push('No call sites found (callers may live in repositories not configured as related).');
  if (r.coverage?.gaps.length) lines.push('Impact coverage PARTIAL: '+r.coverage.gaps.map(g=>g.reason).join(', '));
  if (r.extra_callers?.length) lines.push('Graph traversal truncated. '+r.extra_callers.length+' additional direct calls retained beyond the graph limit.');
  else if (r.truncated) lines.push(r.dropped_edges != null ? `Not listed: ${r.dropped_edges} call site(s) beyond ${r.max_edges} per level (ARW_IMPACT_MAX_EDGES; 0 = all), ${r.dropped_resolved || 0} of them resolved calls: those callers are not followed or asked.` : '(truncated: some call sites per level are not listed)');
  lines.push('Confidence: ast = javac resolved the call to the changed method itself; ast-dispatch = javac resolved it to a supertype method the changed one overrides (interface or base class, e.g. injected); typed = the receiver is declared as the changed type; interface = declared as its supertype (dispatch, e.g. an injected interface); resolved = import/package/module or same class; name-only = only the name matches. config/reflection/http = referenced by name, not by a call.');
  return `${lines.join('\n')}\n`;
}

module.exports = { useScopedJava, runJavaAttempts, analyzeImpact, renderImpact, renderTiers, indexFile, indexAll, enclosing, indexJava, indexPython, stripJava, stripPython, callSites, referenceSites, changedMethods };
