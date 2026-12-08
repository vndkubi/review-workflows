'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo } = require('./helpers');

async function withEnv(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) {
    prev[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

process.env.ARW_RUNS_DIR = tmpDir('arw-wave4-runs-');

const git = require('../src/lib/git');
const { writeJsonAtomic, readJson } = require('../src/lib/util');
const { freezeContext, revisionDir } = require('../src/lib/freeze');
const { runBatch } = require('../src/lib/driver');
const { runCodex } = require('../src/lib/codex');
const { findingClusters } = require('../src/lib/cluster');
const { computeOutcome, isTestOnlyFinding } = require('../src/lib/outcome');

const ORDER = 'src/main/java/com/acme/OrderService.java';

function quoteOf(filePath, lines, pattern) {
  const idx = lines.findIndex((l) => l.includes(pattern));
  assert.ok(idx >= 0, `pattern not found in ${filePath}: ${pattern}`);
  return { kind: 'code', path: filePath, start_line: idx + 1, end_line: idx + 1, quote: lines[idx] };
}

test('W4.1: ecommerce-jhipter Wave 3 findings separate auth, pricing, currency, NPE, cross-endpoint lifecycle, and 7-voter concurrency', () => {
  const mk = (id, voter, severity, title, asis, evidence) => ({
    voter,
    finding: {
      id,
      severity,
      category: 'defect',
      title,
      asis,
      evidence,
      fix: { kind: 'not_code', asis: '', tobe: '', reason: 'fix' },
    },
  });
  const ckEv = [{ kind: 'code', path: 'src/main/java/com/ecommerce/shop/service/CheckoutService.java', start_line: 83, end_line: 91, quote: 'shopOrderRepository.save(order)' }];
  const entries = [
    mk('B1-business-F1', 'B1/business', 'P1', 'Checkout does not authorize access to the requested order', 'CheckoutService loads order by id and updates it without checking current user ownership', ckEv),
    mk('B2-technical-F1', 'B2/technical', 'P1', 'Checkout accepts a caller-supplied line price', 'CheckoutService computes total from item.getUnitPrice() instead of product price', ckEv),
    mk('V0-technical-F1', 'V0/technical', 'P2', 'Checkout totals trust client-supplied line prices', 'PricingService uses OrderItem unitPrice supplied by client when computing checkout total', ckEv),
    mk('B1-technical-F4', 'B1/technical', 'P3', 'Checkout totals do not carry a currency', 'totalAmount is stored as BigDecimal without currency', [{ kind: 'code', path: 'src/main/java/com/ecommerce/shop/service/CheckoutService.java', start_line: 88, end_line: 92, quote: 'order.setTotalAmount(total)' }]),
    mk('F1-technical-F3', 'F1/technical', 'P2', 'Generic order updates can mark an order paid without checkout', 'The existing order update maps caller-supplied fields into an entity and saves it without protecting status or total amount. This bypasses checkout validation.', [...ckEv, { kind: 'code', path: 'src/main/java/com/ecommerce/shop/web/rest/ShopOrderResource.java', start_line: 80, end_line: 84, quote: 'shopOrderService.update' }]),
    mk('F1-technical-F4', 'F1/technical', 'P2', 'Paid order items remain editable after checkout', 'OrderItemResource update path modifies item without checking parent order status after PAID.', [...ckEv, { kind: 'code', path: 'src/main/java/com/ecommerce/shop/web/rest/OrderItemResource.java', start_line: 74, end_line: 78, quote: 'orderItemService.update' }]),
    mk('B1-technical-F3', 'B1/technical', 'P2', 'A missing item product causes checkout to throw a null pointer exception', 'item.getProduct().getStock() throws NPE when product is null', [{ kind: 'code', path: 'src/main/java/com/ecommerce/shop/service/CheckoutService.java', start_line: 76, end_line: 91, quote: 'item.getProduct()' }]),
    mk('V0-technical-F3', 'V0/technical', 'P3', 'Checkout dereferences an optional order-item product', 'item.getProduct() may be null and is dereferenced without guard', [{ kind: 'code', path: 'src/main/java/com/ecommerce/shop/service/CheckoutService.java', start_line: 76, end_line: 80, quote: 'item.getProduct()' }]),
    mk('B1-technical-F2', 'B1/technical', 'P1', 'Concurrent retries can decrement stock twice for one order', 'Repeated concurrent checkout passes validation before either request saves PAID status', ckEv),
    mk('F1-technical-F1', 'F1/technical', 'P2', 'Duplicate product lines can drive stock below zero', 'Repeated checkout or duplicate lines validate against same pre-decrement stock and decrement twice', ckEv),
    mk('B1-business-F2', 'B1/business', 'P1', 'Concurrent checkouts can overwrite inventory reservations', 'Non-atomic read-modify-write of product stock loses updates under concurrent checkouts', [{ kind: 'code', path: 'src/main/java/com/ecommerce/shop/service/CheckoutService.java', start_line: 24, end_line: 91, quote: 'productRepository.save(product)' }]),
    mk('B1-technical-F1', 'B1/technical', 'P1', 'Concurrent orders can oversell shared inventory', 'Parallel checkouts read identical stock and save decremented stock without atomic update', ckEv),
    mk('B2-business-F1', 'B2/business', 'P2', 'Concurrent checkouts can sell the same last unit twice', 'Simultaneous checkout threads race past stock guard without lock', ckEv),
    mk('B2-technical-F2', 'B2/technical', 'P1', 'Concurrent checkouts can oversell the same stock', 'Concurrent requests compute decrements concurrently and overwrite stock', ckEv),
    mk('V0-technical-F2', 'V0/technical', 'P1', 'Concurrent checkouts can oversell shared stock', 'Race condition allows concurrent checkouts to oversell product inventory', ckEv),
    mk('F1-technical-F2', 'F1/technical', 'P1', 'Concurrent checkouts can lose stock updates', 'Transaction reads stock then saves an absolute decremented value without atomic update', ckEv),
    mk('B1_vote-technical-F1', 'B1_vote/technical', 'P3', 'Concurrent checkouts may overwrite stock updates', 'Overlapping concurrent checkout threads overwrite stock decrements', ckEv),
  ];

  const clusters = findingClusters(entries);
  const byMember = (id) => clusters.find((c) => c.members.includes(id));

  assert.deepEqual(byMember('B1-business-F1').members, ['B1-business-F1']);
  assert.deepEqual(byMember('B1-technical-F4').members, ['B1-technical-F4']);
  assert.deepEqual(byMember('F1-technical-F3').members, ['F1-technical-F3']);
  assert.deepEqual(byMember('F1-technical-F4').members, ['F1-technical-F4']);

  const priceCluster = byMember('B2-technical-F1');
  assert.ok(priceCluster.members.includes('V0-technical-F1'));
  assert.equal(priceCluster.members.length, 2);

  const npeCluster = byMember('B1-technical-F3');
  assert.ok(npeCluster.members.includes('V0-technical-F3'));
  assert.equal(npeCluster.members.length, 2);

  const stockCluster = byMember('B1-business-F2');
  for (const id of ['B1-business-F2', 'B1-technical-F1', 'B2-business-F1', 'B2-technical-F2', 'V0-technical-F2', 'F1-technical-F2', 'B1_vote-technical-F1']) {
    assert.ok(stockCluster.members.includes(id), `${id} should be in 7-voter stock concurrency cluster`);
  }
  assert.equal(stockCluster.votes, 7);
});

test('W4.2: runCodex two-phase stall watchdog extends limit in reasoning phase while still catching pre-first-byte hangs', async () => {
  const dir = tmpDir('arw-w4-stall2p-');
  const slowReasoningFake = path.join(dir, 'reason-codex.js');
  fs.writeFileSync(slowReasoningFake, [
    "const a = process.argv.slice(2);",
    "process.stdin.resume();",
    "process.stdin.on('end', () => {",
    "  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr_reason_123456' }) + '\\n');",
    "  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'git show HEAD:a.js' } }) + '\\n');",
    "  setTimeout(() => {",
    "    require('fs').writeFileSync(a[a.indexOf('-o') + 1], '{\"ok\":true}');",
    "    process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');",
    "  }, 1400);",
    "});",
  ].join('\n'));

  const okRes = await withEnv(
    { CODEX_BIN: slowReasoningFake, CODEX_ARW_HOME: path.join(dir, 'home'), ARW_NETWORK_STALL_MS: '600', ARW_REASONING_STALL_MS: '4000' },
    () => runCodex({ prompt: 'hi', cwd: dir, attemptDir: path.join(dir, 'att-ok'), effort: 'high', timeoutMs: 15000 }),
  );
  assert.equal(okRes.ok, true, `active reasoning pause (1.4s < 4s) must not stall-kill even when first-byte limit is 600ms; got ${okRes.error_message}`);

  const coldHangFake = path.join(dir, 'cold-hang.js');
  fs.writeFileSync(coldHangFake, [
    'process.stdin.resume();',
    'setTimeout(() => {}, 30000);',
  ].join('\n'));
  const coldRes = await withEnv(
    { CODEX_BIN: coldHangFake, CODEX_ARW_HOME: path.join(dir, 'home'), ARW_NETWORK_STALL_MS: '600', ARW_REASONING_STALL_MS: '4000' },
    () => runCodex({ prompt: 'hi', cwd: dir, attemptDir: path.join(dir, 'att-cold'), effort: 'high', timeoutMs: 15000 }),
  );
  assert.equal(coldRes.ok, false);
  assert.equal(coldRes.error_class, 'stall');
  assert.match(coldRes.error_message, /no output for 600 ms/);
});

test('W4.2: driver salvages prose fix.tobe and bad coverage quotes at attempt >= 1 instead of wasting remaining retries', async () => {
  const runScenario = async (mode) => {
    const repo = makeRepo();
    const runDir = tmpDir(`arw-w4-salvage-${mode}-`);
    const orderLines = fs.readFileSync(path.join(repo.dir, ORDER), 'utf8').split('\n');
    const orderEv = quoteOf(ORDER, orderLines, 'total.compareTo(THRESHOLD) > 0');
    const unit = {
      id: 'B1',
      kind: 'business',
      desc: 'OrderService boundary',
      covers: [`file:${ORDER}`],
      depends_on: [],
      required: true,
      roles: ['technical'],
      status: 'NOT_RUN',
      checks: [],
      impacts: [],
      leads: [],
    };
    const review = { units: [unit], required_coverage: [`file:${ORDER}`], mode: 'multi-agent' };
    const context = freezeContext({
      runDir,
      checkout: repo.dir,
      base: repo.base,
      head: repo.head,
      changed: [ORDER],
      reviewable: [ORDER],
      patch: git.diffPatch(repo.dir, repo.base, repo.head),
      review,
      inputs: [],
    });
    writeJsonAtomic(path.join(runDir, 'run.json'), {
      identity: { repo: 'acme/salvage', pr: 7, base_sha: repo.base, head_sha: repo.head, title: 'salvage' },
      phases: {},
      review,
    });

    let packetCalls = 0;
    const executor = async (opts) => {
      const p = opts.prompt;
      const ok = (obj) => ({
        ok: true, output: JSON.stringify(obj), exit_code: 0, elapsed_ms: 5,
        usage: { input_tokens: 40, cached_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 0 },
        turns: 1, commands: 0, error_class: null, error_message: null, model: 'fake', prompt_bytes: p.length,
      });
      packetCalls += 1;
      return ok({
        schema_version: '1.0',
        context_digest: context.context_digest,
        unit_id: 'B1',
        role: 'technical',
        summary: 'done',
        dependency_refs: [],
        coverage: [
          mode === 'coverage'
            ? { id: `file:${ORDER}`, disposition: 'reviewed', evidence: [{ kind: 'code', path: ORDER, start_line: 3, end_line: 3, quote: 'nonexistent quote text' }], note: 'checked' }
            : { id: `file:${ORDER}`, disposition: 'reviewed', evidence: [orderEv], note: 'checked' },
        ],
        item_verdicts: [],
        viewpoint_verdicts: [],
        impact_verdicts: [],
        lead_verdicts: [],
        findings: [
          {
            id: 'B1-technical-F1',
            severity: 'P2',
            category: 'defect',
            confidence: 'LIKELY',
            title: 'Boundary excludes 1000000',
            asis: 'uses > 0',
            tobe: 'uses >= 0',
            impact: 'exact boundary missed',
            items: [],
            evidence: [orderEv],
            fix: mode === 'prose'
              ? { kind: 'code_change', asis: orderEv.quote, tobe: 'Change strict greater-than to greater-than-or-equal here', reason: 'inclusive threshold' }
              : { kind: 'code_change', asis: orderEv.quote, tobe: '        if (member && total.compareTo(THRESHOLD) >= 0) {', reason: 'inclusive threshold' },
            authority: { kind: 'inferred', id: 'engineering-judgement', source: orderEv },
            trigger: { given: 'total=1000000', when: 'discount()', then: 'returns 0' },
            verification: { method: 'inspected', detail: 'checked file', evidence: [orderEv] },
          },
        ],
        recommendation: 'findings',
      });
    };

    const val = await withEnv({ ARW_REPAIR_ATTEMPTS: '2', ARW_HOTSPOT_VOTE: 'off' }, () =>
      runBatch({ runDir, executor, workers: 1, skipRebuttals: true, skipSynthesis: true }),
    );
    const pkt = readJson(path.join(revisionDir(runDir, context.context_id), 'packets', 'technical', 'B1.json'));
    return { val, pkt, packetCalls };
  };

  const proseRes = await runScenario('prose');
  assert.equal(proseRes.packetCalls, 2, 'must stop at attempt 1 (2 calls) instead of burning all 4 attempts on prose fix.tobe');
  assert.equal(proseRes.val.status, 'EXECUTED_PASS');
  assert.equal(proseRes.pkt.findings[0].fix.kind, 'not_code');
  assert.match(proseRes.pkt.findings[0].fix.reason, /Change strict greater-than/);

  const covRes = await runScenario('coverage');
  assert.equal(covRes.packetCalls, 2, 'must stop at attempt 1 (2 calls) instead of burning all 4 attempts on bad coverage quote');
  assert.equal(covRes.pkt.coverage[0].disposition, 'unverified');
  assert.equal(covRes.pkt.findings.length, 1);
  assert.ok(covRes.val.gaps.some((g) => g.includes('no "reviewed" coverage')), JSON.stringify(covRes.val.gaps));
});

test('W4.4: test-only P2 findings demote to non-blocking question bucket while production paths and secret leaks stay blocking', () => {
  const mkPacket = (id, filePath, title = 'Missing guard on reflective option', asis = 'Null value throws exception') => ({
    unit_id: 'B1',
    role: 'technical',
    packet: {
      coverage: [{ id: `file:${filePath}`, disposition: 'reviewed' }],
      item_verdicts: [],
      viewpoint_verdicts: [],
      impact_verdicts: [],
      lead_verdicts: [],
      findings: [
        {
          id,
          severity: 'P2',
          category: 'defect',
          confidence: 'LIKELY',
          title,
          asis,
          evidence: [{ kind: 'code', path: filePath, start_line: 10, end_line: 12, quote: 'Config.get()' }],
          fix: { kind: 'not_code', asis: '', tobe: '', reason: 'add check' },
        },
      ],
    },
  });

  // 1. test-framework path demotes P2 defect to non-blocking question (recommendation = no_blocking_findings).
  const testOnlyPkt = mkPacket('B1-technical-F1', 'test-framework/core/src/main/java/org/keycloak/testframework/config/Config.java');
  assert.equal(isTestOnlyFinding(testOnlyPkt.packet.findings[0]), true);
  const resTest = computeOutcome({
    packets: [testOnlyPkt],
    jobs: [],
    clusters: [],
    rebuttals: new Map([['B1-technical-F1', { verdict: 'FINDING_STANDS' }]]),
    items: [],
  });
  assert.equal(resTest.findings[0].test_only, true);
  assert.equal(resTest.findings[0].bucket, 'question');
  assert.equal(resTest.recommendation, 'no_blocking_findings');

  // 2. Opt-out ARW_TEST_PATH_NONBLOCKING=off restores blocking behavior.
  const resOff = computeOutcome({
    packets: [testOnlyPkt],
    jobs: [],
    clusters: [],
    rebuttals: new Map([['B1-technical-F1', { verdict: 'FINDING_STANDS' }]]),
    items: [],
    env: { ...process.env, ARW_TEST_PATH_NONBLOCKING: 'off' },
  });
  assert.equal(resOff.findings[0].bucket, 'defect');
  assert.equal(resOff.recommendation, 'changes_requested');

  // 3. Production path containing substring "test" ("abtest") stays blocking.
  const prodAbTest = mkPacket('B1-technical-F1', 'src/main/java/com/acme/abtest/ExperimentService.java');
  assert.equal(isTestOnlyFinding(prodAbTest.packet.findings[0]), false);
  const resProd = computeOutcome({
    packets: [prodAbTest],
    jobs: [],
    clusters: [],
    rebuttals: new Map([['B1-technical-F1', { verdict: 'FINDING_STANDS' }]]),
    items: [],
  });
  assert.equal(resProd.findings[0].bucket, 'defect');
  assert.equal(resProd.recommendation, 'changes_requested');

  // 4. Genuine secret leak in a test file stays blocking.
  const secretLeak = mkPacket('B1-technical-F1', 'src/test/java/com/acme/AuthTest.java', 'Hardcoded live API key committed in test', 'Real api_key token leaked in plaintext source');
  assert.equal(isTestOnlyFinding(secretLeak.packet.findings[0]), false);
});
