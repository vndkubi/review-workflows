'use strict';
// Tier 0 built-in polyglot structural indexers (zero third-party dependencies).
// Covers TypeScript/JavaScript, Go, Kotlin, Swift, and Rust with the same
// FileIndex contract used by impact.js for Java and Python: comments and string
// literals are blanked while preserving line offsets, then types, methods,
// fields/constants, imports, and typed variables are extracted.
const path = require('node:path');

const POLYGLOT_EXT_RE = /\.(tsx?|jsx?|mjs|cjs|go|kts?|swift|rs)$/i;
const POLYGLOT_GLOBS = ['*.ts', '*.tsx', '*.js', '*.jsx', '*.mjs', '*.cjs', '*.go', '*.kt', '*.kts', '*.swift', '*.rs'];

const NOT_METHODS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'throw', 'else', 'do', 'try', 'super', 'this',
  'typeof', 'delete', 'await', 'yield', 'match', 'guard', 'defer', 'select', 'when', 'synchronized', 'assert',
]);

function blank(s) {
  return s.replace(/[^\n]/g, ' ');
}

function stripCLike(text, { backtick = 'none', nestedComments = false } = {}) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') {
      const j = text.indexOf('\n', i);
      const end = j === -1 ? n : j;
      out += blank(text.slice(i, end));
      i = end;
    } else if (c === '/' && d === '*') {
      if (nestedComments) {
        let depth = 1;
        let j = i + 2;
        while (j < n && depth > 0) {
          if (text[j] === '/' && text[j + 1] === '*') { depth += 1; j += 2; }
          else if (text[j] === '*' && text[j + 1] === '/') { depth -= 1; j += 2; }
          else j += 1;
        }
        out += blank(text.slice(i, j));
        i = j;
      } else {
        const j = text.indexOf('*/', i + 2);
        const end = j === -1 ? n : j + 2;
        out += blank(text.slice(i, end));
        i = end;
      }
    } else if (c === '"' && text.startsWith('"""', i)) {
      const j = text.indexOf('"""', i + 3);
      const end = j === -1 ? n : j + 3;
      out += `"${blank(text.slice(i + 1, end - 1))}"`;
      i = end;
    } else if (c === '"' || (c === "'" && backtick !== 'rust')) {
      let j = i + 1;
      while (j < n && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      const closed = j < n && text[j] === c;
      const end = closed ? j + 1 : Math.min(j, n);
      out += c + blank(text.slice(i + 1, closed ? j : end)) + (closed ? c : '');
      i = end;
    } else if (c === '`' && backtick !== 'none') {
      let j = i + 1;
      while (j < n && text[j] !== '`') {
        if (backtick === 'template' && text[j] === '\\') j += 2;
        else j += 1;
      }
      const closed = j < n && text[j] === '`';
      const end = closed ? j + 1 : Math.min(j, n);
      out += '`' + blank(text.slice(i + 1, closed ? j : end)) + (closed ? '`' : '');
      i = end;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

const lineStarts = new Map();
function lineAt(text, index) {
  let starts = lineStarts.get(text);
  if (!starts) {
    starts = [0];
    for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1);
    if (lineStarts.size > 256) lineStarts.clear();
    lineStarts.set(text, starts);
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

function closeParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length && i < open + 4000; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

function countParams(paramStr) {
  const s = paramStr.replace(/<[^<>]*>/g, '').replace(/\([^()]*\)/g, '').trim();
  if (!s) return 0;
  return s.split(',').filter((x) => x.trim()).length;
}

function addVar(vars, name, type) {
  if (!name || !type || !/^[A-Z]/.test(type)) return;
  if (!vars.has(name)) vars.set(name, new Set());
  vars.get(name).add(type);
}

// ---------- TypeScript / JavaScript ----------
function indexTsJs(rel, raw) {
  const lang = /\.tsx?$/i.test(rel) ? 'typescript' : 'javascript';
  const text = stripCLike(raw, { backtick: 'template' });
  const imports = [];
  for (const m of raw.matchAll(/\bimport\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
    const names = [...m[1].matchAll(/\b([A-Za-z_$][\w$]*)\b/g)].map((x) => x[1]).filter((n) => !['as', 'type', 'default'].includes(n));
    imports.push({ from: m[2], names });
  }
  for (const m of raw.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    imports.push({ from: m[1], names: [] });
  }

  const types = [];
  for (const m of text.matchAll(/\b(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(class|interface|enum)\s+([A-Za-z_$][\w$]*)([^{;]*)\{/g)) {
    const open = m.index + m[0].length - 1;
    const header = m[3].replace(/<[^<>]*>/g, '');
    const supers = [...header.matchAll(/\b(?:extends|implements)\s+([\w$.\s,]+)/g)]
      .flatMap((x) => x[1].split(',').map((s) => s.trim().split('.').pop()).filter((s) => /^[A-Z]/.test(s)));
    types.push({ name: m[2], kind: m[1], start: lineAt(text, m.index), end: lineAt(text, closeBrace(text, open)), open, supers });
  }
  const typeAt = (line) => types.filter((t) => t.start <= line && line <= t.end).sort((a, b) => b.start - a.start)[0];

  const methods = [];
  const seenMethod = new Set();
  const pushMethod = (m) => {
    const k = `${m.owner || ''}.${m.name}:${m.start}`;
    if (!seenMethod.has(k)) { seenMethod.add(k); methods.push(m); }
  };

  // function decls
  for (const m of text.matchAll(/\b(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^<>]*>)?\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = closeParen(text, open);
    if (close < 0) continue;
    const body = /^\s*(?::[^{;]+)?\{/.exec(text.slice(close + 1, close + 400));
    if (!body) continue;
    const brace = close + 1 + body[0].length - 1;
    const line = lineAt(text, m.index);
    const owner = typeAt(line);
    pushMethod({ name: m[1], owner: owner ? owner.name : null, start: line, end: lineAt(text, closeBrace(text, brace)), params: countParams(text.slice(open + 1, close)) });
  }

  // const/let arrow functions: `export const foo = (...) => { ... }` or expression body
  for (const m of text.matchAll(/\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:<[^<>]*>\s*)?\(([^)]*)\)\s*(?::[^=>]+)?=>/g)) {
    const line = lineAt(text, m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 40);
    const braceMatch = /^\s*\{/.exec(after);
    const end = braceMatch ? lineAt(text, closeBrace(text, m.index + m[0].length + braceMatch[0].length - 1)) : line;
    const owner = typeAt(line);
    pushMethod({ name: m[1], owner: owner ? owner.name : null, start: line, end, params: countParams(m[2]) });
  }

  // Class methods inside class bodies
  for (const t of types.filter((x) => x.kind === 'class')) {
    const bodyEnd = closeBrace(text, t.open);
    const slice = text.slice(t.open + 1, bodyEnd);
    for (const m of slice.matchAll(/(?:^|\n)[ \t]*(?:(?:public|private|protected|static|async|readonly|override|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^<>]*>)?\s*\(/g)) {
      const name = m[1];
      if (NOT_METHODS.has(name)) continue;
      const absOpen = t.open + 1 + m.index + m[0].length - 1;
      const close = closeParen(text, absOpen);
      if (close < 0) continue;
      const after = /^\s*(?::[^{;]+)?\{/.exec(text.slice(close + 1, close + 300));
      if (!after) continue;
      const brace = close + 1 + after[0].length - 1;
      pushMethod({ name, owner: t.name, start: lineAt(text, absOpen), end: lineAt(text, closeBrace(text, brace)), params: countParams(text.slice(absOpen + 1, close)) });
    }
  }

  const fields = [];
  // Exported constants & enum members
  for (const m of text.matchAll(/\bexport\s+const\s+([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=/g)) {
    const line = lineAt(text, m.index);
    fields.push({ name: m[1], owner: null, kind: 'field', start: line, end: line });
  }
  for (const t of types.filter((x) => x.kind === 'enum')) {
    const bodyEnd = closeBrace(text, t.open);
    const slice = text.slice(t.open + 1, bodyEnd);
    for (const m of slice.matchAll(/(?:^|[,{\n])\s*([A-Za-z_$][\w$]*)\s*(?:=|,|\n|$)/g)) {
      const line = lineAt(text, t.open + 1 + m.index + m[0].indexOf(m[1]));
      fields.push({ name: m[1], owner: t.name, kind: 'enum_const', start: line, end: line });
    }
  }

  const vars = new Map();
  for (const m of text.matchAll(/\b([a-z_$][\w$]*)\s*:\s*([A-Z][\w$]*)\b/g)) addVar(vars, m[1], m[2]);
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([a-z_$][\w$]*)\s*=\s*new\s+([A-Z][\w$]*)/g)) addVar(vars, m[1], m[2]);

  return { lang, path: rel, text, pkg: '', imports, types, methods, fields, vars };
}

// ---------- Go ----------
function indexGo(rel, raw) {
  const text = stripCLike(raw, { backtick: 'raw' });
  const pkg = (/^\s*package\s+([A-Za-z_]\w*)/m.exec(text) || [])[1] || '';
  const imports = [];
  for (const m of raw.matchAll(/^\s*import\s+(?:[A-Za-z_.]\w*\s+)?"([^"]+)"/gm)) imports.push(m[1]);
  for (const m of raw.matchAll(/^\s*import\s*\(([\s\S]*?)\)/gm)) {
    for (const q of m[1].matchAll(/"([^"]+)"/g)) imports.push(q[1]);
  }

  const types = [];
  for (const m of text.matchAll(/^\s*type\s+([A-Za-z_]\w*)\s+(struct|interface)\s*\{/gm)) {
    const open = m.index + m[0].length - 1;
    types.push({ name: m[1], kind: m[2], start: lineAt(text, m.index), end: lineAt(text, closeBrace(text, open)), open, supers: [] });
  }

  const methods = [];
  const vars = new Map();
  // func (r *Recv) Name(...) ... {
  for (const m of text.matchAll(/^\s*func\s+(?:\(\s*([A-Za-z_]\w*)\s+\*?([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/gm)) {
    const recvVar = m[1];
    const recvType = m[2] || null;
    const name = m[3];
    if (recvVar && recvType) addVar(vars, recvVar, recvType);
    const open = m.index + m[0].length - 1;
    const close = closeParen(text, open);
    if (close < 0) continue;
    const braceMatch = /^[^{;\n]*(?:\n[^{;\n]*)?\{/.exec(text.slice(close + 1, close + 300));
    if (!braceMatch) continue;
    const brace = close + 1 + braceMatch[0].length - 1;
    methods.push({ name, owner: recvType, start: lineAt(text, m.index), end: lineAt(text, closeBrace(text, brace)), params: countParams(text.slice(open + 1, close)) });
  }

  const fields = [];
  for (const m of text.matchAll(/^\s*(?:const|var)\s+([A-Za-z_]\w*)\b/gm)) {
    const line = lineAt(text, m.index);
    fields.push({ name: m[1], owner: null, kind: 'field', start: line, end: line });
  }
  for (const m of text.matchAll(/\b([a-z_]\w*)\s+\*?([A-Z]\w*)\b/g)) addVar(vars, m[1], m[2]);
  for (const m of text.matchAll(/\b([a-z_]\w*)\s*:=\s*&?([A-Z]\w*)\s*\{/g)) addVar(vars, m[1], m[2]);

  return { lang: 'go', path: rel, text, pkg, imports, types, methods, fields, vars };
}

// ---------- Kotlin ----------
function indexKotlin(rel, raw) {
  const text = stripCLike(raw, { nestedComments: true });
  const pkg = (/^\s*package\s+([\w.]+)/m.exec(text) || [])[1] || '';
  const imports = [...text.matchAll(/^\s*import\s+([\w.*]+)/gm)].map((m) => m[1]);
  const types = [];
  for (const m of text.matchAll(/\b(?:(?:public|private|internal|protected|open|final|abstract|sealed|data|value|enum|inner|annotation|companion)\s+)*(class|interface|object)\s+([A-Z]\w*)([^{]*)\{/g)) {
    const open = m.index + m[0].length - 1;
    const header = m[3].replace(/<[^<>]*>/g, '').replace(/\([^()]*\)/g, '');
    const supers = header.includes(':') ? header.split(':').slice(1).join(':').split(',').map((s) => s.trim().split(/[\s(<]/)[0].split('.').pop()).filter((s) => /^[A-Z]/.test(s)) : [];
    types.push({ name: m[2], kind: m[1], start: lineAt(text, m.index), end: lineAt(text, closeBrace(text, open)), open, supers });
  }
  const typeAt = (line) => types.filter((t) => t.start <= line && line <= t.end).sort((a, b) => b.start - a.start)[0];

  const methods = [];
  for (const m of text.matchAll(/\bfun\s+(?:<[^<>]*>\s*)?(?:([A-Z]\w*)\.)?([A-Za-z_]\w*)\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = closeParen(text, open);
    if (close < 0) continue;
    const line = lineAt(text, m.index);
    const after = text.slice(close + 1, close + 250);
    const braceMatch = /^\s*(?::[^{=\n]+)?\{/.exec(after);
    const end = braceMatch ? lineAt(text, closeBrace(text, close + 1 + braceMatch[0].length - 1)) : line;
    const owner = m[1] || (typeAt(line) ? typeAt(line).name : null);
    methods.push({ name: m[2], owner, start: line, end, params: countParams(text.slice(open + 1, close)) });
  }

  const fields = [];
  for (const m of text.matchAll(/^\s*(?:(?:public|private|internal|protected|const|override|lateinit)\s+)*(?:val|var)\s+([A-Za-z_]\w*)\b/gm)) {
    const line = lineAt(text, m.index);
    const t = typeAt(line);
    fields.push({ name: m[1], owner: t ? t.name : null, kind: 'field', start: line, end: line });
  }

  const vars = new Map();
  for (const m of text.matchAll(/\b([a-z_]\w*)\s*:\s*([A-Z]\w*)\b/g)) addVar(vars, m[1], m[2]);
  for (const m of text.matchAll(/\b(?:val|var)\s+([a-z_]\w*)\s*=\s*([A-Z]\w*)\s*\(/g)) addVar(vars, m[1], m[2]);

  return { lang: 'kotlin', path: rel, text, pkg, imports, types, methods, fields, vars };
}

// ---------- Swift ----------
function indexSwift(rel, raw) {
  const text = stripCLike(raw, { nestedComments: true });
  const imports = [...text.matchAll(/^\s*import\s+([\w.]+)/gm)].map((m) => m[1]);
  const types = [];
  for (const m of text.matchAll(/\b(?:(?:public|private|fileprivate|internal|open|final|indirect)\s+)*(class|struct|enum|protocol|actor|extension)\s+([A-Z]\w*)([^{]*)\{/g)) {
    const open = m.index + m[0].length - 1;
    const header = m[3].replace(/<[^<>]*>/g, '');
    const supers = header.includes(':') ? header.split(':').slice(1).join(':').split(',').map((s) => s.trim().split(/[\s<]/)[0]).filter((s) => /^[A-Z]/.test(s)) : [];
    types.push({ name: m[2], kind: m[1], start: lineAt(text, m.index), end: lineAt(text, closeBrace(text, open)), open, supers });
  }
  const typeAt = (line) => types.filter((t) => t.start <= line && line <= t.end).sort((a, b) => b.start - a.start)[0];

  const methods = [];
  for (const m of text.matchAll(/\bfunc\s+([A-Za-z_]\w*)\s*(?:<[^<>]*>)?\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = closeParen(text, open);
    if (close < 0) continue;
    const line = lineAt(text, m.index);
    const after = text.slice(close + 1, close + 300);
    const braceMatch = /^[^{;\n]*(?:\n[^{;\n]*)?\{/.exec(after);
    const end = braceMatch ? lineAt(text, closeBrace(text, close + 1 + braceMatch[0].length - 1)) : line;
    const owner = typeAt(line);
    methods.push({ name: m[1], owner: owner ? owner.name : null, start: line, end, params: countParams(text.slice(open + 1, close)) });
  }

  const fields = [];
  for (const m of text.matchAll(/^\s*(?:(?:public|private|fileprivate|internal|open|static|class)\s+)*(?:let|var)\s+([A-Za-z_]\w*)\b/gm)) {
    const line = lineAt(text, m.index);
    const t = typeAt(line);
    fields.push({ name: m[1], owner: t ? t.name : null, kind: 'field', start: line, end: line });
  }

  const vars = new Map();
  for (const m of text.matchAll(/\b([a-z_]\w*)\s*:\s*([A-Z]\w*)\b/g)) addVar(vars, m[1], m[2]);
  for (const m of text.matchAll(/\b(?:let|var)\s+([a-z_]\w*)\s*=\s*([A-Z]\w*)\s*\(/g)) addVar(vars, m[1], m[2]);

  return { lang: 'swift', path: rel, text, pkg: '', imports, types, methods, fields, vars };
}

// ---------- Rust ----------
function indexRust(rel, raw) {
  const text = stripCLike(raw, { backtick: 'rust', nestedComments: true });
  const imports = [...text.matchAll(/^\s*(?:pub\s+)?(?:use|mod)\s+([^;]+);/gm)].map((m) => m[1].trim());
  const types = [];
  for (const m of text.matchAll(/\b(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait)\s+([A-Z]\w*)([^{;]*)\{/g)) {
    const open = m.index + m[0].length - 1;
    types.push({ name: m[2], kind: m[1], start: lineAt(text, m.index), end: lineAt(text, closeBrace(text, open)), open, supers: [] });
  }
  const impls = [];
  for (const m of text.matchAll(/\bimpl(?:<[^<>]*>)?\s+(?:([A-Z][\w:]*)(?:<[^<>]*>)?\s+for\s+)?([A-Z][\w:]*)(?:<[^<>]*>)?[^{;]*\{/g)) {
    const open = m.index + m[0].length - 1;
    const owner = m[2].split('::').pop();
    impls.push({ name: owner, trait: m[1] ? m[1].split('::').pop() : null, start: lineAt(text, m.index), end: lineAt(text, closeBrace(text, open)) });
  }
  const ownerAt = (line) => {
    const imp = impls.filter((x) => x.start <= line && line <= x.end).sort((a, b) => b.start - a.start)[0];
    if (imp) return imp.name;
    const t = types.filter((x) => x.kind === 'trait' && x.start <= line && line <= x.end).sort((a, b) => b.start - a.start)[0];
    return t ? t.name : null;
  };

  const methods = [];
  for (const m of text.matchAll(/\b(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)\s*(?:<[^<>]*>)?\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = closeParen(text, open);
    if (close < 0) continue;
    const line = lineAt(text, m.index);
    const after = text.slice(close + 1, close + 400);
    const braceMatch = /^[^{;]*\{/.exec(after);
    const end = braceMatch ? lineAt(text, closeBrace(text, close + 1 + braceMatch[0].length - 1)) : line;
    methods.push({ name: m[1], owner: ownerAt(line), start: line, end, params: countParams(text.slice(open + 1, close)) });
  }

  const fields = [];
  for (const m of text.matchAll(/\b(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+([A-Z][A-Z0-9_]{2,})\b/g)) {
    const line = lineAt(text, m.index);
    fields.push({ name: m[1], owner: ownerAt(line), kind: 'field', start: line, end: line });
  }

  const vars = new Map();
  for (const m of text.matchAll(/\b([a-z_]\w*)\s*:\s*(?:&(?:'\w+\s+)?(?:mut\s+)?)?([A-Z]\w*)\b/g)) addVar(vars, m[1], m[2]);
  for (const m of text.matchAll(/\blet\s+(?:mut\s+)?([a-z_]\w*)\s*=\s*([A-Z]\w*)::/g)) addVar(vars, m[1], m[2]);

  return { lang: 'rust', path: rel, text, pkg: '', imports, types, methods, fields, vars };
}

function indexPolyglot(rel, raw) {
  if (/\.(tsx?|jsx?|mjs|cjs)$/i.test(rel)) return indexTsJs(rel, raw);
  if (/\.go$/i.test(rel)) return indexGo(rel, raw);
  if (/\.kts?$/i.test(rel)) return indexKotlin(rel, raw);
  if (/\.swift$/i.test(rel)) return indexSwift(rel, raw);
  if (/\.rs$/i.test(rel)) return indexRust(rel, raw);
  return null;
}

function sameLangFamily(a, b) {
  if (a === b) return true;
  return (a === 'typescript' || a === 'javascript') && (b === 'typescript' || b === 'javascript');
}

function polyglotResolves(lang, caller, callee, sameScope) {
  if (sameScope) return true;
  if (lang === 'typescript' || lang === 'javascript') {
    const calleeBase = callee.path.replace(/\.(tsx?|jsx?|mjs|cjs)$/i, '');
    const calleeDir = path.posix.dirname(caller.path);
    return (caller.imports || []).some((imp) => {
      if (imp.names && (imp.names.includes(callee.name) || (callee.owner && imp.names.includes(callee.owner)))) return true;
      if (imp.from && imp.from.startsWith('.')) {
        const resolved = path.posix.normalize(path.posix.join(calleeDir, imp.from));
        if (resolved === calleeBase || `${resolved}/index` === calleeBase) return true;
      }
      return false;
    });
  }
  if (lang === 'go') {
    if (caller.pkg && caller.pkg === callee.index.pkg && path.posix.dirname(caller.path) === path.posix.dirname(callee.path)) return true;
    const calleePkgDir = path.posix.dirname(callee.path);
    return (caller.imports || []).some((imp) => imp === calleePkgDir || imp.endsWith(`/${calleePkgDir}`) || imp.endsWith(`/${callee.index.pkg}`));
  }
  if (lang === 'kotlin') {
    if (caller.pkg && caller.pkg === callee.index.pkg) return true;
    const owner = callee.owner || callee.name;
    const fqn = callee.index.pkg ? `${callee.index.pkg}.${owner}` : owner;
    return (caller.imports || []).some((i) => i === fqn || i === `${callee.index.pkg}.*` || i.startsWith(`${fqn}.`));
  }
  if (lang === 'swift') {
    if (path.posix.dirname(caller.path) === path.posix.dirname(callee.path)) return true;
    return Boolean(callee.owner && new RegExp(`\\b${callee.owner}\\b`).test(caller.text));
  }
  if (lang === 'rust') {
    const modName = path.posix.basename(callee.path, '.rs');
    return (caller.imports || []).some((i) => i.includes(callee.name) || (callee.owner && i.includes(callee.owner)) || (modName !== 'lib' && modName !== 'mod' && i.includes(modName)));
  }
  return false;
}

module.exports = {
  POLYGLOT_EXT_RE,
  POLYGLOT_GLOBS,
  indexPolyglot,
  indexTsJs,
  indexGo,
  indexKotlin,
  indexSwift,
  indexRust,
  sameLangFamily,
  polyglotResolves,
  stripCLike,
};
