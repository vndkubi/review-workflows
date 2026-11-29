'use strict';
// Incident: 20261129-082654Z-p2-sentry5-luna-multi (B2-technical rejected 3x
// for viewpoint_verdicts "fail" on CK-DK-1 / CK-OR-1 when a finding already
// existed on the same code under inferred/requirement authority; also
// fix.asis slightly outside cited evidence lines).
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, sh, write } = require('./helpers');
const git = require('../src/lib/git');
const { freezeContext } = require('../src/lib/freeze');
const { makeSources, canonicalizeCandidate, validatePacket } = require('../src/lib/validate');

const FILE = 'src/service.py';
const BASE = `def run(data):
    x = data.get("a")
    return x
`;
const HEAD = `def run(data, ids, events):
    x = data.get("wrong_key")
    out = []
    for i, ev in zip(ids, events.values()):
        out.append((i, ev))
    return out
`;
const CHECKLIST = [
  '- CK-DK-1: Keys and field names written and read for the same dict match.',
  '- CK-OR-1: Code does not rely on an order the source does not guarantee.',
  '- CK-TS-1: Tests cover the change.',
].join('\n') + '\n';

function setup() {
  const dir = tmpDir('arw-repair-hygiene-');
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, FILE, BASE);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = git.revParse(dir, 'HEAD');
  write(dir, FILE, HEAD);
  sh(dir, ['commit', '-q', '-am', 'head']);
  const head = git.revParse(dir, 'HEAD');
  const runDir = tmpDir('arw-repair-run-');
  const unit = {
    id: 'B2',
    kind: 'business',
    desc: 'service',
    roles: ['technical'],
    covers: [`file:${FILE}`],
    depends_on: [],
    checks: ['CK-DK-1', 'CK-OR-1'],
    check_sites: {
      'CK-DK-1': [{ path: FILE, line: 2, text: 'x = data.get("wrong_key")' }],
      'CK-OR-1': [{ path: FILE, line: 4, text: 'for i, ev in zip(ids, events.values()):' }],
    },
    impacts: [],
    leads: [],
  };
  const context = freezeContext({
    runDir,
    checkout: dir,
    base,
    head,
    changed: git.changedFiles(dir, base, head),
    reviewable: [FILE],
    patch: git.diffPatch(dir, base, head),
    review: { units: [unit], required_coverage: [`file:${FILE}`] },
    inputs: [
      { id: 'requirements', kind: 'spec', content: 'AC1: return paired events in order.\n' },
      { id: 'evidence-pack', kind: 'evidence', content: '# pack\n' },
    ],
  });
  return { sources: makeSources(runDir, context), context, unit };
}

function basePacket(context, overrides = {}) {
  return {
    schema_version: '1.0',
    context_digest: context.context_digest,
    unit_id: 'B2',
    role: 'technical',
    summary: 'checked service',
    dependency_refs: [],
    coverage: [
      {
        id: `file:${FILE}`,
        disposition: 'reviewed',
        evidence: [{ kind: 'code', path: FILE, start_line: 2, end_line: 4, quote: 'x = data.get("wrong_key")' }],
        note: 'reviewed',
      },
    ],
    item_verdicts: [],
    viewpoint_verdicts: [],
    impact_verdicts: [],
    findings: [],
    recommendation: 'findings',
    ...overrides,
  };
}

test('canonicalizeCandidate auto-links inferred finding to failed curated_viewpoint when code overlaps', () => {
  const { sources, context, unit } = setup();
  const pkt = basePacket(context, {
    viewpoint_verdicts: [
      {
        viewpoint: 'CK-DK-1',
        verdict: 'fail',
        evidence: [{ kind: 'code', path: FILE, start_line: 2, end_line: 2, quote: 'x = data.get("wrong_key")' }],
        note: 'wrong key',
      },
      {
        viewpoint: 'CK-OR-1',
        verdict: 'cannot_determine',
        evidence: [],
        note: 'n',
      },
    ],
    findings: [
      {
        id: 'B2-technical-F1',
        severity: 'P2',
        category: 'defect',
        confidence: 'LIKELY',
        title: 'Wrong dict key',
        asis: 'reads wrong_key',
        tobe: 'reads a',
        impact: 'always None',
        items: [],
        evidence: [{ kind: 'code', path: FILE, start_line: 2, end_line: 2, quote: 'x = data.get("wrong_key")' }],
        fix: { kind: 'code_change', asis: 'x = data.get("wrong_key")', tobe: 'x = data.get("a")', reason: 'use real key' },
        authority: {
          kind: 'inferred',
          id: 'engineering-judgement',
          source: { kind: 'code', path: FILE, start_line: 2, end_line: 2, quote: 'x = data.get("wrong_key")' },
        },
        trigger: { given: 'data={"a":1}', when: 'run(data)', then: 'returns None' },
        verification: { method: 'inspected', detail: 'read line 2', evidence: [] },
      },
    ],
  });

  const changes = canonicalizeCandidate(pkt, sources, unit);
  assert.ok(changes.some((c) => c.includes('CK-DK-1')), `expected CK-DK-1 auto-link, got: ${changes.join('; ')}`);
  assert.equal(pkt.findings[0].authority.kind, 'curated_viewpoint');
  assert.equal(pkt.findings[0].authority.id, 'CK-DK-1');
  const errors = validatePacket(pkt, { sources, unit, role: 'technical', items: [], expectedDependencyRefs: [] });
  assert.deepEqual(errors, []);
});

test('validatePacket accepts failed viewpoint backed by overlapping requirement-authority finding, and still rejects unbacked fail', () => {
  const { sources, context, unit } = setup();
  const pkt = basePacket(context, {
    viewpoint_verdicts: [
      { viewpoint: 'CK-DK-1', verdict: 'cannot_determine', evidence: [], note: 'n' },
      {
        viewpoint: 'CK-OR-1',
        verdict: 'fail',
        evidence: [{ kind: 'code', path: FILE, start_line: 4, end_line: 4, quote: 'for i, ev in zip(ids, events.values()):' }],
        note: 'dict order mismatch',
      },
    ],
    findings: [
      {
        id: 'B2-technical-F1',
        severity: 'P2',
        category: 'defect',
        confidence: 'LIKELY',
        title: 'zip(ids, events.values()) misaligns order',
        asis: 'zips values directly',
        tobe: 'looks up events[i]',
        impact: 'wrong pairing',
        items: [],
        evidence: [{ kind: 'code', path: FILE, start_line: 4, end_line: 5, quote: 'for i, ev in zip(ids, events.values()):' }],
        fix: { kind: 'code_change', asis: 'for i, ev in zip(ids, events.values()):', tobe: 'for i in ids:', reason: 'preserve order' },
        authority: {
          kind: 'requirement',
          id: 'AC1',
          source: { kind: 'input', path: 'requirements', start_line: 1, end_line: 1, quote: 'AC1: return paired events in order.' },
        },
        trigger: { given: 'missing id', when: 'run()', then: 'misaligned' },
        verification: { method: 'inspected', detail: 'read line 4', evidence: [] },
      },
    ],
  });

  canonicalizeCandidate(pkt, sources, unit);
  const errors = validatePacket(pkt, {
    sources,
    unit,
    role: 'technical',
    items: [],
    requirements: { items: [{ id: 'AC1' }] },
    expectedDependencyRefs: [],
  });
  assert.deepEqual(errors, []);
  // Still keeps requirement authority intact.
  assert.equal(pkt.findings[0].authority.kind, 'requirement');

  // Unbacked fail (no overlapping finding) must still be rejected.
  const unbacked = basePacket(context, {
    recommendation: 'no_findings',
    viewpoint_verdicts: [
      { viewpoint: 'CK-DK-1', verdict: 'fail', evidence: [{ kind: 'code', path: FILE, start_line: 2, end_line: 2, quote: 'x = data.get("wrong_key")' }], note: 'fail' },
      { viewpoint: 'CK-OR-1', verdict: 'cannot_determine', evidence: [], note: 'n' },
    ],
    findings: [],
  });
  const badErrors = validatePacket(unbacked, { sources, unit, role: 'technical', items: [], expectedDependencyRefs: [] });
  assert.ok(badErrors.some((e) => /"fail" for CK-DK-1 needs a finding/.test(e)), badErrors.join('\n'));
});

test('canonicalizeCandidate widens evidence range for adjacent verbatim fix.asis and rejects fabricated fix.asis', () => {
  const { sources, context, unit } = setup();
  const pkt = basePacket(context, {
    viewpoint_verdicts: [
      { viewpoint: 'CK-DK-1', verdict: 'cannot_determine', evidence: [], note: 'n' },
      { viewpoint: 'CK-OR-1', verdict: 'cannot_determine', evidence: [], note: 'n' },
    ],
    findings: [
      {
        id: 'B2-technical-F1',
        severity: 'P2',
        category: 'defect',
        confidence: 'LIKELY',
        title: 'Adjacent fix.asis',
        asis: 'zips dict values',
        tobe: 'index by id',
        impact: 'wrong order',
        items: [],
        // Evidence points to line 4, while fix.asis is verbatim on line 2 (above start_line, outside regionText).
        evidence: [{ kind: 'code', path: FILE, start_line: 4, end_line: 4, quote: 'for i, ev in zip(ids, events.values()):' }],
        fix: { kind: 'code_change', asis: 'x = data.get("wrong_key")', tobe: 'x = data.get("a")', reason: 'use real key' },
        authority: {
          kind: 'inferred',
          id: 'engineering-judgement',
          source: { kind: 'code', path: FILE, start_line: 2, end_line: 2, quote: 'x = data.get("wrong_key")' },
        },
        trigger: { given: 'ids', when: 'run', then: 'misaligned' },
        verification: { method: 'inspected', detail: 'read file', evidence: [] },
      },
    ],
  });
  const changes = canonicalizeCandidate(pkt, sources, unit);
  assert.ok(changes.some((c) => c.includes('fix.asis') || c.includes('widened')), changes.join('; '));
  const errors = validatePacket(pkt, { sources, unit, role: 'technical', items: [], expectedDependencyRefs: [] });
  assert.deepEqual(errors, []);

  // Fabricated fix.asis not in file must still be rejected.
  pkt.findings[0].fix.asis = 'nonexistent_line_in_file()';
  const bad = validatePacket(pkt, { sources, unit, role: 'technical', items: [], expectedDependencyRefs: [] });
  assert.ok(bad.some((e) => /fix\.asis: must be copied verbatim/.test(e)), bad.join('\n'));
});
