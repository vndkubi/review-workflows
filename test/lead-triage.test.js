'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, sh, write, makeRepo, evidenceAt, viewpointVerdicts, impactVerdicts, leadVerdicts, coverageIdsOf } = require('./helpers');
const { assignLeads, leadLine } = require('../src/lib/lead-checks');
const { validatePacket, canonicalizeCandidate, makeSources } = require('../src/lib/validate');
const { computeOutcome } = require('../src/lib/outcome');
const { freezeContext } = require('../src/lib/freeze');
const { renderReport } = require('../src/lib/report');
const { writeJsonAtomic, ensureDir } = require('../src/lib/util');
const git = require('../src/lib/git');
const path = require('node:path');

test('lead-checks assigns added-line linter/secret leads to owning units and enforces cap', () => {
  const units = [
    { id: 'T1', kind: 'technical', roles: ['technical'], covers: ['file:src/A.java'] },
    { id: 'V0', kind: 'viewpoint', roles: ['technical'], covers: ['file:src/A.java', 'viewpoint:security'] },
  ];
  const staticRecord = {
    linters: [
      {
        tool: 'secrets',
        hits: [
          { path: 'src/A.java', line: 5, rule: 'arw.secret.aws-access-key', message: 'Potential AWS key', on_added_line: true },
          { path: 'src/A.java', line: 2, rule: 'old', message: 'old line', on_added_line: false },
        ],
      },
      {
        tool: 'semgrep',
        hits: [
          { path: 'src/A.java', line: 9, rule: 'sql-concat', message: 'SQL concat', on_added_line: true },
          { path: 'src/A.java', line: 9, rule: 'sql-concat', message: 'SQL concat dup', on_added_line: true },
        ],
      },
    ],
  };
  assignLeads(units, staticRecord);
  assert.equal(units[0].leads.length, 2);
  assert.equal(units[0].leads[0].id, 'L1');
  assert.equal(units[0].leads[1].id, 'L2');
  assert.equal(units[1].leads.length, 0, 'viewpoint units do not own lead triage');
  assert.match(leadLine(units[0].leads[0]), /L1 \[secrets\/arw\.secret\.aws-access-key\] src\/A\.java:5/);
});

test('validatePacket, computeOutcome and renderReport enforce and display lead_verdicts (including triaged_out)', () => {
  const { dir, base, head } = makeRepo();
  const runDir = tmpDir('arw-lead-run-');
  const patch = git.diffPatch(dir, base, head);
  const unit = {
    id: 'T1',
    kind: 'technical',
    desc: 'order service',
    roles: ['technical'],
    covers: ['file:src/main/java/com/acme/OrderService.java'],
    depends_on: [],
    checks: [],
    impacts: [],
    leads: [
      { id: 'L1', tool: 'semgrep', rule: 'java.test-rule', path: 'src/main/java/com/acme/OrderService.java', line: 8, message: 'Suspicious comparison' },
    ],
  };
  const context = freezeContext({
    runDir,
    checkout: dir,
    base,
    head,
    changed: git.changedFiles(dir, base, head),
    reviewable: ['src/main/java/com/acme/OrderService.java'],
    patch,
    review: { units: [unit], required_coverage: ['file:src/main/java/com/acme/OrderService.java'] },
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });
  const sources = makeSources(runDir, context);
  const ev = evidenceAt(dir, head, 'src/main/java/com/acme/OrderService.java', 'if (member && total.compareTo(THRESHOLD) > 0)');

  const basePacket = {
    schema_version: '1.0',
    context_digest: context.context_digest,
    unit_id: 'T1',
    role: 'technical',
    summary: 'checked',
    dependency_refs: [],
    coverage: [{ id: 'file:src/main/java/com/acme/OrderService.java', disposition: 'reviewed', evidence: [ev], note: 'checked' }],
    item_verdicts: [],
    viewpoint_verdicts: [],
    impact_verdicts: [],
    findings: [],
    recommendation: 'no_findings',
  };

  // Missing lead_verdicts rejected when unit.leads is non-empty.
  const errMissing = validatePacket({ ...basePacket }, { sources, unit, role: 'technical' });
  assert.ok(errMissing.some((e) => e.includes('missing a verdict for L1')), errMissing.join('\n'));

  // triaged_out without code evidence rejected.
  const errNoEv = validatePacket({ ...basePacket, lead_verdicts: [{ lead: 'L1', verdict: 'triaged_out', evidence: [], note: 'false positive' }] }, { sources, unit, role: 'technical' });
  assert.ok(errNoEv.some((e) => e.includes('triaged_out') && e.includes('code evidence')), errNoEv.join('\n'));

  // triaged_out with hunk anchor resolves via canonicalizeCandidate and validates!
  const goodPacket = {
    ...basePacket,
    lead_verdicts: [{ lead: 'L1', verdict: 'triaged_out', evidence: [{ kind: 'code', anchor: 'H1', path: '-', start_line: 0, end_line: 0, quote: '-' }], note: 'BigDecimal compareTo is null-safe here' }],
  };
  canonicalizeCandidate(goodPacket, sources);
  const errGood = validatePacket(goodPacket, { sources, unit, role: 'technical' });
  assert.deepEqual(errGood, []);

  // Outcome rolls up lead triage and report renders triaged_out explicitly.
  const revDir = path.join(runDir, 'review', 'revisions', context.context_id);
  writeJsonAtomic(path.join(ensureDir(path.join(revDir, 'packets', 'technical')), 'T1.json'), goodPacket);
  const outcome = computeOutcome({
    units: [unit],
    jobs: [{ unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS', errors: [] }],
    packets: [{ unit_id: 'T1', role: 'technical', packet: goodPacket }],
    rebuttals: new Map(),
    clusters: [],
    items: [],
    repro: new Map(),
  });
  assert.equal(outcome.leads.length, 1);
  assert.equal(outcome.leads[0].verdict, 'triaged_out');

  const validation = {
    context_id: context.context_id,
    context_digest: context.context_digest,
    recommendation: outcome.recommendation,
    complete: outcome.complete,
    human_gate: { recorded: 'NONE', bound_to_current_context: false },
    usage: { calls: 1, repair_calls: 0, input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 },
    jobs: [{ unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS', errors: [] }],
    findings: outcome.findings,
    gaps: outcome.gaps,
    items: outcome.items,
    checks: outcome.checks,
    impacts: outcome.impacts,
    leads: outcome.leads,
  };
  const md = renderReport(runDir, validation, { repo: 'acme/shop', pr: 1, title: 'test', head_sha: head });
  assert.match(md, /## Static leads triage/);
  assert.match(md, /triaged_out/);
  assert.match(md, /BigDecimal compareTo is null-safe here/);
});
