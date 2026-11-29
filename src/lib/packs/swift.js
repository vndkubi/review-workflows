'use strict';
// Built-in Swift language pack (trusted runtime).
const path = require('node:path');

module.exports = {
  id: 'swift',
  extensions: ['.swift'],
  globs: ['*.swift'],
  detect: (files) => files.some((f) => /\.swift$/i.test(f)),
  signals: [
    ['concurrency', /\b@MainActor\b|\bTask\s*\{|\bDispatchQueue\.|\bactor\s+\w+/],
    ['http', /\bURLSession\b|\bURLRequest\b/],
    ['security', /\bKeychain\b|\bSecItem(Add|CopyMatching|Update|Delete)\b/],
  ],
  viewpointRules: [],
  testPatterns: {
    isTest: (f) => /Tests?\.swift$/.test(f),
    matchByName: (src, tests) => {
      const name = path.posix.basename(src, '.swift');
      const wants = new Set([`${name}Tests.swift`, `${name}Test.swift`]);
      return tests.filter((t) => wants.has(path.posix.basename(t)));
    },
    grepGlobs: ['*.swift'],
  },
  endpoints: () => [],
};
