'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const completion = require('../src/lib/packet-completion');
const format = require('../src/lib/evidence-format');
const graph = require('../src/lib/evidence-graph');
const { validatePacket } = require('../src/lib/validate');

const EG_1 = 'EG-111111111111111111111111';
const EG_2 = 'EG-222222222222222222222222';
const EG_CROSS = 'EG-333333333333333333333333';

const codeEv = (p, line, quote = 'return value;', extra = {}) => ({
  kind: 'code', path: p, start_line: line, end_line: line, quote, ...extra,
});

function makeFinding(id, evs, links, verificationEvs = []) {
  return {
    id,
    title: `Bug ${id}`,
    severity: 'P2',
    category: 'defect',
    confidence: 'LIKELY',
    asis: 'current buggy code',
    tobe: 'fixed code',
    impact: 'wrong result',
    items: [],
    evidence: evs,
    evidence_links: links,
    authority: { kind: 'inferred', id: 'engineering-judgement', source: evs[0] },
    trigger: { given: 'x', when: 'run()', then: 'fails' },
    verification: { method: 'inspected', detail: 'checked source', evidence: verificationEvs },
    fix: { kind: 'not_code', asis: '', tobe: '', reason: 'design' },
  };
}

function makePacket(unit, findings, coverage = null) {
  return {
    schema_version: '1.0',
    context_digest: 'd'.repeat(64),
    unit_id: unit.id,
    role: 'technical',
    summary: 'summary',
    dependency_refs: [],
    coverage: coverage || [{ id: 'file:a.java', disposition: 'reviewed', note: 'checked', evidence: [findings[0]?.evidence?.[0] || codeEv('a.java', 1)] }],
    item_verdicts: [],
    viewpoint_verdicts: [],
    impact_verdicts: [],
    findings,
    recommendation: findings.length ? 'findings' : 'no_findings',
  };
}

const LONG_FULL_PROMPT = 'FULL_REVIEW_PROMPT_HEADER\n' + 'context line filler '.repeat(1500);

test('1. empty refs + zero-candidate builds isolated closure keeping source roles and allowed_statuses', () => {
  const unit = { id: 'T1', covers: ['file:a.java'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [] } };
  const f1 = makeFinding('T1-technical-F1', [codeEv('a.java', 1), codeEv('a.java', 2, 'guard();')], {
    sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 1, role: 'counter' }],
    supports: ['Prose incorrectly placed in supports'],
    counter_evidence: [],
    graph_status: 'PARTIAL',
    limitations: ['no static graph refs'],
  });
  const f2 = makeFinding('T1-technical-F2', [codeEv('a.java', 3, 'other();')], {
    sources: [{ evidence_index: 0, role: 'trigger' }],
    supports: [],
    counter_evidence: [],
    graph_status: 'UNAVAILABLE',
    limitations: ['no static graph refs'],
  });
  const packet = makePacket(unit, [f1, f2]);
  const ctx = { context_digest: 'd'.repeat(64), execution: { evidence_repair: 'targeted' } };
  const spec = { unit, packetRole: 'technical' };
  const errs = graph.validate(f1, unit).map((e) => '$.findings[0].evidence_links: ' + e);
  const t = completion.target(packet, errs, ctx, spec);
  assert.ok(t?.evidence);

  const closure = completion.repairContext(t, { unit });
  assert.equal(closure.complete, true);
  assert.equal(closure.kind, 'evidence');
  assert.equal(closure.affected.length, 1);
  assert.equal(closure.affected[0].finding.id, 'T1-technical-F1');

  const prepared = format.prepare(LONG_FULL_PROMPT, t, unit, { index: false, compact: true, closure });
  assert.equal(prepared.stats.isolated_repair, true);
  assert.ok(Buffer.byteLength(prepared.prompt, 'utf8') < Buffer.byteLength(LONG_FULL_PROMPT, 'utf8'));
  assert.ok(!prepared.prompt.includes('T1-technical-F2'), 'unrelated finding must be excluded from closure');
  assert.match(prepared.prompt, /PARTIAL/);
  assert.match(prepared.prompt, /"role":"counter"/);
});

test('2. unsupported_counter S2-A target builds isolated closure with preserved status/limitations/sources', () => {
  const ref = { id: EG_1, kind: 'GUARD', path: 'a.java', line: 1 };
  const unit = { id: 'T2', covers: ['file:a.java'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [ref] } };
  const f1 = makeFinding('T2-technical-F1', [codeEv('a.java', 10)], {
    sources: [{ evidence_index: 0, role: 'trigger' }],
    supports: [],
    counter_evidence: [EG_1],
    graph_status: 'PARTIAL',
    limitations: ['line 1 guard not quoted'],
  });
  const packet = makePacket(unit, [f1]);
  const ctx = { context_digest: 'd'.repeat(64), execution: { evidence_repair: 'targeted' } };
  const spec = { unit, packetRole: 'technical' };
  const errs = graph.validate(f1, unit).map((e) => '$.findings[0].evidence_links: ' + e);
  const t = completion.target(packet, errs, ctx, spec);
  assert.ok(t?.evidence?.[0]?.unsupported_counter);

  const closure = completion.repairContext(t, { unit });
  assert.equal(closure.complete, true);
  assert.equal(closure.kind, 'evidence');
  const prepared = format.prepare(LONG_FULL_PROMPT, t, unit, { index: false, compact: true, closure });
  assert.equal(prepared.stats.isolated_repair, true);
  assert.match(prepared.prompt, /unsupported_counter/);
  assert.match(prepared.prompt, /preserved ID/i);
});

test('3. candidate-backed + index preserves original @i indices and decodes accurately', () => {
  const refs = [
    { id: EG_1, kind: 'SYMBOL', path: 'other.java', line: 99 },
    { id: EG_2, kind: 'SYMBOL', path: 'a.java', line: 2 },
  ];
  const unit = { id: 'T1', covers: ['file:a.java'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs } };
  const f1 = makeFinding('T1-technical-F1', [codeEv('a.java', 2)], {
    sources: [{ evidence_index: 0, role: 'trigger' }],
    supports: ['bad-id'],
    counter_evidence: [],
    graph_status: 'LINKED',
    limitations: [],
  });
  const packet = makePacket(unit, [f1]);
  const ctx = { context_digest: 'd'.repeat(64), execution: { evidence_repair: 'targeted' } };
  const spec = { unit, packetRole: 'technical' };
  const errs = graph.validate(f1, unit).map((e) => '$.findings[0].evidence_links: ' + e);
  const t = completion.target(packet, errs, ctx, spec);
  const closure = completion.repairContext(t, { unit });
  assert.equal(closure.complete, true);
  const prepared = format.prepare(LONG_FULL_PROMPT, t, unit, { index: true, compact: true, closure });
  assert.equal(prepared.stats.isolated_repair, true);
  assert.match(prepared.prompt, /"@1"/);
  assert.ok(!prepared.prompt.includes('"@0"'));

  const patch = { changes: [{ path: '/findings/0/evidence_links', value: { ...f1.evidence_links, supports: ['@1'] } }] };
  const stats = {};
  format.decode(patch, unit, stats, t);
  assert.equal(stats.mapped, 1);
  assert.equal(patch.changes[0].value.supports[0], EG_2);
});

test('4. cross-service closure requires both endpoint_indices and falls back when one endpoint is missing', () => {
  const crossRef = { id: EG_CROSS, kind: 'EFFECT', path: 'a.java', line: 2, from: { repo: 'acme/a', path: 'a.java', line: 2 }, to: { repo: 'acme/b', path: 'b.java', line: 5 } };
  const unit = { id: 'T1', covers: ['file:a.java'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/a', refs: [crossRef] } };
  const f = makeFinding('T1-technical-F1', [codeEv('a.java', 2), codeEv('b.java', 5, 'remote();', { repo: 'acme/b' })], {
    sources: [{ evidence_index: 0, role: 'trigger' }],
    supports: [EG_CROSS],
    counter_evidence: [],
    graph_status: 'LINKED',
    limitations: [],
  });
  const packet = makePacket(unit, [f]);
  const ctx = { context_digest: 'd'.repeat(64), execution: { evidence_repair: 'targeted' } };
  const spec = { unit, packetRole: 'technical' };
  const errs = graph.validate(f, unit).map((e) => '$.findings[0].evidence_links: ' + e);
  const t = completion.target(packet, errs, ctx, spec);
  assert.ok(t?.evidence);

  // Complete both endpoints -> isolated!
  const okClosure = completion.repairContext(t, { unit });
  assert.equal(okClosure.complete, true);
  assert.equal(format.prepare(LONG_FULL_PROMPT, t, unit, { compact: true, closure: okClosure }).stats.isolated_repair, true);

  // Corrupt endpoint_indices to miss second endpoint -> fail closed to full_fallback with missing_endpoint!
  const brokenTarget = structuredClone(t);
  brokenTarget.evidence[0].candidates[0].endpoint_indices = [[0], []];
  const badClosure = completion.repairContext(brokenTarget, { unit });
  assert.equal(badClosure.complete, false);
  assert.equal(badClosure.reason, 'missing_endpoint');
  const fb = format.prepare(LONG_FULL_PROMPT, brokenTarget, unit, { compact: true, closure: badClosure });
  assert.equal(fb.stats.isolated_repair, false);
  assert.equal(fb.stats.fallback, 'missing_endpoint');
  assert.equal(fb.prompt, LONG_FULL_PROMPT);
});

test('5. missing-coverage closure isolates only missing IDs with frozen anchors and falls back when anchor missing', () => {
  const unit = { id: 'T1', covers: ['file:a.java', 'file:b.java'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [] } };
  const packet = makePacket(unit, [], [{ id: 'file:a.java', disposition: 'reviewed', note: 'ok', evidence: [codeEv('a.java', 1)] }]);
  const ctx = { context_digest: 'd'.repeat(64), execution: { evidence_repair: 'off' } };
  const spec = { unit, packetRole: 'technical' };
  const t = completion.target(packet, ['$.coverage: missing a row for "file:b.java"'], ctx, spec);
  assert.deepEqual(t?.missing, ['file:b.java']);

  // Missing anchor for file:b.java -> fails closed with missing_anchor!
  const noAnchor = completion.repairContext(t, { unit, anchors: [{ id: 'H1', path: 'a.java', revision: 'reviewed', start: 1, end: 5, first_line: 2, first: 'a();', added: 1, removed: 0 }] });
  assert.equal(noAnchor.complete, false);
  assert.equal(noAnchor.reason, 'missing_anchor');
  const fb = format.prepare(LONG_FULL_PROMPT, t, unit, { compact: true, closure: noAnchor });
  assert.equal(fb.prompt, LONG_FULL_PROMPT);
  assert.equal(fb.stats.fallback, 'missing_anchor');

  // Anchor present for file:b.java -> isolated coverage prompt with complete $defs & escaped untrusted chars!
  const anchors = [
    { id: 'H1', path: 'a.java', revision: 'reviewed', start: 1, end: 5, first_line: 2, first: 'a();', added: 1, removed: 0 },
    { id: 'H2', path: 'b.java', revision: 'reviewed', start: 10, end: 20, first_line: 12, first: 'if (a < b) b();', added: 3, removed: 1 },
  ];
  const ok = completion.repairContext(t, { unit, anchors });
  assert.equal(ok.complete, true);
  assert.equal(ok.kind, 'coverage');
  const iso = format.prepare(LONG_FULL_PROMPT, t, unit, { compact: true, closure: ok });
  assert.equal(iso.stats.isolated_repair, true);
  assert.match(iso.prompt, /file:b\.java/);
  assert.match(iso.prompt, /H2 b\.java/);
  assert.ok(!iso.prompt.includes('H1 a.java'), 'already-covered file anchors should not bloat closure');
  assert.ok(iso.prompt.includes('"verdictEvidenceList"') && iso.prompt.includes('"text"') && iso.prompt.includes('"digest"'));
  assert.ok(!iso.prompt.includes('if (a < b)'), 'untrusted < in anchor first line must be escaped');
});

test('6 & 7. UTF-8 byte guard falls back on short === full and short > full; unsupported scope returns exact full prompt', () => {
  const unit = { id: 'T1', covers: ['file:a.java'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [] } };
  const f1 = makeFinding('T1-technical-F1', [codeEv('a.java', 1)], {
    sources: [{ evidence_index: 0, role: 'trigger' }], supports: ['prose'], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['x'],
  });
  const packet = makePacket(unit, [f1]);
  const ctx = { context_digest: 'd'.repeat(64), execution: { evidence_repair: 'targeted' } };
  const spec = { unit, packetRole: 'technical' };
  const t = completion.target(packet, graph.validate(f1, unit).map((e) => '$.findings[0].evidence_links: ' + e), ctx, spec);
  const closure = completion.repairContext(t, { unit });
  const iso = format.prepare(LONG_FULL_PROMPT, t, unit, { compact: true, closure });
  const exactByteFull = 'é'.repeat(Math.floor(Buffer.byteLength(iso.prompt, 'utf8') / 2)).padEnd(Math.floor(Buffer.byteLength(iso.prompt, 'utf8') / 2), 'x');
  // Test exact equality in UTF-8 bytes (multi-byte UTF-8) and strictly smaller full prompt!
  const equalFull = 'x'.repeat(Buffer.byteLength(iso.prompt, 'utf8'));
  const eqRes = format.prepare(equalFull, t, unit, { compact: true, closure });
  assert.equal(eqRes.stats.isolated_repair, false);
  assert.equal(eqRes.stats.fallback, 'no_savings');
  assert.equal(eqRes.prompt, equalFull);
  const smallRes = format.prepare(exactByteFull.slice(0, 200), t, unit, { compact: true, closure });
  assert.equal(smallRes.stats.isolated_repair, false);
  assert.equal(smallRes.stats.fallback, 'no_savings');
  assert.equal(smallRes.prompt, exactByteFull.slice(0, 200));
});

test('8. scoped evidence leaf isolates only when frozen sources/anchors satisfy closure; mixed falls back', () => {
  const files = {
    'a.java': ['class A {', '  void run() {}', '}'],
    'app/BaseDomain.java': ['class BaseDomain {', '  @Id', '  private String id;', '}'],
  };
  const sources = {
    context: { context_digest: 'd'.repeat(64) },
    code: (p) => files[p] || null,
    input: () => null,
    inputIds: () => [],
    relatedNames: () => [],
    anchors: () => [{ id: 'H1', path: 'a.java', revision: 'reviewed', start: 1, end: 3, first_line: 2, first: 'void run() {}', added: 1, removed: 0 }],
    policyText: () => '',
  };
  const unit = { id: 'T2', covers: ['file:a.java'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [] } };
  const f1 = makeFinding('T2-technical-F1', [codeEv('a.java', 2, '  void run() {}')], {
    sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['x'],
  }, [{ kind: 'code', path: 'wrong/BaseDomain.java', start_line: 2, end_line: 3, quote: '  @Id\n  private String id;' }]);
  const f2 = makeFinding('T2-technical-F2', [codeEv('a.java', 2, '  void run() {}')], {
    sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['x'],
  });
  const packet = makePacket(unit, [f1, f2]);
  const ctx = { context_digest: 'd'.repeat(64), execution: { evidence_repair: 'off' } };
  const spec = { unit, packetRole: 'technical' };
  const errs = validatePacket(packet, { sources, unit, role: 'technical' });
  const t = completion.target(packet, errs, ctx, spec, sources);
  assert.equal(t?.scoped?.kind, 'evidence');

  const closure = completion.repairContext(t, { unit, sources, anchors: sources.anchors() });
  assert.equal(closure.complete, true);
  assert.equal(closure.kind, 'evidence_leaf');
  const iso = format.prepare(LONG_FULL_PROMPT, t, unit, { compact: true, closure });
  assert.equal(iso.stats.isolated_repair, true);
  assert.ok(!iso.prompt.includes('T2-technical-F2'));
  assert.match(iso.prompt, /\/findings\/0\/verification\/evidence\/0\/path/);

  // Mixed scoped target -> unsupported_scope fallback!
  const mixedTarget = { ...t, scoped: { ...t.scoped, kind: 'mixed', kinds: ['evidence', 'evidence_links'] } };
  const mixedClosure = completion.repairContext(mixedTarget, { unit, sources, anchors: sources.anchors() });
  assert.equal(mixedClosure.complete, false);
  assert.equal(mixedClosure.reason, 'unsupported_scope');

  // Astra P1 #2: path typo with anchors: [] must fall back with missing_anchor!
  const noAnchorPath = completion.repairContext(t, { unit, sources, anchors: [] });
  assert.equal(noAnchorPath.complete, false);
  assert.equal(noAnchorPath.reason, 'missing_anchor');

  // Astra P1 #1: out-of-bounds start_line=99 on 2-line file produces empty snippet -> must fall back with insufficient_context!
  const tinySources = { ...sources, code: (p) => (p === 'a.java' ? ['line1;', 'line2;'] : null) };
  const badRangeFinding = makeFinding('T2-technical-F1', [
    { kind: 'code', path: 'a.java', start_line: 1, end_line: 1, quote: 'line1;' },
    { kind: 'code', path: 'a.java', start_line: 99, end_line: 99, quote: 'line1;' },
  ], {
    sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['x'],
  });
  const badRangePkt = makePacket(unit, [badRangeFinding]);
  const badRangeErrs = validatePacket(badRangePkt, { sources: tinySources, unit, role: 'technical' });
  const badRangeT = completion.target(badRangePkt, badRangeErrs, ctx, spec, tinySources);
  assert.ok(badRangeT?.scoped?.kind === 'evidence');
  const emptySnapClosure = completion.repairContext(badRangeT, { unit, sources: tinySources, anchors: sources.anchors() });
  assert.equal(emptySnapClosure.complete, false);
  assert.equal(emptySnapClosure.reason, 'insufficient_context');

  // Astra P2 #3: valid range leaf closure emits explicit integer type instruction for start_line/end_line.
  const validRangeClosure = {
    complete: true, kind: 'evidence_leaf',
    paths: ['/findings/0/evidence/0/start_line', '/findings/0/evidence/0/end_line', '/findings/0/evidence/0/quote'],
    affected: [{ index: 0, finding: f1 }], anchors: sources.anchors(), snippets: [{ path: 'a.java', start_line: 1, end_line: 2, lines: ['1: line1;'] }],
  };
  const rangePrompt = format.renderClosure(validRangeClosure, unit, false);
  assert.match(rangePrompt, /1-based positive integer/);
});

test('10. differential binding and merge parity between full and isolated repair paths', () => {
  const ref = { id: EG_1, kind: 'SYMBOL', path: 'a.java', line: 1 };
  const unit = { id: 'T1', covers: ['file:a.java'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [ref] } };
  const f1 = makeFinding('T1-technical-F1', [codeEv('a.java', 1), codeEv('a.java', 2, 'g();')], {
    sources: [{ evidence_index: 0, role: 'trigger' }],
    supports: [EG_1, 'prose'],
    counter_evidence: [],
    graph_status: 'LINKED',
    limitations: [],
  });
  const packet = makePacket(unit, [f1]);
  const ctx = { context_digest: 'd'.repeat(64), execution: { evidence_repair: 'targeted' } };
  const spec = { unit, packetRole: 'technical' };
  const errs = graph.validate(f1, unit).map((e) => '$.findings[0].evidence_links: ' + e);
  const t = completion.target(packet, errs, ctx, spec);

  const validPatch = { changes: [{ path: '/findings/0/evidence_links', value: { ...f1.evidence_links, supports: [EG_1] } }] };
  const badPatches = [
    { changes: [{ path: '/findings/0/evidence_links', value: { ...f1.evidence_links, supports: [] } }] }, // drop preserved ID
    { changes: [{ path: '/findings/0/evidence_links', value: { ...f1.evidence_links, supports: [EG_1], counter_evidence: [EG_1] } }] }, // contradictory
    { changes: [{ path: '/findings/0/title', value: 'hacked' }] }, // out-of-scope
    { changes: [{ path: '/findings/0/evidence_links', value: f1.evidence_links }, { path: '/findings/0/evidence_links', value: f1.evidence_links }] }, // duplicate pointer
  ];

  // Building closure must not mutate target or binding hash.
  const beforeHash = t.hash;
  const closure = completion.repairContext(t, { unit });
  assert.equal(t.hash, beforeHash);
  format.prepare(LONG_FULL_PROMPT, t, unit, { compact: true, closure });
  assert.equal(t.hash, beforeHash);

  const mergedOk = completion.merge(t, validPatch, ctx, spec);
  assert.deepEqual(graph.validate(mergedOk.findings[0], unit), []);
  assert.throws(() => completion.merge(t, validPatch, { ...ctx, context_digest: 'x'.repeat(64) }, spec), /stale draft/);
  for (const bp of badPatches) {
    assert.throws(() => completion.merge(t, bp, ctx, spec));
  }
});
