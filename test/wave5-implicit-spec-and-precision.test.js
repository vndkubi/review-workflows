'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo, sh, write, inputEv } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-w5-runs-');

const { extractImplicitSpec, renderImplicitSpec, selectImplicitSpecForFinding } = require('../src/lib/implicit-spec');
const { analyzeCochange } = require('../src/lib/cochange');
const { buildUnits } = require('../src/lib/plan');
const { assignChecks } = require('../src/lib/viewpoint-checks');
const { parsePatch } = require('../src/lib/patch');
const { freezeContext } = require('../src/lib/freeze');
const { makeSources, parseRebuttalGates, validateRebuttal } = require('../src/lib/validate');
const { computeOutcome, isClassIDeterministic } = require('../src/lib/outcome');
const { buildBrief } = require('../src/lib/brief');
const { renderReport } = require('../src/lib/report');
const { buildReview } = require('../src/lib/publish');
const { validationDigest } = require('../src/lib/artifacts');
const { sha256Value, writeJsonAtomic } = require('../src/lib/util');
const prompts = require('../src/lib/prompts');
const git = require('../src/lib/git');

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('W5.1: implicit-spec extracts negative guardrails, sibling parity, nullability, and recent fix commits', () => {
  const dir = tmpDir('arw-w5-implicitspec-');
  sh(dir, ['init', '-q', '-b', 'main']);
  sh(dir, ['config', 'user.email', 'test@example.com']);
  sh(dir, ['config', 'user.name', 'Test']);

  write(dir, 'src/main/java/com/shop/domain/ShopOrder.java', [
    'package com.shop.domain;',
    'import jakarta.persistence.*;',
    'import jakarta.validation.constraints.NotNull;',
    '@Entity',
    'public class ShopOrder {',
    '    @NotNull',
    '    @Column(nullable = false)',
    '    private BigDecimal totalAmount;',
    '    private String status;',
    '}',
  ].join('\n'));
  write(dir, 'src/main/java/com/shop/web/rest/ProductController.java', [
    'package com.shop.web.rest;',
    '@RestController',
    'public class ProductController {',
    '    @GetMapping("/products") public void list() {}',
    '    @PostMapping("/products") public void create() {}',
    '}',
  ].join('\n'));
  write(dir, 'src/main/java/com/shop/web/rest/ShopOrderController.java', [
    'package com.shop.web.rest;',
    '@RestController',
    'public class ShopOrderController {',
    '    @PostMapping("/orders") public void createOrder(ShopOrder o) {}',
    '}',
  ].join('\n'));
  write(dir, 'src/main/java/com/shop/web/errors/ExceptionTranslator.java', [
    'package com.shop.web.errors;',
    '@ControllerAdvice',
    'public class ExceptionTranslator {',
    '    @ExceptionHandler(IllegalArgumentException.class) public void badReq() {}',
    '}',
  ].join('\n'));
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'init shop']);

  for (let i = 0; i < 10; i += 1) {
    write(dir, `notes/c${i}.txt`, `v${i}\n`);
    sh(dir, ['add', '-A']);
    sh(dir, ['commit', '-q', '-m', i === 5 ? 'fix: handle duplicate cart item' : `chore: step ${i}`]);
    if (i === 5) {
      write(dir, 'src/main/java/com/shop/web/rest/ShopOrderController.java', [
        'package com.shop.web.rest;',
        '@RestController',
        'public class ShopOrderController {',
        '    @PostMapping("/orders") public void createOrder(ShopOrder o) {}',
        '    // fixed duplicate check',
        '}',
      ].join('\n'));
      sh(dir, ['add', '-A']);
      sh(dir, ['commit', '-q', '-m', 'fix: order total rounding regression']);
    }
  }

  const head = git.revParse(dir, 'HEAD');
  const reviewable = ['src/main/java/com/shop/web/rest/ShopOrderController.java'];
  const cochange = analyzeCochange({ cwd: dir, head, reviewable });
  assert.equal(cochange.skipped, false);
  assert.ok(cochange.recent_fixes.some((rf) => /rounding regression/.test(rf.subject)), 'cochange captures recent fix subject');

  const spec = extractImplicitSpec({ cwd: dir, head, reviewable, cochange });
  assert.equal(spec.skipped, false);
  assert.equal(spec.negative_guardrails.currency.single_currency_repo, true);
  assert.equal(spec.negative_guardrails.currency.count, 0);
  assert.ok(spec.negative_guardrails.entities_without_owner.some((e) => e.entity === 'ShopOrder'), 'ShopOrder detected as having no owner field');
  assert.ok(spec.negative_guardrails.exception_mappers.some((m) => m.path.endsWith('ExceptionTranslator.java')));
  const group = spec.sibling_parity.groups.find((g) => g.scope.includes('web/rest'));
  assert.ok(group && group.total_endpoints === 3 && group.auth_annotated === 0);
  assert.ok(spec.nullability.some((n) => n.field === 'totalAmount' && n.constraint === 'non_null'));

  const rendered = renderImplicitSpec(spec);
  assert.match(rendered, /## Implicit codebase spec/);
  assert.match(rendered, /single currency/i);
  assert.match(rendered, /ShopOrder/);

  const sliceAuth = selectImplicitSpecForFinding(spec, {
    title: 'Missing owner authorization check on ShopOrder endpoint',
    asis: 'createOrder does not verify user ownership',
    tobe: 'Verify current user owns ShopOrder',
    evidence: [{ kind: 'code', path: 'src/main/java/com/shop/web/rest/ShopOrderController.java', start_line: 4, end_line: 4, quote: 'createOrder' }],
  });
  assert.match(sliceAuth, /Negative guardrail \(entity\): `ShopOrder`/);
  assert.match(sliceAuth, /0\/3 endpoint auth/);

  const off = extractImplicitSpec({ cwd: dir, head, reviewable, env: { ARW_IMPLICIT_SPEC: 'off' } });
  assert.equal(off.skipped, true);
});

test('W5.2: empty-item business unit skips business role, hasSpec=false skips CK-BZ-1/CK-TS-3, NO_SPEC_MODE guidance appears', () => {
  const files = ['src/Order.java'];
  const plan = {
    units: [
      { id: 'B1', kind: 'business', desc: 'orders', files, items: [] },
    ],
  };
  const noItems = buildUnits(plan, files, null);
  assert.deepEqual(noItems.errors, []);
  assert.deepEqual(noItems.units.find((u) => u.id === 'B1').roles, ['technical'], 'empty-item B* unit skips business role');

  const withItems = buildUnits({ units: [{ ...plan.units[0], items: ['I1'] }] }, files, [{ id: 'I1', kind: 'rule' }]);
  assert.deepEqual(withItems.units.find((u) => u.id === 'B1').roles, ['business', 'technical']);

  const patch = [
    'diff --git a/src/Order.java b/src/Order.java',
    '--- a/src/Order.java',
    '+++ b/src/Order.java',
    '@@ -1,2 +1,4 @@',
    '+if (total.compareTo(THRESHOLD) > 0) {',
    '+  BigDecimal price = total;',
    '+}',
  ].join('\n');
  const parsed = parsePatch(patch);
  const ckText = fs.readFileSync(path.join(__dirname, '..', 'config', 'policies', 'checklist.md'), 'utf8');
  const unitsNoSpec = [{ id: 'T1', kind: 'technical', covers: ['file:src/Order.java'], roles: ['technical'] }];
  assignChecks(unitsNoSpec, parsed, ckText, [], { hasSpec: false });
  assert.equal(unitsNoSpec[0].checks.includes('CK-BZ-1'), false, 'CK-BZ-1 suppressed without spec');
  assert.equal(unitsNoSpec[0].checks.includes('CK-TS-3'), false, 'CK-TS-3 suppressed without spec');
  assert.equal(unitsNoSpec[0].checks.includes('CK-BZ-2'), true, 'code-level CK-BZ-2 remains');

  const unitsDefault = [{ id: 'T1', kind: 'technical', covers: ['file:src/Order.java'], roles: ['technical'] }];
  assignChecks(unitsDefault, parsed, ckText);
  assert.equal(unitsDefault[0].checks.includes('CK-BZ-1'), true, 'default keeps CK-BZ-1');

  const repo = makeRepo();
  const runDir = tmpDir('arw-w5-prompt-');
  const ctx = freezeContext({
    runDir,
    checkout: repo.dir,
    base: repo.base,
    head: repo.head,
    changed: ['OrderService.java'],
    reviewable: ['OrderService.java'],
    patch: git.diffPatch(repo.dir, repo.base, repo.head),
    review: { units: [{ id: 'T1', kind: 'technical', covers: ['file:OrderService.java'], roles: ['technical'], checks: [] }], required_coverage: ['file:OrderService.java'] },
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# Evidence pack\n' }],
  });
  writeJsonAtomic(path.join(runDir, 'run.json'), { identity: { intent: 'unconfirmed' } });
  const p = prompts.packetPrompt(runDir, ctx, {
    unit: { id: 'T1', kind: 'technical', desc: 'order', covers: ['file:OrderService.java'], roles: ['technical'], depends_on: [], checks: [] },
    role: 'technical',
    dependencyRefs: [],
    packetPaths: [],
  });
  assert.match(p, /NO_SPEC_MODE/);
  assert.match(p, /at most P3/i);
  assert.match(p, /unconfirmed advisory context only/i);
});

test('W5.3: 4-Gate red-team prompt strips severity, validates gate consistency, accepts sibling counter-evidence, and derives verdict in runtime', () => {
  const repo = makeRepo();
  const ctrl = 'src/SiblingController.java';
  const ord = 'src/OrderService.java';
  write(repo.dir, ctrl, [
    'package com.acme;',
    'public class SiblingController {',
    '    public void listProducts() {',
    '        // no @PreAuthorize anywhere in this controller package',
    '        return;',
    '    }',
    '}',
  ].join('\n'));
  write(repo.dir, ord, Array.from({ length: 20 }, (_, i) => (i === 11 ? '    public void createOrder() { save(); }' : `    // line ${i + 1}`)).join('\n'));
  sh(repo.dir, ['add', '-A']);
  sh(repo.dir, ['commit', '-q', '-m', 'add sibling and order service']);
  const head = git.revParse(repo.dir, 'HEAD');
  const runDir = tmpDir('arw-w5-reb-');
  const ctx = freezeContext({
    runDir,
    checkout: repo.dir,
    base: repo.base,
    head,
    changed: [ord],
    reviewable: [ord],
    patch: 'diff --git a/src/OrderService.java b/src/OrderService.java\n',
    review: { units: [], required_coverage: [`file:${ord}`] },
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });
  const sources = makeSources(runDir, ctx);
  const finding = {
    id: 'T1-technical-F1',
    severity: 'P1',
    category: 'defect',
    confidence: 'LIKELY',
    title: 'Missing @PreAuthorize on createOrder',
    asis: 'createOrder lacks endpoint auth annotation',
    tobe: 'Add @PreAuthorize',
    impact: 'Unauthenticated access',
    items: [],
    evidence: [{ kind: 'code', path: ord, start_line: 12, end_line: 12, quote: '    public void createOrder() { save(); }' }],
    fix: { kind: 'code_change', asis: '    public void createOrder() { save(); }', tobe: '    @PreAuthorize("isAuthenticated()") public void createOrder() { save(); }', reason: 'auth' },
    authority: { kind: 'inferred', id: 'engineering-judgement' },
    trigger: { given: 'unauth', when: 'POST', then: '200' },
    verification: { method: 'inspected', detail: 'checked line 12', evidence: [] },
  };

  const rebPrompt = prompts.rebuttalPrompt(runDir, ctx, {
    finding,
    implicitSpecSummary: 'IMPLICIT_SPEC: Sibling parity 0/1 endpoint auth.',
    noSpecMode: true,
    inlineSchema: false,
  });
  assert.ok(rebPrompt.length < 12000, `rebuttalPrompt must stay <12KB, got ${rebPrompt.length}`);
  assert.equal(rebPrompt.includes('"severity"'), false, 'severity must be stripped from blind rebuttal claim');
  assert.match(rebPrompt, /\[GATES reachable=/);
  assert.match(rebPrompt, /IMPLICIT_SPEC/);
  assert.match(rebPrompt, /NO_SPEC_MODE/);
  assert.match(rebPrompt, /in_repo_contract=yes/);

  // 4-gate parser + contradiction check
  const parsed = parseRebuttalGates('[GATES reachable=yes pr_introduced=yes in_repo_contract=no concrete_harm=no] Sibling parity shows 0/1.');
  assert.deepEqual(parsed, { reachable: 'yes', pr_introduced: 'yes', in_repo_contract: 'no', concrete_harm: 'no' });
  assert.equal(parseRebuttalGates('legacy plain text defense'), null);

  const contradictory = {
    schema_version: '1.0',
    context_digest: ctx.context_digest,
    finding_id: finding.id,
    finding_sha256: sha256Value(finding),
    role: 'red-team',
    verdict: 'FINDING_STANDS',
    defense_attempted: '[GATES reachable=yes pr_introduced=yes in_repo_contract=no concrete_harm=no] Contradiction.',
    reason: 'Sibling controller has no auth annotations either.',
    evidence: [{ kind: 'code', path: ctrl, start_line: 3, end_line: 5, quote: 'public void listProducts() {\n        // no @PreAuthorize anywhere in this controller package\n        return;' }],
  };
  assert.ok(validateRebuttal(contradictory, { sources, finding }).some((e) => /GATES.*require verdict "FINDING_WITHDRAWN"/.test(e)));

  const validWithdraw = { ...contradictory, verdict: 'FINDING_WITHDRAWN' };
  assert.deepEqual(validateRebuttal(validWithdraw, { sources, finding }), []);

  // Trusted runtime computes outcome state directly from GATES
  const out = computeOutcome({
    packets: [{ unit_id: 'T1', role: 'technical', packet: { findings: [finding], coverage: [], item_verdicts: [] } }],
    jobs: [{ unit_id: 'T1', role: 'technical', required: true, status: 'EXECUTED_PASS' }],
    clusters: [{ id: 'C1', canonical_id: finding.id, members: [finding.id], votes: 1 }],
    rebuttals: new Map([[finding.id, { verdict: 'FINDING_STANDS', defense_attempted: '[GATES reachable=yes pr_introduced=yes in_repo_contract=no concrete_harm=no] check' }]]),
    items: [],
  });
  assert.equal(out.findings[0].state, 'withdrawn', 'runtime overrides contradictory verdict when GATES has a no');
  assert.deepEqual(out.findings[0].rebuttal_gates, { reachable: 'yes', pr_introduced: 'yes', in_repo_contract: 'no', concrete_harm: 'no' });
  assert.equal(out.recommendation, 'no_blocking_findings');
});

test('W5.4: Epistemic consensus routing demotes speculative SINGLE_PASS with >=2 file_voters to needs_verification while preserving Class I & F1', () => {
  const fSpeculative = {
    id: 'T1-technical-F1',
    severity: 'P2',
    category: 'defect',
    confidence: 'LIKELY',
    title: 'Should return HTTP 404 instead of 400 when cart missing',
    asis: 'Throws validation exception mapped to 400',
    tobe: 'Throw not-found mapped to 404',
    impact: 'Minor status code mismatch',
    authority: { kind: 'inferred', id: 'engineering-judgement' },
    evidence: [{ kind: 'code', path: 'src/CartService.java', start_line: 20, end_line: 22, quote: 'throw new BadRequestException();' }],
    fix: { kind: 'code_change', asis: 'throw new BadRequestException();', tobe: 'throw new NotFoundException();', reason: 'status' },
  };
  const fClassI = {
    id: 'T1-technical-F2',
    severity: 'P2',
    category: 'defect',
    confidence: 'LIKELY',
    title: 'Regex truncates ISO timestamp offset with unescaped +',
    asis: 'Regex pattern drops +05:30 offset during match',
    tobe: 'Escape + in regex pattern',
    impact: 'Wrong parsed instant',
    authority: { kind: 'inferred', id: 'engineering-judgement' },
    evidence: [{ kind: 'code', path: 'src/CartService.java', start_line: 40, end_line: 42, quote: 're.match(r"...", s)' }],
    fix: { kind: 'code_change', asis: 're.match(r"...", s)', tobe: 're.match(r"...", s)', reason: 'regex' },
  };
  const fFlow = {
    id: 'F1-technical-F1',
    severity: 'P2',
    category: 'defect',
    confidence: 'LIKELY',
    title: 'Cross-endpoint order state assumption breaks payment callback',
    asis: 'Callback skips PAID transition',
    tobe: 'Require PAID before shipping',
    impact: 'Orders ship unpaid',
    authority: { kind: 'inferred', id: 'engineering-judgement' },
    evidence: [{ kind: 'code', path: 'src/CartService.java', start_line: 60, end_line: 62, quote: 'shipOrder();' }],
    fix: { kind: 'code_change', asis: 'shipOrder();', tobe: 'verifyPaidThenShip();', reason: 'flow' },
  };

  assert.equal(isClassIDeterministic(fSpeculative), false);
  assert.equal(isClassIDeterministic(fClassI), true);
  assert.equal(isClassIDeterministic(fFlow), true);

  const units = [
    { id: 'T1', kind: 'technical', covers: ['file:src/CartService.java'] },
    { id: 'V0', kind: 'viewpoint', covers: ['file:src/CartService.java', 'viewpoint:V0'] },
    { id: 'F1', kind: 'flow', covers: ['file:src/CartService.java'] },
  ];
  const packets = [
    { unit_id: 'T1', role: 'technical', packet: { findings: [fSpeculative, fClassI], coverage: [{ id: 'file:src/CartService.java', disposition: 'reviewed' }], item_verdicts: [] } },
    { unit_id: 'V0', role: 'technical', packet: { findings: [], coverage: [{ id: 'file:src/CartService.java', disposition: 'reviewed' }, { id: 'viewpoint:V0', disposition: 'reviewed' }], item_verdicts: [] } },
    { unit_id: 'F1', role: 'technical', packet: { findings: [fFlow], coverage: [{ id: 'file:src/CartService.java', disposition: 'reviewed' }], item_verdicts: [] } },
  ];
  const clusters = [
    { id: 'C1', canonical_id: fSpeculative.id, members: [fSpeculative.id], votes: 1 },
    { id: 'C2', canonical_id: fClassI.id, members: [fClassI.id], votes: 1 },
    { id: 'C3', canonical_id: fFlow.id, members: [fFlow.id], votes: 1 },
  ];
  const rebuttals = new Map([
    [fSpeculative.id, { verdict: 'FINDING_STANDS', defense_attempted: '[GATES reachable=yes pr_introduced=yes in_repo_contract=yes concrete_harm=yes] check' }],
    [fClassI.id, { verdict: 'FINDING_STANDS' }],
    [fFlow.id, { verdict: 'FINDING_STANDS' }],
  ]);

  const outSpecOnly = computeOutcome({
    packets: packets.slice(0, 2).map((p, idx) => (idx === 0 ? { ...p, packet: { ...p.packet, findings: [fSpeculative] } } : p)),
    jobs: [
      { unit_id: 'T1', role: 'technical', required: true, status: 'EXECUTED_PASS' },
      { unit_id: 'V0', role: 'technical', required: true, status: 'EXECUTED_PASS' },
    ],
    clusters: [clusters[0]],
    rebuttals: new Map([[fSpeculative.id, rebuttals.get(fSpeculative.id)]]),
    items: [],
    units: units.slice(0, 2),
  });
  assert.equal(outSpecOnly.findings[0].bucket, 'needs_verification');
  assert.equal(outSpecOnly.findings[0].file_voters, 2);
  assert.equal(outSpecOnly.recommendation, 'no_blocking_findings', 'needs_verification does not block merge');

  const brief = buildBrief({ identity: { title: 'Test' }, validation: { ...outSpecOnly, context_id: 'c1', human_gate: {} }, findings: new Map([[fSpeculative.id, fSpeculative]]) });
  assert.equal(brief.verdict.blocking.length, 0, 'brief blocking excludes needs_verification');
  assert.equal(brief.verdict.others.needs_verification, 1);

  // With F1 and Class I present alongside speculative: Class I + F1 stay blocking!
  const outAll = computeOutcome({
    packets,
    jobs: units.map((u) => ({ unit_id: u.id, role: 'technical', required: true, status: 'EXECUTED_PASS' })),
    clusters,
    rebuttals,
    items: [],
    units,
  });
  const byId = new Map(outAll.findings.map((x) => [x.id, x]));
  assert.equal(byId.get(fSpeculative.id).bucket, 'needs_verification');
  assert.equal(byId.get(fClassI.id).bucket, 'defect', 'Class I bug stays blocking');
  assert.equal(byId.get(fFlow.id).bucket, 'defect', 'F1 flow bug stays blocking');
  assert.equal(outAll.recommendation, 'changes_requested');

  // Opt-out restores blocking for SINGLE_PASS
  withEnv({ ARW_SINGLE_PASS_BLOCKS: 'on' }, () => {
    const strict = computeOutcome({ packets: packets.slice(0, 2), jobs: [], clusters: [clusters[0]], rebuttals, items: [], units: units.slice(0, 2) });
    assert.equal(strict.findings[0].bucket, 'defect');
  });

  // report.js renders Needs verification section
  const reportText = renderReport(tmpDir('arw-w5-rep-'), {
    context_id: 'ctx1',
    recommendation: 'no_blocking_findings',
    complete: true,
    human_gate: { recorded: 'NOT_RECORDED', bound_to_current_context: false },
    findings: outSpecOnly.findings,
    jobs: [],
    gaps: [],
    items: [],
    checks: [],
    impacts: [],
    leads: [],
    usage: { calls: 1, repair_calls: 0, input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 },
  }, { repo: 'a/b', pr: 1, head_sha: 'abc', title: 'Test' });
  // Note: report skips findings missing from packets on disk when loaded via loadArtifacts, so let's also verify brief count in report or publish.js.
  assert.match(reportText, /needs verification 1/);
});
