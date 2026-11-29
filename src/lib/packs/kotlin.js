'use strict';
// Built-in Kotlin language pack (trusted runtime).
const path = require('node:path');

module.exports = {
  id: 'kotlin',
  extensions: ['.kt', '.kts'],
  globs: ['*.kt', '*.kts'],
  detect: (files) => files.some((f) => /\.kts?$/i.test(f)),
  signals: [
    ['concurrency', /\bsuspend\s+fun\b|\bGlobalScope\b|\bCoroutineScope\b|\bDispatchers\.\w+|\bMutex\(/],
    ['http', /\bKtor\b|@GET\(|@POST\(|@PUT\(|@DELETE\(/],
  ],
  viewpointRules: [],
  testPatterns: {
    isTest: (f) => /(Test|Tests|Spec)\.kt$/.test(f),
    matchByName: (src, tests) => {
      const ext = path.posix.extname(src);
      const name = path.posix.basename(src, ext);
      const wants = new Set([`${name}Test.kt`, `${name}Tests.kt`, `${name}Spec.kt`, `Test${name}.kt`]);
      return tests.filter((t) => wants.has(path.posix.basename(t)));
    },
    grepGlobs: ['*.kt'],
  },
  endpoints: () => [],
};
