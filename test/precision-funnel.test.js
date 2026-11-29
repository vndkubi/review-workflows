'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, write } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-pf-runs-');

const { computeOutcome } = require('../src/lib/outcome');
const { buildReview } = require('../src/lib/publish');
const { renderReport } = require('../src/lib/report');
const { validationDigest, packetHashes } = require('../src/lib/artifacts');
const { sha256Value, writeJsonAtomic } = require('../src/lib/util');
const { revisionDir, reviewDir } = require('../src/lib/freeze');
const memory = require('../src/lib/memory');
const { mineChecklist } = require('../src/lib/checklist-mining');

function mkFinding(id, overrides = {}) {
  return {
    id,
    severity: 'P2',
    category: 'defect',
    confidence: 'LIKELY',
    title: `Defect ${id}`,
    asis: 'old behavior',
    tobe: 'expected behavior',
    impact: 'breaks caller',
    evidence: [{ kind: 'code', path: 'app.py', start_line: 2, end_line: 2, quote: 'y = 2' }],
    fix: { kind: 'code_change', asis: 'y = 2', tobe: 'y = 3', reason: 'fix y' },
    authority: { kind: 'inferred', id: 'engineering-judgement' },
    trigger: { given: 'input', when: 'called', then: 'fails' },
    ...overrides,
  };
}

test('computeOutcome classifies pre_existing (non-blocking), question, suggestion, defect, and L2 corroboration', () => {
  const patch = [
    'diff --git a/app.py b/app.py',
    '--- a/app.py',
    '+++ b/app.py',
    '@@ -1,5 +1,6 @@',
    ' def legacy():',
    '     return 1 / 0',
    ' def other():',
    '     x = 1',
    '+    y = 2',
    '     return x + y',
  ].join('\n');
  const sources = {
    show: (rev, p) => (rev === 'base' && p === 'app.py' ? 'def legacy():\n    return 1 / 0\ndef other():\n    x = 1\n    return x\n' : null),
  };
  const preExistingF = mkFinding('T1-technical-F1', {
    severity: 'P1',
    title: 'Division by zero in legacy()',
    evidence: [{ kind: 'code', path: 'app.py', start_line: 2, end_line: 2, quote: 'return 1 / 0' }],
  });
  const questionF = mkFinding('T1-technical-F2', {
    severity: 'P3',
    title: 'Clarify rounding mode',
    evidence: [{ kind: 'code', path: 'app.py', start_line: 5, end_line: 5, quote: 'y = 2' }],
    fix: { kind: 'not_code', asis: '', tobe: '', reason: 'confirm spec with PM' },
  });
  const suggF = mkFinding('T1-technical-F3', {
    severity: 'P4',
    category: 'test_gap',
    title: 'Add unit test',
    evidence: [{ kind: 'code', path: 'app.py', start_line: 5, end_line: 5, quote: 'y = 2' }],
  });
  const p3Corroborated = mkFinding('T1-technical-F4', {
    severity: 'P3',
    title: 'Hardcoded secret on line 5',
    evidence: [{ kind: 'code', path: 'app.py', start_line: 5, end_line: 5, quote: 'y = 2' }],
  });

  const out = computeOutcome({
    packets: [{ unit_id: 'T1', role: 'technical', packet: { findings: [preExistingF, questionF, suggF, p3Corroborated], coverage: [], item_verdicts: [] } }],
    jobs: [{ unit_id: 'T1', role: 'technical', required: true, status: 'EXECUTED_PASS' }],
    clusters: [
      { id: 'C1', canonical_id: 'T1-technical-F1', members: ['T1-technical-F1'], voters: ['T1/technical'], votes: 1, severity: 'P1' },
      { id: 'C2', canonical_id: 'T1-technical-F2', members: ['T1-technical-F2'], voters: ['T1/technical'], votes: 1, severity: 'P3' },
      { id: 'C3', canonical_id: 'T1-technical-F3', members: ['T1-technical-F3'], voters: ['T1/technical'], votes: 1, severity: 'P4' },
      { id: 'C4', canonical_id: 'T1-technical-F4', members: ['T1-technical-F4'], voters: ['T1/technical'], votes: 1, severity: 'P3' },
    ],
    rebuttals: new Map([['T1-technical-F4', { verdict: 'FINDING_STANDS' }]]),
    items: [],
    patch,
    sources,
    staticLinters: [{ tool: 'secrets', hits: [{ path: 'app.py', line: 5, rule: 'arw.secret.test', message: 'secret' }] }],
  });

  const byId = new Map(out.findings.map((f) => [f.id, f]));
  assert.equal(byId.get('T1-technical-F1').pre_existing, true);
  assert.equal(byId.get('T1-technical-F1').bucket, 'pre_existing');
  assert.equal(byId.get('T1-technical-F2').bucket, 'question');
  assert.equal(byId.get('T1-technical-F3').bucket, 'suggestion');
  assert.equal(byId.get('T1-technical-F4').bucket, 'defect');
  assert.equal(byId.get('T1-technical-F4').state, 'stands', 'P3 rebuttal verdict is adopted');
  assert.equal(byId.get('T1-technical-F4').evidence_level, 'L1', 'static evidence stays L1 until executed');
  assert.equal(byId.get('T1-technical-F4').label, 'SUSPECTED');
  assert.equal(byId.get('T1-technical-F4').corroborated, true, 'tool-corroborated standing finding is flagged corroborated for ranking');
  assert.equal(out.recommendation, 'no_blocking_findings', 'pre_existing P1 and P3/P4 do not block PR');
});

test('publish enforces ARW_MAX_INLINE_COMMENTS ranked by EvidenceLevel x Severity x Votes and renders 4 buckets', () => {
  const runDir = tmpDir('arw-cap-');
  const contextId = 'fedcba9876543210';
  const head = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  const contextBody = {
    schema_version: '1.0', project: null,
    source: { checkout: runDir, base_sha: base, head_sha: head, patch_sha256: 'c'.repeat(64), changed_files: ['app.py'], reviewable: ['app.py'] },
    plan_sha256: 'd'.repeat(64), tool_sha256: 'e'.repeat(64), execution: {}, inputs: [],
  };
  const contextDigest = sha256Value(contextBody);
  const context = { ...contextBody, context_id: contextId, context_digest: contextDigest, frozen_at: '2026-11-29T00:00:00.000Z' };
  const dir = revisionDir(runDir, contextId);
  fs.mkdirSync(path.join(dir, 'packets', 'technical'), { recursive: true });
  fs.mkdirSync(reviewDir(runDir), { recursive: true });
  writeJsonAtomic(path.join(reviewDir(runDir), 'context.json'), { context_id: contextId, context_digest: contextDigest });
  writeJsonAtomic(path.join(dir, 'context.json'), context);
  fs.writeFileSync(path.join(dir, 'review.patch'), 'diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1,1 +1,5 @@\n a = 1\n+b = 2\n+c = 3\n+d = 4\n+e = 5\n');

  const d1 = mkFinding('T1-technical-F1', { severity: 'P2', evidence: [{ kind: 'code', path: 'app.py', start_line: 2, end_line: 2, quote: 'b = 2' }] });
  const d2 = mkFinding('T1-technical-F2', { severity: 'P1', evidence: [{ kind: 'code', path: 'app.py', start_line: 3, end_line: 3, quote: 'c = 3' }] });
  const d3 = mkFinding('T1-technical-F3', { severity: 'P3', evidence: [{ kind: 'code', path: 'app.py', start_line: 4, end_line: 4, quote: 'd = 4' }] });
  const q1 = mkFinding('T1-technical-F4', { severity: 'P3', fix: { kind: 'not_code', asis: '', tobe: '', reason: 'ask PM' }, evidence: [{ kind: 'code', path: 'app.py', start_line: 5, end_line: 5, quote: 'e = 5' }] });
  const pre1 = mkFinding('T1-technical-F5', { severity: 'P2', evidence: [{ kind: 'code', path: 'app.py', start_line: 1, end_line: 1, quote: 'a = 1' }] });
  const packet = { schema_version: '1.0', context_digest: contextDigest, unit_id: 'T1', role: 'technical', summary: 'ok', dependency_refs: [], coverage: [], item_verdicts: [], findings: [d1, d2, d3, q1, pre1], recommendation: 'findings' };
  writeJsonAtomic(path.join(dir, 'packets', 'technical', 'T1.json'), packet);
  writeJsonAtomic(path.join(dir, 'synthesis.json'), { overview: [], unverified: [], aliases: [] });
  const jobs = [{ unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS', errors: [] }];
  const validation = {
    context_id: contextId, context_digest: contextDigest, status: 'EXECUTED_PASS', complete: true, recommendation: 'changes_requested',
    human_gate: { recorded: 'NOT_RECORDED', bound_to_current_context: false },
    findings: [
      { ...d1, bucket: 'defect', state: 'stands', label: 'CONFIRMED', evidence_level: 'L3', votes: 1, canonical: true, suggestion: false },
      { ...d2, bucket: 'defect', state: 'stands', label: 'SUSPECTED', evidence_level: 'L1', votes: 2, canonical: true, suggestion: false },
      { ...d3, bucket: 'defect', state: 'stands', label: 'SUSPECTED', evidence_level: 'L1', votes: 1, canonical: true, suggestion: false },
      { ...q1, bucket: 'question', state: 'not_challenged', label: 'SUSPECTED', evidence_level: 'L1', votes: 1, canonical: true, suggestion: false },
      { ...pre1, bucket: 'pre_existing', pre_existing: true, state: 'not_challenged', label: 'SUSPECTED', evidence_level: 'L1', votes: 1, canonical: true, suggestion: false },
    ],
    jobs, gaps: [], items: [], checks: [], impacts: [], warnings: [], size: null, opt_outs: [], carried_over: null,
    synthesis: { present: true, valid: true, errors: [] },
    usage: { calls: 1, repair_calls: 0, input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, elapsed_ms: 1, plan: { calls: 0, input_tokens: 0, output_tokens: 0 } },
  };
  validation.artifacts = { packets: packetHashes(runDir, contextId, jobs) };
  const run = { identity: { repo: 'acme/cap', pr: 1, head_sha: head, base_sha: base, title: 'cap test' }, phases: {}, validation_sha256: validationDigest(validation) };
  writeJsonAtomic(path.join(runDir, 'run.json'), run);
  writeJsonAtomic(path.join(dir, 'validation.json'), validation);

  const saved = process.env.ARW_MAX_INLINE_COMMENTS;
  process.env.ARW_MAX_INLINE_COMMENTS = '2';
  try {
    const rev = buildReview(runDir);
    assert.deepEqual(rev.comments.map((c) => c.finding_id), ['T1-technical-F1', 'T1-technical-F2'], 'L3 ranks first, then P1; capped at 2');
    assert.deepEqual(rev.overflow.map((o) => o.finding_id), ['T1-technical-F3']);
    assert.match(rev.body, /Additional defects not posted inline \(1, inline limit 2\)/);
    assert.match(rev.body, /## Questions \/ decisions needed/);
    assert.match(rev.body, /## Pre-existing \(not introduced by this PR\)/);
    const rep = renderReport(runDir, validation, run.identity);
    assert.match(rep, /## Questions \/ decisions needed/);
    assert.match(rep, /## Pre-existing \(not introduced by this PR\)/);
  } finally {
    if (saved === undefined) delete process.env.ARW_MAX_INLINE_COMMENTS;
    else process.env.ARW_MAX_INLINE_COMMENTS = saved;
  }
});

test('structured rejection_kind: out_of_scope does not suppress other PRs', () => {
  const f1 = mkFinding('T1-technical-F1', { severity: 'P3', title: 'Missing timeout on outbound call' });
  const f2 = mkFinding('T1-technical-F9', { severity: 'P3', title: 'Missing timeout on outbound call' });
  const entry = memory.addRejection(f1, { scope: 'acme/rej', reason: 'out of scope for hotfix', kind: 'out_of_scope', source: 'cli', run: 'run-1', contextId: 'abc' });
  assert.equal(entry.kind, 'out_of_scope');
  const mSame = memory.matchRejected(f1, { scope: 'acme/rej', run: 'run-1' });
  assert.equal(memory.publishAction(f1, mSame), 'omit', 'exact same rejected finding stays omitted');
  const mOther = memory.matchRejected(f2, { scope: 'acme/rej', run: 'run-2' });
  assert.equal(memory.publishAction(f2, mOther), 'publish', 'out_of_scope rejection does not silence future PRs');
});

test('regression (martian-sentry-5): isPreExisting works with real makeSources (sources.code, not sources.show)', () => {
  const { makeRepo } = require('./helpers');
  const git = require('../src/lib/git');
  const { freezeContext } = require('../src/lib/freeze');
  const { makeSources } = require('../src/lib/validate');
  const { dir, base, head } = makeRepo();
  const runDir = tmpDir('arw-pf-real-src-');
  const patch = git.diffPatch(dir, base, head);
  const context = freezeContext({
    runDir,
    checkout: dir,
    base,
    head,
    changed: git.changedFiles(dir, base, head),
    reviewable: ['src/main/java/com/acme/OrderService.java'],
    patch,
    review: { units: [], required_coverage: [] },
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });
  const sources = makeSources(runDir, context);
  const preExistingFinding = mkFinding('T1-technical-F1', {
    severity: 'P2',
    evidence: [{ kind: 'code', path: 'src/main/java/com/acme/OrderService.java', start_line: 6, end_line: 6, quote: 'private static final BigDecimal THRESHOLD = new BigDecimal("1000000");' }],
  });
  const out = computeOutcome({
    packets: [{ unit_id: 'T1', role: 'technical', packet: { findings: [preExistingFinding], coverage: [], item_verdicts: [] } }],
    jobs: [{ unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS' }],
    clusters: [],
    rebuttals: new Map(),
    items: [],
    repro: new Map(),
    reviewable: ['src/main/java/com/acme/OrderService.java'],
    units: [],
    patch,
    sources,
  });
  assert.equal(out.findings[0].pre_existing, true);
  assert.equal(out.findings[0].bucket, 'pre_existing');
});
