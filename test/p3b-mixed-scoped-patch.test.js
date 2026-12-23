'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const completion = require('../src/lib/packet-completion');
const { validatePacket } = require('../src/lib/validate');
const { runModelJob } = require('../src/lib/driver');
const { tmpDir, scriptedExecutor } = require('./helpers');
const { ensureDir, writeJsonAtomic } = require('../src/lib/util');
const path = require('node:path');

const ctxDigest = 'c'.repeat(64);
const ref1 = { id: 'EG-1001', kind: 'CALL_PATH', path: 'src/App.java', line: 2 };
const ref2 = { id: 'EG-1002', kind: 'GUARD', path: 'src/App.java', line: 3 };
const unit = {
  id: 'T1',
  kind: 'viewpoint',
  hunt: true,
  checks: [],
  impacts: [],
  depends_on: [],
  covers: ['viewpoint:V0', 'file:src/App.java'],
  roles: ['technical'],
  evidence_contract: { version: 1, mode: 'required', repo: 'o/r', refs: [ref1, ref2] },
};
const contextOff = {
  context_id: 'ctx1',
  context_digest: ctxDigest,
  source: { checkout: '.' },
  execution: { packet_completion: 'targeted', evidence_repair: 'off' },
};
const spec = { unit, packetRole: 'technical' };

const srcLines = [
  'class App {',
  '  String buildUri(boolean tls) { return tls ? "rediss://" : "redis://"; }',
  '  void connect(String uri) { connectRaw(uri); }',
  '  void close() { cleanup(); }',
  '  boolean isTls() { return true; }',
  '}',
];
const sources = {
  context: contextOff,
  code: () => srcLines,
  inputIds: () => [],
  policyText: () => '',
};

const codeEv = (line) => ({ kind: 'code', path: 'src/App.java', start_line: line, end_line: line, quote: srcLines[line - 1] });

function makeFinding(n, { fixSame = false, evLinks, extraEv = [] }) {
  return {
    id: `T1-technical-F${n}`,
    severity: 'P2',
    confidence: 'LIKELY',
    title: `Bug number ${n} in connection setup`,
    asis: `Old behavior ${n}`,
    tobe: `Expected behavior ${n}`,
    impact: `Runtime error ${n}`,
    items: [],
    authority: { kind: 'inferred', id: 'engineering-judgement', source: codeEv(2) },
    trigger: { given: 'tls enabled', when: 'creating datasource', then: 'uses wrong scheme' },
    verification: { method: 'inspected', detail: 'checked uri builder', evidence: [] },
    evidence: [codeEv(2), codeEv(3), codeEv(4), ...extraEv],
    evidence_links: evLinks,
    fix: {
      kind: 'code_change',
      asis: 'connectRaw(uri);',
      tobe: fixSame ? 'connectRaw(uri);' : 'connectTls(uri);',
      reason: `Fix bug ${n}`,
    },
  };
}

// Synthetic fixture reproducing the exact 3-finding, 7-diagnostic structure of
// Phase 1D appsmith-clean-7086d6a9 T1-technical-1.
function makeIncidentDraft() {
  const f1 = makeFinding(1, {
    fixSame: true,
    evLinks: {
      sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 3, role: 'impact' }],
      supports: [],
      counter_evidence: [],
      graph_status: 'UNAVAILABLE',
      limitations: ['no matching graph ref for auth check'],
    },
  });
  const f2 = makeFinding(2, {
    fixSame: true,
    evLinks: {
      sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 3, role: 'impact' }],
      supports: [],
      counter_evidence: [],
      graph_status: 'UNAVAILABLE',
      limitations: ['no matching graph ref for pool config'],
    },
  });
  const f3 = makeFinding(3, {
    fixSame: false,
    extraEv: [codeEv(1), codeEv(5)],
    evLinks: {
      sources: [
        { evidence_index: 0, role: 'trigger' },
        { evidence_index: 1, role: 'trigger' },
        { evidence_index: 2, role: 'impact' },
        { evidence_index: 3, role: 'counter' },
        { evidence_index: 4, role: 'counter' },
        { evidence_index: 5, role: 'requirement' },
      ],
      supports: ['The utility test verifies true-to-rediss mapping, not SSL AuthType'],
      counter_evidence: [],
      graph_status: 'UNAVAILABLE',
      limitations: ['missing ssl test'],
    },
  });
  return {
    schema_version: '1.0',
    context_digest: ctxDigest,
    unit_id: unit.id,
    role: 'technical',
    dependency_refs: [],
    coverage: [{ id: 'viewpoint:V0', disposition: 'reviewed', note: 'read App.java', evidence: [codeEv(2)] }],
    summary: 'Reviewed connection setup',
    item_verdicts: [],
    viewpoint_verdicts: [],
    impact_verdicts: [],
    recommendation: 'findings',
    findings: [f1, f2, f3],
  };
}

test('a failed multiline fix quote prompts for companion edits without widening the patch',()=>{
  const draft=makeIncidentDraft();
  const f=makeFinding(1,{evLinks:{sources:[{evidence_index:0,role:'trigger'}],
    supports:['EG-1001'],counter_evidence:[],graph_status:'LINKED',limitations:[]}});
  draft.findings=[f];
  function prompt(asis){
    f.fix.asis=asis;
    const errors=validatePacket(draft,{unit,role:'technical',sources});
    const t=completion.target(draft,errors,contextOff,spec,sources);
    assert.deepEqual(t.paths,['/findings/0/fix']);
    return completion.instructions(t);
  }
  const guidance=/do not apply this snippet alone/i;
  const multi=prompt(srcLines[1]+'\n'+srcLines[3]);
  assert.match(multi,guidance);
  const changes=JSON.parse(multi.split('\n').at(-1)).changes;
  assert.deepEqual(changes,[{path:'/findings/0/fix',value:{kind:null,asis:null,tobe:null,reason:null}}]);
  assert.doesNotMatch(prompt('missing();'),guidance);
  assert.doesNotMatch(prompt('missing();\n'),guidance);
});
test('P3B-3 G4-1: reproduces 3-finding 7-diagnostic incident with exact 5 repair paths, accepts valid patch, and locks all protected fields', () => {
  const draft = makeIncidentDraft();
  const errs = validatePacket(draft, { unit, role: 'technical', sources });
  assert.equal(errs.length, 7, 'synthetic incident must produce exact 7 diagnostics: ' + JSON.stringify(errs));

  const t = completion.target(draft, errs, contextOff, spec);
  assert.ok(t, 'mixed target must be granted under packet_completion=targeted even when evidence_repair=off');
  assert.equal(t.evidence, undefined, 't.scoped and t.evidence must be mutually exclusive');
  assert.equal(t.scoped.kind, 'mixed');
  assert.deepEqual(t.paths, [
    '/findings/0/evidence_links',
    '/findings/0/fix',
    '/findings/1/evidence_links',
    '/findings/1/fix',
    '/findings/2/evidence_links',
  ]);

  // Instructions must surface preservation / path rules and NEVER place unknown prose into runtime constraints JSON
  const promptText = completion.instructions(t);
  assert.match(promptText, /Change only the listed paths|Replace ONLY/i);
  assert.match(promptText, /Do not create, delete, reorder or renumber findings/i);
  const constraintsLine = promptText.split('\n').find((l) => l.startsWith('Runtime evidence_links constraints'));
  assert.ok(constraintsLine, 'must emit runtime evidence_links constraints line');
  const constraintsJson = JSON.parse(constraintsLine.slice(constraintsLine.indexOf('[')));
  assert.doesNotMatch(JSON.stringify(constraintsJson), /utility test verifies/, 'unknown prose must never appear in trusted runtime constraints');
  assert.deepEqual(constraintsJson[2].preserve.sources, [
    { evidence_index: 0, role: 'trigger' },
    { evidence_index: 1, role: 'trigger' },
    { evidence_index: 2, role: 'impact' },
    { evidence_index: 3, role: 'counter' },
    { evidence_index: 4, role: 'counter' },
  ], 'F3 valid counter sources must be preserved even when counter_evidence is empty');

  // G4-B1: Dropping a valid counter source OR re-roling counter -> trigger MUST be rejected!
  const dropCounterPatch = {
    changes: [
      { path: '/findings/0/evidence_links', value: { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['no matching graph ref for auth check'] } },
      { path: '/findings/0/fix', value: { kind: 'code_change', asis: 'connectRaw(uri);', tobe: 'connectTls(uri);', reason: 'Fix bug 1' } },
      { path: '/findings/1/evidence_links', value: { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['no matching graph ref for pool config'] } },
      { path: '/findings/1/fix', value: { kind: 'code_change', asis: 'connectRaw(uri);', tobe: 'connectTls(uri);', reason: 'Fix bug 2' } },
      { path: '/findings/2/evidence_links', value: { sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 1, role: 'trigger' }, { evidence_index: 2, role: 'impact' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['missing ssl test'] } },
    ],
  };
  assert.throws(() => completion.merge(t, dropCounterPatch, contextOff, spec), /cannot drop or re-role a valid source link/i);

  const reroleCounterPatch = structuredClone(dropCounterPatch);
  reroleCounterPatch.changes[4].value.sources.push({ evidence_index: 3, role: 'trigger' }, { evidence_index: 4, role: 'counter' });
  assert.throws(() => completion.merge(t, reroleCounterPatch, contextOff, spec), /cannot drop or re-role a valid source link/i);

  // Valid scoped patch removing ONLY out-of-range indices while preserving all valid sources (including F3 counter roles) + fixing fixes
  const validPatch = {
    changes: [
      { path: '/findings/0/evidence_links', value: { sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 1, role: 'impact' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['no matching graph ref for auth check'] } },
      { path: '/findings/0/fix', value: { kind: 'code_change', asis: 'connectRaw(uri);', tobe: 'connectTls(uri);', reason: 'Fix bug 1' } },
      { path: '/findings/1/evidence_links', value: { sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 1, role: 'impact' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['no matching graph ref for pool config'] } },
      { path: '/findings/1/fix', value: { kind: 'code_change', asis: 'connectRaw(uri);', tobe: 'connectTls(uri);', reason: 'Fix bug 2' } },
      { path: '/findings/2/evidence_links', value: { sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 1, role: 'trigger' }, { evidence_index: 2, role: 'impact' }, { evidence_index: 3, role: 'counter' }, { evidence_index: 4, role: 'counter' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['missing ssl test'] } },
    ],
  };
  const merged = completion.merge(t, validPatch, contextOff, spec);
  assert.deepEqual(merged.findings.map((f) => f.id), ['T1-technical-F1', 'T1-technical-F2', 'T1-technical-F3']);
  assert.deepEqual(validatePacket(merged, { unit, role: 'technical', sources }), []);
  assert.deepEqual(completion.claimIntegrity(draft.findings, merged.findings, { idPrefix: 'T1-technical-F' }).warnings, []);

  // Out-of-scope mutations MUST be rejected by scopeDelta / merge:
  // - dropping F1/F2, renumbering F3->F1, editing severity/title/impact/evidence
  for (const mutate of [
    (p) => { p.findings.splice(0, 1); },
    (p) => { p.findings[2].id = 'T1-technical-F1'; },
    (p) => { p.findings[0].severity = 'P1'; },
    (p) => { p.findings[0].title = 'Changed'; },
    (p) => { p.findings[0].impact = 'Changed'; },
    (p) => { p.findings[0].evidence[0].quote = 'mutated'; },
  ]) {
    const tampered = structuredClone(merged);
    mutate(tampered);
    assert.throws(() => completion.scopeDelta(t, tampered), /changed protected packet fields/);
  }
});

test('P3B-3 G4-2: preserves known compatible graph references strictly in original array and blocks dropping or moving support/counter', () => {
  const draft = makeIncidentDraft();
  // Give F1 a valid compatible support EG-1001 and valid compatible counter EG-1002 plus INVALID_EVIDENCE_INDEX + fixSame
  draft.findings[0].evidence_links = {
    sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 1, role: 'impact' }, { evidence_index: 9, role: 'counter' }],
    supports: ['EG-1001'],
    counter_evidence: ['EG-1002'],
    graph_status: 'PARTIAL',
    limitations: ['partial check'],
  };
  draft.findings = [draft.findings[0]];
  const errs = validatePacket(draft, { unit, role: 'technical', sources });
  const t = completion.target(draft, errs, contextOff, spec);
  assert.ok(t);
  assert.deepEqual(t.scoped.evidencePreserve[0].preserve, {
    supports: ['EG-1001'],
    counter_evidence: ['EG-1002'],
    sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 1, role: 'impact' }],
  });
  const instr = completion.instructions(t);
  const cLine = instr.split('\n').find((l) => l.startsWith('Runtime evidence_links constraints'));
  assert.ok(cLine);
  const cJson = JSON.parse(cLine.slice(cLine.indexOf('[')));
  assert.deepEqual(cJson[0].preserve.supports, ['EG-1001']);
  assert.deepEqual(cJson[0].preserve.counter_evidence, ['EG-1002']);

  // Dropping EG-1001 must throw
  assert.throws(() => completion.merge(t, {
    changes: [
      { path: '/findings/0/evidence_links', value: { sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 1, role: 'impact' }], supports: [], counter_evidence: ['EG-1002'], graph_status: 'PARTIAL', limitations: ['partial'] } },
      { path: '/findings/0/fix', value: { kind: 'code_change', asis: 'connectRaw(uri);', tobe: 'connectTls(uri);', reason: 'Fix' } },
    ],
  }, contextOff, spec), /cannot drop a known graph reference/i);

  // Moving EG-1001 from supports -> counter_evidence must throw
  assert.throws(() => completion.merge(t, {
    changes: [
      { path: '/findings/0/evidence_links', value: { sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 1, role: 'impact' }], supports: [], counter_evidence: ['EG-1001', 'EG-1002'], graph_status: 'PARTIAL', limitations: ['partial'] } },
      { path: '/findings/0/fix', value: { kind: 'code_change', asis: 'connectRaw(uri);', tobe: 'connectTls(uri);', reason: 'Fix' } },
    ],
  }, contextOff, spec), /cannot drop a known graph reference/i);

  // Keeping EG-1001 in supports and EG-1002 in counter_evidence while fixing index + fix succeeds
  const ok = completion.merge(t, {
    changes: [
      { path: '/findings/0/evidence_links', value: { sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 1, role: 'impact' }], supports: ['EG-1001'], counter_evidence: ['EG-1002'], graph_status: 'PARTIAL', limitations: ['partial'] } },
      { path: '/findings/0/fix', value: { kind: 'code_change', asis: 'connectRaw(uri);', tobe: 'connectTls(uri);', reason: 'Fix' } },
    ],
  }, contextOff, spec);
  assert.deepEqual(validatePacket(ok, { unit, role: 'technical', sources }), []);
});

test('P3B-3 G4-3: fail-closed guards for contradiction, malformed/missing evidence_links, UNSUPPORTED_OBSERVATION, evidence-only+off, prose-only, and >40 path cap', () => {
  // 1. Contradictory known ID (EG-1001 in both supports and counter_evidence) -> MUST return null (impossible to preserve both)
  const contra = makeIncidentDraft();
  contra.findings = [contra.findings[0]];
  contra.findings[0].evidence_links = {
    sources: [{ evidence_index: 0, role: 'trigger' }],
    supports: ['EG-1001'],
    counter_evidence: ['EG-1001'],
    graph_status: 'LINKED',
    limitations: [],
  };
  assert.equal(completion.target(contra, validatePacket(contra, { unit, role: 'technical', sources }), contextOff, spec), null);

  // 2. Malformed/missing evidence_links containers AND array elements (G4-B2) must return null cleanly without throwing
  for (const badLinks of [
    undefined, null, {},
    { sources: null, supports: [], counter_evidence: [], limitations: [] },
    { sources: [], supports: 'not-array', counter_evidence: [], limitations: [] },
    { sources: [null], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['x'] },
    { sources: [{ evidence_index: -1, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['x'] },
    { sources: [{ evidence_index: 0, role: 'unknown_role' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['x'] },
    { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [null], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['x'] },
    { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [42], graph_status: 'UNAVAILABLE', limitations: ['x'] },
    { sources: [{ evidence_index: 0, role: 'trigger' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: [null] },
  ]) {
    const mal = makeIncidentDraft();
    mal.findings = [mal.findings[0]];
    if (badLinks === undefined) delete mal.findings[0].evidence_links;
    else mal.findings[0].evidence_links = badLinks;
    assert.equal(
      completion.target(mal, ['$.findings[0].evidence_links: MISSING_SOURCE_LINK', '$.findings[0].fix.tobe: identical to fix.asis'], contextOff, spec),
      null,
      'malformed/missing evidence_links must fail closed without throwing',
    );
  }
  const badEvArr = makeIncidentDraft();
  badEvArr.findings = [badEvArr.findings[0]];
  badEvArr.findings[0].evidence = [null];
  assert.equal(
    completion.target(badEvArr, ['$.findings[0].evidence_links: INVALID_EVIDENCE_INDEX', '$.findings[0].fix.tobe: identical to fix.asis'], contextOff, spec),
    null,
    'malformed evidence element must fail closed without throwing',
  );

  // 3. UNSUPPORTED_OBSERVATION must not be granted mixed target
  const obs = makeIncidentDraft();
  obs.findings = [obs.findings[0]];
  obs.findings[0].title = 'OBSERVED_DIFFERENCE in output';
  assert.equal(completion.target(obs, validatePacket(obs, { unit, role: 'technical', sources }), contextOff, spec), null);

  // 4. Evidence-only when evidence_repair=off MUST keep legacy null behavior
  const evOnly = makeIncidentDraft();
  evOnly.findings = [evOnly.findings[2]]; // only evidence_links errors, no fix error
  assert.equal(completion.target(evOnly, validatePacket(evOnly, { unit, role: 'technical', sources }), contextOff, spec), null);

  // 5. Prose-only fix error still returns null to preserve mechanical prose salvage
  const proseFix = makeIncidentDraft();
  proseFix.findings = [proseFix.findings[0]];
  proseFix.findings[0].evidence_links.sources = [{ evidence_index: 0, role: 'trigger' }];
  assert.equal(completion.target(proseFix, ['$.findings[0].fix.tobe: must be replacement code, not prose'], contextOff, spec), null);

  // 6. Exact path cap boundary: 40 unique paths PASSES, 41 unique paths REJECTS
  const cap40 = makeIncidentDraft();
  cap40.findings = Array.from({ length: 20 }, (_, idx) => makeFinding(idx + 1, {
    fixSame: true,
    evLinks: {
      sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 9, role: 'impact' }],
      supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['x'],
    },
  })); // 20 * 2 = 40 unique paths
  const t40 = completion.target(cap40, validatePacket(cap40, { unit, role: 'technical', sources }), contextOff, spec);
  assert.ok(t40 && t40.paths.length === 40, 'exactly 40 unique paths must pass');

  const cap41 = structuredClone(cap40);
  cap41.findings.push(makeFinding(21, {
    fixSame: true,
    evLinks: {
      sources: [{ evidence_index: 0, role: 'trigger' }],
      supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['x'],
    },
  })); // 40 + 1 (fix only) = 41 unique paths
  assert.equal(completion.target(cap41, validatePacket(cap41, { unit, role: 'technical', sources }), contextOff, spec), null, '41 unique paths must exceed cap of 40');
});

test('P3B-3 G4-4: driver stays on original protected draft after a rejected mixed patch and accepts valid patch on next retry', async () => {
  const prevComp = process.env.ARW_PACKET_COMPLETION;
  process.env.ARW_PACKET_COMPLETION = 'targeted';
  try {
    const draft = makeIncidentDraft();
    const runDir = tmpDir('arw-p3b3-drv-');
    const revDir = ensureDir(path.join(runDir, 'review', 'revisions', 'ctx1'));
    const receipts = {};
    const validPatch = {
      changes: [
        { path: '/findings/0/evidence_links', value: { sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 1, role: 'impact' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['no matching graph ref for auth check'] } },
        { path: '/findings/0/fix', value: { kind: 'code_change', asis: 'connectRaw(uri);', tobe: 'connectTls(uri);', reason: 'Fix bug 1' } },
        { path: '/findings/1/evidence_links', value: { sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 1, role: 'impact' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['no matching graph ref for pool config'] } },
        { path: '/findings/1/fix', value: { kind: 'code_change', asis: 'connectRaw(uri);', tobe: 'connectTls(uri);', reason: 'Fix bug 2' } },
        { path: '/findings/2/evidence_links', value: { sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 1, role: 'trigger' }, { evidence_index: 2, role: 'impact' }, { evidence_index: 3, role: 'counter' }, { evidence_index: 4, role: 'counter' }], supports: [], counter_evidence: [], graph_status: 'UNAVAILABLE', limitations: ['missing ssl test'] } },
      ],
    };
    // Attempt 1: returns 3-finding 7-error incident draft
    // Attempt 2: returns BAD patch trying to edit protected /findings/0/title -> rejected, stays on original draft
    // Attempt 3: returns valid 5-path patch -> accepted with 3/3 findings preserved!
    const ex = scriptedExecutor((_p, _o, i) => {
      if (i === 0) return JSON.stringify(draft);
      if (i === 1) return JSON.stringify({ changes: [{ path: '/findings/0/title', value: 'hacked' }] });
      return JSON.stringify(validPatch);
    });
    const res = await runModelJob({
      runDir,
      context: contextOff,
      executor: ex,
      receipts,
      sources,
      flushReceipts: () => writeJsonAtomic(path.join(revDir, 'receipts.json'), receipts),
      verify: () => [],
      budget: { max_calls: 10, max_input_tokens: 1e7, max_output_tokens: 1e7 },
      log: () => {},
    }, {
      label: 'T1-technical',
      outRel: 'packets/T1/technical.json',
      model: 'fake',
      effort: 'high',
      unit,
      packetRole: 'technical',
      buildPrompt: () => 'review',
      validate: (c) => validatePacket(c, { unit, role: 'technical', sources }),
    });
    assert.equal(res.status, 'EXECUTED_PASS');
    assert.equal(ex.calls.length, 3);
    assert.deepEqual(res.value.findings.map((f) => f.id), ['T1-technical-F1', 'T1-technical-F2', 'T1-technical-F3']);
    assert.equal(receipts['packets/T1/technical.json'][1].scoped_repair.kind, 'mixed');
    assert.equal(receipts['packets/T1/technical.json'][2].scoped_repair.kind, 'mixed');
  } finally {
    if (prevComp === undefined) delete process.env.ARW_PACKET_COMPLETION;
    else process.env.ARW_PACKET_COMPLETION = prevComp;
  }
});
