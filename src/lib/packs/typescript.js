'use strict';
// Built-in TypeScript / JavaScript language pack (trusted runtime).
const path = require('node:path');

const TS_EXT_RE = /\.(tsx?|jsx?|mjs|cjs)$/i;

module.exports = {
  id: 'typescript',
  extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'],
  globs: ['*.ts', '*.tsx', '*.js', '*.jsx', '*.mjs', '*.cjs'],
  detect: (files) => files.some((f) => TS_EXT_RE.test(f)),
  signals: [
    ['http', /\bfetch\(|\baxios\.|\b(app|router)\.(get|post|put|patch|delete)\(|@(Get|Post|Put|Delete|Patch)\(/],
    ['concurrency', /\bPromise\.(all|race|allSettled)\b|\bsetInterval\(|\bWorker\(/],
    ['security', /dangerouslySetInnerHTML|\binnerHTML\s*=|\beval\(|\bnew Function\(|\bchild_process\b/],
  ],
  viewpointRules: [],
  testPatterns: {
    isTest: (f) => /\.(test|spec)\.[jt]sx?$/.test(f) || /(^|\/)__tests__\//.test(f),
    matchByName: (src, tests) => {
      const ext = path.posix.extname(src);
      const name = path.posix.basename(src, ext);
      const wants = new Set([`${name}.test.ts`, `${name}.spec.ts`, `${name}.test.tsx`, `${name}.spec.tsx`, `${name}.test.js`, `${name}.spec.js`, `${name}.test.jsx`, `${name}.spec.jsx`]);
      return tests.filter((t) => wants.has(path.posix.basename(t)));
    },
    grepGlobs: ['*.ts', '*.tsx', '*.js', '*.jsx'],
  },
  endpoints: (rawText, target) => {
    const lines = String(rawText).split('\n');
    const window = lines.slice(Math.max(0, target.start - 4), Math.min(lines.length, target.start + 1)).join('\n');
    const paths = [];
    for (const m of window.matchAll(/\b(?:app|router)\.(?:get|post|put|patch|delete|all)\s*\(\s*['"]([^'"]+)['"]/g)) paths.push(m[1]);
    for (const m of window.matchAll(/@(?:Get|Post|Put|Delete|Patch)\s*\(\s*['"]([^'"]+)['"]/g)) paths.push(m[1]);
    return paths;
  },
};
