'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo, sh, write } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-flow-v2-runs-');

const git = require('../src/lib/git');
const { readJson, writeJsonAtomic } = require('../src/lib/util');
const { parsePatch } = require('../src/lib/patch');
const { analyzeImpact } = require('../src/lib/impact');
const { buildFlowSpines, renderFlowSpines } = require('../src/lib/flow-spine');
const { attachAndBuildFlowUnits } = require('../src/lib/plan');
const { freezeContext, revisionDir, readInput } = require('../src/lib/freeze');
const { buildReview } = require('../src/lib/publish');
const { renderReport } = require('../src/lib/report');
const { finish } = require('../src/lib/driver');
const { planPhase } = require('../src/lib/pr-review');
const javaPack = require('../src/lib/packs/java');
const prompts = require('../src/lib/prompts');

function quoteOf(filePath, lines, pattern, revision) {
  const idx = lines.findIndex((l) => l.includes(pattern));
  assert.ok(idx >= 0, `pattern not found in ${filePath}: ${pattern}`);
  const ev = { kind: 'code', path: filePath, start_line: idx + 1, end_line: idx + 1, quote: lines[idx] };
  if (revision) ev.revision = revision;
  return ev;
}

test('1. Java pack supports JAX-RS @Path/@GET/@POST and prevents Spring double-prefix and constructor leak', () => {
  const springCtrl = [
    'package com.ecommerce.shop.web.rest;',
    'import org.springframework.web.bind.annotation.*;',
    '@RestController',
    '@RequestMapping("/api/shop-orders")',
    'public class CheckoutResource {',
    '    private final CheckoutService checkoutService;',
    '    public CheckoutResource(CheckoutService checkoutService) {',
    '        this.checkoutService = checkoutService;',
    '    }',
    '    @PostMapping("/{id}/checkout")',
    '    public void checkout(@PathVariable Long id) {',
    '        checkoutService.checkout(id);',
    '    }',
    '}',
  ].join('\n');

  assert.deepEqual(
    javaPack.endpoints(springCtrl, { start: 7, end: 9, owner: 'CheckoutResource', name: 'CheckoutResource' }),
    [],
    'constructor must never be detected as an HTTP endpoint',
  );
  assert.deepEqual(
    javaPack.endpoints(springCtrl, { start: 10, end: 13, owner: 'CheckoutResource', name: 'checkout' }),
    ['/api/shop-orders/{id}/checkout'],
    'Spring handler endpoint must combine class prefix + method path without duplication',
  );

  const jaxRs = [
    'package org.keycloak.services.resources;',
    'import jakarta.ws.rs.*;',
    '@Path("/resources")',
    'public class ResourceSetService {',
    '    public ResourceSetService() {}',
    '    @POST',
    '    public void create() {}',
    '    @GET',
    '    @Path("/{id}")',
    '    public void getOne(String id) {}',
    '}',
  ].join('\n');

  assert.deepEqual(
    javaPack.endpoints(jaxRs, { start: 5, end: 5, owner: 'ResourceSetService', name: 'ResourceSetService' }),
    [],
    'JAX-RS constructor must not inherit class @Path as an endpoint',
  );
  assert.deepEqual(
    javaPack.endpoints(jaxRs, { start: 6, end: 7, owner: 'ResourceSetService', name: 'create' }),
    ['/resources'],
    'JAX-RS @POST without method @Path inherits class @Path',
  );
  assert.deepEqual(
    javaPack.endpoints(jaxRs, { start: 8, end: 10, owner: 'ResourceSetService', name: 'getOne' }),
    ['/resources/{id}'],
    'JAX-RS @GET @Path combines with class @Path',
  );
});

test('2-5. Flow Spine v2 traces JAX-RS, cross-controller & entity siblings, delta base->head, hop summaries, and async consumers', () => {
  const dir = tmpDir('arw-flow-v2-core-');
  sh(dir, ['init', '-q', '-b', 'main']);

  const checkoutCtrl = [
    'package com.acme.web;',
    'import jakarta.ws.rs.*;',
    'import org.springframework.security.access.prepost.PreAuthorize;',
    'import com.acme.service.OrderService;',
    '@Path("/api/orders")',
    'public class CheckoutController {',
    '    private final OrderService orderService = new OrderService();',
    '    public CheckoutController() {}',
    '    @POST',
    '    @Path("/checkout")',
    '    @PreAuthorize("hasRole(\'USER\')")',
    '    public String checkout(String orderId) {',
    '        if (orderId == null) return null;',
    '        try {',
    '            return orderService.executeCheckout(orderId);',
    '        } catch (IllegalStateException ex) {',
    '            throw new IllegalStateException("checkout failed");',
    '        }',
    '    }',
    '}',
  ].join('\n');

  const retryCtrl = [
    'package com.acme.web;',
    'import jakarta.ws.rs.*;',
    'import com.acme.service.OrderService;',
    '@Path("/api/orders")',
    'public class RetryController {',
    '    private final OrderService orderService = new OrderService();',
    '    @POST',
    '    @Path("/retry")',
    '    public String retry(String orderId) {',
    '        return orderService.executeCheckout(orderId);',
    '    }',
    '}',
  ].join('\n');

  const adminCtrl = [
    'package com.acme.web;',
    'import jakarta.ws.rs.*;',
    'import com.acme.repo.ShopOrderRepository;',
    '@Path("/api/admin/orders")',
    'public class AdminOrderController {',
    '    private final ShopOrderRepository shopOrderRepository = new ShopOrderRepository();',
    '    @POST',
    '    @Path("/cancel")',
    '    public void forceCancel(String id) {',
    '        shopOrderRepository.save(id);',
    '    }',
    '    @GET',
    '    @Path("/{id}")',
    '    public String readOnly(String id) {',
    '        return shopOrderRepository.findById(id);',
    '    }',
    '}',
  ].join('\n');

  const serviceBase = [
    'package com.acme.service;',
    'import org.springframework.transaction.annotation.Transactional;',
    'import org.springframework.security.access.prepost.PreAuthorize;',
    'import com.acme.repo.ShopOrderRepository;',
    'public class OrderService {',
    '    private final ShopOrderRepository shopOrderRepository = new ShopOrderRepository();',
    '    @Transactional',
    '    @PreAuthorize("hasRole(\'USER\')")',
    '    public String executeCheckout(String orderId) {',
    '        shopOrderRepository.save(orderId);',
    '        return "ok";',
    '    }',
    '}',
  ].join('\n');

  const serviceHead = [
    'package com.acme.service;',
    'import com.acme.repo.ShopOrderRepository;',
    'import com.acme.events.OrderCreatedEvent;',
    'public class OrderService {',
    '    private final ShopOrderRepository shopOrderRepository = new ShopOrderRepository();',
    '    private final KafkaTemplate kafkaTemplate = new KafkaTemplate();',
    '    public String executeCheckout(String orderId) {',
    '        shopOrderRepository.save(orderId);',
    '        kafkaTemplate.send("orders.created", orderId);',
    '        return "ok";',
    '    }',
    '}',
  ].join('\n');

  const listener = [
    'package com.acme.worker;',
    'import org.springframework.kafka.annotation.KafkaListener;',
    'public class OrderProjectionWorker {',
    '    @KafkaListener(topics = "orders.created")',
    '    public void onOrderCreated(String orderId) {',
    '        System.out.println(orderId);',
    '    }',
    '}',
  ].join('\n');

  const repo = [
    'package com.acme.repo;',
    'public class ShopOrderRepository {',
    '    public void save(String id) {}',
    '    public String findById(String id) { return id; }',
    '}',
  ].join('\n');

  write(dir, 'src/main/java/com/acme/web/CheckoutController.java', checkoutCtrl);
  write(dir, 'src/main/java/com/acme/web/RetryController.java', retryCtrl);
  write(dir, 'src/main/java/com/acme/web/AdminOrderController.java', adminCtrl);
  write(dir, 'src/main/java/com/acme/service/OrderService.java', serviceBase);
  write(dir, 'src/main/java/com/acme/worker/OrderProjectionWorker.java', listener);
  write(dir, 'src/main/java/com/acme/repo/ShopOrderRepository.java', repo);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = sh(dir, ['rev-parse', 'HEAD']);

  write(dir, 'src/main/java/com/acme/service/OrderService.java', serviceHead);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'remove tx/auth and add kafka event']);
  const head = sh(dir, ['rev-parse', 'HEAD']);

  const patch = git.diffPatch(dir, base, head);
  const parsed = parsePatch(patch);
  let indexes = [];
  const impact = analyzeImpact({ cwd: dir, base, parsed, onIndexes: (l) => { indexes = l; } });
  const flowData = buildFlowSpines({ cwd: dir, base, head, impact, indexes, parsed, maxEntrypoints: 5 });

  assert.equal(flowData.fanout_mode, 'full');
  assert.equal(flowData.fanout_capped, false);
  assert.ok(flowData.flows.length >= 2, 'both JAX-RS CheckoutController and RetryController entrypoints detected');

  const checkoutFlow = flowData.flows.find((f) => f.entrypoint.path.includes('CheckoutController'));
  assert.ok(checkoutFlow, 'CheckoutController JAX-RS entrypoint must be traced');
  assert.match(checkoutFlow.entrypoint.label, /POST \/api\/orders\/checkout/);

  // Cross-controller sibling bug fix: CheckoutFlow must list RetryController as sibling!
  assert.ok(
    checkoutFlow.siblings.some((s) => s.path.includes('RetryController') && s.label.includes('/api/orders/retry')),
    `expected cross-controller sibling RetryController, got: ${JSON.stringify(checkoutFlow.siblings)}`,
  );

  // F2 Entity-Anchored Sibling Discovery: AdminOrderController writes via ShopOrderRepository
  assert.ok(
    checkoutFlow.entity_siblings && checkoutFlow.entity_siblings.some((s) => s.path.includes('AdminOrderController') && s.entity === 'ShopOrderRepository'),
    `expected entity sibling AdminOrderController via ShopOrderRepository, got: ${JSON.stringify(checkoutFlow.entity_siblings)}`,
  );

  // F3 Differential delta (base -> head): tx removed, auth removed, Event/Outbox sink added
  assert.ok(Array.isArray(checkoutFlow.delta) && checkoutFlow.delta.length >= 2, `expected delta entries, got: ${JSON.stringify(checkoutFlow.delta)}`);
  assert.ok(checkoutFlow.delta.some((d) => /tx removed/i.test(d)), `expected tx removed in delta: ${JSON.stringify(checkoutFlow.delta)}`);
  assert.ok(checkoutFlow.delta.some((d) => /auth removed/i.test(d)), `expected auth removed in delta: ${JSON.stringify(checkoutFlow.delta)}`);

  // F4 3-Line Hop Contract Summaries on unchanged CheckoutController hop
  const epHop = checkoutFlow.chain.find((n) => n.path.includes('CheckoutController'));
  assert.ok(epHop && !epHop.changed && epHop.summary, 'unchanged entrypoint hop must carry compact summary');
  assert.match(epHop.summary.guards || '', /PreAuthorize/);
  assert.match(epHop.summary.exit || '', /returns_null|IllegalStateException/);

  // F5 Async / Event / Topic Stitcher
  assert.ok(
    checkoutFlow.async_consumers && checkoutFlow.async_consumers.some((c) => c.path.includes('OrderProjectionWorker') && c.topic_or_event === 'orders.created'),
    `expected async consumer OrderProjectionWorker for orders.created, got: ${JSON.stringify(checkoutFlow.async_consumers)}`,
  );

  const rendered = renderFlowSpines(flowData);
  assert.match(rendered, /ΔFlow|Delta \(base -> head\)/);
  assert.match(rendered, /Hop contracts:/);
  assert.match(rendered, /Async consumers:/);
  assert.match(rendered, /Entity siblings:/);
  assert.ok(rendered.length <= 3500);
});

test('6. 3-Mode Fan-Out Router keeps flows=[] on cap while adding top-2 witness_flows, F1 witness unit, and F8 5-archetype prompt walk', () => {
  const dir = tmpDir('arw-flow-v2-fanout-');
  sh(dir, ['init', '-q', '-b', 'main']);

  const validatorBase = 'package com.acme;\npublic class PaymentValidator {\n  public void validate(String id) {\n    if (id == null) throw new IllegalArgumentException();\n  }\n}\n';
  const validatorHead = 'package com.acme;\npublic class PaymentValidator {\n  public void validate(String id) {\n    // relaxed\n  }\n}\n';
  write(dir, 'src/main/java/com/acme/PaymentValidator.java', validatorBase);

  let manyCtrl = 'package com.acme;\nimport org.springframework.web.bind.annotation.*;\nimport org.springframework.security.access.prepost.PreAuthorize;\nimport org.springframework.transaction.annotation.Transactional;\npublic class ManyApiController {\n  private final PaymentValidator validator = new PaymentValidator();\n';
  for (let i = 1; i <= 7; i += 1) {
    if (i === 7) {
      manyCtrl += '  @PreAuthorize("hasRole(\'ADMIN\')")\n  @Transactional\n  @PostMapping("/payments/transfer")\n  public void transfer(String id) { validator.validate(id); }\n';
    } else if (i === 6) {
      manyCtrl += '  @PreAuthorize("hasRole(\'USER\')")\n  @PostMapping("/orders/submit")\n  public void submitOrder(String id) { validator.validate(id); }\n';
    } else {
      manyCtrl += `  @GetMapping("/misc/ping${i}")\n  public void ping${i}(String id) { validator.validate(id); }\n`;
    }
  }
  manyCtrl += '}\n';
  write(dir, 'src/main/java/com/acme/ManyApiController.java', manyCtrl);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = sh(dir, ['rev-parse', 'HEAD']);

  write(dir, 'src/main/java/com/acme/PaymentValidator.java', validatorHead);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'relax validator']);
  const head = sh(dir, ['rev-parse', 'HEAD']);

  const patch = git.diffPatch(dir, base, head);
  const parsed = parsePatch(patch);
  let indexes = [];
  const impact = analyzeImpact({ cwd: dir, base, parsed, onIndexes: (l) => { indexes = l; } });

  // Zero-entrypoint mode check
  const emptyFlow = buildFlowSpines({ cwd: dir, base, head, impact: { changed: [], edges: [] }, indexes, parsed });
  assert.equal(emptyFlow.fanout_mode, 'no_entrypoint');
  assert.deepEqual(emptyFlow.witness_flows, []);

  // Capped mode check (> 5 entrypoints)
  const capped = buildFlowSpines({ cwd: dir, base, head, impact, indexes, parsed, maxEntrypoints: 5 });
  assert.equal(capped.fanout_capped, true);
  assert.equal(capped.fanout_mode, 'contract_with_witness');
  assert.equal(capped.flows.length, 0, 'flows must remain [] on fanout_capped for backward compatibility');
  assert.equal(capped.witness_flows.length, 2, 'must select top-2 highest-risk witness flows');
  assert.equal(capped.witness_flows[0].witness, true);
  assert.equal(capped.witness_flows[0].witness_of, 7);
  assert.ok(
    capped.witness_flows.some((w) => w.entrypoint.label.includes('/payments/transfer')),
    `highest-risk auth+tx payment transfer must be selected as witness: ${JSON.stringify(capped.witness_flows.map((w) => w.entrypoint.label))}`,
  );

  const baseUnits = [{
    id: 'T1',
    kind: 'technical',
    desc: 'PaymentValidator changes',
    covers: ['file:src/main/java/com/acme/PaymentValidator.java'],
    depends_on: [],
    required: true,
    roles: ['technical'],
    status: 'NOT_RUN',
  }];
  const attached = attachAndBuildFlowUnits(baseUnits, capped, { env: { ARW_FULL_FLOW: 'auto' } });
  assert.equal(attached.added, 1, 'witness flows crossing outside diff should spawn 1 W2 F1 witness unit');
  const f1 = attached.units.find((u) => u.id === 'F1');
  assert.ok(f1 && f1.witness === true);
  assert.equal(f1.flows.length, 2);

  // Prompt checks: F8 5-archetype walk + NO_DEFECT default + witness notice
  const ctxRunDir = tmpDir('arw-witness-prompt-');
  const reviewObj = { units: attached.units, required_coverage: ['file:src/main/java/com/acme/PaymentValidator.java'], mode: 'multi-agent' };
  const ctx = freezeContext({
    runDir: ctxRunDir,
    checkout: dir,
    base,
    head,
    changed: git.changedFiles(dir, base, head),
    reviewable: ['src/main/java/com/acme/PaymentValidator.java'],
    patch,
    review: reviewObj,
    inputs: [
      { id: 'evidence-pack', kind: 'evidence', content: `# pack\n${renderFlowSpines(capped)}` },
    ],
  });
  const promptText = prompts.packetPrompt(ctxRunDir, ctx, { unit: f1, role: 'technical', inlineSchema: false });
  assert.match(promptText, /FULL-FLOW REVIEW MANDATE/);
  assert.match(promptText, /Contract-Preservation \+ Top-2 Witness/i);
  assert.match(promptText, /Happy Path/);
  assert.match(promptText, /Default verdict for each archetype is NO_DEFECT/);
});

test('7. F9 Advisory Pre-existing in touched flow caps at ARW_PREEXISTING_MAX=3 (P1/P2 only, prioritizes touched flow) and planPhase writes flow-graph.json', async () => {
  const dir = tmpDir('arw-flow-v2-advisory-');
  sh(dir, ['init', '-q', '-b', 'main']);

  const ctrl = [
    'package com.acme;',
    'import org.springframework.web.bind.annotation.PostMapping;',
    'public class OrderApi {',
    '    private final OrderSvc svc = new OrderSvc();',
    '    @PostMapping("/orders")',
    '    public void createOrder(String id) {',
    '        svc.saveOrder(id);',
    '    }',
    '    public void legacyHelperA() {}',
    '    public void legacyHelperB() {}',
    '}',
  ].join('\n');
  const svcBase = 'package com.acme;\npublic class OrderSvc {\n  public void saveOrder(String id) {\n    if (id == null) return;\n  }\n}\n';
  const svcHead = 'package com.acme;\npublic class OrderSvc {\n  public void saveOrder(String id) {\n    // changed\n  }\n}\n';
  const unrelated = 'package com.acme;\npublic class UnrelatedUtil {\n  public void oldLeak() {}\n}\n';

  write(dir, 'src/main/java/com/acme/OrderApi.java', ctrl);
  write(dir, 'src/main/java/com/acme/OrderSvc.java', svcBase);
  write(dir, 'src/main/java/com/acme/UnrelatedUtil.java', unrelated);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = sh(dir, ['rev-parse', 'HEAD']);

  write(dir, 'src/main/java/com/acme/OrderSvc.java', svcHead);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'head']);
  const head = sh(dir, ['rev-parse', 'HEAD']);

  // Verify planPhase writes flow-graph.json & touched_flow_files
  const planRunDir = tmpDir('arw-plan-flowgraph-');
  const runObj = {
    identity: { repo: 'acme/orders', pr: 9, checkout: dir, base_sha: base, head_sha: head, title: 'order flow' },
    phases: {},
    review: {},
  };
  const planExec = async () => ({
    ok: true,
    exit_code: 0,
    elapsed_ms: 1,
    usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 },
    turns: 1,
    commands: 0,
    output: JSON.stringify({
      schema_version: '1.0',
      hypotheses: [],
      units: [{ id: 'T1', kind: 'technical', desc: 'OrderSvc', files: ['src/main/java/com/acme/OrderSvc.java'], items: [] }],
      gaps: [],
      notes: 'test plan',
    }),
  });
  await planPhase({
    runDir: planRunDir,
    run: runObj,
    info: { title: 'order flow', body: '' },
    executor: planExec,
    models: {},
    log: () => {},
    singleAgent: false,
    freeReview: false,
    tickets: { key: null, requirements: null, items: null, specMarkdown: null, evidence: null, approved: false },
  });
  const flowGraphPath = path.join(planRunDir, 'flow-graph.json');
  assert.ok(fs.existsSync(flowGraphPath), 'planPhase must persist flow-graph.json');
  const fg = readJson(flowGraphPath);
  assert.equal(fg.fanout_mode, 'full');
  assert.ok(fg.flows.length >= 1);
  const st = readJson(path.join(planRunDir, 'static.json'));
  assert.ok(Array.isArray(st.touched_flow_files) && st.touched_flow_files.includes('src/main/java/com/acme/OrderApi.java'));

  // Now verify publish.js Advisory Pre-existing cap (max 3, P1/P2 only, touched flow first)
  const pubRunDir = tmpDir('arw-advisory-cap-');
  const patch = git.diffPatch(dir, base, head);
  const pubReview = {
    units: [{ id: 'T1', kind: 'technical', desc: 'OrderSvc', covers: ['file:src/main/java/com/acme/OrderSvc.java'], depends_on: [], required: true, roles: ['technical'], status: 'NOT_RUN' }],
    required_coverage: ['file:src/main/java/com/acme/OrderSvc.java'],
    mode: 'multi-agent',
  };
  const pubCtx = freezeContext({
    runDir: pubRunDir,
    checkout: dir,
    base,
    head,
    changed: git.changedFiles(dir, base, head),
    reviewable: ['src/main/java/com/acme/OrderSvc.java'],
    patch,
    review: pubReview,
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });
  writeJsonAtomic(path.join(pubRunDir, 'run.json'), {
    identity: { repo: 'acme/orders', pr: 9, base_sha: base, head_sha: head, title: 'order flow' },
    phases: {},
    review: pubReview,
  });
  writeJsonAtomic(path.join(pubRunDir, 'static.json'), {
    touched_flow_files: ['src/main/java/com/acme/OrderApi.java', 'src/main/java/com/acme/OrderSvc.java'],
  });

  const svcLines = svcHead.split('\n');
  const apiLines = ctrl.split('\n');
  const unrelLines = unrelated.split('\n');
  const svcEv = quoteOf('src/main/java/com/acme/OrderSvc.java', svcLines, '// changed');
  const apiEv1 = quoteOf('src/main/java/com/acme/OrderApi.java', apiLines, 'createOrder');
  const apiEv2 = quoteOf('src/main/java/com/acme/OrderApi.java', apiLines, 'legacyHelperA');
  const apiEv3 = quoteOf('src/main/java/com/acme/OrderApi.java', apiLines, 'legacyHelperB');
  const unrelEv = quoteOf('src/main/java/com/acme/UnrelatedUtil.java', unrelLines, 'oldLeak');

  const ckLines = String(readInput(pubRunDir, pubCtx, 'policy-policies-checklist') || '').split('\n');
  const ckIdx = ckLines.findIndex((l) => l.includes('CK-SC-1'));
  const ckAuth = { kind: 'curated_viewpoint', id: 'CK-SC-1', source: { kind: 'input', path: 'policy-policies-checklist', start_line: ckIdx + 1, end_line: ckIdx + 1, quote: ckLines[ckIdx] } };

  const mkPre = (id, sev, title, ev, auth = null) => ({
    id, severity: sev, category: 'defect', confidence: 'LIKELY', title,
    asis: `${title} asis`, tobe: `${title} tobe`, impact: 'pre-existing', items: [],
    evidence: [ev],
    fix: { kind: 'not_code', asis: '', tobe: '', reason: 'pre-existing' },
    authority: auth || { kind: 'inferred', id: 'engineering-judgement', source: ev },
    trigger: { given: 'x', when: 'y', then: 'z' },
    verification: { method: 'inspected', detail: 'checked', evidence: [ev] },
  });

  writeJsonAtomic(path.join(revisionDir(pubRunDir, pubCtx.context_id), 'packets', 'technical', 'T1.json'), {
    schema_version: '1.0',
    context_digest: pubCtx.context_digest,
    unit_id: 'T1',
    role: 'technical',
    summary: '5 pre-existing findings',
    dependency_refs: [],
    coverage: [{ id: 'file:src/main/java/com/acme/OrderSvc.java', disposition: 'reviewed', evidence: [svcEv], note: 'ok' }],
    item_verdicts: [],
    viewpoint_verdicts: [],
    impact_verdicts: [],
    lead_verdicts: [],
    findings: [
      mkPre('T1-technical-F1', 'P2', 'Unrelated P2 pre-existing', unrelEv),
      mkPre('T1-technical-F2', 'P1', 'Touched flow P1 auth gap', apiEv1, ckAuth),
      mkPre('T1-technical-F3', 'P2', 'Touched flow P2 check A', apiEv2),
      mkPre('T1-technical-F4', 'P2', 'Touched flow P2 check B', apiEv3),
      mkPre('T1-technical-F5', 'P3', 'Touched flow P3 minor note', apiEv3),
    ],
    recommendation: 'findings',
  });

  const val = finish(pubRunDir);
  assert.equal(val.recommendation, 'no_blocking_findings', 'all pre-existing advisories must remain non-blocking');

  const published = buildReview(pubRunDir);
  assert.match(published.body, /Advisory: Pre-existing in touched flow \(not introduced by this PR — non-blocking\)/);
  assert.match(published.body, /Touched flow P1 auth gap/);
  assert.match(published.body, /Touched flow P2 check A/);
  assert.match(published.body, /Touched flow P2 check B/);
  assert.doesNotMatch(published.body, /Unrelated P2 pre-existing/, '4th P2 outside touched flow must be omitted by ARW_PREEXISTING_MAX=3');
  assert.doesNotMatch(published.body, /Touched flow P3 minor note/, 'P3 pre-existing must be omitted');
  assert.match(published.body, /\(\+2 additional pre-existing item\(s\) omitted; see report\.md\)/);

  const md = renderReport(pubRunDir, val, { repo: 'acme/orders', pr: 9, title: 'order flow', head_sha: head });
  assert.match(md, /Advisory: Pre-existing in touched flow/);
});
