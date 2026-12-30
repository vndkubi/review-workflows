'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.ARW_RUNS_DIR = require('./helpers').tmpDir('arw-authority-');
process.env.ARW_RUNTIME_GROUNDER = 'on';
const { canonicalizeCandidate, validateEvidence } = require('../src/lib/validate');

// A Luna packet cited the old sum without specifying base. Matching shared
// identifiers replaced its return statement with unrelated lines at head.
const base = [
  '// Uncached input tokens are split into three disjoint buckets: planning, initial and repair.',
  '// Return the sum of all three counts, including repair tokens even when initial input is zero.',
  'exports.uncachedInput = function uncachedInput(tally) {',
  '  const subtotal = tally.planning + tally.initial;',
  '  return subtotal + tally.repair;',
  '};',
];
const head = base.map(line => line.replace(' + tally.repair', ''));
const sources = { code: (path, rev) => path === 'spend.js' ? (rev === 'base' ? base : head) : null };
const citation = { kind: 'code', path: 'spend.js', start_line: 1, end_line: 4, quote: base.slice(1, 5).join('\n') };

function canonical(source) {
  const authority = { kind: 'inferred', id: 'engineering-judgement', source: { ...source } };
  canonicalizeCandidate({ findings: [{ authority, evidence: [] }] }, sources);
  return authority.source;
}

test('a finding cannot acquire a different authority quote through token overlap', () => {
  for (const invalid of [citation, { ...citation, revision: 'base', quote: head.slice(1, 5).join('\n') }]) {
    const result = canonical(invalid);
    assert.deepEqual(result, invalid);
    assert.match(validateEvidence(result, sources, 'authority.source').join(' '), /quote not found/);
  }
});

test('authority text on the selected revision can still move to its unique lines', () => {
  for (const valid of [{ ...citation, revision: 'base' }, { ...citation, quote: head.slice(1, 5).join('\n') }]) {
    const result = canonical(valid);
    assert.deepEqual(result, { ...valid, start_line: 2, end_line: 5 });
    assert.deepEqual(validateEvidence(result, sources, 'authority.source'), []);
    assert.deepEqual(canonical(result), result);
  }
});
