'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, scriptedExecutor } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-s2a-repair-');

const completion = require('../src/lib/packet-completion');
const graph = require('../src/lib/evidence-graph');
const integrity = require('../src/lib/evidence-integrity');
const { validatePacket, canonicalizeCandidate } = require('../src/lib/validate');
const { runModelJob } = require('../src/lib/driver');

const EG_GUARD = 'EG-4ce23cd14a4b93b4f8cc853a';
const EG_SUPPORT = 'EG-111122223333444455556666';

function makeSources(files = {}, inputs = {}) {
  return {
    context: { context_digest: 'c'.repeat(64) },
    code: (p) => files[p] || null,
    input: (id) => inputs[id] || null,
    inputIds: () => Object.keys(inputs),
    relatedNames: () => [],
    policyText: () => '- CK-TS-1: Changed behaviour has a test that fails without the change.',
  };
}

function makeFinding(id, evs, links, verificationEvs = []) {
  return {
    id,
    title: `Defect in ${id}`,
    severity: 'P2',
    category: 'defect',
    confidence: 'LIKELY',
    asis: 'current buggy code path',
    tobe: 'expected safe code path',
    impact: 'runtime failure',
    items: [],
    evidence: evs,
    evidence_links: links,
    authority: { kind: 'inferred', id: 'engineering-judgement', source: evs[0] },
    trigger: { given: 'input x', when: 'method runs', then: 'fails' },
    verification: { method: 'inspected', detail: 'checked source lines', evidence: verificationEvs },
    fix: { kind: 'not_code', asis: '', tobe: '', reason: 'design fix' },
  };
}

function makePacket(unit, findings) {
  return {
    schema_version: '1.0',
    context_digest: 'c'.repeat(64),
    unit_id: unit.id,
    role: 'technical',
    summary: 'reviewed unit',
    dependency_refs: [],
    coverage: [{ id: 'file:a.java', disposition: 'reviewed', note: 'inspected', evidence: [findings[0].evidence[0]] }],
    item_verdicts: [],
    viewpoint_verdicts: [],
    impact_verdicts: [],
    findings,
    recommendation: 'findings',
  };
}

test('Appsmith T2 attempt 2: verification path typo opens only one leaf pointer and keeps sibling findings byte-equal', () => {
  const files = {
    'a.java': ['public class A {', '  void run() {}', '}'],
    'app/BaseDomain.java': ['class BaseDomain {', '  @Id', '  private String id;', '}'],
  };
  const sources = makeSources(files);
  const unit = { id: 'T2', covers: ['file:a.java'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [] } };
  const evA = { kind: 'code', path: 'a.java', start_line: 2, end_line: 2, quote: '  void run() {}' };
  const badVerif = { kind: 'code', path: 'wrong/BaseDomain.java', start_line: 2, end_line: 3, quote: '  @Id\n  private String id;' };
  const f1 = makeFinding('T2-technical-F1', [evA], { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['no graph refs'] }, [badVerif]);
  const f2 = makeFinding('T2-technical-F2', [evA], { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['no graph refs'] });
  const packet = makePacket(unit, [f1, f2]);
  const f2Snapshot = JSON.stringify(f2);
  const context = { context_digest: 'c'.repeat(64), execution: { evidence_repair: 'off' } };
  const spec = { unit, packetRole: 'technical' };

  const errs = validatePacket(packet, { sources, unit, role: 'technical' });
  assert.equal(errs.length, 1);
  assert.match(errs[0], /findings\[0\]\.verification\.evidence\[0\]\.path/);

  const t = completion.target(packet, errs, context, spec, sources);
  assert.ok(t?.scoped);
  assert.deepEqual(t.paths, ['/findings/0/verification/evidence/0/path']);

  const merged = completion.merge(t, { changes: [{ path: '/findings/0/verification/evidence/0/path', value: 'app/BaseDomain.java' }] }, context, spec);
  assert.deepEqual(validatePacket(merged, { sources, unit, role: 'technical' }), []);
  assert.equal(JSON.stringify(merged.findings[1]), f2Snapshot, 'sibling finding must stay byte-identical');
});

test('Appsmith T2 attempt 1 (M3): unsupported counter on PARTIAL routes cleanly without breaking A07 on LINKED support', () => {
  const files = { 'a.java': Array.from({ length: 20 }, (_, i) => `int line${i + 1} = ${i + 1};`) };
  const sources = makeSources(files);
  const guardRef = { id: EG_GUARD, kind: 'GUARD', path: 'a.java', line: 1 };
  const unit = { id: 'T2', covers: ['file:a.java'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [guardRef] } };
  const evLine10 = { kind: 'code', path: 'a.java', start_line: 10, end_line: 10, quote: 'int line10 = 10;' };
  const f1 = makeFinding('T2-technical-F1', [evLine10], {
    sources: [{ evidence_index: 0, role: 'trigger' }],
    supports: [],
    counter_evidence: [EG_GUARD],
    graph_status: 'PARTIAL',
    limitations: ['guard at line 1 not quoted in finding evidence'],
  });
  const packet = makePacket(unit, [f1]);
  const context = { context_digest: 'c'.repeat(64), execution: { evidence_repair: 'targeted' } };
  const spec = { unit, packetRole: 'technical' };

  const errs = validatePacket(packet, { sources, unit, role: 'technical' });
  assert.deepEqual(errs, [`$.findings[0].evidence_links: UNSUPPORTED_GRAPH_CLAIM ${EG_GUARD}`]);

  const t = completion.target(packet, errs, context, spec, sources);
  assert.ok(t?.evidence, 'unsupported counter on PARTIAL should route to targeted evidence repair');
  assert.deepEqual(t.evidence[0].preserve.counter_evidence, [], 'unsupported counter must NOT be locked in preserve');

  const fixedLinks = { ...f1.evidence_links, counter_evidence: [] };
  const merged = completion.merge(t, { changes: [{ path: '/findings/0/evidence_links', value: fixedLinks }] }, context, spec);
  assert.deepEqual(validatePacket(merged, { sources, unit, role: 'technical' }), []);
  assert.equal(merged.findings[0].evidence_links.graph_status, 'PARTIAL');

  // Astra P1 #1: unsupported_counter must reject re-roling sources or editing limitations.
  assert.throws(() => completion.merge(t, {
    changes: [{ path: '/findings/0/evidence_links', value: { ...fixedLinks, sources: [{ evidence_index: 0, role: 'counter' }] } }],
  }, context, spec), /cannot modify sources/);
  assert.throws(() => completion.merge(t, {
    changes: [{ path: '/findings/0/evidence_links', value: { ...fixedLinks, limitations: ['tampered'] } }],
  }, context, spec), /cannot modify limitations/);

  // Astra P2 #3: duplicate IDs in supports/counter_evidence must be rejected by graph.validate and merge.
  const dupFinding = { ...f1, evidence_links: { ...f1.evidence_links, supports: [EG_GUARD, EG_GUARD], counter_evidence: [] } };
  assert.ok(graph.validate(dupFinding, unit).includes('Duplicate evidence reference'));
  assert.throws(() => completion.merge(t, {
    changes: [{ path: '/findings/0/evidence_links', value: { ...fixedLinks, counter_evidence: [EG_GUARD, EG_GUARD] } }],
  }, context, spec), /duplicate evidence reference/);

  // A07 preserved: unsupported SUPPORT on LINKED with 0 candidates MUST still return null.
  const fLinked = makeFinding('T2-technical-F1', [evLine10], {
    sources: [{ evidence_index: 0, role: 'trigger' }],
    supports: [EG_GUARD],
    counter_evidence: [],
    graph_status: 'LINKED',
    limitations: [],
  });
  const pktLinked = makePacket(unit, [fLinked]);
  const errsLinked = validatePacket(pktLinked, { sources, unit, role: 'technical' });
  assert.equal(completion.target(pktLinked, errsLinked, context, spec, sources), null);
});

test('refs: [] unknown-only repair routes cleanly and preserves PARTIAL or NOT_APPLICABLE status', () => {
  const files = { 'a.java': ['int x = 1;'] };
  const sources = makeSources(files);
  const unit = { id: 'T1', covers: ['file:a.java'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [] } };
  const ev = { kind: 'code', path: 'a.java', start_line: 1, end_line: 1, quote: 'int x = 1;' };
  const context = { context_digest: 'c'.repeat(64), execution: { evidence_repair: 'targeted' } };
  const spec = { unit, packetRole: 'technical' };

  for (const [status, lims] of [['PARTIAL', ['no graph coverage']], ['NOT_APPLICABLE', []], ['UNAVAILABLE', ['no refs']]]) {
    const f = makeFinding('T1-technical-F1', [ev], {
      sources: [{ evidence_index: 0, role: 'trigger' }],
      supports: ['Prose explanation mistakenly placed in supports'],
      counter_evidence: [],
      graph_status: status,
      limitations: lims,
    });
    const packet = makePacket(unit, [f]);
    const errs = validatePacket(packet, { sources, unit, role: 'technical' });
    const t = completion.target(packet, errs, context, spec, sources);
    assert.ok(t?.evidence, `refs:[] unknown-only with ${status} should produce evidence target`);
    const fixed = { ...f.evidence_links, supports: [] };
    const merged = completion.merge(t, { changes: [{ path: '/findings/0/evidence_links', value: fixed }] }, context, spec);
    assert.deepEqual(validatePacket(merged, { sources, unit, role: 'technical' }), []);
    assert.equal(merged.findings[0].evidence_links.graph_status, status);
    // Astra P1 #1: zero-candidate repair must reject re-roling valid sources.
    assert.throws(() => completion.merge(t, {
      changes: [{ path: '/findings/0/evidence_links', value: { ...fixed, sources: [{ evidence_index: 0, role: 'counter' }] } }],
    }, context, spec), /cannot drop or re-role a valid source link/);
  }
});

test('Astra P2 #4 & #5: scoped path repair blocks out-of-scope canonicalizer re-anchor and integrity flags LINKED->UNAVAILABLE without known IDs', () => {
  // P2 #4: END_SLACK evidence on line 9 matching line 10 must not be re-anchored during scoped path-only repair.
  const files = {
    'a.java': Array.from({ length: 12 }, (_, i) => `int val${i + 1} = ${i + 1};`),
    'app/BaseDomain.java': ['class BaseDomain {', '  @Id', '  private String id;', '}'],
  };
  const sources = makeSources(files);
  const unit = { id: 'T2', covers: ['file:a.java'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [] } };
  const evSlack = { kind: 'code', path: 'a.java', start_line: 9, end_line: 9, quote: 'int val10 = 10;' };
  const badVerif = { kind: 'code', path: 'wrong/BaseDomain.java', start_line: 2, end_line: 3, quote: '  @Id\n  private String id;' };
  const f = makeFinding('T2-technical-F1', [evSlack], { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['no graph'] }, [badVerif]);
  const packet = makePacket(unit, [f]);
  const context = { context_digest: 'c'.repeat(64), execution: { evidence_repair: 'off' } };
  const spec = { unit, packetRole: 'technical' };
  const errs = validatePacket(packet, { sources, unit, role: 'technical' });
  const t = completion.target(packet, errs, context, spec, sources);
  assert.deepEqual(t?.paths, ['/findings/0/verification/evidence/0/path']);
  const merged = completion.merge(t, { changes: [{ path: '/findings/0/verification/evidence/0/path', value: 'app/BaseDomain.java' }] }, context, spec);
  canonicalizeCandidate(merged, sources, unit, { preserveEvidence: true, allowedPaths: t.paths });
  assert.doesNotThrow(() => completion.scopeDelta(t, merged));
  assert.deepEqual(validatePacket(merged, { sources, unit, role: 'technical' }), []);

  // P2 #5: LINKED -> UNAVAILABLE emits GRAPH_STATUS_DOWNGRADED even when prior supports held only unknown IDs (before === 0).
  const before = [{
    id: 'T1-technical-F1', title: 't', asis: 'a', impact: 'i',
    evidence: [{ kind: 'code', path: 'a.java', start_line: 1, end_line: 1, quote: 'int val1 = 1;' }],
    evidence_links: { sources: [{ evidence_index: 0, role: 'trigger' }], supports: ['unknown-prose'], counter_evidence: [], graph_status: 'LINKED', limitations: [] },
  }];
  const after = [{
    ...before[0],
    evidence_links: { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['no refs'] },
  }];
  const rows = integrity.compare(before, after, unit);
  assert.ok(rows[0].diagnostics.some((d) => d.code === 'GRAPH_STATUS_DOWNGRADED'), JSON.stringify(rows[0]));
});

test('evidence-integrity detects LINKAGE_LOST when ID stays in supports after breaking its source link', () => {
  const ref = { id: EG_SUPPORT, kind: 'SYMBOL', path: 'a.java', line: 2 };
  const unit = { evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [ref] } };
  const ev1 = { kind: 'code', path: 'a.java', start_line: 1, end_line: 1, quote: 'line1();' };
  const ev2 = { kind: 'code', path: 'a.java', start_line: 2, end_line: 2, quote: 'line2();' };
  const before = [{
    id: 'T1-technical-F1', title: 't', asis: 'a', impact: 'i',
    evidence: [ev1, ev2],
    evidence_links: { sources: [{ evidence_index: 1, role: 'trigger' }], supports: [EG_SUPPORT], counter_evidence: [], graph_status: 'LINKED', limitations: [] },
  }];
  const after = [{
    ...before[0],
    evidence_links: { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [EG_SUPPORT], counter_evidence: [], graph_status: 'LINKED', limitations: [] },
  }];
  const rows = integrity.compare(before, after, unit);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].diagnostics.some((d) => d.code === 'LINKAGE_LOST'), JSON.stringify(rows[0]));
});

test('driver end-to-end: zero-call pack tag recovery and protected scoped leaf repair without losing findings', async () => {
  const packLines = [
    '# Evidence pack',
    '## Changed files (2)',
    'A src/A.java (+5 -0) [5 lines at head] [java]',
    'M pom.xml (+1 -0) [20 lines at head] [other]',
  ];
  const files = {
    'src/A.java': ['class A {', '  void run() {}', '}'],
    'src/RealHelper.java': ['class RealHelper {', '  void help() {}', '}'],
  };
  const sources = makeSources(files, { 'evidence-pack': packLines });
  const unit = { id: 'T2', covers: ['file:src/A.java'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [] } };
  const evCode = { kind: 'code', path: 'src/A.java', start_line: 2, end_line: 2, quote: '  void run() {}' };
  const evPackMissingTag = {
    kind: 'input', path: 'evidence-pack', start_line: 3, end_line: 4,
    quote: 'A src/A.java (+5 -0) [5 lines at head]\nM pom.xml (+1 -0) [20 lines at head]',
  };
  const f1 = makeFinding('T2-technical-F1', [evCode, evPackMissingTag], {
    sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['no graph'],
  });
  const pkt = { ...makePacket(unit, [f1]), coverage: [{ id: 'file:src/A.java', disposition: 'reviewed', note: 'ok', evidence: [evCode] }] };
  const context = { context_id: 's2a1', context_digest: 'c'.repeat(64), source: { checkout: '.' }, execution: { evidence_repair: 'off' } };

  // 1) Zero-call materialization accepts attempt 1 immediately without any repair call!
  let calls = 0;
  const env1 = { runDir: tmpDir('arw-s2a-d1-'), context, sources, log: () => {}, verify: () => [], receipts: {}, flushReceipts: () => {},
    executor: scriptedExecutor(() => { calls++; return JSON.stringify(pkt); }) };
  const res1 = await runModelJob(env1, {
    unit, packetRole: 'technical', label: 'T2-technical', outRel: 'packets/technical/T2.json',
    buildPrompt: () => 'prompt',
    validate: (p) => validatePacket(p, { sources, unit, role: 'technical' }),
  });
  assert.equal(res1.status, 'EXECUTED_PASS', JSON.stringify(res1.errors));
  assert.equal(calls, 1, 'evidence-pack tag drop must recover zero-call on attempt 1');

  // 2) Scoped leaf repair fixes verification path while preserving sibling finding F2 intact across retries.
  const badVerif = { kind: 'code', path: 'src/WrongHelper.java', start_line: 2, end_line: 2, quote: '  void help() {}' };
  const fBad = makeFinding('T2-technical-F1', [evCode], { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['no graph'] }, [badVerif]);
  const fGood = makeFinding('T2-technical-F2', [evCode], { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['no graph'] });
  const pkt2 = { ...makePacket(unit, [fBad, fGood]), coverage: [{ id: 'file:src/A.java', disposition: 'reviewed', note: 'ok', evidence: [evCode] }] };
  let calls2 = 0;
  const env2 = { runDir: tmpDir('arw-s2a-d2-'), context, sources, log: () => {}, verify: () => [], receipts: {}, flushReceipts: () => {},
    executor: scriptedExecutor((p, _o, idx) => {
      calls2++;
      if (idx === 0) return JSON.stringify(pkt2);
      // Attempt 2: intentionally return invalid out-of-scope patch -> must retry on SAME protected draft!
      if (idx === 1) return JSON.stringify({ changes: [{ path: '/findings/0/title', value: 'hacked' }] });
      // Attempt 3: return exact leaf fix
      return JSON.stringify({ changes: [{ path: '/findings/0/verification/evidence/0/path', value: 'src/RealHelper.java' }] });
    }) };
  const res2 = await runModelJob(env2, {
    unit, packetRole: 'technical', label: 'T2-technical', outRel: 'packets/technical/T2.json',
    buildPrompt: () => 'prompt',
    validate: (p) => validatePacket(p, { sources, unit, role: 'technical' }),
  });
  assert.equal(res2.status, 'EXECUTED_PASS', JSON.stringify(res2.errors));
  assert.equal(calls2, 3);
  assert.equal(res2.value.findings.length, 2);
  assert.equal(res2.value.findings[1].id, 'T2-technical-F2');
  assert.equal(res2.value.findings[0].verification.evidence[0].path, 'src/RealHelper.java');
});
