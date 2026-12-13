'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { tmpDir, makeRepo, sh, write } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-p2-runs-');

const repoBrain = require('../src/lib/repo-brain');
const { indexAll, analyzeImpact } = require('../src/lib/impact');
const javaAst = require('../src/lib/java-ast');
const schemaReader = require('../src/lib/schema-reader');
const { buildPositiveOracleCards } = require('../src/lib/oracle-cards');
const { detectFlowInvariants } = require('../src/lib/flow-spine');
const { carryOver, computeFindingDelta } = require('../src/lib/carry-over');
const { renderReport } = require('../src/lib/report');
const { retrospective, renderRetro } = require('../src/lib/retro');
const { parsePatch } = require('../src/lib/patch');
const { writeJsonAtomic, ensureDir, sha256Value } = require('../src/lib/util');
const git = require('../src/lib/git');

function withEnv(vars, fn) {
  const before = {};
  for (const k of Object.keys(vars)) {
    before[k] = process.env[k];
    if (vars[k] == null) delete process.env[k];
    else process.env[k] = vars[k];
  }
  const restore = () => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') return r.finally(restore);
    restore();
    return r;
  } catch (err) {
    restore();
    throw err;
  }
}

test('P2.1: repo-brain sqlite and pack backends incrementally update blobs, hydrate lazy text, and release Windows locks', () => {
  for (const mode of ['pack', 'sqlite']) {
    if (mode === 'sqlite' && repoBrain.backendMode({ ARW_BRAIN_BACKEND: 'sqlite' }) !== 'sqlite') continue;
    const repo = makeRepo();
    const isolatedRuns = tmpDir(`arw-brain-${mode}-`);
    withEnv({ ARW_RUNS_DIR: isolatedRuns, ARW_BRAIN_BACKEND: mode, ARW_INDEX_CACHE: 'on' }, () => {
      const r1 = indexAll(repo.dir, process.env, { rev: repo.head });
      assert.ok(r1.indexes.length >= 2);
      assert.equal(r1.indexes._brainStats.backend, mode);
      assert.equal(r1.indexes._brainStats.cache_hits, 0);
      assert.ok(r1.indexes._brainStats.cache_misses >= 2);

      // Warm pass hits 100% cache and resolves tokens via Brain lookup + lazy hydration
      const r2 = indexAll(repo.dir, process.env, { rev: repo.head });
      assert.equal(r2.indexes._brainStats.cache_hits, r2.indexes.length);
      assert.equal(r2.indexes._brainStats.cache_misses, 0);
      const inv = require('../src/lib/graph/graph-index').buildInvertedIndex(r2.indexes);
      const hits = inv.lookup('discount');
      assert.ok(hits.some((x) => x.path.includes('OrderService.java')));
      repoBrain.hydrateTexts(hits, { cwd: repo.dir, rev: repo.head });
      assert.match(hits[0].text, /discount/);

      // Modify 1 file in a new commit -> only 1 cache miss, rest reused
      write(repo.dir, 'billing/extra.py', 'def calc_extra(x):\n    return x + 42\n');
      git.git(repo.dir, ['add', 'billing/extra.py']);
      git.git(repo.dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'add extra py']);
      const newHead = git.revParse(repo.dir, 'HEAD');
      const r3 = indexAll(repo.dir, process.env, { rev: newHead });
      assert.equal(r3.indexes._brainStats.cache_misses, 1);
      assert.ok(r3.indexes._brainStats.cache_hits >= r2.indexes.length);
    });
    // Windows lock check: temp directory with .sqlite must remove cleanly
    fs.rmSync(isolatedRuns, { recursive: true, force: true });
    assert.equal(fs.existsSync(isolatedRuns), false);
  }
});

test('P2.2a: java-ast selectScopedJavaFiles narrows closure cleanly and caches javac AST across runs', () => {
  const repo = makeRepo();
  const isolatedRuns = tmpDir('arw-java-cache-');
  withEnv({ ARW_RUNS_DIR: isolatedRuns, ARW_INDEX_CACHE: 'on' }, () => {
    const r = indexAll(repo.dir, process.env, { rev: repo.head });
    const inv = require('../src/lib/graph/graph-index').buildInvertedIndex(r.indexes);
    const hierarchyMaps = require('../src/lib/graph/graph-index').buildHierarchyMaps(r.indexes);
    const scoped = javaAst.selectScopedJavaFiles({
      indexes: r.indexes,
      changedFiles: ['src/main/java/com/acme/OrderService.java'],
      changedDecls: [{ name: 'discount', owner: 'OrderService', path: 'src/main/java/com/acme/OrderService.java' }],
      graphCtx: { inverted: inv, hierarchyMaps },
      maxFiles: 1500,
    });
    assert.ok(scoped.files.includes('src/main/java/com/acme/OrderService.java'));
    assert.ok(scoped.files.includes('src/main/java/com/acme/CheckoutController.java'));

    if (javaAst.enabled()) {
      const g1 = javaAst.javaCallGraph(repo.dir, scoped.files, { env: process.env });
      assert.equal(g1.cached, false);
      const g2 = javaAst.javaCallGraph(repo.dir, scoped.files, { env: process.env });
      assert.equal(g2.cached, true);
      assert.equal(g2.calls.size, g1.calls.size);
    }
  });
  fs.rmSync(isolatedRuns, { recursive: true, force: true });
});

test('P2.2b: schema-reader parses Liquibase XML, SQL DDL, and Prisma constraints with exact file:line', () => {
  const lbXml = [
    '<databaseChangeLog>',
    '  <changeSet id="1" author="dev">',
    '    <createTable tableName="shop_order">',
    '      <column name="id" type="bigint"><constraints primaryKey="true" nullable="false"/></column>',
    '      <column name="order_number" type="varchar(64)"><constraints unique="true" nullable="false"/></column>',
    '    </createTable>',
    '    <addUniqueConstraint tableName="customer" columnNames="email"/>',
    '    <addForeignKeyConstraint baseTableName="shop_order" baseColumnNames="customer_id" referencedTableName="customer" onDelete="RESTRICT"/>',
    '  </changeSet>',
    '</databaseChangeLog>',
  ].join('\n');
  const lb = schemaReader.parseLiquibaseXml('src/main/resources/config/liquibase/changelog/01_init.xml', lbXml);
  assert.ok(lb.some((c) => c.kind === 'unique' && c.table === 'shop_order' && c.columns.includes('order_number') && c.line === 5));
  assert.ok(lb.some((c) => c.kind === 'unique' && c.table === 'customer' && c.columns.includes('email') && c.line === 7));
  assert.ok(lb.some((c) => c.kind === 'foreign_key' && c.table === 'shop_order' && c.ref_table === 'customer' && c.on_delete === 'RESTRICT'));

  const sql = [
    'CREATE TABLE wallet (',
    '  id BIGINT PRIMARY KEY,',
    '  user_id BIGINT NOT NULL UNIQUE,',
    '  balance NUMERIC NOT NULL',
    ');',
    'ALTER TABLE ledger ADD CONSTRAINT fk_wallet FOREIGN KEY (wallet_id) REFERENCES wallet(id) ON DELETE CASCADE;',
  ].join('\n');
  const sq = schemaReader.parseSqlDdl('db/migration/V1__wallet.sql', sql);
  assert.ok(sq.some((c) => c.kind === 'unique' && c.table === 'wallet' && c.columns.includes('user_id') && c.line === 3));
  assert.ok(sq.some((c) => c.kind === 'foreign_key' && c.table === 'ledger' && c.ref_table === 'wallet' && c.on_delete === 'CASCADE'));

  const prisma = [
    'model UserAccount {',
    '  id Int @id',
    '  email String @unique',
    '  orgId Int',
    '  org Organization @relation(fields: [orgId], references: [id], onDelete: Cascade)',
    '  @@unique([orgId, email])',
    '}',
  ].join('\n');
  const pr = schemaReader.parsePrisma('prisma/schema.prisma', prisma);
  assert.ok(pr.some((c) => c.kind === 'unique' && c.table === 'user_account' && c.columns.includes('email')));
  assert.ok(pr.some((c) => c.kind === 'unique' && c.table === 'user_account' && c.columns.includes('org_id') && c.columns.includes('email')));
  assert.ok(pr.some((c) => c.kind === 'foreign_key' && c.on_delete === 'CASCADE'));
});

test('P2.3: mcp-graph-server v2 supports arw_list_files, context_lines, arw_schema_facts, and asymmetric 0-caller warning', async () => {
  const repo = makeRepo();
  const dir = tmpDir('arw-p2-mcp-');
  const staticFile = path.join(dir, 'static.json');
  const flowFile = path.join(dir, 'flow-graph.json');
  const patchFile = path.join(dir, 'review.patch');
  const manifestFile = path.join(dir, 'mcp-manifest.json');
  fs.writeFileSync(patchFile, git.diffPatch(repo.dir, repo.base, repo.head));
  writeJsonAtomic(staticFile, {
    impact: { engine: 'structural', tiers: { java: 'T0' }, truncated: false, edges: [] },
    db_schema: {
      skipped: false,
      constraints: [{ kind: 'unique', table: 'shop_order', columns: ['order_number'], path: 'db/V1.sql', line: 12 }],
    },
    implicit_spec: { skipped: false, negative_guardrails: { currency: { single_currency_repo: true, domain_files_scanned: 3 } } },
  });
  writeJsonAtomic(flowFile, { flows: [], witness_flows: [], global_guards: [] });
  writeJsonAtomic(manifestFile, { checkout: repo.dir, head_sha: repo.head, base_sha: repo.base, static_json: staticFile, flow_graph_json: flowFile, patch_file: patchFile });

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'lib', 'mcp-graph-server.js'), manifestFile], { stdio: ['pipe', 'pipe', 'pipe'] });
  const replies = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    while (buf.includes('\n')) {
      const nl = buf.indexOf('\n');
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) replies.push(JSON.parse(line));
    }
  });
  const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
  send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'arw_list_files', arguments: { path_prefix: 'src/main/java', pattern: '*Controller*' } } });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'arw_scoped_grep', arguments: { pattern: 'THRESHOLD', context_lines: 2 } } });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'arw_schema_facts', arguments: { query: 'shop_order' } } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'arw_find_callers', arguments: { symbol: 'nonExistentDynamicMethod' } } });
  child.stdin.end();
  assert.equal(await new Promise((r) => child.on('close', r)), 0);
  const byId = new Map(replies.map((r) => [r.id, r]));

  assert.match(byId.get(1).result.content[0].text, /CheckoutController\.java/);
  const grepText = byId.get(2).result.content[0].text;
  assert.match(grepText, /OrderService\.java/);
  assert.ok(grepText.split('\n').length >= 3, 'context_lines=2 must return surrounding lines');
  assert.match(byId.get(3).result.content[0].text, /DB UNIQUE.*shop_order\(order_number\) @ db\/V1\.sql:12/);
  const zeroCall = byId.get(4).result.content[0].text;
  assert.match(zeroCall, /WARNING: 0 static callers/);
  assert.match(zeroCall, /NEVER proves dead or unreachable code/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P2.4: oracle-cards emits positive DB/@Version/Exception cards only (never auto-dismisses) and flow-spine detects check-then-act race & auth-ownership parity', () => {
  const repoDir = tmpDir('arw-oracle-');
  write(repoDir, 'src/main/java/com/shop/OrderEntity.java', '@Entity\npublic class OrderEntity {\n  @Version\n  private Long version;\n}\n');
  write(repoDir, 'src/main/java/com/shop/GlobalAdvice.java', '@RestControllerAdvice\npublic class GlobalAdvice {\n  @ExceptionHandler(InsufficientStockException.class)\n  public ResponseEntity<?> handleStock() { return null; }\n}\n');
  const cards = buildPositiveOracleCards({
    finding: {
      title: 'Race condition and duplicate orderNumber or unhandled InsufficientStockException on OrderEntity',
      asis: 'Concurrent updates cause lost updates and 500 error',
      tobe: 'Guard concurrency and map exception',
      impact: 'Corrupted order',
      evidence: [{ kind: 'code', path: 'src/main/java/com/shop/OrderEntity.java', start_line: 1, end_line: 5, quote: '@Entity' }],
    },
    staticData: {
      db_schema: {
        skipped: false,
        constraints: [{ kind: 'unique', table: 'shop_order', columns: ['order_number'], path: 'liquibase/order.xml', line: 18 }],
      },
      implicit_spec: {
        skipped: false,
        negative_guardrails: { exception_mappers: [{ path: 'src/main/java/com/shop/GlobalAdvice.java', line: 1, detail: '@RestControllerAdvice' }] },
      },
    },
    flowData: { global_guards: [] },
    checkout: repoDir,
  });
  assert.ok(cards.cards.some((c) => c.kind === 'db_constraint' && c.path === 'liquibase/order.xml' && c.line === 18));
  assert.ok(cards.cards.some((c) => c.kind === 'lock_guard' && c.line === 3));
  assert.ok(cards.cards.some((c) => c.kind === 'exception_handler' && c.line === 3));
  assert.match(cards.text, /Never withdraw a finding merely because static callers=0/);

  // Negative invariant: no static callers / no positive guards => returns empty cards (never invents dismissal)
  const emptyOracle = buildPositiveOracleCards({
    finding: { title: 'Unused helper bug', asis: 'fails', tobe: 'fix', evidence: [{ kind: 'code', path: 'Foo.java', start_line: 1, end_line: 1, quote: 'void foo()' }] },
    staticData: { impact: { edges: [] } },
    checkout: repoDir,
  });
  assert.equal(emptyOracle.cards.length, 0);

  // Flow probe 6 & 7: check-then-act-race + auth-ownership-parity
  const files = {
    'src/main/java/com/shop/CouponService.java': [
      'public class CouponService {',
      '  public void redeem(String code) {',
      '    if (couponRepository.existsByCode(code)) {',
      '      return;',
      '    }',
      '    couponRepository.save(new Coupon(code));',
      '  }',
      '}',
    ].join('\n'),
    'src/main/java/com/shop/OrderController.java': [
      '@RestController',
      'public class OrderController {',
      '  @PostMapping("/api/orders/cancel")',
      '  public void cancelOrder(Long id) {',
      '    orderService.cancel(id);',
      '  }',
      '}',
    ].join('\n'),
  };
  const leadsUnguarded = detectFlowInvariants(
    {
      flows: [{
        id: 'FLOW-1',
        entrypoint: { kind: 'HTTP', label: 'POST /api/orders/cancel', routes: ['/api/orders/cancel'], path: 'src/main/java/com/shop/OrderController.java', symbol: 'OrderController.cancelOrder', line: 3, tags: [] },
        chain: [{ path: 'src/main/java/com/shop/OrderController.java', symbol: 'OrderController.cancelOrder', start: 3, end: 6, changed: true, tags: [] }],
        sinks: [{ kind: 'DB-write', symbol: 'orderService.cancel' }],
        files: ['src/main/java/com/shop/OrderController.java', 'src/main/java/com/shop/OrderEntity.java'],
        global_guards: [],
      }],
      witness_flows: [],
      global_guards: [],
    },
    {
      parsed: [
        { path: 'src/main/java/com/shop/CouponService.java', hunks: [{ lines: [{ type: '+', new_line: 6, text: '    couponRepository.save(new Coupon(code));' }] }] },
        { path: 'src/main/java/com/shop/OrderController.java', hunks: [{ lines: [{ type: '+', new_line: 4, text: '  public void cancelOrder(Long id) {' }] }] },
      ],
      readFileText: (p) => files[p] || null,
      dbSchema: { skipped: false, constraints: [] },
      implicitSpec: {
        skipped: false,
        negative_guardrails: { entities_with_owner: [{ entity: 'OrderEntity', path: 'src/main/java/com/shop/OrderEntity.java', owner_fields: ['userId'] }] },
        sibling_parity: { groups: [{ scope: 'src/main/java/com/shop/', total_endpoints: 3, auth_annotated: 2 }] },
      },
    },
  );
  assert.ok(leadsUnguarded.some((l) => l.rule === 'arw.flow.check-then-act-race' && l.path.endsWith('CouponService.java')));
  assert.ok(leadsUnguarded.some((l) => l.rule === 'arw.flow.auth-ownership-parity' && l.path.endsWith('OrderController.java')));

  // Suppressed when matching DB UNIQUE exists on coupon(code)
  const leadsWithUnique = detectFlowInvariants(
    { flows: [], witness_flows: [] },
    {
      parsed: [{ path: 'src/main/java/com/shop/CouponService.java', hunks: [{ lines: [{ type: '+', new_line: 6, text: '    couponRepository.save(new Coupon(code));' }] }] }],
      readFileText: (p) => files[p] || null,
      dbSchema: { skipped: false, constraints: [{ kind: 'unique', table: 'coupon', columns: ['code'] }] },
    },
  );
  assert.equal(leadsWithUnique.some((l) => l.rule === 'arw.flow.check-then-act-race'), false);
  fs.rmSync(repoDir, { recursive: true, force: true });
});

test('P2.5: carry-over invalidates 1-hop graph neighbors, computeFindingDelta renders report diff, and retro reports Graph & MCP Health', () => {
  const repo = makeRepo();
  const runsBase = process.env.ARW_RUNS_DIR;
  {
    const runDir = path.join(runsBase, 'prs', 'acme__shop__1');
    const oldRevDir = path.join(runDir, 'review', 'revisions', 'ctx-old');
    const newRevDir = path.join(runDir, 'review', 'revisions', 'ctx-new');
    ensureDir(path.join(oldRevDir, 'packets', 'technical'));
    ensureDir(path.join(newRevDir, 'packets', 'technical'));

    writeJsonAtomic(path.join(runDir, 'static.json'), {
      impact: {
        edges: [
          {
            level: 1,
            confidence: 'resolved',
            from: { path: 'src/main/java/com/acme/CheckoutController.java', line: 9, symbol: 'CheckoutController.quote' },
            to: { path: 'src/main/java/com/acme/OrderService.java', symbol: 'OrderService.discount' },
          },
        ],
      },
      graph_metrics: { total_src: 10, indexed: 10, indexed_pct: 100, ast_edges_pct: 75, name_only_pct: 10, pre_freeze_ms: 420 },
    });

    // Advance commit modifying ONLY CheckoutController.java (1-hop caller of OrderService.java)
    const oldHead = repo.head;
    write(repo.dir, 'src/main/java/com/acme/CheckoutController.java', fs.readFileSync(path.join(repo.dir, 'src/main/java/com/acme/CheckoutController.java'), 'utf8') + '\n// push 2\n');
    git.git(repo.dir, ['add', 'src/main/java/com/acme/CheckoutController.java']);
    git.git(repo.dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'push 2 controller']);
    const newHead = git.revParse(repo.dir, 'HEAD');

    const unitOrder = { id: 'T1', kind: 'technical', covers: ['file:src/main/java/com/acme/OrderService.java'], roles: ['technical'], depends_on: [], required: true, checks: [], impacts: [], leads: [] };
    writeJsonAtomic(path.join(oldRevDir, 'units.json'), { units: [unitOrder] });
    writeJsonAtomic(path.join(oldRevDir, 'validation.json'), {
      status: 'EXECUTED_PASS',
      jobs: [{ unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS' }],
      findings: [
        { id: 'T1-technical-F1', severity: 'P1', state: 'stands', canonical: true },
        { id: 'T1-technical-F2', severity: 'P2', state: 'stands', canonical: true },
      ],
    });
    const mkFinding = (id, sev, title, p, line) => ({
      id, severity: sev, category: 'defect', confidence: 'LIKELY', title,
      asis: 'asis', tobe: 'tobe', impact: 'impact',
      authority: { kind: 'inferred', id: 'engineering-judgement', source: { kind: 'code', path: p, start_line: line, end_line: line, quote: 'code' } },
      trigger: { given: 'g', when: 'w', then: 't' },
      fix: { kind: 'no_code_change', reason: 'test' },
      evidence: [{ kind: 'code', path: p, start_line: line, end_line: line, quote: 'code' }],
    });
    writeJsonAtomic(path.join(oldRevDir, 'packets', 'technical', 'T1.json'), {
      findings: [
        mkFinding('T1-technical-F1', 'P1', 'Missing negative price check', 'src/main/java/com/acme/OrderService.java', 8),
        mkFinding('T1-technical-F2', 'P2', 'Null tier crash', 'src/main/java/com/acme/OrderService.java', 12),
      ],
    });

    const fromCtx = { context_id: 'ctx-old', context_digest: 'd1', tool_sha256: 't1', plan_sha256: sha256Value([unitOrder]), execution: { m: 1 }, inputs: [], source: { checkout: repo.dir, base_sha: repo.base, head_sha: oldHead, patch_sha256: 'p1', reviewable: [] } };
    const toCtx = { context_id: 'ctx-new', context_digest: 'd2', tool_sha256: 't1', plan_sha256: sha256Value([unitOrder]), execution: { m: 1 }, inputs: [], source: { checkout: repo.dir, base_sha: repo.base, head_sha: newHead, patch_sha256: 'p2', reviewable: [] } };

    // Because CheckoutController.java (1-hop neighbor of OrderService.java) changed, T1 is NOT carried over!
    const carried = carryOver({ runDir, from: fromCtx, to: toCtx, units: [unitOrder], grading: { requirements: null, items: [] } });
    assert.equal(carried.packets.length, 0);
    assert.deepEqual(carried.invalidated_by_graph, ['T1']);

    // computeFindingDelta: F1 resolved, F2 persists, F3 newly introduced
    writeJsonAtomic(path.join(newRevDir, 'packets', 'technical', 'T1.json'), {
      findings: [
        mkFinding('T1-technical-F2', 'P2', 'Null tier crash', 'src/main/java/com/acme/OrderService.java', 12),
        mkFinding('T1-technical-F3', 'P2', 'New controller boundary bug', 'src/main/java/com/acme/CheckoutController.java', 10),
      ],
    });
    const toValidation = {
      context_id: 'ctx-new',
      status: 'EXECUTED_PASS',
      complete: true,
      recommendation: 'changes_requested',
      gaps: [],
      warnings: [],
      items: [],
      checks: [],
      impacts: [],
      leads: [],
      clusters: [],
      carried_over: { from_context_id: 'ctx-old', packets: [], rebuttals: 0, invalidated_by_graph: ['T1'], skipped: null },
      usage: { calls: 1, repair_calls: 0, input_tokens: 100, cached_input_tokens: 50, output_tokens: 20, plan: { calls: 0, input_tokens: 0, output_tokens: 0 } },
      human_gate: { recorded: 'NOT_RECORDED', bound_to_current_context: false },
      jobs: [{ unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS', errors: [] }],
      findings: [
        { id: 'T1-technical-F2', severity: 'P2', votes: 1, state: 'stands', canonical: true },
        { id: 'T1-technical-F3', severity: 'P2', votes: 1, state: 'stands', canonical: true },
      ],
    };
    const delta = computeFindingDelta({ runDir, fromContextId: 'ctx-old', toValidation });
    assert.equal(delta.resolved.length, 1);
    assert.equal(delta.resolved[0].id, 'T1-technical-F1');
    assert.equal(delta.persisting.length, 1);
    assert.equal(delta.newly_introduced.length, 1);
    assert.equal(delta.newly_introduced[0].id, 'T1-technical-F3');
    toValidation.delta_findings = delta;

    // Test retro aggregation + report rendering cleanly with a fresh isolated run record
    writeJsonAtomic(path.join(runDir, 'run.json'), { schema_version: '1.0', identity: { repo: 'acme/shop', pr: 1, title: 'T', head_sha: newHead }, phases: {}, review: { units: [] } });
    writeJsonAtomic(path.join(newRevDir, 'receipts.json'), { 'packets/technical/T1.json': [{ label: 'T1-technical', commands: 0, mcp_calls: 6, usage: { input_tokens: 100, output_tokens: 20 }, elapsed_ms: 500 }] });
    // Report reads the integrity-checked context before choosing legacy static evidence.
    const { context_id, context_digest, ...body } = toCtx;
    toCtx.context_digest = sha256Value(body);
    writeJsonAtomic(path.join(runDir, 'review', 'context.json'), toCtx);
    writeJsonAtomic(path.join(newRevDir, 'context.json'), {
      ...toCtx,
      inputs: [],
    });
    writeJsonAtomic(path.join(newRevDir, 'validation.json'), toValidation);
    const md = renderReport(runDir, toValidation, { repo: 'acme/shop', pr: 1, title: 'Test PR', head_sha: newHead });
    assert.match(md, /## Delta since previous push \(`ctx-old`\)/);
    assert.match(md, /Resolved \(1\) · Still open \(1\) · New \(1\)/);

    const retroData = retrospective();
    assert.equal(retroData.graph_health.mcp_tool_calls, 6);
    assert.equal(retroData.graph_health.shell_commands, 0);
    assert.equal(retroData.graph_health.mcp_ratio_pct, 100);
    const retroMd = renderRetro(retroData);
    assert.match(retroMd, /## Graph & MCP Health/);
    assert.match(retroMd, /6 MCP vs 0 shell \(100% MCP\)/);
  }
});
