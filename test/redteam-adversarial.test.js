'use strict';
// Incident: 17 real luna-multi case-runs had 65/68 (95.6%) FINDING_STANDS and
// 0 UNRESOLVED with avg 2.0 read commands/call. Red-team FINDING_STANDS must
// quote independent context outside the finding's own lines (caller, callee,
// guard, config, or enclosing method) rather than rubber-stamping the claim.
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, sh, write } = require('./helpers');
const git = require('../src/lib/git');
const { sha256Value } = require('../src/lib/util');
const { freezeContext } = require('../src/lib/freeze');
const { makeSources, validateRebuttal } = require('../src/lib/validate');
const prompts = require('../src/lib/prompts');

const SERVICE = 'src/service.py';
const CALLER = 'src/controller.py';
const SERVICE_LINES = [
  '# module header',
  'import logging',
  '',
  'def validate_input(x):',
  '    if x is None:',
  '        raise ValueError("missing")',
  '    return x',
  '',
  'def helper_a():',
  '    return 1',
  '',
  'def helper_b():',
  '    return 2',
  '',
  'def process_order(order):',
  '    total = order.get("amount")',
  '    if total:',
  '        return total * 100',
  '    return -1',
  '',
  'def footer():',
  '    return True',
  '',
].join('\n');

const CALLER_LINES = [
  'from service import process_order',
  '',
  'def handle_request(payload):',
  '    return process_order(payload)',
  '',
].join('\n');

function setup() {
  const dir = tmpDir('arw-redteam-');
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, SERVICE, '# init\n');
  write(dir, CALLER, CALLER_LINES);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = git.revParse(dir, 'HEAD');
  write(dir, SERVICE, SERVICE_LINES);
  sh(dir, ['commit', '-q', '-am', 'head']);
  const head = git.revParse(dir, 'HEAD');
  const runDir = tmpDir('arw-redteam-run-');
  const context = freezeContext({
    runDir,
    checkout: dir,
    base,
    head,
    changed: git.changedFiles(dir, base, head),
    reviewable: [SERVICE],
    patch: git.diffPatch(dir, base, head),
    review: { units: [], required_coverage: [`file:${SERVICE}`] },
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });
  const finding = {
    id: 'B1-technical-F1',
    severity: 'P2',
    category: 'defect',
    confidence: 'LIKELY',
    title: 'Zero amount treated as absent',
    asis: 'if total skips 0',
    tobe: 'if total is not None',
    impact: 'free orders fail',
    items: [],
    evidence: [{ kind: 'code', path: SERVICE, start_line: 16, end_line: 18, quote: 'if total:' }],
    fix: { kind: 'code_change', asis: 'if total:', tobe: 'if total is not None:', reason: 'allow 0' },
    authority: { kind: 'inferred', id: 'engineering-judgement', source: { kind: 'code', path: SERVICE, start_line: 16, end_line: 18, quote: 'if total:' } },
    trigger: { given: 'amount=0', when: 'process_order', then: 'returns -1' },
    verification: { method: 'inspected', detail: 'checked line 17', evidence: [] },
  };
  return { runDir, context, sources: makeSources(runDir, context), finding };
}

function mkRebuttal(context, finding, verdict, evidence) {
  return {
    schema_version: '1.0',
    context_digest: context.context_digest,
    finding_id: finding.id,
    finding_sha256: sha256Value(finding),
    role: 'red-team',
    verdict,
    defense_attempted: 'Checked callers and upstream validation for process_order.',
    reason: 'Explanation of reachability check.',
    evidence,
  };
}

test('validateRebuttal rejects FINDING_STANDS that only re-quotes the finding lines, accepts external/surrounding quotes, UNRESOLVED and opt-out', () => {
  const { context, sources, finding } = setup();

  // Rubber-stamp: only quotes line 17 inside finding's range 16-18.
  const rubberStamp = mkRebuttal(context, finding, 'FINDING_STANDS', [
    { kind: 'code', path: SERVICE, start_line: 17, end_line: 17, quote: 'if total:' },
  ]);
  const errs = validateRebuttal(rubberStamp, { sources, finding });
  assert.ok(errs.some((e) => /FINDING_STANDS/.test(e) && /outside|surrounding|re-quoting/i.test(e)), errs.join('\n'));

  // Valid FINDING_STANDS with caller evidence from another file.
  const withCaller = mkRebuttal(context, finding, 'FINDING_STANDS', [
    { kind: 'code', path: CALLER, start_line: 3, end_line: 4, quote: 'return process_order(payload)' },
  ]);
  assert.deepEqual(validateRebuttal(withCaller, { sources, finding }), []);

  // Valid FINDING_STANDS with non-overlapping surrounding context in same file (lines 4-6).
  const withSurrounding = mkRebuttal(context, finding, 'FINDING_STANDS', [
    { kind: 'code', path: SERVICE, start_line: 4, end_line: 6, quote: 'def validate_input(x):' },
  ]);
  assert.deepEqual(validateRebuttal(withSurrounding, { sources, finding }), []);

  // UNRESOLVED is allowed without external quote.
  const unresolved = mkRebuttal(context, finding, 'UNRESOLVED', [
    { kind: 'code', path: SERVICE, start_line: 17, end_line: 17, quote: 'if total:' },
  ]);
  assert.deepEqual(validateRebuttal(unresolved, { sources, finding }), []);

  // Opt-out via ARW_REDTEAM_STRICT=off allows legacy behavior.
  const prev = process.env.ARW_REDTEAM_STRICT;
  process.env.ARW_REDTEAM_STRICT = 'off';
  try {
    assert.deepEqual(validateRebuttal(rubberStamp, { sources, finding }), []);
  } finally {
    if (prev === undefined) delete process.env.ARW_REDTEAM_STRICT;
    else process.env.ARW_REDTEAM_STRICT = prev;
  }
});

test('rebuttalPrompt supplies caller hints without leaking reviewer reasoning (preserves blind mode)', () => {
  const { runDir, context, finding } = setup();
  const prompt = prompts.rebuttalPrompt(runDir, context, {
    finding,
    callers: [{ from: { path: CALLER, line: 4, symbol: 'handle_request' }, to: { path: SERVICE, symbol: 'process_order' }, confidence: 'resolved' }],
  });
  assert.match(prompt, /KNOWN CALLERS/i);
  assert.match(prompt, /src\/controller\.py:4/);
  assert.match(prompt, /outside the finding/i);
  // Blind mode invariant: reviewer verification detail must never appear in rebuttalPrompt.
  assert.doesNotMatch(prompt, /checked line 17/);
});
