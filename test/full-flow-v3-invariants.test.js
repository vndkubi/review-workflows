'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { tmpDir, sh, write } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-flow-v3-runs-');

const git = require('../src/lib/git');
const { parsePatch } = require('../src/lib/patch');
const { analyzeImpact, indexAll } = require('../src/lib/impact');
const { buildFlowSpines, renderFlowSpines, extractGlobalGuards, detectFlowInvariants } = require('../src/lib/flow-spine');
const { collectStatic } = require('../src/lib/static-evidence');

test('1. Full-Flow v3 traces 5-hop DI reverse BFS, 3-hop forward sinks with in_tx/outbox_guarded, and preserves downstream_repos', () => {
  const dir = tmpDir('arw-flow-v3-bfs-');
  sh(dir, ['init', '-q', '-b', 'main']);

  // Hop 0 (entrypoint): CheckoutController -> Hop 1: OrderCoordinator -> Hop 2: PaymentGateway (interface) ->
  // Hop 2 impl: StripePaymentGateway -> Hop 3: ChargeHelper -> Hop 4 (CHANGED): FeeCalculator
  // Forward from FeeCalculator: FeeCalculator -> OutboundPipeline -> SettlementClient (External-HTTP) & LedgerRepo (DB-write) & BrokerEmitter (Event/Outbox)
  const controller = [
    'package com.acme.web;',
    'import org.springframework.web.bind.annotation.*;',
    'import org.springframework.transaction.annotation.Transactional;',
    'import com.acme.app.OrderCoordinator;',
    '@RestController',
    '@RequestMapping("/api/payments")',
    'public class CheckoutController {',
    '    private final OrderCoordinator orderCoordinator = new OrderCoordinator();',
    '    @PostMapping("/capture")',
    '    @Transactional',
    '    public String capture(String id) {',
    '        return orderCoordinator.coordinate(id);',
    '    }',
    '}',
  ].join('\n');

  const coordinator = [
    'package com.acme.app;',
    'import com.acme.pay.PaymentGateway;',
    'public class OrderCoordinator {',
    '    private final PaymentGateway paymentGateway;',
    '    public OrderCoordinator(PaymentGateway paymentGateway) { this.paymentGateway = paymentGateway; }',
    '    public OrderCoordinator() { this.paymentGateway = null; }',
    '    public String coordinate(String id) {',
    '        return paymentGateway.authorize(id);',
    '    }',
    '}',
  ].join('\n');

  const gatewayIface = [
    'package com.acme.pay;',
    'public interface PaymentGateway {',
    '    String authorize(String id);',
    '}',
  ].join('\n');

  const gatewayImpl = [
    'package com.acme.pay;',
    'public class StripePaymentGateway implements PaymentGateway {',
    '    private final ChargeHelper chargeHelper = new ChargeHelper();',
    '    @Override',
    '    public String authorize(String id) {',
    '        return chargeHelper.prepare(id);',
    '    }',
    '}',
  ].join('\n');

  const chargeHelper = [
    'package com.acme.pay;',
    'public class ChargeHelper {',
    '    private final FeeCalculator feeCalculator = new FeeCalculator();',
    '    public String prepare(String id) {',
    '        return feeCalculator.compute(id);',
    '    }',
    '}',
  ].join('\n');

  const feeCalcBase = [
    'package com.acme.pay;',
    'public class FeeCalculator {',
    '    private final OutboundPipeline outboundPipeline = new OutboundPipeline();',
    '    public String compute(String id) {',
    '        return outboundPipeline.dispatch(id, 10);',
    '    }',
    '}',
  ].join('\n');

  const feeCalcHead = [
    'package com.acme.pay;',
    'public class FeeCalculator {',
    '    private final OutboundPipeline outboundPipeline = new OutboundPipeline();',
    '    public String compute(String id) {',
    '        // adjusted fee rate',
    '        return outboundPipeline.dispatch(id, 25);',
    '    }',
    '}',
  ].join('\n');

  const outbound = [
    'package com.acme.pay;',
    'public class OutboundPipeline {',
    '    private final SettlementClient settlementClient = new SettlementClient();',
    '    private final LedgerRepository ledgerRepository = new LedgerRepository();',
    '    public String dispatch(String id, int fee) {',
    '        return forwardStep(id, fee);',
    '    }',
    '    private String forwardStep(String id, int fee) {',
    '        ledgerRepository.save(id);',
    '        return settlementClient.postCharge(id, fee);',
    '    }',
    '}',
  ].join('\n');

  const settlementClient = [
    'package com.acme.pay;',
    'public class SettlementClient {',
    '    private final HttpCaller restTemplate = new HttpCaller();',
    '    private final BrokerEmitter kafkaTemplate = new BrokerEmitter();',
    '    public String postCharge(String id, int fee) {',
    '        kafkaTemplate.send("payments-captured", id);',
    '        return restTemplate.postForObject("https://psp.example/charge", id, String.class);',
    '    }',
    '}',
  ].join('\n');

  const ledgerRepo = [
    'package com.acme.pay;',
    'public class LedgerRepository {',
    '    public void save(String id) {}',
    '}',
  ].join('\n');

  write(dir, 'src/main/java/com/acme/web/CheckoutController.java', controller);
  write(dir, 'src/main/java/com/acme/app/OrderCoordinator.java', coordinator);
  write(dir, 'src/main/java/com/acme/pay/PaymentGateway.java', gatewayIface);
  write(dir, 'src/main/java/com/acme/pay/StripePaymentGateway.java', gatewayImpl);
  write(dir, 'src/main/java/com/acme/pay/ChargeHelper.java', chargeHelper);
  write(dir, 'src/main/java/com/acme/pay/FeeCalculator.java', feeCalcBase);
  write(dir, 'src/main/java/com/acme/pay/OutboundPipeline.java', outbound);
  write(dir, 'src/main/java/com/acme/pay/SettlementClient.java', settlementClient);
  write(dir, 'src/main/java/com/acme/pay/LedgerRepository.java', ledgerRepo);
  sh(dir, ['add', '.']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = git.git(dir, ['rev-parse', 'HEAD']).trim();

  write(dir, 'src/main/java/com/acme/pay/FeeCalculator.java', feeCalcHead);
  sh(dir, ['add', '.']);
  sh(dir, ['commit', '-q', '-m', 'head']);
  const head = git.git(dir, ['rev-parse', 'HEAD']).trim();

  const parsed = parsePatch(git.diffPatch(dir, base, head));
  let indexes = [];
  const impact = analyzeImpact({ cwd: dir, base, parsed, onIndexes: (list) => { indexes = list; } });

  // Simulate a cross-repo downstream edge pointing to OrderCoordinator
  impact.edges.push({
    level: 1,
    repo: 'acme/billing-worker',
    confidence: 'resolved',
    from: { path: 'src/Worker.java', symbol: 'Worker.syncOrders', line: 14 },
    to: { path: 'src/main/java/com/acme/web/CheckoutController.java', symbol: 'CheckoutController.capture' },
  });

  // With maxHops = 3 it should NOT reach CheckoutController (which is 5 hops up through DI);
  // With default maxHops = 5 it MUST reach CheckoutController.capture!
  const cappedAt3 = buildFlowSpines({ cwd: dir, base, head, impact, indexes, parsed, maxHops: 3 });
  assert.equal(cappedAt3.fanout_mode, 'no_entrypoint', '5-hop DI chain should not be reached with maxHops=3');

  const flowData = buildFlowSpines({ cwd: dir, base, head, impact, indexes, parsed });
  assert.equal(flowData.fanout_mode, 'full', 'default 5-hop + DI resolution must reach HTTP entrypoint');
  assert.equal(flowData.flows.length, 1);
  const flow = flowData.flows[0];
  assert.equal(flow.entrypoint.label, 'HTTP POST /api/payments/capture');
  assert.ok(flow.chain.length >= 4, `expected multi-hop chain, got ${flow.chain.length}`);
  assert.ok(flow.chain.some((n) => n.via === 'di-interface' || n.via === 'index-hop'), 'expected DI/index hop metadata');

  // Forward BFS sinks must detect DB-write, External-HTTP, and Event/Outbox across OutboundPipeline -> SettlementClient
  const kinds = new Set(flow.sinks.map((s) => s.kind));
  assert.ok(kinds.has('DB-write'), 'forward BFS must find DB-write sink');
  assert.ok(kinds.has('External-HTTP'), 'forward BFS must find External-HTTP sink in SettlementClient');
  assert.ok(kinds.has('Event/Outbox'), 'forward BFS must find Event/Outbox sink in SettlementClient');

  const httpSink = flow.sinks.find((s) => s.kind === 'External-HTTP');
  assert.equal(httpSink.in_tx, true, 'External-HTTP sink must inherit in_tx=true from @Transactional entrypoint');
  assert.ok(httpSink.depth >= 2, `expected forward sink depth >= 2, got ${httpSink.depth}`);

  const eventSink = flow.sinks.find((s) => s.kind === 'Event/Outbox');
  assert.equal(eventSink.in_tx, true);
  assert.equal(eventSink.outbox_guarded, false);

  // Cross-repo downstream consumers preserved
  assert.ok(Array.isArray(flow.downstream_repos) && flow.downstream_repos.length === 1);
  assert.equal(flow.downstream_repos[0].repo, 'acme/billing-worker');

  const rendered = renderFlowSpines(flowData);
  assert.match(rendered, /\[in-tx\]/);
  assert.match(rendered, /acme\/billing-worker/);
});

test('2. extractGlobalGuards detects Spring Security, Express/NestJS, FastAPI, and Django guards', () => {
  const springSec = [
    'package com.acme.config;',
    '@Configuration',
    'public class SecurityConfig {',
    '  public SecurityFilterChain filterChain(HttpSecurity http) throws Exception {',
    '    return http.authorizeHttpRequests(a -> a',
    '      .requestMatchers("/api/public/**").permitAll()',
    '      .requestMatchers("/api/admin/**").hasRole("ADMIN")',
    '      .anyRequest().authenticated()).build();',
    '  }',
    '}',
    '@RestControllerAdvice',
    'class GlobalExceptionHandler {}',
  ].join('\n');

  const expressApp = [
    'const router = express.Router();',
    "router.use('/api/orders', requireAuth);",
    'app.use(jwtVerify);',
  ].join('\n');

  const nestApp = [
    '@Module({ providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }] })',
    'export class AppModule {}',
    'app.useGlobalGuards(new RolesGuard());',
  ].join('\n');

  const fastapiApp = [
    'router = APIRouter(prefix="/v1/billing", dependencies=[Depends(verify_token)])',
    'app.add_middleware(AuthMiddleware)',
  ].join('\n');

  const djangoSettings = [
    'MIDDLEWARE = ["django.contrib.auth.middleware.AuthenticationMiddleware"]',
    "REST_FRAMEWORK = {'DEFAULT_PERMISSION_CLASSES': ['rest_framework.permissions.IsAuthenticated']}",
  ].join('\n');

  const files = new Map([
    ['src/SecurityConfig.java', springSec],
    ['src/routes/orders.js', expressApp],
    ['src/app.module.ts', nestApp],
    ['app/api/billing.py', fastapiApp],
    ['config/settings.py', djangoSettings],
  ]);
  const indexes = [...files.keys()].map((p) => ({ path: p, text: files.get(p) }));
  const guards = extractGlobalGuards(indexes, (p) => files.get(p) || null);

  assert.ok(guards.some((g) => g.framework === 'spring' && g.kind === 'auth' && /\/api\/admin/.test(g.route_prefix || '')));
  assert.ok(guards.some((g) => g.framework === 'spring' && g.kind === 'error_handler'));
  assert.ok(guards.some((g) => g.framework === 'express' && g.kind === 'auth'));
  assert.ok(guards.some((g) => g.framework === 'nestjs' && g.kind === 'auth'));
  assert.ok(guards.some((g) => g.framework === 'fastapi' && g.kind === 'auth'));
  assert.ok(guards.some((g) => g.framework === 'django' && g.kind === 'auth'));
});

test('3. Wave 4 flow-invariants fire on changed lines only and respect global-auth and outbox suppressors', () => {
  const dir = tmpDir('arw-wave4-invariants-');
  sh(dir, ['init', '-q', '-b', 'main']);

  // Controller has 2 authenticated POST siblings + 1 new unauthenticated POST route (createOrder -> missing-sibling-auth),
  // PLUS a pre-existing unauthenticated POST route (legacyAdjust -> MUST NOT trigger because unchanged!).
  const ctrlBase = [
    'package com.acme.web;',
    'import org.springframework.web.bind.annotation.*;',
    'import org.springframework.security.access.prepost.PreAuthorize;',
    'import org.springframework.transaction.annotation.Transactional;',
    '@RestController',
    '@RequestMapping("/api/orders")',
    'public class OrderController {',
    '    private final OrderService svc = new OrderService();',
    '    private final OrderRepo repo = new OrderRepo();',
    '    @PreAuthorize("hasRole(\'USER\')")',
    '    @PostMapping("/approve")',
    '    public void approve(String id) { svc.approve(id); }',
    '    @PreAuthorize("hasRole(\'USER\')")',
    '    @PostMapping("/cancel")',
    '    public void cancel(String id) { svc.cancel(id); }',
    '    @PostMapping("/legacy-adjust")',
    '    public void legacyAdjust(String id) { repo.save(id); }',
    '}',
  ].join('\n');

  const ctrlHead = [
    'package com.acme.web;',
    'import org.springframework.web.bind.annotation.*;',
    'import org.springframework.security.access.prepost.PreAuthorize;',
    'import org.springframework.transaction.annotation.Transactional;',
    '@RestController',
    '@RequestMapping("/api/orders")',
    'public class OrderController {',
    '    private final OrderService svc = new OrderService();',
    '    private final OrderRepo repo = new OrderRepo();',
    '    @PreAuthorize("hasRole(\'USER\')")',
    '    @PostMapping("/approve")',
    '    public void approve(String id) { svc.approve(id); }',
    '    @PreAuthorize("hasRole(\'USER\')")',
    '    @PostMapping("/cancel")',
    '    public void cancel(String id) { svc.cancel(id); }',
    '    @PostMapping("/legacy-adjust")',
    '    public void legacyAdjust(String id) { repo.save(id); }',
    '    @PostMapping("/create")',
    '    @Transactional',
    '    public void createOrder(String id) { svc.placeOrder(id); }',
    '}',
  ].join('\n');

  // Service has 2 @Transactional DB-write siblings + changed placeOrder (both DB-write & External-HTTP & Event/Outbox inside tx!)
  // AND changed unannotated write method adjustWithoutTx -> missing-sibling-tx!
  const svcBase = [
    'package com.acme.web;',
    'import org.springframework.transaction.annotation.Transactional;',
    'public class OrderService {',
    '    private final OrderRepo repo = new OrderRepo();',
    '    private final WebhookClient restTemplate = new WebhookClient();',
    '    private final EventBus kafkaTemplate = new EventBus();',
    '    @Transactional',
    '    public void approve(String id) { repo.save(id); }',
    '    @Transactional',
    '    public void cancel(String id) { repo.save(id); }',
    '}',
  ].join('\n');

  const svcHead = [
    'package com.acme.web;',
    'import org.springframework.transaction.annotation.Transactional;',
    'public class OrderService {',
    '    private final OrderRepo repo = new OrderRepo();',
    '    private final WebhookClient restTemplate = new WebhookClient();',
    '    private final EventBus kafkaTemplate = new EventBus();',
    '    @Transactional',
    '    public void approve(String id) { repo.save(id); }',
    '    @Transactional',
    '    public void cancel(String id) { repo.save(id); }',
    '    public void placeOrder(String id) {',
    '        repo.save(id);',
    '        restTemplate.postForObject("https://api.example/hook", id, String.class);',
    '        kafkaTemplate.send("orders-topic", id);',
    '    }',
    '    @PostMapping("/direct-write")',
    '    public void adjustWithoutTx(String id) {',
    '        repo.save(id);',
    '    }',
    '}',
  ].join('\n');

  write(dir, 'src/main/java/com/acme/web/OrderController.java', ctrlBase);
  write(dir, 'src/main/java/com/acme/web/OrderService.java', svcBase);
  write(dir, 'src/main/java/com/acme/web/OrderRepo.java', 'package com.acme.web;\npublic class OrderRepo { public void save(String id) {} }\n');
  sh(dir, ['add', '.']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = git.git(dir, ['rev-parse', 'HEAD']).trim();

  write(dir, 'src/main/java/com/acme/web/OrderController.java', ctrlHead);
  write(dir, 'src/main/java/com/acme/web/OrderService.java', svcHead);
  sh(dir, ['add', '.']);
  sh(dir, ['commit', '-q', '-m', 'head']);
  const head = git.git(dir, ['rev-parse', 'HEAD']).trim();

  const parsed = parsePatch(git.diffPatch(dir, base, head));
  let indexes = [];
  const impact = analyzeImpact({ cwd: dir, base, parsed, onIndexes: (list) => { indexes = list; } });
  const flows = buildFlowSpines({ cwd: dir, base, head, impact, indexes, parsed });

  const statics = collectStatic({
    repo: 'acme/orders',
    checkout: dir,
    base,
    head,
    changed: ['src/main/java/com/acme/web/OrderController.java', 'src/main/java/com/acme/web/OrderService.java'],
    reviewable: ['src/main/java/com/acme/web/OrderController.java', 'src/main/java/com/acme/web/OrderService.java'],
    parsed,
    local: { dir },
    impact,
    flows,
    log: () => {},
  });

  const flowTool = statics.linters.find((l) => l.tool === 'flow-invariants');
  assert.ok(flowTool, 'collectStatic must emit flow-invariants linter entry');
  const rules = new Set(flowTool.hits.map((h) => h.rule));
  assert.ok(rules.has('arw.flow.missing-sibling-auth'), `missing-sibling-auth expected in ${[...rules]}`);
  assert.ok(rules.has('arw.flow.missing-sibling-tx'), `missing-sibling-tx expected in ${[...rules]}`);
  assert.ok(rules.has('arw.flow.http-in-tx'), `http-in-tx expected in ${[...rules]}`);
  assert.ok(rules.has('arw.flow.event-in-tx-no-outbox'), `event-in-tx-no-outbox expected in ${[...rules]}`);

  // Pre-existing legacyAdjust (line 17) must NEVER be flagged as missing-sibling-auth
  const authHits = flowTool.hits.filter((h) => h.rule === 'arw.flow.missing-sibling-auth');
  assert.ok(authHits.every((h) => !/legacyAdjust/.test(h.message) && h.line >= 18), 'pre-existing unauthenticated route must not trigger');

  // Negative check 1: global SecurityFilterChain covering /api/orders/** suppresses missing-sibling-auth!
  const withGlobalGuard = {
    ...flows,
    flows: flows.flows.map((fl) => ({
      ...fl,
      global_guards: [{ framework: 'spring', kind: 'auth', route_prefix: '/api/orders/**', permit_all: false, detail: 'SecurityFilterChain .authenticated()' }],
    })),
    global_guards: [{ framework: 'spring', kind: 'auth', route_prefix: '/api/orders/**', permit_all: false, detail: 'SecurityFilterChain .authenticated()' }],
  };
  const suppressedAuth = detectFlowInvariants(withGlobalGuard, { parsed });
  assert.ok(!suppressedAuth.some((h) => h.rule === 'arw.flow.missing-sibling-auth'), 'matching global auth guard must suppress missing-sibling-auth');

  // Negative check 2: outbox_guarded = true suppresses event-in-tx-no-outbox!
  const withOutbox = {
    ...flows,
    flows: flows.flows.map((fl) => ({
      ...fl,
      sinks: (fl.sinks || []).map((s) => (s.kind === 'Event/Outbox' ? { ...s, outbox_guarded: true } : s)),
    })),
  };
  const suppressedOutbox = detectFlowInvariants(withOutbox, { parsed });
  assert.ok(!suppressedOutbox.some((h) => h.rule === 'arw.flow.event-in-tx-no-outbox'), 'outbox_guarded=true must suppress event-in-tx-no-outbox');
});
