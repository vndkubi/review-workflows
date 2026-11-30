'use strict';
// Phase 5A TDD: Auto-Canonicalizer v2 & Red-Team Strict Range Hints.
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, sh, write } = require('./helpers');
const git = require('../src/lib/git');
const { sha256Value } = require('../src/lib/util');
const { freezeContext } = require('../src/lib/freeze');
const { makeSources, canonicalizeCandidate, validatePacket, validateRebuttal } = require('../src/lib/validate');

const FILE = 'src/Service.java';
const CALLER = 'src/Caller.java';

function buildLongJavaFile() {
  const lines = ['package com.acme;', '', 'public class Service {'];
  // Occurrence 1 at line 5
  lines.push('  public String normalizeEarly(String rawInput) {');
  lines.push('    String cleanedValue = rawInput.trim().toLowerCase();');
  lines.push('    return cleanedValue;');
  lines.push('  }');
  // Filler lines (lines 8..107)
  for (let i = 0; i < 100; i += 1) {
    lines.push(`  // filler line ${i + 1}`);
  }
  // Occurrence 2 at line 109 (far from occurrence 1, unique within ±40)
  lines.push('  public String normalizeLate(String rawInput) {');
  lines.push('    String cleanedValue = rawInput.trim().toLowerCase();');
  lines.push('    return cleanedValue;');
  lines.push('  }');
  // Two close duplicate lines at 114 and 120 (ambiguous within ±40)
  lines.push('  public String dupA(String rawInput) {');
  lines.push('    String duplicatedGuard = rawInput.replaceAll("a", "b");');
  lines.push('    return duplicatedGuard;');
  lines.push('  }');
  lines.push('  public String dupB(String rawInput) {');
  lines.push('    String duplicatedGuard = rawInput.replaceAll("a", "b");');
  lines.push('    return duplicatedGuard;');
  lines.push('  }');
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

function setup({ withRelated = false } = {}) {
  const dir = tmpDir('arw-p5a-repo-');
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, FILE, 'package com.acme;\npublic class Service {}\n');
  write(dir, CALLER, 'package com.acme;\npublic class Caller {\n  public String run(Service s) { return s.normalizeLate("x"); }\n}\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = git.revParse(dir, 'HEAD');
  write(dir, FILE, buildLongJavaFile());
  sh(dir, ['commit', '-q', '-am', 'head']);
  const head = git.revParse(dir, 'HEAD');

  const related = [];
  if (withRelated) {
    const rdir = tmpDir('arw-p5a-rel-');
    sh(rdir, ['init', '-q', '-b', 'main']);
    write(rdir, 'lib/Client.java', 'public class Client {\n  public void ping() {}\n}\n');
    sh(rdir, ['add', '-A']);
    sh(rdir, ['commit', '-q', '-m', 'init']);
    related.push({ name: 'acme/client', dir: rdir, sha: git.revParse(rdir, 'HEAD') });
  }

  const runDir = tmpDir('arw-p5a-run-');
  const unit = {
    id: 'B1',
    kind: 'business',
    desc: 'service unit',
    roles: ['technical'],
    covers: [`file:${FILE}`],
    depends_on: [],
    checks: ['CK-ER-1'],
    check_sites: {},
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
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
    related,
  });
  return { runDir, context, sources: makeSources(runDir, context), unit };
}

function makePacket(context, overrides = {}) {
  return {
    schema_version: '1.0',
    context_digest: context.context_digest,
    unit_id: 'B1',
    role: 'technical',
    summary: 'summary',
    dependency_refs: [],
    coverage: [
      {
        id: `file:${FILE}`,
        disposition: 'reviewed',
        evidence: [{ kind: 'code', path: FILE, start_line: 4, end_line: 6, quote: 'public String normalizeEarly(String rawInput) {' }],
        note: 'checked',
      },
    ],
    item_verdicts: [],
    viewpoint_verdicts: [{ viewpoint: 'CK-ER-1', verdict: 'cannot_determine', evidence: [], note: 'n' }],
    impact_verdicts: [],
    findings: [],
    recommendation: 'no_findings',
    ...overrides,
  };
}

test('5A.1 strips self-repo tag on local code evidence but preserves valid related repo and unknown non-local repo', () => {
  const { context, sources, unit } = setup({ withRelated: true });
  const pkt = makePacket(context, {
    coverage: [
      {
        id: `file:${FILE}`,
        disposition: 'reviewed',
        evidence: [
          { kind: 'code', repo: 'appsmithorg/appsmith', path: FILE, start_line: 4, end_line: 6, quote: 'public String normalizeEarly(String rawInput) {' },
        ],
        note: 'checked',
      },
    ],
  });
  const changes = canonicalizeCandidate(pkt, sources, unit);
  assert.equal('repo' in pkt.coverage[0].evidence[0], false, 'self-repo tag should be stripped');
  assert.ok(changes.some((c) => /repo/i.test(c) && /appsmithorg\/appsmith/.test(c)), changes.join('\n'));
  assert.deepEqual(validatePacket(pkt, { sources, unit, role: 'technical', items: [], expectedDependencyRefs: [] }), []);

  // Real related repo must NOT be stripped.
  const relCand = {
    evidence: [{ kind: 'code', repo: 'acme/client', path: 'lib/Client.java', start_line: 2, end_line: 2, quote: 'public void ping() {}' }],
  };
  canonicalizeCandidate(relCand, sources, unit);
  assert.equal(relCand.evidence[0].repo, 'acme/client', 'valid related repo must be preserved');

  // Unknown repo pointing to a path that does NOT exist locally must NOT be stripped (validator should reject).
  const badCand = {
    evidence: [{ kind: 'code', repo: 'other/repo', path: 'nonexistent/File.java', start_line: 1, end_line: 1, quote: 'x' }],
  };
  canonicalizeCandidate(badCand, sources, unit);
  assert.equal(badCand.evidence[0].repo, 'other/repo', 'non-local unknown repo must remain for validator');

  // Whitespace-only or empty repo string on local code evidence must also be dropped so validateEvidence does not reject it.
  const wsRepoCand = makePacket(context, {
    coverage: [
      {
        id: `file:${FILE}`,
        disposition: 'reviewed',
        evidence: [
          { kind: 'code', repo: '   ', path: FILE, start_line: 4, end_line: 6, quote: 'public String normalizeEarly(String rawInput) {' },
        ],
        note: 'checked',
      },
    ],
  });
  canonicalizeCandidate(wsRepoCand, sources, unit);
  assert.equal('repo' in wsRepoCand.coverage[0].evidence[0], false, 'whitespace-only repo must be stripped');
  assert.deepEqual(validatePacket(wsRepoCand, { sources, unit, role: 'technical', items: [], expectedDependencyRefs: [] }), []);
});

test('5A.2 snaps local ±40-line unique verbatim quotes even when repeated elsewhere, and refuses ambiguous local matches', () => {
  const { sources } = setup();
  // Exact quote appears at line 5 AND line 109; cited near line 115 (off by 6 lines) -> unique within 75..155!
  const cand = {
    evidence: [
      { kind: 'code', path: FILE, start_line: 115, end_line: 115, quote: 'String cleanedValue = rawInput.trim().toLowerCase();' },
    ],
  };
  const changes = canonicalizeCandidate(cand, sources);
  assert.equal(cand.evidence[0].start_line, 109, `expected snap to 109, changes=${changes.join('; ')}`);
  assert.equal(cand.evidence[0].end_line, 109);

  // Ambiguous within ±40 (lines 113 and 117 both match; cited at 105, outside END_SLACK) -> must NOT snap!
  const ambig = {
    evidence: [
      { kind: 'code', path: FILE, start_line: 105, end_line: 105, quote: 'String duplicatedGuard = rawInput.replaceAll("a", "b");' },
    ],
  };
  canonicalizeCandidate(ambig, sources);
  assert.equal(ambig.evidence[0].start_line, 105, 'ambiguous quote within ±40 must NOT snap');

  // Short quote (<12 alphanumeric chars) must NOT local-snap when repeated.
  const shortCand = {
    evidence: [
      { kind: 'code', path: FILE, start_line: 112, end_line: 112, quote: 'return x;' },
    ],
  };
  canonicalizeCandidate(shortCand, sources);
  assert.equal(shortCand.evidence[0].start_line, 112);
});

test('5A.3 canonicalizes broken policy authority source lines from frozen policy input (only when viewpoint id exists)', () => {
  const { context, sources, unit } = setup();
  const pkt = makePacket(context, {
    recommendation: 'findings',
    viewpoint_verdicts: [
      { viewpoint: 'CK-ER-1', verdict: 'fail', evidence: [{ kind: 'code', path: FILE, start_line: 4, end_line: 6, quote: 'public String normalizeEarly(String rawInput) {' }], note: 'fails' },
    ],
    findings: [
      {
        id: 'B1-technical-F1',
        severity: 'P2',
        category: 'defect',
        confidence: 'LIKELY',
        title: 'Null input throws NPE',
        asis: 'calls trim on null',
        tobe: 'guards null',
        impact: 'crash',
        items: [],
        evidence: [{ kind: 'code', path: FILE, start_line: 5, end_line: 5, quote: 'String cleanedValue = rawInput.trim().toLowerCase();' }],
        fix: { kind: 'code_change', asis: 'String cleanedValue = rawInput.trim().toLowerCase();', tobe: 'String cleanedValue = rawInput == null ? "" : rawInput.trim().toLowerCase();', reason: 'guard null' },
        authority: {
          kind: 'curated_viewpoint',
          id: 'CK-ER-1',
          // Wrong line number & paraphrased quote (like keycloak::B2-technical line 42-42)
          source: { kind: 'input', path: 'policy-policies-checklist', start_line: 999, end_line: 999, quote: 'CK-ER-1 wrong paraphrased text' },
        },
        trigger: { given: 'rawInput=null', when: 'normalizeEarly(null)', then: 'NPE' },
        verification: { method: 'inspected', detail: 'checked', evidence: [] },
      },
    ],
  });
  const changes = canonicalizeCandidate(pkt, sources, unit);
  assert.ok(changes.some((c) => /authority\.source/i.test(c) && /CK-ER-1/.test(c)), changes.join('\n'));
  assert.deepEqual(validatePacket(pkt, { sources, unit, role: 'technical', items: [], expectedDependencyRefs: [] }), []);

  // Also canonicalize when authority.source has a valid quote but an illegal extra field (e.g. repo on input evidence).
  pkt.findings[0].authority.source.repo = 'bogus/repo';
  const changes2 = canonicalizeCandidate(pkt, sources, unit);
  assert.ok(changes2.some((c) => /authority\.source/i.test(c)), changes2.join('\n'));
  assert.equal('repo' in pkt.findings[0].authority.source, false);
  assert.deepEqual(validatePacket(pkt, { sources, unit, role: 'technical', items: [], expectedDependencyRefs: [] }), []);
});

test('5A.4 reverse-syncs viewpoint_verdicts to fail when finding cites curated_viewpoint, and syncs recommendation to findings', () => {
  const { context, sources, unit } = setup();
  const pkt = makePacket(context, {
    // Contradiction: model left recommendation="no_findings" and viewpoint_verdicts="pass" even though F1 cites CK-ER-1
    recommendation: 'no_findings',
    viewpoint_verdicts: [
      { viewpoint: 'CK-ER-1', verdict: 'pass', evidence: [{ kind: 'code', path: FILE, start_line: 4, end_line: 6, quote: 'public String normalizeEarly(String rawInput) {' }], note: 'looks fine' },
    ],
    findings: [
      {
        id: 'B1-technical-F1',
        severity: 'P2',
        category: 'defect',
        confidence: 'LIKELY',
        title: 'Null input throws NPE',
        asis: 'calls trim on null',
        tobe: 'guards null',
        impact: 'crash',
        items: [],
        evidence: [{ kind: 'code', path: FILE, start_line: 5, end_line: 5, quote: 'String cleanedValue = rawInput.trim().toLowerCase();' }],
        fix: { kind: 'code_change', asis: 'String cleanedValue = rawInput.trim().toLowerCase();', tobe: 'String cleanedValue = rawInput == null ? "" : rawInput.trim().toLowerCase();', reason: 'guard null' },
        authority: {
          kind: 'curated_viewpoint',
          id: 'CK-ER-1',
          source: { kind: 'input', path: 'policy-policies-checklist', start_line: 999, end_line: 999, quote: 'CK-ER-1' },
        },
        trigger: { given: 'rawInput=null', when: 'normalizeEarly(null)', then: 'NPE' },
        verification: { method: 'inspected', detail: 'checked', evidence: [] },
      },
    ],
  });
  const changes = canonicalizeCandidate(pkt, sources, unit);
  assert.equal(pkt.recommendation, 'findings');
  assert.equal(pkt.viewpoint_verdicts[0].verdict, 'fail');
  assert.ok(changes.some((c) => /recommendation.*findings/i.test(c)));
  assert.ok(changes.some((c) => /viewpoint_verdicts\[0\]\.verdict.*fail/i.test(c)));
  assert.deepEqual(validatePacket(pkt, { sources, unit, role: 'technical', items: [], expectedDependencyRefs: [] }), []);
});

test('5A.5 ARW_REDTEAM_STRICT rejection names exact excluded finding line ranges', () => {
  const { context, sources } = setup();
  const finding = {
    id: 'B1-technical-F1',
    severity: 'P2',
    category: 'defect',
    confidence: 'LIKELY',
    title: 'Null input throws NPE',
    asis: 'calls trim on null',
    tobe: 'guards null',
    impact: 'crash',
    items: [],
    evidence: [{ kind: 'code', path: FILE, start_line: 108, end_line: 110, quote: 'String cleanedValue = rawInput.trim().toLowerCase();' }],
    fix: { kind: 'code_change', asis: 'String cleanedValue = rawInput.trim().toLowerCase();', tobe: 'String cleanedValue = rawInput == null ? "" : rawInput.trim().toLowerCase();', reason: 'guard null' },
    authority: { kind: 'inferred', id: 'engineering-judgement', source: { kind: 'code', path: FILE, start_line: 109, end_line: 109, quote: 'String cleanedValue = rawInput.trim().toLowerCase();' } },
    trigger: { given: 'rawInput=null', when: 'normalizeLate(null)', then: 'NPE' },
    verification: { method: 'inspected', detail: 'checked', evidence: [] },
  };
  const rebuttal = {
    schema_version: '1.0',
    context_digest: context.context_digest,
    finding_id: finding.id,
    finding_sha256: sha256Value(finding),
    role: 'red-team',
    verdict: 'FINDING_STANDS',
    defense_attempted: 'checked normalizeLate',
    reason: 'no null check',
    evidence: [{ kind: 'code', path: FILE, start_line: 109, end_line: 109, quote: 'String cleanedValue = rawInput.trim().toLowerCase();' }],
  };
  const errs = validateRebuttal(rebuttal, { sources, finding });
  assert.ok(errs.some((e) => e.includes(`${FILE}:108-110`) && /excluded/i.test(e) && /UNRESOLVED/.test(e)), errs.join('\n'));
});
