'use strict';
const fs = require('node:fs');

// The isolation job must prove that the actual tools ran. A helper test
// mentioning Ruff, or a TAP subtest heading, is not an execution result.
const REQUIRED = [
  ['ruff', /^ok \d+ - real ruff:/i],
  ['javac', /^ok \d+ - javac: overloads\b/i],
];

function missingChecks(text) {
  const passed = text.split(/\r?\n/).filter(line => !/\s#\s*(?:SKIP|TODO)\b/i.test(line));
  return REQUIRED.filter(([, pattern]) => !passed.some(line => pattern.test(line))).map(([name]) => name);
}

const ISOLATION = /ruff/i;

function skippedIsolation(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => /#\s*SKIP\b/i.test(line) && ISOLATION.test(line));
}

function main(argv = process.argv) {
  const file = argv[2];
  const text = file ? fs.readFileSync(file, 'utf8') : fs.readFileSync(0, 'utf8');
  const skipped = skippedIsolation(text);
  const missing = missingChecks(text);
  if (!skipped.length && !missing.length) {
    console.log('isolation tests passed for ruff and javac');
    return 0;
  }
  if (missing.length) console.error('Missing passing isolation tests for ' + missing.join(', '));
  if (skipped.length) console.error('ruff tests must run in this job; these were skipped:');
  for (const line of skipped) console.error(`  ${line.trim()}`);
  return 1;
}

if (require.main === module) process.exitCode = main();

module.exports = { skippedIsolation, missingChecks, main };
