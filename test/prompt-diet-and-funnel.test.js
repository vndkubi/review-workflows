'use strict';
// This suite checks the native schema prompt and its inline fallback.
process.env.CODEX_OUTPUT_SCHEMA = '1';
delete process.env.CODEX_OUTPUT_SCHEMA_OFF_FOR;
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo, sh, write } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-diet-runs-');

const git = require('../src/lib/git');
const { sha256Value, writeJsonAtomic } = require('../src/lib/util');
const { freezeContext, revisionDir, reviewDir } = require('../src/lib/freeze');
const { makeSources, validateEvidence, validateRebuttal } = require('../src/lib/validate');
const { computeOutcome } = require('../src/lib/outcome');
const { huntUnits } = require('../src/lib/plan');
const { runBatch } = require('../src/lib/driver');
const { buildReview } = require('../src/lib/publish');
const prompts = require('../src/lib/prompts');

const ORDER = 'src/main/java/com/acme/OrderService.java';
const FEES = 'billing/fees.py';

function makeBigPack() {
  const fillers = Array.from({ length: 120 }, (_, i) => [
    `## Impact: call sites`,
    `- caller${i} at src/other/Mod${i}.java:12 -> Helper${i}.doWork [resolved]`,
    `- symbol Sym${i} [java] declared/changed in: src/other/Mod${i}.java`,
    `  referenced_in (3): src/other/A${i}.java, src/other/B${i}.java, src/other/C${i}.java`,
  ].join('\n'));
  return [
    '# Evidence pack (deterministic, built at freeze time; no model involved)',
    'base: 1111',
    'head: 2222',
    '',
    '## Changed files (2)',
    `M ${ORDER} (+3 -1) [java]`,
    `M ${FEES} (+4 -1) [python]`,
    '',
    '## Symbols -> referenced_in at head (cap 50 files per symbol)',
    `OrderService [java] declared/changed in: ${ORDER}`,
    '  referenced_in (1): src/main/java/com/acme/CheckoutController.java',
    `late_fee [python] declared/changed in: ${FEES}`,
    '  referenced_in (1): billing/invoice.py',
    '',
    '## Callee contract cards (compact, zero-build)',
    `- [${ORDER}] PricingHelper.apply (src/main/java/com/acme/PricingHelper.java:10) [nullable]`,
    ...fillers,
  ].join('\n');
}

function buildDietFixture({ bigPack = true, item } = {}) {
  const repo = makeRepo();
  const runDir = tmpDir('arw-diet-fixture-');
  const patch = git.diffPatch(repo.dir, repo.base, repo.head);
  const b1 = {
    id: 'B1',
    kind: 'business',
    desc: 'Order discount',
    covers: [`file:${ORDER}`, ...(item ? [item.id] : [])],
    depends_on: [],
    required: true,
    roles: item ? ['business'] : ['technical'],
    status: 'NOT_RUN',
  };
  const t1 = {
    id: 'T1',
    kind: 'technical',
    desc: 'Late fee',
    covers: [`file:${FEES}`],
    depends_on: [],
    required: true,
    roles: ['technical'],
    status: 'NOT_RUN',
  };
  const packContent = bigPack ? makeBigPack() : '# pack\n';
  const context = freezeContext({
    runDir,
    checkout: repo.dir,
    base: repo.base,
    head: repo.head,
    changed: git.changedFiles(repo.dir, repo.base, repo.head),
    reviewable: [ORDER, FEES],
    patch,
    review: { units: [b1, t1], required_coverage: [`file:${ORDER}`, `file:${FEES}`], mode: 'multi-agent' },
    inputs: [
      { id: 'evidence-pack', kind: 'evidence', content: packContent },
      ...(item ? [{ id: 'review-items', kind: 'requirement', content: JSON.stringify([item], null, 2) + '\n' }] : []),
    ],
  });
  writeJsonAtomic(path.join(runDir, 'run.json'), {
    identity: { repo: 'acme/diet', pr: 1, base_sha: repo.base, head_sha: repo.head, title: 'diet test' },
    phases: {},
    review: { units: [b1, t1], required_coverage: [`file:${ORDER}`, `file:${FEES}`], mode: 'multi-agent' },
  });
  return { repo, runDir, context, b1, t1 };
}

test('business reviewers can cite a single frozen review-item text line', () => {
  // 25af968: copying whole JSON blocks caused three repairs in one review.
  const item = { id: 'I1', kind: 'acceptance', text: 'Apply "member" discount at 500 cents.' };
  const { runDir, context, b1 } = buildDietFixture({ bigPack: false, item });
  const prompt = prompts.packetPrompt(runDir, context, {
    unit: b1, role: 'business', dependencyRefs: [], packetPaths: [], inlineSchema: false,
  });
  const guidance = prompt.split('\n').find(line => line.includes('review-items') && /\b(?:one|single|1)[ -]line\b/i.test(line));
  assert.ok(guidance && /\btext\b/i.test(guidance), 'direct the reviewer to the single text line in review-items');

  const sources = makeSources(runDir, context);
  const lines = sources.input('review-items');
  const index = lines.findIndex(line => line.includes(JSON.stringify(item.text)));
  assert.ok(index >= 0);
  const citation = { kind: 'input', path: 'review-items', start_line: index + 1, end_line: index + 1, quote: lines[index] };
  assert.deepEqual(validateEvidence(citation, sources, 'item'), []);
  const altered = { ...citation, quote: citation.quote.replace('500', '501') };
  assert.ok(validateEvidence(altered, sources, 'item').length > 0);
});

test('Prompt Diet keeps shared prefix identical across B1/T1, trims evidence-pack bloat, and hides JSON schema when native', () => {
  const { runDir, context, b1, t1 } = buildDietFixture({ bigPack: true });
  const pB1 = prompts.packetPrompt(runDir, context, { unit: b1, role: 'technical', dependencyRefs: [], packetPaths: [], inlineSchema: false });
  const pT1 = prompts.packetPrompt(runDir, context, { unit: t1, role: 'technical', dependencyRefs: [], packetPaths: [], inlineSchema: false });

  const splitMarker = 'JOB: first-pass packet for unit ';
  assert.equal(pB1.split(splitMarker)[0], pT1.split(splitMarker)[0], 'shared prefix before JOB: must remain byte-identical');

  // Big evidence pack (>2.5 KB) must be compacted in RUN CONTEXT and scoped per unit after shared prefix.
  const prefix = pB1.split(splitMarker)[0];
  assert.equal(prefix.includes('Mod99.java'), false, 'unrelated Mod99 lines must not bloat shared RUN CONTEXT');
  assert.match(prefix, /## Changed files/);
  assert.match(pB1, /SCOPED UNIT EVIDENCE/);
  assert.match(pB1, /CheckoutController\.java/);
  assert.equal(pB1.includes('billing/invoice.py'), false, 'B1 scoped evidence should not include T1 python references');
  assert.match(pT1, /billing\/invoice\.py/);

  // Native schema omits the huge JSON schema text; fallback inlineSchema=true keeps it.
  assert.equal(pB1.includes('"$schema"'), false, 'inlineSchema=false must omit raw JSON Schema dump');
  assert.match(pB1, /--output-schema/);
  const pFallback = prompts.packetPrompt(runDir, context, { unit: b1, role: 'technical', dependencyRefs: [], packetPaths: [], inlineSchema: true });
  assert.match(pFallback, /"additionalProperties"\s*:\s*false/, 'inlineSchema=true fallback must preserve full schema');
});

test('Asymmetric rebuttalPrompt strips evidence-pack, checklist, and rubric bloat to <12 KB', () => {
  const { repo, runDir, context } = buildDietFixture({ bigPack: true });
  const finding = {
    id: 'B1-technical-F1',
    severity: 'P2',
    category: 'defect',
    confidence: 'LIKELY',
    title: 'Discount skips exact threshold',
    asis: 'Uses > 0 instead of >= 0',
    tobe: 'Use >= 0',
    impact: 'Customer loses 10%',
    items: [],
    evidence: [{ kind: 'code', path: ORDER, start_line: 8, end_line: 8, quote: 'if (member && total.compareTo(THRESHOLD) > 0) {' }],
    fix: { kind: 'code_change', asis: 'if (member && total.compareTo(THRESHOLD) > 0) {', tobe: 'if (member && total.compareTo(THRESHOLD) >= 0) {', reason: 'include boundary' },
    authority: { kind: 'inferred', id: 'engineering-judgement' },
    trigger: { given: '1000000', when: 'discount', then: '0' },
    verification: { method: 'inspected', detail: 'checked line 8', evidence: [] },
  };
  const rebPrompt = prompts.rebuttalPrompt(runDir, context, { finding, inlineSchema: false });
  assert.ok(rebPrompt.length < 12000, `rebuttalPrompt should be compact (<12 KB), got ${rebPrompt.length}`);
  assert.equal(rebPrompt.includes('Mod99.java'), false, 'rebuttalPrompt must not include evidence-pack bloat');
  assert.equal(rebPrompt.includes('CK-BZ-1'), false, 'rebuttalPrompt must not include policy-policies-checklist');
  assert.equal(rebPrompt.includes('INPUT policy-policies-severity-rubric'), false, 'rebuttalPrompt must not include severity-rubric');
  assert.match(rebPrompt, new RegExp(repo.head));
  assert.match(rebPrompt, /counter_evidence|guard|withdraw/i);
});

test('driver passes inlineSchema=false under native codex schema and falls back to inlineSchema=true on degenerate response', async () => {
  const { repo, runDir, context, b1 } = buildDietFixture({ bigPack: false });
  const seenPrompts = [];
  const executor = async (opts) => {
    seenPrompts.push({ prompt: opts.prompt, hasOutputSchema: Boolean(opts.outputSchema) });
    if (opts.prompt.includes('B1') && opts.prompt.includes('first-pass packet')) {
      if (seenPrompts.filter((s) => s.prompt.includes('B1')).length === 1) {
        return { ok: false, output: '', exit_code: 1, elapsed_ms: 1, usage: {}, error_class: 'degenerate', error_message: 'bad schema' };
      }
      const line = '        if (member && total.compareTo(THRESHOLD) > 0) {';
      return {
        ok: true,
        output: JSON.stringify({
          schema_version: '1.0', context_digest: context.context_digest, unit_id: 'B1', role: 'technical',
          summary: 'ok', dependency_refs: [],
          coverage: [{ id: `file:${ORDER}`, disposition: 'reviewed', evidence: [{ kind: 'code', path: ORDER, start_line: 8, end_line: 8, quote: line }], note: 'ok' }],
          item_verdicts: [], viewpoint_verdicts: [], impact_verdicts: [], lead_verdicts: [], findings: [], recommendation: 'no_findings',
        }),
        exit_code: 0, elapsed_ms: 1, usage: {}, error_class: null,
      };
    }
    const feesLine = '    if days > 30:';
    return {
      ok: true,
      output: JSON.stringify({
        schema_version: '1.0', context_digest: context.context_digest, unit_id: 'T1', role: 'technical',
        summary: 'ok', dependency_refs: [],
        coverage: [{ id: `file:${FEES}`, disposition: 'reviewed', evidence: [{ kind: 'code', path: FEES, start_line: 2, end_line: 2, quote: feesLine }], note: 'ok' }],
        item_verdicts: [], viewpoint_verdicts: [], impact_verdicts: [], lead_verdicts: [], findings: [], recommendation: 'no_findings',
      }),
      exit_code: 0, elapsed_ms: 1, usage: {}, error_class: null,
    };
  };
  const savedExec = process.env.ARW_EXECUTOR;
  const savedHot = process.env.ARW_HOTSPOT_VOTE;
  process.env.ARW_EXECUTOR = 'codex';
  process.env.ARW_HOTSPOT_VOTE = 'off';
  try {
    const val = await runBatch({ runDir, executor, workers: 1, skipRebuttals: true, skipSynthesis: true });
    assert.equal(val.status, 'EXECUTED_PASS');
    const bCalls = seenPrompts.filter((s) => s.prompt.includes('unit B1'));
    assert.equal(bCalls.length, 2);
    assert.equal(bCalls[0].hasOutputSchema, true);
    assert.equal(/"additionalProperties"\s*:\s*false/.test(bCalls[0].prompt), false, '1st attempt uses native --output-schema');
    assert.equal(bCalls[1].hasOutputSchema, false);
    assert.equal(/"additionalProperties"\s*:\s*false/.test(bCalls[1].prompt), true, 'degenerate fallback re-inlines schema');
  } finally {
    if (savedExec === undefined) delete process.env.ARW_EXECUTOR;
    else process.env.ARW_EXECUTOR = savedExec;
    if (savedHot === undefined) delete process.env.ARW_HOTSPOT_VOTE;
    else process.env.ARW_HOTSPOT_VOTE = savedHot;
  }
});

test('Static Precision Funnel: validateRebuttal enforces counter-evidence on FINDING_WITHDRAWN, defaults withdraw+unresolved non-blocking, and plain review defaults off', () => {
  // 1. Plain review defaults off unless ARW_PLAIN_REVIEW=on.
  assert.equal(huntUnits(['src/A.java'], {}).some((u) => u.plain), false);
  assert.equal(huntUnits(['src/A.java'], { ARW_PLAIN_REVIEW: 'on' }).some((u) => u.plain), true);

  // 2. validateRebuttal rejects hand-waving FINDING_WITHDRAWN that only re-quotes finding's non-guard line with short reason.
  const { context, repo } = buildDietFixture({ bigPack: false });
  // Ensure ORDER has >15 lines for strict check.
  const longJava = [
    'package com.acme;',
    'import java.math.BigDecimal;',
    'public class OrderService {',
    '    private static final BigDecimal THRESHOLD = new BigDecimal("1000000");',
    '    public void validateCaller(boolean member) {',
    '        if (!member) throw new IllegalArgumentException("not a member");',
    '    }',
    '    public BigDecimal discount(boolean member, BigDecimal total) {',
    '        // line 9',
    '        // line 10',
    '        // line 11',
    '        // line 12',
    '        // line 13',
    '        if (member && total.compareTo(THRESHOLD) > 0) {',
    '            return total.multiply(new BigDecimal("0.10"));',
    '        }',
    '        return BigDecimal.ZERO;',
    '    }',
    '}',
  ].join('\n');
  write(repo.dir, ORDER, longJava);
  sh(repo.dir, ['commit', '-am', 'expand OrderService']);
  const head2 = git.revParse(repo.dir, 'HEAD');
  const runDir2 = tmpDir('arw-reb-strict-');
  const ctx2 = freezeContext({
    runDir: runDir2, checkout: repo.dir, base: repo.base, head: head2,
    changed: git.changedFiles(repo.dir, repo.base, head2), reviewable: [ORDER],
    patch: git.diffPatch(repo.dir, repo.base, head2),
    review: { units: [], required_coverage: [`file:${ORDER}`] },
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });
  const sources2 = makeSources(runDir2, ctx2);
  const targetLine = '            return total.multiply(new BigDecimal("0.10"));';
  const finding = {
    id: 'B1-technical-F1', severity: 'P2', category: 'defect', confidence: 'LIKELY',
    title: 'Discount applied', asis: 'multiplies', tobe: 'cap', impact: 'wrong', items: [],
    evidence: [{ kind: 'code', path: ORDER, start_line: 15, end_line: 15, quote: targetLine }],
    fix: { kind: 'code_change', asis: targetLine, tobe: 'return BigDecimal.ZERO;', reason: 'fix' },
    authority: { kind: 'inferred', id: 'engineering-judgement' },
    trigger: { given: 'x', when: 'y', then: 'z' },
    verification: { method: 'inspected', detail: 'checked', evidence: [] },
  };
  const handWaveWithdraw = {
    schema_version: '1.0', context_digest: ctx2.context_digest, finding_id: finding.id,
    finding_sha256: sha256Value(finding), role: 'red-team', verdict: 'FINDING_WITHDRAWN',
    defense_attempted: 'checked', reason: 'looks fine',
    evidence: [{ kind: 'code', path: ORDER, start_line: 15, end_line: 15, quote: targetLine }],
  };
  const errs = validateRebuttal(handWaveWithdraw, { sources: sources2, finding });
  assert.ok(errs.some((e) => /FINDING_WITHDRAWN/.test(e)), errs.join('\n'));

  const validWithdraw = {
    ...handWaveWithdraw,
    reason: 'Upstream validateCaller throws IllegalArgumentException when !member before discount is invoked.',
    evidence: [{ kind: 'code', path: ORDER, start_line: 6, end_line: 6, quote: 'if (!member) throw new IllegalArgumentException("not a member");' }],
  };
  assert.deepEqual(validateRebuttal(validWithdraw, { sources: sources2, finding }), []);

  // 3. computeOutcome defaults: ARW_REDTEAM_ACTION=withdraw, ARW_UNRESOLVED_BLOCKS=off, trust_tier assigned.
  const savedAct = process.env.ARW_REDTEAM_ACTION;
  const savedUnres = process.env.ARW_UNRESOLVED_BLOCKS;
  delete process.env.ARW_REDTEAM_ACTION;
  delete process.env.ARW_UNRESOLVED_BLOCKS;
  try {
    const f1 = { ...finding, id: 'B1-technical-F1' };
    const f2 = { ...finding, id: 'B1-technical-F2', title: 'Unproven library claim' };
    const f3 = { ...finding, id: 'B1-technical-F3', title: 'Corroborated bug' };
    const f4 = { ...finding, id: 'B1-technical-F4', title: 'Single pass stands' };
    const out = computeOutcome({
      packets: [{ unit_id: 'B1', role: 'technical', packet: { findings: [f1, f2, f3, f4], coverage: [], item_verdicts: [] } }],
      jobs: [{ unit_id: 'B1', role: 'technical', required: true, status: 'EXECUTED_PASS' }],
      clusters: [
        { id: 'C1', canonical_id: 'B1-technical-F1', members: ['B1-technical-F1'], votes: 1 },
        { id: 'C2', canonical_id: 'B1-technical-F2', members: ['B1-technical-F2'], votes: 1 },
        { id: 'C3', canonical_id: 'B1-technical-F3', members: ['B1-technical-F3'], votes: 2 },
        { id: 'C4', canonical_id: 'B1-technical-F4', members: ['B1-technical-F4'], votes: 1 },
      ],
      rebuttals: new Map([
        ['B1-technical-F1', { verdict: 'FINDING_WITHDRAWN' }],
        ['B1-technical-F2', { verdict: 'UNRESOLVED' }],
        ['B1-technical-F3', { verdict: 'FINDING_STANDS' }],
        ['B1-technical-F4', { verdict: 'FINDING_STANDS' }],
      ]),
      items: [],
    });
    const byId = new Map(out.findings.map((x) => [x.id, x]));
    assert.equal(byId.get('B1-technical-F1').state, 'withdrawn');
    assert.equal(byId.get('B1-technical-F1').trust_tier, 'WITHDRAWN');
    assert.equal(byId.get('B1-technical-F2').state, 'unresolved');
    assert.equal(byId.get('B1-technical-F2').bucket, 'question', 'unresolved defaults to non-blocking question');
    assert.equal(byId.get('B1-technical-F2').trust_tier, 'UNPROVEN');
    assert.equal(byId.get('B1-technical-F3').trust_tier, 'CORROBORATED');
    assert.equal(byId.get('B1-technical-F4').trust_tier, 'SINGLE_PASS');

    // Only F1 + F2 on a clean PR would produce no_blocking_findings!
    const cleanOut = computeOutcome({
      packets: [{ unit_id: 'B1', role: 'technical', packet: { findings: [f1, f2], coverage: [], item_verdicts: [] } }],
      jobs: [{ unit_id: 'B1', role: 'technical', required: true, status: 'EXECUTED_PASS' }],
      clusters: [
        { id: 'C1', canonical_id: 'B1-technical-F1', members: ['B1-technical-F1'], votes: 1 },
        { id: 'C2', canonical_id: 'B1-technical-F2', members: ['B1-technical-F2'], votes: 1 },
      ],
      rebuttals: new Map([
        ['B1-technical-F1', { verdict: 'FINDING_WITHDRAWN' }],
        ['B1-technical-F2', { verdict: 'UNRESOLVED' }],
      ]),
      items: [],
    });
    assert.equal(cleanOut.recommendation, 'no_blocking_findings', 'withdrawn + unresolved must not block clean PR');
  } finally {
    if (savedAct === undefined) delete process.env.ARW_REDTEAM_ACTION;
    else process.env.ARW_REDTEAM_ACTION = savedAct;
    if (savedUnres === undefined) delete process.env.ARW_UNRESOLVED_BLOCKS;
    else process.env.ARW_UNRESOLVED_BLOCKS = savedUnres;
  }
});
