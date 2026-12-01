'use strict';
// Phase 1 regression & feature tests (written test-first):
//   A. D1 strict ellipsis quote matching; D4 optional preprocessing error isolation
//   B. Repro pre-flight & pure-unit eligibility (0 LLM calls on blocked/non-unit targets)
//   C. Two-speed Spec (lightweight Atomic AC default, prose-overlap contradiction fix)
//   D. Red Team W3 disputed-flag policy (ARW_REDTEAM_ACTION=flag vs withdraw)
//   E. Eval X0 clean negative-control mining (reverse-SZZ) & FDR/corpus health
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { tmpDir, makeRepo, scriptedExecutor } = require('./helpers');
const git = require('../src/lib/git');
const runGit = (cwd, args) => git.git(cwd, args);

process.env.ARW_RUNS_DIR = tmpDir('arw-phase1-runs-');
process.env.ARW_EVAL_DIR = tmpDir('arw-phase1-evals-');

const { quoteMatchesAt } = require('../src/lib/validate');
const { runOptionalEnrichment } = require('../src/lib/pr-review');
const { checkReproEligibility, runRepro } = require('../src/lib/repro');
const { buildSpec, shouldUseFormalSpec } = require('../src/lib/spec');
const { advanceTicket, approvedTicketInputs } = require('../src/lib/ticket-pipeline');
const { gateState } = require('../src/lib/runs');
const { computeOutcome } = require('../src/lib/outcome');
const { renderReport } = require('../src/lib/report');
const { commentBody } = require('../src/lib/publish');
const { mineCleanPrs } = require('../src/lib/eval-corpus');
const { aggregate, corpusHealth, renderScorecard } = require('../src/lib/eval');
const { freezeContext, revisionDir } = require('../src/lib/freeze');
const { writeJsonAtomic, ensureDir, sha256Value } = require('../src/lib/util');

// ---------- A. D1: Ellipsis quote matching ----------
test('D1: quoteMatchesAt rejects trivial ellipsis fragments and >20-line skips', () => {
  const lines = Array.from({ length: 50 }, (_, i) => {
    if (i === 0) return 'function calculateRefundAmount(orderTotal, customerTier) {';
    if (i === 5) return '  const x = orderTotal > 0 ? orderTotal : 0;';
    if (i === 8) return '  return applyTierDiscount(x, customerTier);';
    if (i === 35) return '  const fallbackValue = resolveDefaultRefundPolicy(orderTotal);';
    if (i === 40) return '  const y = fallbackValue || null;';
    return `  // filler line ${i + 1}`;
  });

  // Trivial single-char and short-keyword ellipsis quotes must fail.
  assert.equal(quoteMatchesAt(lines, 1, 50, 'x...y').ok, false, '"x...y" must not match');
  assert.equal(quoteMatchesAt(lines, 1, 50, 'return ... null').ok, false, 'short fragments (<8 alnum) must not match');

  // Substantial fragments separated by >20 lines (line 1 -> line 36, gap = 34 lines) must fail.
  const wide = 'calculateRefundAmount(orderTotal...resolveDefaultRefundPolicy(orderTotal)';
  assert.equal(quoteMatchesAt(lines, 1, 50, wide).ok, false, 'ellipsis gap >20 lines must not match');

  // Substantial fragments (>=8 alnum each) separated by <=20 lines (line 1 -> line 9) must pass.
  const valid = 'calculateRefundAmount(orderTotal...applyTierDiscount(x, customerTier)';
  const res = quoteMatchesAt(lines, 1, 15, valid);
  assert.equal(res.ok, true, `legitimate nearby ellipsis quote should match: ${res.error || ''}`);
  assert.equal(res.how, 'ellipsis');
});

// ---------- A. D4: Preprocessing error isolation ----------
test('D4: runOptionalEnrichment isolates crashes into explicit capability gaps', () => {
  assert.equal(typeof runOptionalEnrichment, 'function', 'runOptionalEnrichment must be exported from pr-review.js');
  const gaps = [];
  const logs = [];
  const fallback = { hotspots: {}, partners: {} };
  const result = runOptionalEnrichment(
    'cochange',
    () => {
      throw new TypeError('(cochange.hotspots || []).map is not a function');
    },
    fallback,
    gaps,
    (m) => logs.push(m),
  );
  assert.deepEqual(result, fallback);
  assert.equal(gaps.length, 1);
  assert.match(gaps[0], /cochange/i);
  assert.match(gaps[0], /map is not a function/);
  assert.ok(logs.some((l) => l.includes('cochange')));
});

// ---------- B. Repro Pre-flight & Pure-Unit Eligibility ----------
test('B: checkReproEligibility skips non-unit-testable infra/migration/not_code findings', () => {
  assert.equal(typeof checkReproEligibility, 'function', 'checkReproEligibility must be exported from repro.js');
  const sqlFinding = {
    id: 'B1-technical-F1',
    severity: 'P1',
    fix: { kind: 'code_change' },
    evidence: [{ kind: 'code', path: 'db/migrations/V2__add_index.sql', revision: 'reviewed', start_line: 1, end_line: 3, quote: 'CREATE INDEX' }],
  };
  assert.equal(checkReproEligibility(sqlFinding).eligible, false);

  const questionFinding = {
    id: 'B1-business-F1',
    severity: 'P2',
    fix: { kind: 'not_code', reason: 'confirm product rule' },
    evidence: [{ kind: 'code', path: 'src/main/java/com/acme/Fee.java', revision: 'reviewed', start_line: 1, end_line: 3, quote: 'int fee()' }],
  };
  assert.equal(checkReproEligibility(questionFinding, { meta: { bucket: 'question' } }).eligible, false);
  assert.equal(checkReproEligibility(questionFinding, { meta: { bucket: 'defect' } }).eligible, true, 'salvaged code defect with prose fix stays eligible for base control');

  const javaFinding = {
    id: 'B1-technical-F2',
    severity: 'P1',
    fix: { kind: 'code_change' },
    evidence: [{ kind: 'code', path: 'src/main/java/com/acme/Fee.java', revision: 'reviewed', start_line: 1, end_line: 3, quote: 'int fee()' }],
  };
  assert.equal(checkReproEligibility(javaFinding).eligible, true);
});

test('B: runRepro pre-flight blocks missing toolchain and non-unit targets with 0 LLM calls', async () => {
  const { dir: repo } = makeRepo();
  ensureDir(path.join(repo, 'src/main/java/com/acme'));
  ensureDir(path.join(repo, 'db/migrations'));
  fs.writeFileSync(path.join(repo, 'src/main/java/com/acme/Fee.java'), 'package com.acme;\nclass Fee { int calc(int x) { return x; } }\n');
  fs.writeFileSync(path.join(repo, 'db/migrations/V1__init.sql'), 'CREATE TABLE t (id INT);\n');
  runGit(repo, ['add', '-A']);
  runGit(repo, ['commit', '-m', 'add fee and migration']);
  const base = runGit(repo, ['rev-parse', 'HEAD']).trim();
  fs.writeFileSync(path.join(repo, 'src/main/java/com/acme/Fee.java'), 'package com.acme;\nclass Fee { int calc(int x) { return x - 1; } }\n');
  fs.writeFileSync(path.join(repo, 'db/migrations/V1__init.sql'), 'CREATE TABLE t (id INT NOT NULL);\n');
  runGit(repo, ['add', '-A']);
  runGit(repo, ['commit', '-m', 'change fee and migration']);
  const head = runGit(repo, ['rev-parse', 'HEAD']).trim();

  const runDir = tmpDir('arw-repro-preflight-');
  const review = { units: [], required_coverage: [] };
  writeJsonAtomic(path.join(runDir, 'run.json'), { review });
  const context = freezeContext({
    runDir,
    checkout: repo,
    base,
    head,
    changed: [
      { status: 'M', path: 'src/main/java/com/acme/Fee.java' },
      { status: 'M', path: 'db/migrations/V1__init.sql' },
    ],
    reviewable: ['src/main/java/com/acme/Fee.java', 'db/migrations/V1__init.sql'],
    patch: runGit(repo, ['diff', base, head]),
    review,
    inputs: [{ id: 'review-items', kind: 'requirement', content: '[]' }],
  });
  const rdir = revisionDir(runDir, context.context_id);
  const fJava = {
    id: 'B1-technical-F1',
    severity: 'P1',
    title: 'Off by one in Fee.calc',
    category: 'bug',
    confidence: 'HIGH',
    asis: 'returns x - 1',
    tobe: 'returns x',
    trigger: { given: 'x=5', when: 'calc(5)', then: 'returns 4' },
    impact: 'wrong fee',
    authority: { kind: 'code', id: 'Fee.java' },
    fix: { kind: 'code_change', reason: 'return x', asis: 'return x - 1;', tobe: 'return x;' },
    evidence: [{ kind: 'code', path: 'src/main/java/com/acme/Fee.java', revision: 'reviewed', start_line: 2, end_line: 2, quote: 'return x - 1;' }],
  };
  const fSql = {
    ...fJava,
    id: 'B1-technical-F2',
    title: 'Migration locks table',
    evidence: [{ kind: 'code', path: 'db/migrations/V1__init.sql', revision: 'reviewed', start_line: 1, end_line: 1, quote: 'CREATE TABLE t (id INT NOT NULL);' }],
  };
  writeJsonAtomic(path.join(rdir, 'packets', 'technical', 'B1.json'), { findings: [fJava, fSql] });
  writeJsonAtomic(path.join(rdir, 'validation.json'), {
    context_id: context.context_id,
    context_digest: context.context_digest,
    jobs: [{ unit_id: 'B1', role: 'technical', status: 'EXECUTED_PASS' }],
    findings: [
      { id: fJava.id, severity: 'P1', canonical: true, suggestion: false, state: 'stands' },
      { id: fSql.id, severity: 'P1', canonical: true, suggestion: false, state: 'stands' },
    ],
  });

  const executor = scriptedExecutor(() => {
    throw new Error('LLM writeTest should NOT have been called when pre-flight blocks or skips');
  });
  const savedAllow = process.env.ARW_ALLOW_HOST_CODE;
  const savedPreflight = process.env.ARW_REPRO_PREFLIGHT;
  process.env.ARW_ALLOW_HOST_CODE = '1';
  process.env.ARW_REPRO_PREFLIGHT = 'on';
  try {
    const records = await runRepro({
      runDir,
      executor,
      prompts: require('../src/lib/prompts'),
      runModelJob: () => {
        throw new Error('runModelJob must not be invoked during blocked/skipped pre-flight');
      },
      makeSources: () => ({}),
    });
    assert.equal(executor.calls.length, 0, 'zero LLM calls must be spent when pre-flight fails');
    const byId = new Map(records.map((r) => [r.finding_id, r]));
    assert.equal(byId.get(fJava.id).status, 'ENVIRONMENT_BLOCKED');
    assert.match(byId.get(fJava.id).reason, /build tool|pom\.xml|build\.gradle/i);
    assert.equal(byId.get(fSql.id).status, 'INCONCLUSIVE');
    assert.match(byId.get(fSql.id).reason, /non-unit|pre-flight|skipped/i);
  } finally {
    if (savedAllow === undefined) delete process.env.ARW_ALLOW_HOST_CODE;
    else process.env.ARW_ALLOW_HOST_CODE = savedAllow;
    if (savedPreflight === undefined) delete process.env.ARW_REPRO_PREFLIGHT;
    else process.env.ARW_REPRO_PREFLIGHT = savedPreflight;
  }
});

// ---------- C. Two-Speed Spec & Prose-Aware Contradiction Check ----------
test('C: spec.js downgrades same-polarity prose wording overlap (PRAPPSMITH-42411 R4 vs R7) while keeping true conflicts', () => {
  const requirements = {
    ticket: 'PRAPPSMITH-42411',
    items: [
      { id: 'AC4', kind: 'acceptance', risk: 'security', given: 'forking enabled', when: 'rename and resend enabled', then: 'update succeeds' },
      { id: 'AC6', kind: 'constraint', risk: 'security', given: 'forking enabled', when: 'resend enabled', then: 'update succeeds' },
    ],
  };
  const blocks = [{ name: 'ticket', text: 'developer re-sends an already enabled value while renaming. Turning the setting off, re-sending an already enabled value keep working.' }];
  const model = {
    schema_version: '1.0',
    ticket: 'PRAPPSMITH-42411',
    features: [{
      id: 'F1',
      name: 'Forking permission',
      variables: [
        { id: 'other_changes', description: 'other fields changed', type: 'boolean', classes: [{ id: 'yes', label: 'yes', validity: 'valid', value: 'true' }, { id: 'no', label: 'no', validity: 'valid', value: 'false' }] },
      ],
      outcomes: [
        { id: 'request_status', description: 'status' },
        { id: 'other_changes_persist', description: 'persistence' },
      ],
      rules: [
        {
          id: 'R4',
          conditions: [{ variable: 'other_changes', classes: ['yes'] }],
          results: [
            { outcome: 'request_status', value: 'Succeeds.' },
            { outcome: 'other_changes_persist', value: 'Other changes persist; the application name is changed when the rename is requested.' },
          ],
          acs: ['AC4'],
          label: 'INFERRED',
          source: { source: 'ticket', quote: '' },
        },
        {
          id: 'R7',
          conditions: [],
          results: [
            { outcome: 'request_status', value: 'Succeeds.' },
            { outcome: 'other_changes_persist', value: 'Changes in the request persist.' },
          ],
          acs: ['AC6'],
          label: 'CONFIRMED',
          source: { source: 'ticket', quote: 're-sending an already enabled value keep working' },
        },
      ],
    }],
    other_acs: [],
    notes: '',
  };

  const out = buildSpec({ model, requirements, ticket: 'PRAPPSMITH-42411', blocks });
  assert.equal(out.errors, undefined, `unexpected errors: ${JSON.stringify(out.errors)}`);
  assert.equal(out.spec.stats.contradictions, 0, 'same-polarity prose elaboration must not produce a fake contradiction');
  assert.ok(out.spec.warnings.some((w) => /R4\+R7/.test(w) && /prose|wording|overlap/i.test(w)), 'must record an advisory warning');

  // Control: genuine polarity contradiction (Refused 403 vs Succeeds) MUST stay a real contradiction.
  const realConflict = structuredClone(model);
  realConflict.features[0].rules[0].results[0].value = 'Refused with ACTION_IS_NOT_AUTHORIZED (403).';
  const conflictOut = buildSpec({ model: realConflict, requirements, ticket: 'PRAPPSMITH-42411', blocks });
  assert.equal(conflictOut.spec.stats.contradictions, 1, 'real polarity contradiction must still be flagged');
});

test('C: ARW_SPEC_MODE=lightweight skips formal spec LLM call, writes lightweight checklist, and never calls recordGate', async () => {
  const file = path.join(tmpDir('arw-lw-spec-'), 'ticket.md');
  fs.writeFileSync(
    file,
    [
      '# Refactor search ranking',
      '',
      '## Acceptance Criteria',
      '- Boost exact symbol matches above fuzzy name matches.',
      '- Keep existing ranking untouched when no symbol hint matches.',
    ].join('\n'),
  );
  const exec = scriptedExecutor((prompt) => {
    if (prompt.startsWith('You audit')) return '{"missing":[],"invalid":[]}';
    if (prompt.startsWith('You model the business decisions')) {
      throw new Error('Formal spec LLM must NOT run in lightweight mode');
    }
    throw new Error(`unexpected prompt: ${prompt.slice(0, 80)}`);
  });
  const saved = process.env.ARW_SPEC_MODE;
  process.env.ARW_SPEC_MODE = 'lightweight';
  try {
    const res = await advanceTicket({ key: 'LW-1', fromFile: file, executor: exec, stopAtSpec: true });
    assert.equal(res.state, 'LIGHTWEIGHT_READY', res.message);
    assert.equal(fs.existsSync(path.join(res.dir, 'spec.json')), false, 'lightweight mode must not emit formal spec.json');
    assert.equal(fs.existsSync(path.join(res.dir, 'spec-lightweight.md')), true, 'lightweight mode writes spec-lightweight.md');
    assert.equal(gateState(res.dir, 'SPEC').decision, 'NOT_RECORDED', 'lightweight mode must never call recordGate');

    const loaded = approvedTicketInputs('LW-1');
    assert.equal(loaded.specMode, 'lightweight');
    assert.equal(loaded.approved, false);
    assert.ok(loaded.items && loaded.items.length >= 2);
    assert.match(loaded.specMarkdown, /Lightweight/i);
  } finally {
    if (saved === undefined) delete process.env.ARW_SPEC_MODE;
    else process.env.ARW_SPEC_MODE = saved;
  }

  // Auto-mode heuristic check.
  assert.equal(typeof shouldUseFormalSpec, 'function');
  assert.equal(
    shouldUseFormalSpec({
      items: [
        { id: 'AC1', risk: 'money', given: 'amount > 500', when: 'refund', then: 'require 2 approvers' },
        { id: 'AC2', risk: 'money', given: 'amount <= 500', when: 'refund', then: 'require 1 approver' },
      ],
    }),
    true,
  );
  assert.equal(
    shouldUseFormalSpec({
      items: [{ id: 'AC1', risk: 'normal', given: 'user opens page', when: 'clicks save', then: 'toast shows' }],
    }),
    false,
  );
});

// ---------- D. Red Team W3 Disputed Flag Policy ----------
test('D: ARW_REDTEAM_ACTION=flag marks FINDING_WITHDRAWN as disputed, keeps open, and repro still overrules to stands', () => {
  const finding = {
    id: 'B1-business-F1',
    severity: 'P1',
    category: 'bug',
    confidence: 'HIGH',
    title: 'Missing authorization check',
    asis: 'Allows edit without export permission',
    tobe: 'Returns 403',
    trigger: { given: 'edit-only user', when: 'POST /fork', then: '200 OK' },
    impact: 'Privilege escalation',
    authority: { kind: 'item', id: 'I1' },
    fix: { kind: 'code_change', reason: 'check permission', asis: 'allow()', tobe: 'requireExport()' },
    evidence: [{ kind: 'code', path: 'App.java', revision: 'reviewed', start_line: 10, end_line: 10, quote: 'allow()' }],
  };
  const packets = [{ unit_id: 'B1', role: 'business', packet: { findings: [finding], coverage: [], item_verdicts: [] } }];
  const jobs = [{ unit_id: 'B1', role: 'business', required: true, status: 'EXECUTED_PASS' }];
  const clusters = [{ id: 'C1', canonical_id: finding.id, members: [finding.id], votes: 1 }];
  const rebuttals = new Map([[finding.id, { verdict: 'FINDING_WITHDRAWN', reason: 'Maybe guarded upstream' }]]);

  const saved = process.env.ARW_REDTEAM_ACTION;
  process.env.ARW_REDTEAM_ACTION = 'flag';
  try {
    const out = computeOutcome({ packets, jobs, clusters, rebuttals, items: [] });
    assert.equal(out.findings[0].state, 'disputed');
    assert.equal(out.recommendation, 'changes_requested', 'disputed P1 must stay blocking until human review');

    // Publish comment body mentions disputed status.
    const body = commentBody(finding, out.findings[0], 'ctx1', null);
    assert.match(body, /disputed by red-team/i);

    // Execution repro still overrules disputed -> stands (CONFIRMED L3).
    const repro = new Map([[finding.id, { status: 'RED_PROVEN', control: 'fix', fix: { verified: true }, test: { path: 'T.java' } }]]);
    const overruled = computeOutcome({ packets, jobs, clusters, rebuttals, items: [], repro });
    assert.equal(overruled.findings[0].state, 'stands');
    assert.equal(overruled.findings[0].label, 'CONFIRMED');
    assert.equal(overruled.findings[0].withdrawal_overruled, true);
  } finally {
    if (saved === undefined) delete process.env.ARW_REDTEAM_ACTION;
    else process.env.ARW_REDTEAM_ACTION = saved;
  }
});

// ---------- E. Eval X0: Reverse-SZZ Clean PR Mining & FDR / Corpus Health ----------
test('E: mineCleanPrs selects old unblamed source PRs and excludes commits blamed by later fixes', () => {
  assert.equal(typeof mineCleanPrs, 'function', 'mineCleanPrs must be exported from eval-corpus.js');
  const repo = tmpDir('arw-clean-mine-');
  const gitEnv = (dateIso) => ({ ...process.env, GIT_AUTHOR_DATE: dateIso, GIT_COMMITTER_DATE: dateIso });
  const g = (args, dateIso) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: dateIso ? gitEnv(dateIso) : process.env, windowsHide: true }).trim();

  g(['init']);
  g(['config', 'user.email', 't@example.com']);
  g(['config', 'user.name', 'Test']);

  // Base commit (400 days before 2026-12-01 -> 2025-10-01)
  fs.writeFileSync(path.join(repo, 'clean.js'), 'function a() { return 1; }\n');
  fs.writeFileSync(path.join(repo, 'buggy.js'), 'function b() { return 1; }\n');
  g(['add', '-A']);
  g(['commit', '-m', 'initial commit'], '2025-10-01T10:00:00Z');

  // Candidate 1: clean feature commit (300 days old, >=10 lines, never fixed later)
  const cleanLines = Array.from({ length: 14 }, (_, i) => `function helper${i}(x) { return x + ${i}; }`).join('\n') + '\n';
  fs.writeFileSync(path.join(repo, 'clean.js'), cleanLines);
  g(['add', '-A']);
  g(['commit', '-m', 'Add helper utilities for formatting'], '2026-01-15T10:00:00Z');
  const cleanSha = g(['rev-parse', 'HEAD']);

  // Candidate 2: buggy feature commit (290 days old, >=10 lines, later fixed!)
  const buggyLines = Array.from({ length: 12 }, (_, i) => `function calc${i}(x) { return x - ${i}; }`).join('\n') + '\n';
  fs.writeFileSync(path.join(repo, 'buggy.js'), buggyLines);
  g(['add', '-A']);
  g(['commit', '-m', 'Add calculator module'], '2026-01-25T10:00:00Z');
  const buggySha = g(['rev-parse', 'HEAD']);

  // Later fix commit blaming buggySha (5 days ago)
  fs.writeFileSync(path.join(repo, 'buggy.js'), buggyLines.replace('return x - 0;', 'return x + 0;'));
  g(['add', '-A']);
  g(['commit', '-m', 'fix: off-by-one in calc0'], '2026-11-25T10:00:00Z');

  const res = mineCleanPrs({ repo, prefix: 'demo', limit: 10, minAgeDays: 180, minLines: 10, maxLines: 400 });
  const heads = res.candidates.map((c) => c.head);
  assert.ok(heads.includes(cleanSha), `expected cleanSha ${cleanSha} to be mined; got ${JSON.stringify(res)}`);
  assert.ok(!heads.includes(buggySha), 'buggy commit blamed by a later fix must be excluded');
  const cleanCand = res.candidates.find((c) => c.head === cleanSha);
  assert.equal(cleanCand.clean, true);
  assert.deepEqual(cleanCand.expected, []);
  assert.equal(cleanCand.source.kind, 'reverse-szz-clean');
});

test('E: eval aggregate computes FDR, effective_precision, F0.5/F2 on clean PRs, and corpusHealth reports readiness', () => {
  const scores = [
    { id: 'bug-1', clean: false, status: 'EXECUTED_PASS', expected: 2, scored_expected: 2, found: 1, tp: 1, fp: 0, unlabelled: 0, not_expected: 0, clean_false_alarms: 0, clean_alarm: false, core_expected: 2, core_found: 1, severity_ok: 1, near_found: 0, cost: { calls: 5, input_tokens: 1000, output_tokens: 100 }, wall_ms: 1000, details: { expected: [], findings: [] } },
    { id: 'clean-1', clean: true, status: 'EXECUTED_PASS', expected: 0, scored_expected: 0, found: 0, tp: 0, fp: 0, unlabelled: 1, not_expected: 0, clean_false_alarms: 1, clean_alarm: true, core_expected: 0, core_found: 0, severity_ok: 0, near_found: 0, cost: { calls: 5, input_tokens: 1000, output_tokens: 100 }, wall_ms: 1000, details: { expected: [], findings: [] } },
    { id: 'clean-2', clean: true, status: 'EXECUTED_PASS', expected: 0, scored_expected: 0, found: 0, tp: 0, fp: 0, unlabelled: 0, not_expected: 0, clean_false_alarms: 0, clean_alarm: false, core_expected: 0, core_found: 0, severity_ok: 0, near_found: 0, cost: { calls: 5, input_tokens: 1000, output_tokens: 100 }, wall_ms: 1000, details: { expected: [], findings: [] } },
  ];
  const totals = aggregate(scores);
  // 1 TP, 1 clean false alarm -> effective_precision = 0.5, FDR = 0.5, F0.5 = 0.5, F2 = 0.5
  assert.equal(totals.effective_fp, 1);
  assert.equal(totals.effective_precision, 0.5);
  assert.equal(totals.fdr, 0.5);
  assert.equal(totals.f05, 0.5);
  assert.equal(totals.f2, 0.5);
  assert.equal(totals.clean_false_alarm_rate, 0.5);

  const md = renderScorecard({ id: 'test-x0', started_at: '2026-12-01', tool_sha256: 'abc123456789', totals, cases: scores });
  assert.match(md, /FDR 50%/);

  assert.equal(typeof corpusHealth, 'function', 'corpusHealth must be exported from eval.js');
  const unhealthy = corpusHealth([{ id: 'b1', expected: [{ id: 'E1' }], not_expected: [] }]);
  assert.equal(unhealthy.precision_measurable, false);
  assert.equal(unhealthy.clean_cases, 0);
  const healthy = corpusHealth([
    { id: 'b1', expected: [{ id: 'E1' }], not_expected: [] },
    ...Array.from({ length: 15 }, (_, i) => ({ id: `c${i}`, clean: true, expected: [], not_expected: [] })),
  ]);
  assert.equal(healthy.precision_measurable, true);
  assert.equal(healthy.clean_cases, 15);
  assert.equal(healthy.gaps.length, 0);
});

// ---------- Step 0: ARW_HUNT_LENSES=0 and eval matrix per-cell flags ----------
test('Step 0: ARW_HUNT_LENSES=0 disables V0 free-hunt lenses while keeping P0 when ARW_PLAIN_REVIEW=on', () => {
  const { huntUnits, freeReviewUnits } = require('../src/lib/plan');
  const units = huntUnits(['src/a.js', 'src/b.js'], { ARW_HUNT_LENSES: '0', ARW_PLAIN_REVIEW: 'on' });
  assert.deepEqual(units.map((u) => u.id), ['P0'], 'ARW_HUNT_LENSES=0 must not emit V0');

  const offUnits = huntUnits(['src/a.js'], { ARW_HUNT_LENSES: 'off', ARW_PLAIN_REVIEW: 'off' });
  assert.deepEqual(offUnits, [], 'ARW_HUNT_LENSES=off + ARW_PLAIN_REVIEW=off emits 0 hunt units');

  // freeReviewUnits must still guard against producing 0 units when both are off.
  const savedL = process.env.ARW_HUNT_LENSES;
  const savedP = process.env.ARW_PLAIN_REVIEW;
  process.env.ARW_HUNT_LENSES = '0';
  process.env.ARW_PLAIN_REVIEW = 'off';
  try {
    const fallback = freeReviewUnits(['src/a.js']);
    assert.ok(fallback.units.length >= 1, 'freeReviewUnits must never return 0 units');
  } finally {
    if (savedL === undefined) delete process.env.ARW_HUNT_LENSES;
    else process.env.ARW_HUNT_LENSES = savedL;
    if (savedP === undefined) delete process.env.ARW_PLAIN_REVIEW;
    else process.env.ARW_PLAIN_REVIEW = savedP;
  }
});

test('Step 0: eval.js validates and merges per-cell flags for runMatrix without mutating CONFIGS', () => {
  const { resolveConfigFlags, CONFIGS } = require('../src/lib/eval');
  assert.equal(typeof resolveConfigFlags, 'function', 'resolveConfigFlags must be exported from eval.js');
  const merged = resolveConfigFlags('free-review', { skipRebuttals: true, skipSynthesis: true });
  assert.deepEqual(merged, { freeReview: true, noRepro: true, skipRebuttals: true, skipSynthesis: true });
  assert.equal(CONFIGS['free-review'].skipRebuttals, undefined, 'CONFIGS must not be mutated');
  assert.throws(() => resolveConfigFlags('multi-agent', { unknownFlag: true }), /unknown flag/i);
});
