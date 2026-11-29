'use strict';
// Built-in Go language pack (trusted runtime).
const path = require('node:path');

module.exports = {
  id: 'go',
  extensions: ['.go'],
  globs: ['*.go'],
  detect: (files) => files.some((f) => /\.go$/i.test(f)),
  signals: [
    ['http', /\bhttp\.(Get|Post|NewRequest|HandleFunc|ListenAndServe)\b|\bgin\.Context\b|\becho\.Context\b/],
    ['concurrency', /^\s*go\s+\w|\bsync\.(Mutex|RWMutex|WaitGroup|Once|Map)\b|\bchan\s+|\batomic\./m],
    ['transaction', /\bBeginTx\(|\.Rollback\(|\.Commit\(/],
    ['persistence', /\.QueryContext\(|\.ExecContext\(|\.QueryRow\(/],
  ],
  viewpointRules: [],
  testPatterns: {
    isTest: (f) => /_test\.go$/.test(f),
    matchByName: (src, tests) => {
      const name = path.posix.basename(src, '.go');
      const dir = path.posix.dirname(src);
      return tests.filter((t) => path.posix.basename(t) === `${name}_test.go` && (dir === '.' || path.posix.dirname(t) === dir));
    },
    grepGlobs: ['*_test.go'],
  },
  endpoints: () => [],
};
