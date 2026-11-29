'use strict';
// Built-in Rust language pack (trusted runtime).
const path = require('node:path');

module.exports = {
  id: 'rust',
  extensions: ['.rs'],
  globs: ['*.rs'],
  detect: (files) => files.some((f) => /\.rs$/i.test(f)),
  signals: [
    ['concurrency', /\btokio::spawn\b|\bArc<Mutex<|\bRwLock::|\bunsafe\s*\{/],
    ['http', /\breqwest::|\baxum::|\bactix_web::/],
    ['persistence', /\bsqlx::|\bdiesel::/],
  ],
  viewpointRules: [],
  testPatterns: {
    isTest: (f) => /_test\.rs$/.test(f) || /(^|\/)tests\/[^/]+\.rs$/.test(f),
    matchByName: (src, tests) => {
      const name = path.posix.basename(src, '.rs');
      const wants = new Set([`${name}_test.rs`, `test_${name}.rs`]);
      return tests.filter((t) => wants.has(path.posix.basename(t)));
    },
    grepGlobs: ['*.rs'],
  },
  endpoints: () => [],
};
