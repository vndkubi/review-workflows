'use strict';
// Incidents:
// 1. ARW-Appsmith-1181 T2: 1 graph ID mismatch -> FULL_REPAIR -> 2 broken JSONs
//    -> fresh rewrite (777,431 input tokens) -> renumbered IDs & silent loss of
//    concurrent-overwrite claim -> EXECUTED_FAIL.
// 2. Historical 4/6 technical EXECUTED_FAIL on missing viewpoint line quotes
//    (CK-OR-1, CK-NL-1, CK-DK-1) and 1/6 on fix.tobe === fix.asis.
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, scriptedExecutor } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-claim-safe-');
Object.assign(process.env, {
  ARW_EXECUTOR: 'codex',
  CODEX_OUTPUT_SCHEMA: '0',
  ARW_PACKET_COMPLETION: 'targeted',
  ARW_REPAIR_ATTEMPTS: '2',
});

const completion = require('../src/lib/packet-completion');
const { runModelJob } = require('../src/lib/driver');
const { validatePacket } = require('../src/lib/validate');
const { outputSchema } = require('../src/lib/schema');
const { prepare } = require('../src/lib/evidence-format');

const ctxDigest = 'c'.repeat(64);
const baseContext = { context_id: 'cafe01', context_digest: ctxDigest, source: { checkout: '.' }, execution: { evidence_repair: 'targeted' } };
const srcLines = [
  'function processOrder(user, amount) {',
  '  const fee = amount * 0.1;',
  '  if (amount > 100) return amount;',
  '  return amount + fee;',
  '}',
  'function save(x) { db.write(x); }',
  '// pad 7',
  '// pad 8',
  '// pad 9',
  '// pad 10',
  '// pad 11',
  'function auditLog(x) { log.write(x); }',
];
const codeEv = (line, end = line) => ({
  kind: 'code',
  path: 'src/order.js',
  start_line: line,
  end_line: end,
  quote: srcLines.slice(line - 1, end).join('\n'),
});
const makeSources = (ctx = baseContext) => ({
  context: ctx,
  code: (p) => (p === 'src/order.js' ? srcLines : null),
  inputIds: () => ['review-items'],
  policyText: () => 'CK-NL-1 null check\nCK-OR-1 ordering check\n',
  anchors: () => [],
});

function makeFinding(id, overrides = {}) {
  return {
    id,
    severity: 'P2',
    category: 'defect',
    confidence: 'LIKELY',
    title: 'Concurrent overwrite drops update',
    asis: 'db.write(x) overwrites blindly',
    tobe: 'use optimistic locking',
    impact: 'lost update',
    items: [],
    evidence: [codeEv(6)],
    authority: { kind: 'inferred', id: 'engineering-judgement', source: codeEv(6) },
    trigger: { given: 'two writers', when: 'save()', then: 'second overwrites first' },
    verification: { method: 'inspected', detail: 'checked save', evidence: [codeEv(6)] },
    fix: { kind: 'not_code', asis: '', tobe: '', reason: 'add version check' },
    ...overrides,
  };
}

function makeUnit(overrides = {}) {
  return {
    id: 'T2',
    kind: 'technical',
    hunt: false,
    covers: ['file:src/order.js'],
    roles: ['technical'],
    checks: [],
    check_sites: {},
    impacts: [],
    depends_on: [],
    ...overrides,
  };
}

function makePacket(unit, overrides = {}) {
  return {
    schema_version: '1.0',
    context_digest: ctxDigest,
    unit_id: unit.id,
    role: 'technical',
    dependency_refs: [],
    coverage: [{ id: 'file:src/order.js', disposition: 'reviewed', note: 'read order.js', evidence: [codeEv(1)] }],
    summary: 'reviewed',
    item_verdicts: [],
    viewpoint_verdicts: [],
    impact_verdicts: [],
    findings: [makeFinding(`${unit.id}-technical-F1`)],
    recommendation: 'findings',
    ...overrides,
  };
}

function runJob(unit, fn, { context = baseContext, items = [], salvage = null } = {}) {
  const sources = makeSources(context);
  const executor = scriptedExecutor(fn);
  const env = { runDir: tmpDir('arw-cs-job-'), context, executor, log: () => {}, receipts: {}, flushReceipts: () => {}, sources, verify: () => [] };
  const spec = {
    unit,
    packetRole: 'technical',
    model: 'flash',
    label: `${unit.id}-technical`,
    outRel: 't2.json',
    outputSchema: outputSchema('review', 'packet'),
    buildPrompt: (repair) => JSON.stringify({ repair }),
    validate: (p) => validatePacket(p, { sources, unit, role: 'technical', items, expectedDependencyRefs: [] }),
    ...(salvage ? { salvage } : {}),
  };
  return { env, spec, executor, run: () => runModelJob(env, spec) };
}

test('A01: broken JSON during repair never overwrites bestDraft or drops F1 from the next repair prompt', async () => {
  const unit = makeUnit();
  const badDraft = makePacket(unit, {
    findings: [makeFinding('T2-technical-F1', { confidence: 'HYPOTHESIS', severity: 'P2' })],
  });
  const goodDraft = makePacket(unit, {
    findings: [makeFinding('T2-technical-F1', { confidence: 'LIKELY', severity: 'P2' })],
  });
  const seenPrompts = [];
  const j = runJob(unit, (prompt, _opts, i) => {
    seenPrompts.push(prompt);
    if (i === 0) return JSON.stringify(badDraft);
    if (i === 1) return '{broken json from attempt 1';
    return JSON.stringify(goodDraft);
  });
  const res = await j.run();
  assert.equal(res.status, 'EXECUTED_PASS', JSON.stringify(res.errors));
  assert.equal(j.executor.calls.length, 3);
  // Attempt 2 prompt MUST still contain the preserved bestDraft with T2-technical-F1, NOT '{broken json'
  assert.ok(seenPrompts[2].includes('T2-technical-F1'), 'attempt 2 prompt must retain bestDraft finding F1');
  assert.ok(!seenPrompts[2].includes('{broken json from attempt 1'), 'broken raw output must not replace bestDraft.previous');
});

test('A02: worse rejected candidate introducing F3 does not pollute protectedIds and block a clean F1/F2 packet', async () => {
  const unit = makeUnit();
  // Attempt 0: F1, F2 with 1 error (P2 HYPOTHESIS on F1)
  const draft0 = makePacket(unit, {
    findings: [
      makeFinding('T2-technical-F1', { confidence: 'HYPOTHESIS', severity: 'P2' }),
      makeFinding('T2-technical-F2', { title: 'Duplicate plugin', evidence: [codeEv(2)], authority: { kind: 'inferred', id: 'engineering-judgement', source: codeEv(2) }, verification: { method: 'inspected', detail: 'checked', evidence: [codeEv(2)] } }),
    ],
  });
  // Attempt 1: worse candidate (3 errors) that hallucinates F3
  const worse1 = makePacket(unit, {
    findings: [
      makeFinding('T2-technical-F1', { confidence: 'HYPOTHESIS', severity: 'P2' }),
      makeFinding('T2-technical-F2', { confidence: 'HYPOTHESIS', severity: 'P1' }),
      makeFinding('T2-technical-F3', { confidence: 'HYPOTHESIS', severity: 'P1', title: 'Hallucinated F3' }),
    ],
  });
  // Attempt 2: fixes draft0 cleanly with F1 and F2 (no F3!)
  const fixed2 = makePacket(unit, {
    findings: [
      makeFinding('T2-technical-F1', { confidence: 'LIKELY', severity: 'P2' }),
      draft0.findings[1],
    ],
  });
  const j = runJob(unit, (_p, _o, i) => JSON.stringify([draft0, worse1, fixed2][i]));
  const res = await j.run();
  assert.equal(res.status, 'EXECUTED_PASS', JSON.stringify(res.errors));
  assert.deepEqual(res.value.findings.map((f) => f.id), ['T2-technical-F1', 'T2-technical-F2']);
});

test('A03: protected draft never falls through to fresh full rewrite after exhausting repairs or process failures', async () => {
  const unit = makeUnit();
  const badDraft = makePacket(unit, {
    findings: [makeFinding('T2-technical-F1', { confidence: 'HYPOTHESIS', severity: 'P2' })],
  });
  for (const mode of ['broken-json', 'process-fail']) {
    const j = runJob(unit, (_p, _o, i) => {
      if (i === 0) return JSON.stringify(badDraft);
      if (mode === 'process-fail') return { error_class: 'unknown', error_message: 'crash' };
      return '{not json';
    });
    const res = await j.run();
    assert.equal(res.status, 'INCONCLUSIVE', `${mode}: protected draft must stop as INCONCLUSIVE instead of fresh overwrite`);
    assert.equal(j.executor.calls.length, 3, `${mode}: must NOT execute 4th fresh full rewrite call`);
    const modesUsed = (j.env.receipts['t2.json'] || []).map((r) => r.mode);
    assert.ok(!modesUsed.includes('fresh'), `${mode}: no fresh rewrite allowed on protected draft, got ${modesUsed}`);
  }
});

test('A04: garbage on attempt 0 or valid draft with zero findings still allows fresh fallback', async () => {
  const unit = makeUnit();
  const cleanZero = makePacket(unit, { findings: [], recommendation: 'no_findings' });
  const j1 = runJob(unit, (_p, _o, i) => (i < 3 ? '{garbage' : JSON.stringify(cleanZero)));
  const res1 = await j1.run();
  assert.equal(res1.status, 'EXECUTED_PASS');
  assert.equal(j1.executor.calls.length, 4, 'attempt 0 garbage must still reach fresh attempt 4');

  // Zero-finding draft with broken JSON on repairs still allows fresh
  const badZero = makePacket(unit, { findings: [], recommendation: 'findings' });
  const j2 = runJob(unit, (_p, _o, i) => (i === 0 ? JSON.stringify(badZero) : i < 3 ? '{bad' : JSON.stringify(cleanZero)));
  const res2 = await j2.run();
  assert.equal(res2.status, 'EXECUTED_PASS');
  assert.equal(j2.executor.calls.length, 4, 'zero-finding draft has no findings to protect, fresh allowed');
});

test('A05: protected draft attempts mechanical salvage on clone before returning INCONCLUSIVE', async () => {
  const unit = makeUnit();
  const badCovDraft = makePacket(unit, {
    coverage: [{ id: 'file:src/order.js', disposition: 'reviewed', note: 'read', evidence: [{ kind: 'code', path: 'src/order.js', start_line: 1, end_line: 1, quote: 'wrong quote' }] }],
  });
  const salvageFn = (pkt) => {
    pkt.coverage[0].disposition = 'unverified';
    pkt.coverage[0].evidence = [];
    return ['$.coverage[0]: salvaged to unverified'];
  };
  // Attempt 0 returns draft with 1 valid finding + bad coverage quote; attempts 1 & 2 return broken JSON -> before INCONCLUSIVE, clone of bestDraft salvages cleanly!
  const j = runJob(unit, (_p, _o, i) => (i === 0 ? JSON.stringify(badCovDraft) : '{bad'), { salvage: salvageFn });
  const res = await j.run();
  assert.equal(res.status, 'EXECUTED_PASS', JSON.stringify(res.errors));
  assert.equal(j.executor.calls.length, 3, 'must salvage protected bestDraft without a 4th fresh call');
  assert.equal(res.value.coverage[0].disposition, 'unverified');
  assert.equal(res.value.findings[0].id, 'T2-technical-F1');
  const recs = j.env.receipts['t2.json'];
  assert.equal(recs.length, 3, 'must not fabricate a 4th model receipt');
  assert.equal(recs[2].output_sha256, undefined, 'failed broken-JSON attempt 3 must not claim output_sha256');
  assert.equal(recs[0].salvage_outcome?.salvaged_from_attempt, 1);
  assert.ok(/^[a-f0-9]{64}$/.test(recs[0].salvage_outcome?.output_sha256 || ''));
  assert.ok(recs[0].salvage_outcome?.changes?.length >= 1);
});

test('A06: unknown-only zero-candidate evidence_links gets scoped repair to UNAVAILABLE with limitation in normal and compact/index modes', async () => {
  const ref = { id: 'EG-1', path: 'src/order.js', line: 1 };
  const unit = makeUnit({ evidence_contract: { mode: 'required', repo: 'x/y', refs: [ref] } });
  // Finding quotes line 6 while ref is at line 1 -> candidates.length === 0, and supports has ONLY an unknown ID!
  const draft = makePacket(unit, {
    findings: [makeFinding('T2-technical-F1', {
      evidence: [codeEv(6)],
      evidence_links: {
        sources: [{ evidence_index: 0, role: 'trigger' }],
        supports: ['EG-invented'],
        counter_evidence: [],
        graph_status: 'LINKED',
        limitations: [],
      },
    })],
  });
  const sources = makeSources();
  const errs = validatePacket(draft, { sources, unit, role: 'technical', items: [], expectedDependencyRefs: [] });
  assert.ok(errs.some((e) => e.includes('UNKNOWN_EVIDENCE_ID EG-invented')));
  const spec = { unit, packetRole: 'technical' };
  const t = completion.target(draft, errs, baseContext, spec);
  assert.ok(t?.evidence, 'unknown-only zero-candidate must produce a targeted evidence repair');
  assert.equal(t.evidence[0].zero_candidate, true);

  // Must reject NOT_APPLICABLE without limitation or retaining any ID; must accept UNAVAILABLE with empty lists + concrete limitation
  const badPatch = { changes: [{ path: '/findings/0/evidence_links', value: { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'NOT_APPLICABLE', limitations: [] } }] };
  assert.throws(() => completion.merge(t, badPatch, baseContext, spec), /UNAVAILABLE|limitation/i);

  const okVal = { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['No graph reference matches line 6'] };
  const merged = completion.merge(t, { changes: [{ path: '/findings/0/evidence_links', value: okVal }] }, baseContext, spec);
  assert.deepEqual(validatePacket(merged, { sources, unit, role: 'technical', items: [], expectedDependencyRefs: [] }), []);

  // Compact / index mode must also build isolated repair prompt when zero_candidate is true
  const prep = prepare('LONG'.repeat(2000), t, unit, { index: true, compact: true });
  assert.equal(prep.stats.isolated_repair, true);
  assert.match(prep.prompt, /UNAVAILABLE/);
});

test('A07: known ID with wrong location or missing cross-service endpoint stays null (never silently erases known evidence)', () => {
  const ref = { id: 'EG-1', path: 'src/order.js', line: 1 };
  const unit = makeUnit({ evidence_contract: { mode: 'required', repo: 'x/y', refs: [ref] } });
  const draft = makePacket(unit, {
    findings: [makeFinding('T2-technical-F1', {
      evidence: [codeEv(6)], // line 6 does NOT match ref line 1, but EG-1 IS a known ref!
      evidence_links: {
        sources: [{ evidence_index: 0, role: 'trigger' }],
        supports: ['EG-1'],
        counter_evidence: [],
        graph_status: 'LINKED',
        limitations: [],
      },
    })],
  });
  const errs = validatePacket(draft, { sources: makeSources(), unit, role: 'technical', items: [], expectedDependencyRefs: [] });
  assert.ok(errs.some((e) => e.includes('UNSUPPORTED_GRAPH_CLAIM EG-1')));
  assert.equal(completion.target(draft, errs, baseContext, { unit, packetRole: 'technical' }), null);

  // Real cross-service endpoint ref missing second repo quote -> candidates.length === 0, MUST stay null!
  const crossRef = { id: 'EG-X1', path: 'src/order.js', line: 6, from: { repo: 'x/y', path: 'src/order.js', line: 6 }, to: { repo: 'x/z', path: 'src/remote.js', line: 1 } };
  const crossUnit = makeUnit({ evidence_contract: { mode: 'required', repo: 'x/y', refs: [crossRef] } });
  const crossDraft = makePacket(crossUnit, {
    findings: [makeFinding('T2-technical-F1', {
      evidence: [codeEv(6)],
      evidence_links: {
        sources: [{ evidence_index: 0, role: 'trigger' }],
        supports: ['EG-X1'],
        counter_evidence: [],
        graph_status: 'LINKED',
        limitations: [],
      },
    })],
  });
  const crossErrs = validatePacket(crossDraft, { sources: makeSources(), unit: crossUnit, role: 'technical', items: [], expectedDependencyRefs: [] });
  assert.ok(crossErrs.some((e) => e.includes('Missing cross-service quote EG-X1')));
  assert.equal(completion.target(crossDraft, crossErrs, baseContext, { unit: crossUnit, packetRole: 'technical' }), null);
});

test('A08: scoped fix patch repairs fix.tobe === fix.asis without rewriting packet and rejects out-of-scope canonicalizer evidence widening', async () => {
  const unit = makeUnit();
  const draft = makePacket(unit, {
    findings: [makeFinding('T2-technical-F1', {
      evidence: [codeEv(3)],
      authority: { kind: 'inferred', id: 'engineering-judgement', source: codeEv(3) },
      verification: { method: 'inspected', detail: 'checked', evidence: [codeEv(3)] },
      fix: { kind: 'code_change', asis: srcLines[2], tobe: srcLines[2], reason: 'use >=' },
    })],
  });
  const fixedVal = { kind: 'code_change', asis: srcLines[2], tobe: '  if (amount >= 100) return amount;', reason: 'use >=' };
  // Attempt 1 tries a fix.asis from line 12 (outside END_SLACK of line 3, within +/-15 OVERLAP_WINDOW) so canonicalizer widens findings[0].evidence -> MUST BE REJECTED by post-canonicalization scope check!
  const wideningVal = { kind: 'code_change', asis: srcLines[11], tobe: 'function auditLog(x) { log.writeSafe(x); }', reason: 'widens evidence' };
  const j = runJob(unit, (prompt, _o, i) => {
    if (i === 0) return JSON.stringify(draft);
    assert.match(prompt, /\/findings\/0\/fix/);
    if (i === 1) return JSON.stringify({ changes: [{ path: '/findings/0/fix', value: wideningVal }] });
    return JSON.stringify({ changes: [{ path: '/findings/0/fix', value: fixedVal }] });
  });
  const res = await j.run();
  assert.equal(res.status, 'EXECUTED_PASS', JSON.stringify(res.errors));
  assert.equal(j.executor.calls.length, 3);
  assert.equal(j.env.receipts['t2.json'][1].completion_mode, 'targeted');
  assert.ok(j.env.receipts['t2.json'][1].errors.some((e) => /protected|outside/i.test(e)), JSON.stringify(j.env.receipts['t2.json'][1].errors));
  assert.equal(res.value.findings[0].fix.tobe, '  if (amount >= 100) return amount;');
  assert.deepEqual(res.value.findings[0].evidence, [codeEv(3)]);
});

test('A09: scoped viewpoint_verdicts patch handles array index, locks CK-ID identity, blocks canonicalizer authority mutation, and preserves dualBacked', async () => {
  const unit = makeUnit({
    checks: ['CK-NL-1'],
    check_sites: { 'CK-NL-1': [{ path: 'src/order.js', line: 2 }] },
  });
  // Attempt 0: CK-NL-1 pass is missing changed line 2 quote (only quotes line 1)
  const draft = makePacket(unit, {
    viewpoint_verdicts: [{ viewpoint: 'CK-NL-1', verdict: 'pass', note: 'checked', evidence: [codeEv(1)] }],
    findings: [makeFinding('T2-technical-F1', { evidence: [codeEv(2)], authority: { kind: 'inferred', id: 'engineering-judgement', source: codeEv(2) }, verification: { method: 'inspected', detail: 'checked', evidence: [codeEv(2)] } })],
  });
  // 1) Swapping CK-NL-1 -> CK-OR-1 MUST fail merge
  // 2) Switching verdict to 'fail' triggers canonicalizeCandidate mutating findings[0].authority from inferred -> curated_viewpoint (outside /viewpoint_verdicts/0) -> MUST be rejected by post-canonicalization scope check!
  // 3) Supplying line 2 quote + guarantee line 1 passes cleanly!
  const jSwap = runJob(unit, (prompt, _o, i) => {
    if (i === 0) return JSON.stringify(draft);
    assert.match(prompt, /\/viewpoint_verdicts\/0/);
    if (i === 1) return JSON.stringify({ changes: [{ path: '/viewpoint_verdicts/0', value: { viewpoint: 'CK-OR-1', verdict: 'pass', note: 'swapped', evidence: [codeEv(2), codeEv(1)] } }] });
    return JSON.stringify({ changes: [{ path: '/viewpoint_verdicts/0', value: { viewpoint: 'CK-NL-1', verdict: 'pass', note: 'ok', evidence: [codeEv(2), codeEv(1)] } }] });
  });
  const resSwap = await jSwap.run();
  assert.equal(resSwap.status, 'EXECUTED_PASS', JSON.stringify(resSwap.errors));
  assert.ok(jSwap.env.receipts['t2.json'][1].errors.some((e) => /viewpoint/i.test(e)));

  const jAuth = runJob(unit, (_p, _o, i) => {
    if (i === 0) return JSON.stringify(draft);
    if (i === 1) return JSON.stringify({ changes: [{ path: '/viewpoint_verdicts/0', value: { viewpoint: 'CK-NL-1', verdict: 'fail', note: 'would mutate authority', evidence: [codeEv(2)] } }] });
    return JSON.stringify({ changes: [{ path: '/viewpoint_verdicts/0', value: { viewpoint: 'CK-NL-1', verdict: 'pass', note: 'ok', evidence: [codeEv(2), codeEv(1)] } }] });
  });
  const resAuth = await jAuth.run();
  assert.equal(resAuth.status, 'EXECUTED_PASS', JSON.stringify(resAuth.errors));
  assert.equal(resAuth.value.findings[0].authority.kind, 'inferred', 'canonicalizer must not mutate finding authority outside scoped patch');

  // Verify dualBacked requirement finding allows fail verdict without mutating findings!
  const reqUnit = makeUnit({ covers: ['file:src/order.js', 'I1'], checks: ['CK-NL-1'], check_sites: { 'CK-NL-1': [{ path: 'src/order.js', line: 2 }] } });
  const reqDraft = makePacket(reqUnit, {
    viewpoint_verdicts: [{ viewpoint: 'CK-NL-1', verdict: 'pass', note: 'missing site', evidence: [codeEv(1)] }],
    findings: [makeFinding('T2-technical-F1', {
      items: ['I1'],
      evidence: [codeEv(2)],
      authority: { kind: 'requirement', id: 'I1', source: { kind: 'input', path: 'review-items', start_line: 1, end_line: 1, quote: 'req' } },
      verification: { method: 'inspected', detail: 'checked', evidence: [codeEv(2)] },
    })],
  });
  const reqSources = { ...makeSources(), input: () => ['req'] };
  const reqExec = scriptedExecutor((_p, _o, i) => (
    i === 0
      ? JSON.stringify(reqDraft)
      : JSON.stringify({ changes: [{ path: '/viewpoint_verdicts/0', value: { viewpoint: 'CK-NL-1', verdict: 'fail', note: 'covered by I1', evidence: [codeEv(2)] } }] })
  ));
  const reqEnv = { runDir: tmpDir('arw-dual-'), context: baseContext, executor: reqExec, log: () => {}, receipts: {}, flushReceipts: () => {}, sources: reqSources, verify: () => [] };
  const reqRes = await runModelJob(reqEnv, {
    unit: reqUnit,
    packetRole: 'technical',
    model: 'flash',
    label: 'T2-technical',
    outRel: 't2.json',
    outputSchema: outputSchema('review', 'packet'),
    buildPrompt: (r) => JSON.stringify({ r }),
    validate: (p) => validatePacket(p, { sources: reqSources, unit: reqUnit, role: 'technical', items: [{ id: 'I1', kind: 'rule' }], expectedDependencyRefs: [] }),
  });
  assert.equal(reqRes.status, 'EXECUTED_PASS', JSON.stringify(reqRes.errors));
  assert.equal(reqRes.value.viewpoint_verdicts[0].verdict, 'fail');
  assert.equal(reqRes.value.findings[0].authority.kind, 'requirement');
});

test('A10: invalid path, duplicate path, stale hash, malformed value, and second invalid scoped patch retry on same protected draft', async () => {
  const unit = makeUnit();
  const draft = makePacket(unit, {
    findings: [makeFinding('T2-technical-F1', {
      evidence: [codeEv(3)],
      authority: { kind: 'inferred', id: 'engineering-judgement', source: codeEv(3) },
      verification: { method: 'inspected', detail: 'checked', evidence: [codeEv(3)] },
      fix: { kind: 'code_change', asis: srcLines[2], tobe: srcLines[2], reason: 'use >=' },
    })],
  });
  // Direct completion.merge checks: duplicate path, stale hash, malformed replacement
  const errs = validatePacket(draft, { sources: makeSources(), unit, role: 'technical', items: [], expectedDependencyRefs: [] });
  const t = completion.target(draft, errs, baseContext, { unit, packetRole: 'technical' });
  const okFix = { kind: 'code_change', asis: srcLines[2], tobe: '  if (amount >= 100) return amount;', reason: 'use >=' };
  assert.throws(() => completion.merge(t, { changes: [{ path: '/findings/0/fix', value: okFix }, { path: '/findings/0/fix', value: okFix }] }, baseContext, { unit, packetRole: 'technical' }), /duplicate|invalid/i);
  assert.throws(() => completion.merge(t, { changes: [{ path: '/findings/0/fix', value: okFix }] }, { ...baseContext, context_digest: 'd'.repeat(64) }, { unit, packetRole: 'technical' }), /stale draft/i);
  assert.throws(() => completion.merge(t, { changes: [{ path: '/findings/0/fix', value: null }] }, baseContext, { unit, packetRole: 'technical' }), /invalid/i);

  const j = runJob(unit, (prompt, _o, i) => {
    if (i === 0) return JSON.stringify(draft);
    assert.match(prompt, /TARGETED COMPLETION/);
    if (i === 1) return JSON.stringify({ changes: [{ path: '/findings/0/title', value: 'hacked' }] });
    return JSON.stringify({ changes: [{ path: '/findings/0/fix', value: { kind: 'code_change', asis: srcLines[2], tobe: srcLines[2], reason: 'still identical' } }] });
  });
  const res = await j.run();
  assert.equal(res.status, 'INCONCLUSIVE');
  assert.equal(j.executor.calls.length, 3, 'must stay in targeted mode on protected draft and stop without fresh rewrite');
  assert.equal(j.env.receipts['t2.json'][1].completion_mode, 'targeted');
  assert.equal(j.env.receipts['t2.json'][2].completion_mode, 'targeted');
});

test('A11: H1 claimIntegrity detects renumbering, same-ID CLAIM_CHANGED, lost claims, 1-to-many/many-to-1 ambiguity, and sanitizes untrusted IDs', () => {
  assert.equal(typeof completion.claimIntegrity, 'function', 'completion.claimIntegrity must exist');
  const fOverwrite = makeFinding('T2-technical-F1', {
    title: 'Concurrent overwrite drops update',
    evidence: [codeEv(6)],
    authority: { kind: 'inferred', id: 'engineering-judgement', source: codeEv(6) },
  });
  const fDupPlugin = makeFinding('T2-technical-F2', {
    title: 'Duplicate plugin registration fails',
    evidence: [codeEv(2)],
    authority: { kind: 'curated_viewpoint', id: 'CK-OR-1', source: codeEv(2) },
  });
  const fMigTest = makeFinding('T2-technical-F3', {
    title: 'Missing migration regression test',
    evidence: [codeEv(4)],
    authority: { kind: 'inferred', id: 'engineering-judgement', source: codeEv(4) },
  });

  // Exact T2 incident: F1 (overwrite) vanished, F2 (duplicate plugin) renumbered into F1, F3 replaced!
  const afterT2 = [
    { ...fDupPlugin, id: 'T2-technical-F1' },
    { ...fMigTest, id: 'T2-technical-F2', title: 'Missing regression test' },
  ];
  const rep = completion.claimIntegrity([fOverwrite, fDupPlugin, fMigTest], afterT2);
  assert.ok(rep.lost_claims.some((c) => c.before_id === 'T2-technical-F1'), 'must detect F1 concurrent overwrite lost: ' + JSON.stringify(rep));
  assert.ok(rep.renumbered.some((c) => c.before_id === 'T2-technical-F2' && c.after_id === 'T2-technical-F1'), 'must detect F2->F1 renumbering: ' + JSON.stringify(rep));
  assert.ok(rep.warnings.includes('CLAIM_LOST'));
  assert.ok(rep.warnings.includes('CLAIM_RENUMBERED'));

  // Direct same-ID CLAIM_CHANGED assertion (same F1 ID, completely different location & topic)
  const shifted = completion.claimIntegrity([fOverwrite], [{ ...fDupPlugin, id: 'T2-technical-F1' }]);
  assert.ok(shifted.claim_changed.some((c) => c.id === 'T2-technical-F1'), 'must report same-ID CLAIM_CHANGED: ' + JSON.stringify(shifted));
  assert.ok(shifted.warnings.includes('CLAIM_CHANGED'));

  // Many-to-1 ambiguity -> UNKNOWN_RELATION
  const ambBefore = [
    makeFinding('T2-technical-F1', { title: 'Issue alpha', evidence: [codeEv(2)] }),
    makeFinding('T2-technical-F2', { title: 'Issue beta', evidence: [codeEv(2)] }),
  ];
  const ambAfter = [makeFinding('T2-technical-F9', { title: 'Issue gamma', evidence: [codeEv(2)] })];
  const amb = completion.claimIntegrity(ambBefore, ambAfter);
  assert.ok(amb.unknown_relation.length >= 1, 'many-to-1 must produce UNKNOWN_RELATION: ' + JSON.stringify(amb));

  // 1-to-many ambiguity -> UNKNOWN_RELATION
  const ambOneToMany = completion.claimIntegrity(
    [makeFinding('T2-technical-F1', { title: 'Issue alpha', evidence: [codeEv(2)] })],
    [makeFinding('T2-technical-F8', { title: 'Issue beta', evidence: [codeEv(2)] }), makeFinding('T2-technical-F9', { title: 'Issue gamma', evidence: [codeEv(2)] })],
  );
  assert.ok(ambOneToMany.unknown_relation.length >= 1, '1-to-many must produce UNKNOWN_RELATION: ' + JSON.stringify(ambOneToMany));

  // Sanitization: arbitrary untrusted model ID text must never leak into claim_integrity receipt
  const untrusted = completion.claimIntegrity(
    [makeFinding('PRIVATE-MARKER-SECRET', { evidence: [codeEv(6)] })],
    [],
  );
  assert.ok(!JSON.stringify(untrusted).includes('PRIVATE-MARKER-SECRET'), 'untrusted finding ID must be sanitized');
});

test('A12: malformed draft with invalid severity still protects F1 from an empty repair packet', async () => {
  const unit = makeUnit();
  const malformedDraft = makePacket(unit, {
    findings: [makeFinding('T2-technical-F1', { severity: 'BAD' })],
  });
  const emptyPacket = makePacket(unit, { findings: [], recommendation: 'no_findings' });
  const j = runJob(unit, (_p, _o, i) => (i === 0 ? JSON.stringify(malformedDraft) : JSON.stringify(emptyPacket)));
  const res = await j.run();
  assert.notEqual(res.status, 'EXECUTED_PASS', 'empty repair must NOT pass when malformed attempt 0 had protected F1');
  assert.equal(j.executor.calls.length, 3, 'must stop without fresh rewrite dropping F1');
});

test('A13: malformed draft missing summary -> broken JSON -> empty packet never reaches fresh and accepts 0 findings', async () => {
  const unit = makeUnit();
  const missingSummary = makePacket(unit, { summary: undefined });
  const emptyPacket = makePacket(unit, { findings: [], recommendation: 'no_findings' });
  const j = runJob(unit, (_p, _o, i) => {
    if (i === 0) return JSON.stringify(missingSummary);
    if (i === 1) return '{broken';
    return JSON.stringify(emptyPacket);
  });
  const res = await j.run();
  assert.notEqual(res.status, 'EXECUTED_PASS', 'must not accept empty packet after losing F1');
  assert.equal(j.executor.calls.length, 3, 'must never run fresh rewrite that accepts 0 findings');
});

test('A14: malformed candidate on repair never replaces a cleaner bestDraft in the next repair prompt', async () => {
  const unit = makeUnit();
  const cleanish0 = makePacket(unit, {
    findings: [makeFinding('T2-technical-F1', { title: 'CLEAN_BEST_DRAFT_TITLE', confidence: 'HYPOTHESIS', severity: 'P2' })],
  });
  const malformed1 = makePacket(unit, {
    findings: [makeFinding('T2-technical-F1', { title: 'MALFORMED_DRAFT_TITLE_NEVER_IN_PROMPT', severity: 'BAD_SEVERITY_TOKEN' })],
  });
  const fixed2 = makePacket(unit, {
    findings: [makeFinding('T2-technical-F1', { title: 'CLEAN_BEST_DRAFT_TITLE', confidence: 'LIKELY', severity: 'P2' })],
  });
  const promptsSeen = [];
  const j = runJob(unit, (prompt, _o, i) => {
    promptsSeen.push(prompt);
    return JSON.stringify([cleanish0, malformed1, fixed2][i]);
  });
  const res = await j.run();
  assert.equal(res.status, 'EXECUTED_PASS', JSON.stringify(res.errors));
  assert.ok(!promptsSeen[2].includes('MALFORMED_DRAFT_TITLE_NEVER_IN_PROMPT'), 'malformed repair candidate must not replace bestDraft in attempt 2 prompt');
  assert.ok(promptsSeen[2].includes('CLEAN_BEST_DRAFT_TITLE'), 'attempt 2 prompt must retain cleaner bestDraft');
});

test('A15: promoting a better draft expands protectedIds and claim_integrity baseline to include newly promoted findings', async () => {
  const unit = makeUnit();
  // Attempt 0: F1 only with 2 errors (HYPOTHESIS + fix.tobe === fix.asis)
  const draft0 = makePacket(unit, {
    findings: [makeFinding('T2-technical-F1', {
      confidence: 'HYPOTHESIS',
      severity: 'P2',
      fix: { kind: 'code_change', asis: srcLines[2], tobe: srcLines[2], reason: 'same' },
    })],
  });
  // Attempt 1: F1 (1 error: HYPOTHESIS) + valid F2 (different line) -> strictly fewer errors (1 < 2) -> PROMOTED to bestDraft!
  const promoted1 = makePacket(unit, {
    findings: [
      makeFinding('T2-technical-F1', { confidence: 'HYPOTHESIS', severity: 'P2' }),
      makeFinding('T2-technical-F2', {
        title: 'Second distinct finding on line 6',
        evidence: [codeEv(6)],
        authority: { kind: 'inferred', id: 'engineering-judgement', source: codeEv(6) },
        fix: { kind: 'code_change', asis: srcLines[5], tobe: '  return base * (1 - rate);', reason: 'guard' },
      }),
    ],
  });
  // Attempt 2: fixes F1 cleanly (0 errors) but silently DROPS newly promoted F2!
  const dropped2 = makePacket(unit, {
    findings: [makeFinding('T2-technical-F1', { confidence: 'LIKELY', severity: 'P2' })],
  });
  const j = runJob(unit, (_p, _o, i) => JSON.stringify([draft0, promoted1, dropped2][i]));
  const res = await j.run();
  assert.notEqual(res.status, 'EXECUTED_PASS', 'must NOT accept packet that silently dropped promoted F2');
  const rec2 = j.env.receipts['t2.json'][2];
  assert.ok(rec2.errors?.some((e) => /lost an existing finding/i.test(e)), JSON.stringify(rec2));
  assert.ok(rec2.claim_integrity?.lost_claims?.some((c) => c.before_id === 'T2-technical-F2'), 'claim_integrity baseline must track promoted F2: ' + JSON.stringify(rec2.claim_integrity));
});

test('A16: protected salvage after an earlier network retry attaches salvage_outcome to the exact draft receipt', async () => {
  const unit = makeUnit();
  const badCovDraft = makePacket(unit, {
    coverage: [{ id: 'file:src/order.js', disposition: 'reviewed', note: 'read', evidence: [{ kind: 'code', path: 'src/order.js', start_line: 1, end_line: 1, quote: 'wrong quote' }] }],
  });
  const salvageFn = (pkt) => {
    pkt.coverage[0].disposition = 'unverified';
    pkt.coverage[0].evidence = [];
    return ['$.coverage[0]: salvaged to unverified'];
  };
  // Call 0: attempt 1 network failure (no output); Call 1: attempt 1 retry succeeds with badCovDraft; Calls 2 & 3: broken JSON -> salvage!
  const j = runJob(unit, (_p, _o, i) => {
    if (i === 0) return { ok: false, output: null, error_class: 'network', error_message: 'transient disconnect' };
    if (i === 1) return JSON.stringify(badCovDraft);
    return '{bad';
  }, { salvage: salvageFn });
  const res = await j.run();
  assert.equal(res.status, 'EXECUTED_PASS', JSON.stringify(res.errors));
  const recs = j.env.receipts['t2.json'];
  assert.equal(recs.length, 4);
  assert.equal(recs[0].error_class, 'network');
  assert.equal(recs[0].salvage_outcome, undefined, 'failed network receipt with null output must NOT receive salvage_outcome');
  assert.ok(recs[1].output_bytes > 0);
  assert.equal(recs[1].salvage_outcome?.salvaged_from_attempt, 1, 'exact receipt that produced bestDraft must receive salvage_outcome');
  assert.ok(/^[a-f0-9]{64}$/.test(recs[1].salvage_outcome?.output_sha256 || ''));
});
