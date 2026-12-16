'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { hunkAnchors, resolveAnchor } = require('../src/lib/anchors');
const { canonicalizeCandidate, validatePacket } = require('../src/lib/validate');
const completion = require('../src/lib/packet-completion');
const graph = require('../src/lib/evidence-graph');
const materializer = require('../src/lib/evidence-materializer');

const PACK_LINES = [
  '# Evidence pack (deterministic, built at freeze time; no model involved)',
  'base: 81a92d40cb2eb85762e27b2465c4442a8d59bfb4',
  'head: fa1a0549fffa0577389548ef4d3c979492caa8ce',
  '',
  '## Changed files (8)',
  'A app/server/appsmith-plugins/elasticSearchPlugin/plugin.properties (+5 -0) [5 lines at head] [other]',
  'A app/server/appsmith-plugins/elasticSearchPlugin/pom.xml (+132 -0) [132 lines at head] [other]',
  'A app/server/appsmith-plugins/elasticSearchPlugin/src/main/java/com/external/plugins/ElasticSearchPlugin.java (+202 -0) [202 lines at head] [java]',
  'A app/server/appsmith-plugins/elasticSearchPlugin/src/main/resources/editor.json (+45 -0) [45 lines at head] [other]',
  'A app/server/appsmith-plugins/elasticSearchPlugin/src/main/resources/form.json (+52 -0) [52 lines at head] [other]',
  'A app/server/appsmith-plugins/elasticSearchPlugin/src/test/java/com/external/plugins/ElasticSearchPluginTest.java (+206 -0) [206 lines at head] [java]',
  'M app/server/appsmith-plugins/pom.xml (+1 -0) [26 lines at head] [other]',
  'M app/server/appsmith-server/src/main/java/com/appsmith/server/migrations/DatabaseChangelog.java (+20 -2) [977 lines at head] [java]',
  '',
  '## Symbols -> referenced_in at head (cap 50 files per symbol)',
  'ElasticSearchPlugin [java] declared/changed in: app/server/appsmith-plugins/elasticSearchPlugin/src/main/java/com/external/plugins/ElasticSearchPlugin.java',
];

const EG_VALID = 'EG-aae45562a2ad3f8d31494ca6';
const RAW_HEX24 = 'aae45562a2ad3f8d31494ca6';

test('positive: resolveAnchor exact mode preserves indentation & trailing spaces and refuses blank relocation', () => {
  const patch = [
    'diff --git a/src/Foo.java b/src/Foo.java',
    '--- a/src/Foo.java',
    '+++ b/src/Foo.java',
    '@@ -1,3 +1,3 @@',
    ' class Foo {',
    '-  int a = 1;',
    '+    int a = 2;   ',
    ' }',
  ].join('\n');
  const anchors = hunkAnchors(patch);
  const lines = ['class Foo {', '    int a = 2;   ', '}'];
  const code = () => lines;

  // Legacy default trims and relocates punctuation-only line 3 -> line 2.
  const legacy = resolveAnchor('H1:2', anchors, code);
  assert.equal(legacy.evidence.quote, 'int a = 2;');
  const legacyBrace = resolveAnchor('H1:3', anchors, code);
  assert.equal(legacyBrace.evidence.start_line, 2);

  // Exact mode preserves exact leading/trailing whitespace and refuses brace relocation on explicit line.
  const exact = resolveAnchor('H1:2', anchors, code, { exact: true });
  assert.equal(exact.evidence.quote, '    int a = 2;   ');
  assert.equal(exact.evidence.start_line, 2);
  const exactBrace = resolveAnchor('H1:3', anchors, code, { exact: true });
  assert.ok(exactBrace.error, 'exact mode must refuse non-meaningful explicit line instead of relocating');
});

test('positive: materializePackQuote restores dropped trailing tags (Appsmith T2 attempt 3) and is idempotent', () => {
  const evAllDropped = {
    kind: 'input',
    path: 'evidence-pack',
    start_line: 11,
    end_line: 13,
    quote: [
      'A app/server/appsmith-plugins/elasticSearchPlugin/src/test/java/com/external/plugins/ElasticSearchPluginTest.java (+206 -0) [206 lines at head]',
      'M app/server/appsmith-plugins/pom.xml (+1 -0) [26 lines at head]',
      'M app/server/appsmith-server/src/main/java/com/appsmith/server/migrations/DatabaseChangelog.java (+20 -2) [977 lines at head]',
    ].join('\n'),
  };
  const r1 = materializer.materializePackQuote(evAllDropped, PACK_LINES);
  assert.equal(r1.applied, true);
  assert.equal(r1.rule, 'PACK_TRAILING_LANGUAGE_TAG');
  assert.equal(r1.proof.restored_lines, 3);
  assert.equal(r1.value, PACK_LINES.slice(10, 13).join('\n'));

  // Idempotent on second pass.
  const r2 = materializer.materializePackQuote({ ...evAllDropped, quote: r1.value }, PACK_LINES);
  assert.equal(r2.applied, false);

  // Partial dropped tag (only 1 of 3 lines missing tag).
  const evPartial = {
    ...evAllDropped,
    quote: [PACK_LINES[10], PACK_LINES[11].replace(/ \[other\]$/, ''), PACK_LINES[12]].join('\n'),
  };
  const r3 = materializer.materializePackQuote(evPartial, PACK_LINES);
  assert.equal(r3.applied, true);
  assert.equal(r3.proof.restored_lines, 1);
  assert.equal(r3.value, PACK_LINES.slice(10, 13).join('\n'));

  // Missing middle line (Appsmith T2 attempt 1: lines 11 & 13 without line 12) MUST be rejected.
  const evSkippedLine = {
    kind: 'input',
    path: 'evidence-pack',
    start_line: 11,
    end_line: 13,
    quote: [PACK_LINES[10], PACK_LINES[12]].join('\n'),
  };
  assert.equal(materializer.materializePackQuote(evSkippedLine, PACK_LINES).applied, false);

  // Outside ## Changed files section MUST be rejected.
  const evOutsideSection = {
    kind: 'input',
    path: 'evidence-pack',
    start_line: 16,
    end_line: 16,
    quote: PACK_LINES[15],
  };
  assert.equal(materializer.materializePackQuote(evOutsideSection, PACK_LINES).applied, false);
});

test('positive: canonicalGraphReference normalizes linked annotated EG-<24hex> at File:line', () => {
  const ref = { id: EG_VALID, kind: 'SYMBOL', path: 'app/server/ElasticSearchPlugin.java', line: 63 };
  const contract = { version: 1, mode: 'required', repo: 'acme/app', refs: [ref] };
  const refsById = new Map([[ref.id, ref]]);
  const selectedSources = [{ kind: 'code', path: 'app/server/ElasticSearchPlugin.java', start_line: 60, end_line: 66, quote: 'connect();' }];

  const res = materializer.canonicalGraphReference(
    `${EG_VALID} at ElasticSearchPlugin.java:63`,
    refsById,
    selectedSources,
    graph.linkage,
    contract
  );
  assert.equal(res.applied, true);
  assert.equal(res.value, EG_VALID);
  assert.equal(res.rule, 'ANNOTATED_GRAPH_REF');

  // Wrong line in annotation must be rejected.
  const wrongLine = materializer.canonicalGraphReference(
    `${EG_VALID} at ElasticSearchPlugin.java:99`,
    refsById,
    selectedSources,
    graph.linkage,
    contract
  );
  assert.equal(wrongLine.applied, false);

  // Multi-location ref: annotating unquoted location b.java:2 when only a.java:10 is quoted MUST be rejected.
  const multiRef = { id: EG_VALID, kind: 'CALL_PATH', locations: [{ path: 'a.java', line: 10 }, { path: 'b.java', line: 2 }] };
  const multiContract = { version: 1, mode: 'required', repo: 'acme/app', refs: [multiRef] };
  const multiSources = [{ kind: 'code', path: 'a.java', start_line: 9, end_line: 11, quote: 'call();' }];
  const wrongLocAnnot = materializer.canonicalGraphReference(
    `${EG_VALID} at b.java:2`,
    new Map([[EG_VALID, multiRef]]),
    multiSources,
    graph.linkage,
    multiContract
  );
  assert.equal(wrongLocAnnot.applied, false);
  assert.equal(wrongLocAnnot.reason, 'ANNOTATION_SOURCE_MISMATCH');
});

test('positive: resolveFrozenPath resolves unique segment suffix with exact frozen quote', () => {
  const tree = [
    'app/server/appsmith-interfaces/src/main/java/com/appsmith/external/models/BaseDomain.java',
    'app/server/appsmith-server/src/main/java/com/appsmith/server/Main.java',
  ];
  const lines = ['package com.appsmith;', '    @Id', '    private String id;'];
  const ev = {
    kind: 'code',
    path: 'external/models/BaseDomain.java',
    start_line: 2,
    end_line: 3,
    quote: '    @Id\n    private String id;',
  };
  const res = materializer.resolveFrozenPath(ev, tree, () => lines);
  assert.equal(res.applied, true);
  assert.equal(res.value, tree[0]);

  // Mid-path missing segment (Appsmith T2 com/external/models/BaseDomain.java) is NOT a valid suffix -> rejected.
  const midMissing = { ...ev, path: 'com/external/models/BaseDomain.java' };
  assert.equal(materializer.resolveFrozenPath(midMissing, tree, () => lines).applied, false);
});

// ==================== 10 MANDATORY NEGATIVE FIXTURES ====================

test('negative 1 [AMBIGUOUS_BASENAME]: refuses resolution when two files share basename even if only one matches quote', () => {
  const tree = [
    'module-a/src/main/java/com/acme/BaseDomain.java',
    'module-b/src/main/java/com/acme/BaseDomain.java',
  ];
  const ev = { kind: 'code', path: 'BaseDomain.java', start_line: 1, end_line: 1, quote: 'class BaseDomain {}' };
  const res = materializer.resolveFrozenPath(ev, tree, (p) =>
    p.startsWith('module-a/') ? ['class BaseDomain {}'] : ['class Different {}']
  );
  assert.equal(res.applied, false);
  assert.equal(res.reason, 'AMBIGUOUS_BASENAME');
});

test('negative 2 [BASE_HEAD_CONTENT_CONFLICT]: refuses path materialization when quote matches base instead of head', () => {
  const tree = ['src/main/java/com/acme/Service.java'];
  const ev = { kind: 'code', path: 'Service.java', start_line: 1, end_line: 1, quote: 'oldBaseCode();' };
  const res = materializer.resolveFrozenPath(ev, tree, (_p, rev) =>
    rev === 'base' ? ['oldBaseCode();'] : ['newHeadCode();']
  );
  assert.equal(res.applied, false);
  assert.equal(res.reason, 'BASE_HEAD_CONTENT_CONFLICT');
});

test('negative 3 [STALE_REPAIR_BINDING]: merge throws stale draft if context digest, unit, role or draft changes', () => {
  const unit = {
    id: 'T1', covers: ['file:a.js'],
    evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [{ id: EG_VALID, kind: 'SYMBOL', path: 'a.js', line: 2 }] },
  };
  const finding = {
    id: 'T1-technical-F1',
    evidence: [{ kind: 'code', path: 'a.js', start_line: 1, end_line: 2, quote: 'x();\ny();' }],
    evidence_links: { sources: [{ evidence_index: 0, role: 'trigger' }], supports: ['unknown prose'], counter_evidence: [], graph_status: 'LINKED', limitations: [] },
  };
  const packet = { findings: [finding] };
  const context = { context_digest: 'a'.repeat(64), execution: { evidence_repair: 'targeted' } };
  const spec = { unit, packetRole: 'technical' };
  const errs = graph.validate(finding, unit).map((e) => '$.findings[0].evidence_links: ' + e);
  const t = completion.target(packet, errs, context, spec);
  assert.ok(t);
  const patch = { changes: [{ path: '/findings/0/evidence_links', value: { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [EG_VALID], counter_evidence: [], graph_status: 'LINKED', limitations: [] } }] };

  assert.throws(() => completion.merge(t, patch, { ...context, context_digest: 'b'.repeat(64) }, spec), /stale draft/);
  assert.throws(() => completion.merge(t, patch, context, { ...spec, packetRole: 'business' }), /stale draft/);
  t.packet.findings[0].title = 'mutated';
  assert.throws(() => completion.merge(t, patch, context, spec), /stale draft/);
});

test('negative 4 [UNICODE_CRLF_MISMATCH]: exact materializer rejects NFC/NFD normalization and CRLF mismatches', () => {
  const nfc = 'caf\u00e9';
  const nfd = 'cafe\u0301';
  assert.equal(materializer.exactFrozenRange([nfc], 1, 1, nfd), false);
  assert.equal(materializer.exactFrozenRange(['line1', 'line2'], 1, 2, 'line1\r\nline2'), false);
  const packCrlf = {
    kind: 'input', path: 'evidence-pack', start_line: 11, end_line: 12,
    quote: `${PACK_LINES[10].replace(/ \[java\]$/, '')}\r\n${PACK_LINES[11].replace(/ \[other\]$/, '')}`,
  };
  assert.equal(materializer.materializePackQuote(packCrlf, PACK_LINES).applied, false);
});

test('negative 5 [RAW_SEMANTIC_ID]: raw 24-hex semantic ID is never coerced to EG-<id>', () => {
  const ref = { id: EG_VALID, kind: 'SYMBOL', path: 'a.js', line: 1 };
  const contract = { version: 1, mode: 'required', repo: 'acme/app', refs: [ref] };
  const refsById = new Map([[ref.id, ref]]);
  const sources = [{ kind: 'code', path: 'a.js', start_line: 1, end_line: 1, quote: 'a();' }];
  const res = materializer.canonicalGraphReference(RAW_HEX24, refsById, sources, graph.linkage, contract);
  assert.equal(res.applied, false);
});

test('negative 6 [CANDIDATE_SELF_CERTIFICATION]: canonicalizer never auto-adds matching graph.candidates to empty supports', () => {
  const ref = { id: EG_VALID, kind: 'SYMBOL', path: 'a.js', line: 1 };
  const unit = { id: 'T1', covers: ['file:a.js'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [ref] } };
  const candidate = {
    findings: [{
      id: 'T1-technical-F1',
      evidence: [{ kind: 'code', path: 'a.js', start_line: 1, end_line: 1, quote: 'a();' }],
      evidence_links: { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'LINKED', limitations: [] },
    }],
  };
  const sources = { context: { context_digest: 'a'.repeat(64) }, code: () => ['a();'], inputIds: () => [], policyText: () => '' };
  canonicalizeCandidate(candidate, sources, unit);
  assert.deepEqual(candidate.findings[0].evidence_links.supports, []);
  assert.equal(candidate.findings[0].evidence_links.graph_status, 'LINKED');
});

test('negative 7 [AUTOMATIC_GRAPH_DOWNGRADE]: runtime never auto-downgrades LINKED to UNAVAILABLE', () => {
  const ref = { id: EG_VALID, kind: 'SYMBOL', path: 'a.js', line: 10 };
  const unit = { id: 'T1', covers: ['file:a.js'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [ref] } };
  const candidate = {
    findings: [{
      id: 'T1-technical-F1',
      evidence: [{ kind: 'code', path: 'a.js', start_line: 1, end_line: 1, quote: 'a();' }],
      evidence_links: { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [EG_VALID], counter_evidence: [], graph_status: 'LINKED', limitations: [] },
    }],
  };
  const sources = { context: { context_digest: 'a'.repeat(64) }, code: () => Array(12).fill('a();'), inputIds: () => [], policyText: () => '' };
  canonicalizeCandidate(candidate, sources, unit);
  assert.equal(candidate.findings[0].evidence_links.graph_status, 'LINKED');
  assert.deepEqual(candidate.findings[0].evidence_links.supports, [EG_VALID]);
  // A07: known unsupported support with 0 candidates still returns null from target().
  const context = { context_digest: 'a'.repeat(64), execution: { evidence_repair: 'targeted' } };
  const errs = graph.validate(candidate.findings[0], unit).map((e) => '$.findings[0].evidence_links: ' + e);
  assert.equal(completion.target(candidate, errs, context, { unit, packetRole: 'technical' }), null);
});

test('negative 8 [PROSE_SILENT_ERASURE]: canonicalizer never silently strips prose from supports/counter_evidence', () => {
  const unit = { id: 'T1', covers: ['file:a.js'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [] } };
  const prose = 'The migration saves each organization sequentially without a transaction.';
  const candidate = {
    findings: [{
      id: 'T1-technical-F1',
      evidence: [{ kind: 'code', path: 'a.js', start_line: 1, end_line: 1, quote: 'save();' }],
      evidence_links: { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [prose], counter_evidence: [], graph_status: 'PARTIAL', limitations: ['no graph'] },
    }],
  };
  const sources = { context: { context_digest: 'a'.repeat(64) }, code: () => ['save();'], inputIds: () => [], policyText: () => '' };
  canonicalizeCandidate(candidate, sources, unit);
  assert.deepEqual(candidate.findings[0].evidence_links.supports, [prose]);
  assert.ok(graph.validate(candidate.findings[0], unit).some((e) => e.includes('UNKNOWN_EVIDENCE_ID')));
});

test('negative 9 [PROTECTED_FINDING_REMOVED]: scoped repair rejects dropping or renumbering sibling findings', () => {
  const unit = { id: 'T1', covers: ['file:a.js'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [] } };
  const f1 = { id: 'T1-technical-F1', title: 'F1', verification: { method: 'inspected', detail: 'd', evidence: [{ kind: 'code', path: 'bad.js', start_line: 1, end_line: 1, quote: 'a();' }] }, evidence: [{ kind: 'code', path: 'a.js', start_line: 1, end_line: 1, quote: 'a();' }] };
  const f2 = { id: 'T1-technical-F2', title: 'F2', verification: { method: 'inspected', detail: 'd', evidence: [] }, evidence: [{ kind: 'code', path: 'a.js', start_line: 1, end_line: 1, quote: 'a();' }] };
  const packet = { findings: [f1, f2] };
  const context = { context_digest: 'a'.repeat(64), execution: { evidence_repair: 'off' } };
  const spec = { unit, packetRole: 'technical' };
  const sources = { context, code: (p) => (p === 'a.js' ? ['a();'] : null), inputIds: () => [], relatedNames: () => [], policyText: () => '' };
  assert.equal(completion.target(packet, ['$.findings[0].verification.evidence[0].path: "bad.js" does not exist at head'], context, spec), null, 'missing frozen sources must fail closed');
  const t = completion.target(packet, ['$.findings[0].verification.evidence[0].path: "bad.js" does not exist at head'], context, spec, sources);
  assert.ok(t?.scoped);
  const dropped = structuredClone(packet);
  dropped.findings[0].verification.evidence[0].path = 'a.js';
  dropped.findings.pop();
  assert.throws(() => completion.scopeDelta(t, dropped), /finding count|protected/i);
});

test('negative 10 [LOCKED_CLAIM_MUTATION]: scoped repair rejects mutating title, asis, tobe or severity outside allowlist', () => {
  const unit = { id: 'T1', covers: ['file:a.js'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [] } };
  const f1 = {
    id: 'T1-technical-F1', title: 'Original title', severity: 'P2', asis: 'orig asis', tobe: 'orig tobe',
    verification: { method: 'inspected', detail: 'd', evidence: [{ kind: 'code', path: 'bad.js', start_line: 1, end_line: 1, quote: 'a();' }] },
    evidence: [{ kind: 'code', path: 'a.js', start_line: 1, end_line: 1, quote: 'a();' }],
  };
  const packet = { findings: [f1] };
  const context = { context_digest: 'a'.repeat(64), execution: { evidence_repair: 'off' } };
  const spec = { unit, packetRole: 'technical' };
  const sources = { context, code: (p) => (p === 'a.js' ? ['a();'] : null), inputIds: () => [], relatedNames: () => [], policyText: () => '' };
  const t = completion.target(packet, ['$.findings[0].verification.evidence[0].path: "bad.js" does not exist at head'], context, spec, sources);
  assert.ok(t?.scoped);
  assert.deepEqual(t.paths, ['/findings/0/verification/evidence/0/path']);

  for (const field of ['title', 'asis', 'tobe', 'severity']) {
    const mutated = structuredClone(packet);
    mutated.findings[0].verification.evidence[0].path = 'a.js';
    mutated.findings[0][field] = 'TAMPERED';
    assert.throws(() => completion.scopeDelta(t, mutated), /protected/i);
  }
  // Patch attempting to target /findings/0/title directly is rejected at merge().
  assert.throws(() => completion.merge(t, { changes: [{ path: '/findings/0/title', value: 'TAMPERED' }] }, context, spec), /invalid or duplicate repair path/);
});
