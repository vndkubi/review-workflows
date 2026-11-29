'use strict';
// Built-in Python language pack (trusted runtime; hashed in toolDigest).
const path = require('node:path');

const PYTHON_RE = /\.py$/;

module.exports = {
  id: 'python',
  extensions: ['.py'],
  globs: ['*.py'],
  detect: (files) => files.some((f) => PYTHON_RE.test(f)),
  signals: [
    ['http', /\brequests\.(get|post|put|delete)|\bhttpx\.|@app\.(route|get|post)|APIRouter|@router\./],
    ['messaging', /\bcelery\b|@shared_task|\.send_task\(|producer\.send|consumer\.poll/],
    ['transaction', /transaction\.atomic|session\.commit\(|\.rollback\(|@transaction/],
    ['resilience', /tenacity|backoff/i],
    ['persistence', /cursor\.execute|\.objects\.(filter|update|delete)/],
    ['concurrency', /threading\.|asyncio\.(gather|Lock)|select_for_update/],
    ['security', /permission_classes|login_required/],
  ],
  viewpointRules: [
    { id: 'CK-PY-1', lang: PYTHON_RE, lines: [/\bdef\s+\w+\(.*=\s*(\[\]|\{\}|set\(\))|\blambda\b/] },
    { id: 'CK-PY-2', lang: PYTHON_RE, lines: [/\bdatetime\b|\butcnow\b|\.now\(/] },
    { id: 'CK-PY-3', lang: PYTHON_RE, lines: [/\.objects\.|session\.query\(|\.query\(|\bselect\(/] },
  ],
  testPatterns: {
    isTest: (f) => /(^|\/)test_[^/]*\.py$/.test(f) || /_test\.py$/.test(f),
    matchByName: (src, tests) => {
      const name = path.posix.basename(src, '.py');
      const wants = new Set([`test_${name}.py`, `${name}_test.py`]);
      return tests.filter((t) => wants.has(path.posix.basename(t)));
    },
    grepGlobs: ['*.py'],
  },
  endpoints: (rawText, target) => {
    const lines = String(rawText).split('\n');
    const above = lines.slice(Math.max(0, target.start - 6), target.start).join('\n');
    const paths = [];
    for (const m of above.matchAll(/@\w+(?:\.\w+)*\.(?:get|post|put|delete|patch|route|api_route)\s*\(\s*["']([^"']+)["']/g)) paths.push(m[1]);
    return paths;
  },
};
