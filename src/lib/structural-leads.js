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

function scanStructuralLeads({ checkout, head = 'HEAD', parsed = [], files = null, callees = null, env = process.env }) {
  if (env.ARW_STRUCTURAL_LEADS === 'off') return [];
  const cap = envInt('ARW_MAX_STRUCTURAL_LEADS', 15);
  if (cap <= 0) return [];

  const allowed = files ? new Set(files) : null;
  const eligible = (parsed || []).filter((f) => {
    if (!f || f.binary || !f.path) return false;
    if (allowed && !allowed.has(f.path)) return false;
    return SOURCE_RE.test(f.path) && !isTestPath(f.path);
  });
  if (!eligible.length) return [];

  // Batch-read head blobs in a single git cat-file --batch call.
  const blobs = checkout ? git.readBlobs(checkout, head, eligible.map((f) => f.path)) : new Map();
  const readSrc = (rel) => {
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

  // Index nullable callees per (file, line) from callees.traitsByCall.
  const nullableAt = new Map();
  for (const t of (callees && callees.traitsByCall) || []) {
    if (!t || !t.traits || !t.traits.returns_null) continue;
    const key = `${t.file}\0${t.line}`;
    if (!nullableAt.has(key)) nullableAt.set(key, []);
    nullableAt.get(key).push(t);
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
    if (/\.(java|kt)$/.test(f.path)) {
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

      // 2. Whole-string replace/replaceAll inside a regex matcher loop (O(n^2) rescan).
      if (/\.(?:replace|replaceAll|replaceFirst)\s*\(/.test(text)) {
        const ctx = srcLines.slice(Math.max(0, line - 14), line).join('\n');
        if (/\bwhile\s*\([^)]*\.find\s*\(/.test(ctx)) {
          pushHit({
            path: f.path,
            line,
            rule: 'arw.struct.loop-string-rescan',
            message: 'Whole-string replace() inside while(matcher.find()) rescans the entire input per match (O(n^2) and may mutate unrelated occurrences)',
          });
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
      }
    }
  }

  return hits.slice(0, cap);
}

module.exports = { scanStructuralLeads, isTestPath, pythonClassScope };
