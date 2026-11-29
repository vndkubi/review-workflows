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
    asis: 'Global replacement corrupts matching values elsewhere.',
    path: 'MongoPlugin.java',
    line: 41,
    fixAsis: 'query.replace(specialArg, quotedSpecialArg);',
  });
  const clusters = findingClusters([{ finding: a, voter: 'B1/business' }, { finding: b, voter: 'V0/technical' }]);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].votes, 2);
});

// Incident (appsmith-817d146c, 29 Nov 2026): ISODate timezone truncation and
// superlinear regex backtracking both edited the same regex constant line;
// identical fix.asis alone must NOT merge unrelated defects with low semantic similarity.
test('unrelated defects editing the same regex line do not merge despite identical fix.asis', () => {
  const regexLine = 'private static final String MONGODB_SPECIAL_TYPE_INSIDE_QUOTES_REGEX_TEMPLATE = "(\\"(E\\((.*?)\\))\\")";';
  const iso = finding('B1-business-F1', {
    title: 'ISODate values with positive timezone offsets are truncated during substitution',
    asis: 'The regex omits plus signs so positive UTC offsets are dropped.',
    path: 'MongoPlugin.java',
    line: 141,
    fixAsis: regexLine,
  });
  const redos = finding('B1-technical-F2', {
    title: 'Malformed special-type text can trigger superlinear regex backtracking',
    asis: 'Nested quantifiers cause catastrophic backtracking on untrusted input.',
    path: 'MongoPlugin.java',
    line: 141,
    severity: 'P3',
    fixAsis: regexLine,
  });
  assert.equal(isDuplicate(iso, redos), false);
  const clusters = findingClusters([{ finding: iso, voter: 'B1/business' }, { finding: redos, voter: 'B1/technical' }]);
  assert.equal(clusters.length, 2);
});

// Incident (20261129-102845Z-p3-quality-luna-multi): verbatim Luna outputs on
// appsmith-817d146c (D1 ReDoS) and martian-keycloak-36880 (M4 NPE) were folded
// into unrelated P2 clusters because sameFix (sim>=0.1) and overlap (sim>=0.2)
// ignored disjoint defect classes (#performance vs formatting, #missing vs #auth).
test('verbatim Phase 3 incidents: ReDoS vs ISODate/ObjectId and NPE vs auth grant rejection stay in separate clusters', () => {
  const regexLine = 'private static final String MONGODB_SPECIAL_TYPE_INSIDE_QUOTES_REGEX_TEMPLATE = "(\\"(E\\((.*?((\\\\w|-|:|\\\\.|,|\\\\s)+).*?)?\\))\\")";';
  const redos = finding('B1-technical-F2', {
    title: 'Mongo special-type regex can backtrack heavily on unmatched values',
    asis: 'The nested quantified regex can trigger heavy backtracking on adversarial inputs.',
    path: 'MongoPlugin.java',
    line: 141,
    severity: 'P3',
    fixAsis: regexLine,
  });
  const objId = finding('B1-business-F1', {
    title: 'Single-quoted ObjectId substitutions regress to string values',
    asis: 'Single-quoted ObjectId values are no longer unwrapped as ObjectId.',
    path: 'MongoPlugin.java',
    line: 141,
    severity: 'P2',
    fixAsis: regexLine,
  });
  const iso = finding('P0-technical-F1', {
    title: 'Mongo special type substitution can truncate ISODate offsets',
    asis: 'Positive timezone offsets in ISODate are truncated by the regex character class.',
    path: 'MongoPlugin.java',
    line: 141,
    severity: 'P2',
  });
  assert.equal(isDuplicate(redos, objId), false);
  assert.equal(isDuplicate(redos, iso), false);
  const appClusters = findingClusters([
    { finding: objId, voter: 'B1/business' },
    { finding: redos, voter: 'B1/technical' },
    { finding: iso, voter: 'P0/technical' },
  ]);
  const redosCluster = appClusters.find((c) => c.members.includes('B1-technical-F2'));
  assert.deepEqual(redosCluster.members, ['B1-technical-F2']);

  const npe = finding('B2-technical-F3', {
    title: 'Disabled realm schema can leave the per-client fallback with a null resource',
    asis: 'getResourceTypeResource can return null and cause NullPointerException in findByResource.',
    path: 'ClientPermissionsV2.java',
    line: 214,
    severity: 'P3',
    fixAsis: 'Resource resource = getResourceTypeResource(session, server, type);',
  });
  const auth = finding('V0-technical-F1', {
    title: 'All-client grants are rejected by per-client authorization checks',
    asis: 'Per-client resource checks reject grants configured at the Clients resource level.',
    path: 'ClientPermissionsV2.java',
    line: 214,
    severity: 'P2',
    fixAsis: 'Resource resource = getResourceTypeResource(session, server, type);',
  });
  assert.equal(isDuplicate(npe, auth), false);
  const kcClusters = findingClusters([
    { finding: npe, voter: 'B2/technical' },
    { finding: auth, voter: 'V0/technical' },
  ]);
  assert.equal(kcClusters.length, 2);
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
