'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { findingClusters, isDuplicate, jaccard } = require('../src/lib/cluster');
const semantic = require('../src/lib/semantic');

function finding(id, { title, asis = '', path = 'MongoPlugin.java', line = 10, severity = 'P2', fixAsis = '' }) {
  return {
    id,
    severity,
    title,
    asis,
    tobe: 'fixed',
    evidence: [{ kind: 'code', path, start_line: line, end_line: line + 1, quote: 'x' }],
    fix: fixAsis ? { kind: 'code_change', asis: fixAsis, tobe: 'fixed()', reason: 'fix' } : { kind: 'not_code', asis: '', tobe: '', reason: 'n/a' },
  };
}

test('cluster and semantic load cleanly without a require cycle and share jaccard', () => {
  assert.equal(jaccard, semantic.jaccard);
  assert.equal(jaccard(new Set(['a', 'b']), new Set(['b', 'c'])), 1 / 3);
});

test('concept similarity merges rephrased findings on overlapping spans from different voters', () => {
  const a = finding('B1-business-F1', {
    title: 'Discount cutoff rejects exact threshold value',
    asis: 'The limit check uses strict comparison instead of inclusive border.',
    path: 'Discount.java',
    line: 20,
  });
  const b = finding('V0-technical-F1', {
    title: 'Off by one boundary condition at exact edge',
    asis: 'Exclusive check drops exact cutoff.',
    path: 'Discount.java',
    line: 21,
  });
  assert.equal(isDuplicate(a, b), true);
  const clusters = findingClusters([{ finding: a, voter: 'B1/business' }, { finding: b, voter: 'V0/technical' }]);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].votes, 2);
});

test('fix codeTokens overlap merges rephrased findings targeting the same code change', () => {
  const a = finding('B1-business-F2', {
    title: 'Argument quote replacement mutates unrelated values',
    asis: 'String replace rewrites every matching value in the query.',
    path: 'MongoPlugin.java',
    line: 40,
    fixAsis: 'query.replace(specialArg, quotedSpecialArg)',
  });
  const b = finding('V0-technical-F1', {
    title: 'MongoDB sanitization rewrites text globally',
    asis: 'Global substitution corrupts identical tokens elsewhere.',
    path: 'MongoPlugin.java',
    line: 41,
    fixAsis: 'query.replace(specialArg, quotedSpecialArg);',
  });
  const clusters = findingClusters([{ finding: a, voter: 'B1/business' }, { finding: b, voter: 'V0/technical' }]);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].votes, 2);
});

test('two distinct findings from the same voter are never folded into one cluster', () => {
  const a = finding('B1-business-F1', { title: 'Missing null guard on customer', asis: 'NPE when null', line: 10 });
  const b = finding('B1-business-F2', { title: 'SQL injection via string concatenation', asis: 'Concatenated query', line: 11 });
  const c = finding('V0-technical-F1', { title: 'Null check missing and SQL injection', asis: 'null and concatenation', line: 10 });
  const clusters = findingClusters([
    { finding: a, voter: 'B1/business' },
    { finding: b, voter: 'B1/business' },
    { finding: c, voter: 'V0/technical' },
  ]);
  for (const cl of clusters) {
    assert.ok(!(cl.members.includes('B1-business-F1') && cl.members.includes('B1-business-F2')));
  }
});
