'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { tmpDir, makeRepo, sh, write, scriptedExecutor, coverageIdsOf, viewpointVerdicts, impactVerdicts, leadVerdicts } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-v2-runs-');

const { makeSources, canonicalizeCandidate, validatePacket } = require('../src/lib/validate');
const { freezeContext } = require('../src/lib/freeze');
const { writeJsonAtomic } = require('../src/lib/util');
const { planGraphCommunities } = require('../src/lib/graph-plan');
const { attachAndBuildFlowUnits } = require('../src/lib/plan');
const { detectFlowInvariants } = require('../src/lib/flow-spine');
const { packetPrompt } = require('../src/lib/prompts');
const { parsePatch } = require('../src/lib/patch');
const { reviewPr } = require('../src/lib/pr-review');
const { codexArgs, codexResumeArgs } = require('../src/lib/codex');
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

function freezeSimpleRepo(filesObj) {
  const dir = tmpDir('arw-v2-repo-');
  sh(dir, ['init', '-q', '-b', 'main']);
  for (const [p, baseText] of Object.entries(filesObj.base)) write(dir, p, baseText);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = sh(dir, ['rev-parse', 'HEAD']);
  for (const [p, headText] of Object.entries(filesObj.head)) write(dir, p, headText);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'head']);
  const head = sh(dir, ['rev-parse', 'HEAD']);

  const runDir = tmpDir('arw-v2-run-');
  const reviewable = Object.keys(filesObj.head);
  const patch = git.diffPatch(dir, base, head);
  const changed = git.changedFiles(dir, base, head).map((f) => f.path);
  const context = freezeContext({
    runDir,
    checkout: dir,
    base,
    head,
    changed,
    reviewable,
    patch,
    review: { units: [], required_coverage: [], mode: 'multi-agent' },
    inputs: [],
  });
  return { dir, base, head, runDir, context, sources: makeSources(runDir, context) };
}

// A stale threshold quote used to become the unrelated first hunk (currency).
test('reviewed file coverage keeps the selected source or requests repair', () => {
  const file = 'rules.js';
  const base = ['const currency = "USD";', ...Array(18).fill(''), 'const freeDelivery = items => items >= 10;'];
  const head = ['const currency = "EUR";', ...Array(18).fill(''), 'const freeDelivery = items => items > 10;'];
  const { context, sources } = freezeSimpleRepo({
    base: { [file]: base.join('\n') + '\n' }, head: { [file]: head.join('\n') + '\n' },
  });
  const unit = { id: 'T1', kind: 'technical', roles: ['technical'], covers: ['file:' + file], checks: [], impacts: [], depends_on: [] };
  const env = { sources, unit, role: 'technical', items: [], expectedDependencyRefs: [] };
  const code = { kind: 'code', path: file, start_line: 20, end_line: 20, quote: head[19] };
  const related = { ...code, repo: 'other/project' };
  const source = Object.create(sources);
  source.relatedNames = () => [related.repo];
  source.code = (path, rev, repo) => repo === related.repo ? head : sources.code(path, rev);
  env.sources = source;
  function run(evidence, disposition = 'reviewed') {
    const row = { id: 'file:' + file, disposition, note: 'Checked delivery threshold.', evidence: structuredClone(evidence) };
    const packet = { schema_version: '1.0', context_digest: context.context_digest, unit_id: 'T1', role: 'technical',
      summary: 'Delivery', dependency_refs: [], coverage: [row], item_verdicts: [], viewpoint_verdicts: [],
      impact_verdicts: [], findings: [], recommendation: 'no_findings' };
    canonicalizeCandidate(packet, source, unit);
    return { row, errors: validatePacket(packet, env) };
  }
  withEnv({ ARW_RUNTIME_GROUNDER: 'on' }, () => {
    for (const proof of [[], [related], [{ ...code, quote: base[19] }], [{ ...code, quote: head[19].replace('10', '12') }],
      [{ ...code, quote: '}' }], [{ ...code, start_line: 99, end_line: 99, quote: 'unknown()' }]]) {
      const { row, errors } = run(proof);
      assert.ok(errors.some(e => e.startsWith('$.coverage[0]')), JSON.stringify(proof));
      assert.deepEqual(row.evidence, proof);
    }
    for (const proof of [[code], [code, related], [{ ...code, revision: 'base', quote: base[19] }],
      [{ ...code, start_line: 19, end_line: 19 }], [{ ...code, anchor: 'H2' }]]) {
      const { row, errors } = run(proof);
      assert.deepEqual(errors, []);
      assert.equal(row.evidence[0].start_line, 20);
    }
    assert.deepEqual(run([], 'unverified').errors, []);
  });
});

test('A1.1 & A1.3: runtime grounder recovers UTF-8 mojibake/truncated finding quotes and respects explicit coverage anchors', () => {
  const { runDir, context, sources } = freezeSimpleRepo({
    base: {
      'src/proxy.ts': 'export function warn(overlap: string[]) {\n  return "ok";\n}\n',
    },
    head: {
      'src/proxy.ts': [
        'export function warn(overlap: string[]) {',
        '  const banner = `⚠️ Uncommitted edits touch ${overlap.join(",")}`;',
        '  return banner;',
        '}',
      ].join('\n') + '\n',
    },
  });

  const unit = {
    id: 'T1',
    kind: 'technical',
    covers: ['file:src/proxy.ts'],
    depends_on: [],
    roles: ['technical'],
    checks: [],
    impacts: [],
    leads: [],
  };

  const mojibakeQuote = 'const banner = `s,? Uncommitted edits touch ${overlap.join(",")}`;';
  const packet = {
    schema_version: '1.0',
    context_digest: context.context_digest,
    unit_id: 'T1',
    role: 'technical',
    summary: 'Reviewed src/proxy.ts and flagged unsafe comma join.',
    dependency_refs: [],
    recommendation: 'findings',
    coverage: [
      {
        id: 'file:src/proxy.ts',
        disposition: 'reviewed',
        evidence: [{ kind: 'code', path: 'src/proxy.ts', start_line: 99, end_line: 99, quote: 'totallyWrongQuote()' }],
        note: 'checked',
      },
    ],
    item_verdicts: [],
    viewpoint_verdicts: [],
    impact_verdicts: [],
    lead_verdicts: [],
    findings: [
      {
        id: 'T1-technical-F1',
        title: 'Comma join breaks parsing when item contains comma',
        severity: 'P3',
        confidence: 'LIKELY',
        category: 'defect',
        items: [],
        authority: { kind: 'inferred', id: 'engineering-judgement', source: { kind: 'code', path: 'src/proxy.ts', start_line: 2, end_line: 2, quote: mojibakeQuote } },
        evidence: [{ kind: 'code', path: 'src/proxy.ts', start_line: 2, end_line: 2, quote: mojibakeQuote }],
        trigger: { given: 'an item contains a comma', when: 'warn() logs overlap entries', then: 'raw comma join makes the message ambiguous' },
        impact: 'Degrades diagnostic banner clarity when filenames contain commas.',
        asis: 'Joins entries with raw comma.',
        tobe: 'Quote or escape entries cleanly.',
        fix: { kind: 'code_change', asis: mojibakeQuote, tobe: '  const banner = `⚠️ Uncommitted edits touch ${JSON.stringify(overlap)}`;', reason: 'Escape commas cleanly' },
        verification: { method: 'inspected', detail: 'read src/proxy.ts', evidence: [] },
      },
    ],
  };

  withEnv({ ARW_RUNTIME_GROUNDER: 'on' }, () => {
    const changes = canonicalizeCandidate(packet, sources, unit);
    assert.ok(changes.some((c) => c.includes('token-anchored verbatim')), changes.join('\n'));
    assert.ok(validatePacket(packet, { sources, unit, role: 'technical', items: [], expectedDependencyRefs: [] })
      .some(e => e.startsWith('$.coverage[0]')));
    packet.coverage[0].evidence = [{ kind: 'code', anchor: 'H1', path: '-', start_line: 0, end_line: 0, quote: '-' }];
    canonicalizeCandidate(packet, sources, unit);
    assert.equal(packet.coverage[0].evidence[0].start_line, 2);
    const errors = validatePacket(packet, { sources, unit, role: 'technical', requirements: null, items: [], expectedDependencyRefs: [] });
    assert.deepEqual(errors, []);
    assert.equal(packet.findings[0].evidence[0].quote, '  const banner = `⚠️ Uncommitted edits touch ${overlap.join(",")}`;');
    assert.equal(packet.findings[0].fix.asis, packet.findings[0].evidence[0].quote);
  });
});

test('token grounding keeps an impact quote on its assigned caller line', () => {
  const lines = ['widget.update(callback);', '}', '', 'screen.getWidth() + screen.getHeight();'];
  const sources = { code: () => lines };
  const unit = { impacts: [{ id: 'C1', from: { path: 'Menu.java', line: 1 } }] };
  const original = { kind: 'code', path: 'Menu.java', start_line: 1, end_line: 2,
    quote: 'screen.getWidth() - screen.getHeight() + missingValue;' };
  function run(ev, caller = 'C1') {
    const copy = { ...ev };
    withEnv({ ARW_RUNTIME_GROUNDER: 'on' }, () =>
      canonicalizeCandidate({ impact_verdicts: [{ caller, evidence: [copy] }] }, sources, unit));
    return copy;
  }
  assert.deepEqual(run(original), original);
  assert.equal(run(original, 'C2').end_line, 4);
  assert.equal(run({ ...original, path: 'Other.java' }).end_line, 4);
  assert.equal(run({ ...original, revision: 'base' }).end_line, 4);
  assert.equal(run({ ...original, quote: 'widget.update(callback, typo);' }).quote, lines[0]);
});

test('A1.2: runtime grounder refuses fabricated or ambiguous quotes so validatePacket still rejects them', () => {
  const { context, sources } = freezeSimpleRepo({
    base: { 'src/calc.ts': 'export const a = 1;\n' },
    head: {
      'src/calc.ts': [
        'export function computeOrderTotal(items: number[]) {',
        '  const firstItemSum = applyDiscountRate(items);',
        '  const checkA = firstItemSum;',
        '  const secondItemSum = applyDiscountRate(items);',
        '  return checkA + secondItemSum;',
        '}',
      ].join('\n') + '\n',
    },
  });

  const unit = { id: 'T1', kind: 'technical', covers: ['file:src/calc.ts'], depends_on: [], roles: ['technical'], checks: [], impacts: [], leads: [] };
  const makeFinding = (quote, start, end) => ({
    schema_version: '1.0',
    context_digest: context.context_digest,
    unit_id: 'T1',
    role: 'technical',
    summary: 'Reviewed src/calc.ts.',
    dependency_refs: [],
    recommendation: 'findings',
    coverage: [{ id: 'file:src/calc.ts', disposition: 'reviewed', evidence: [{ kind: 'code', path: 'src/calc.ts', start_line: 1, end_line: 1, quote: 'export function computeOrderTotal(items: number[]) {' }], note: 'ok' }],
    item_verdicts: [],
    viewpoint_verdicts: [],
    impact_verdicts: [],
    lead_verdicts: [],
    findings: [
      {
        id: 'T1-technical-F1',
        title: 'Test defect',
        severity: 'P3',
        confidence: 'LIKELY',
        category: 'defect',
        items: [],
        authority: { kind: 'inferred', id: 'engineering-judgement', source: { kind: 'code', path: 'src/calc.ts', start_line: start, end_line: end, quote } },
        evidence: [{ kind: 'code', path: 'src/calc.ts', start_line: start, end_line: end, quote }],
        trigger: { given: 'items is passed', when: 'computeOrderTotal runs', then: 'defect triggers' },
        impact: 'Wrong calculation.',
        asis: 'broken',
        tobe: 'fixed',
        fix: { kind: 'not_code', asis: '', tobe: '', reason: 'design' },
        verification: { method: 'inspected', detail: 'read calc.ts', evidence: [] },
      },
    ],
  });

  withEnv({ ARW_RUNTIME_GROUNDER: 'on' }, () => {
    const fabricated = makeFinding('thisSymbolDoesNotExistAnywhereInRepo()', 2, 2);
    canonicalizeCandidate(fabricated, sources, unit);
    const errFab = validatePacket(fabricated, { sources, unit, role: 'technical', requirements: null, items: [], expectedDependencyRefs: [] });
    assert.ok(errFab.some((e) => /quote not found/.test(e)), errFab.join('\n'));

    // Ambiguous: two close occurrences (line 2 & line 4) with identical tokens and equidistant from start=3
    const ambiguous = makeFinding('applyDiscountRate(truncatedMissingToken)', 3, 3);
    canonicalizeCandidate(ambiguous, sources, unit);
    const errAmb = validatePacket(ambiguous, { sources, unit, role: 'technical', requirements: null, items: [], expectedDependencyRefs: [] });
    assert.ok(errAmb.some((e) => /quote not found/.test(e)), errAmb.join('\n'));
  });
});

test('A2.1: planGraphCommunities splits a 50-file TS graph with 60+ relative imports into <= 6 balanced slices with 0 seams', () => {
  const reviewable = [];
  const fileTexts = {};
  for (let i = 0; i < 50; i += 1) {
    const mod = `src/mod${Math.floor(i / 10)}/file${i}.ts`;
    reviewable.push(mod);
  }
  for (let i = 0; i < 50; i += 1) {
    const f = reviewable[i];
    const imports = [];
    // Chain imports within and across modules so pure Union-Find would merge all 50 into 1 mega-cluster!
    const next = reviewable[(i + 1) % 50];
    const jump = reviewable[(i + 7) % 50];
    const relNext = path.posix.relative(path.posix.dirname(f), next).replace(/\.ts$/, '');
    const relJump = path.posix.relative(path.posix.dirname(f), jump).replace(/\.ts$/, '');
    imports.push(`import { x } from '${relNext.startsWith('.') ? relNext : `./${relNext}`}';`);
    imports.push(`import { y } from '${relJump.startsWith('.') ? relJump : `./${relJump}`}';`);
    fileTexts[f] = `${imports.join('\n')}\nexport const v${i} = ${i};\n`;
  }

  const built = withEnv({ ARW_MAX_COMMUNITIES: '6', ARW_MAX_COMMUNITY_FILES: '14', ARW_HUNT_LENSES: '0' }, () =>
    planGraphCommunities({ reviewable, fileTexts }),
  );
  assert.deepEqual(built.errors, []);
  assert.ok(built.meta.communities <= 6, `expected <= 6 communities, got ${built.meta.communities}`);
  assert.ok(built.meta.import_edges >= 60, `expected >= 60 import edges, got ${built.meta.import_edges}`);
  for (const sz of built.meta.sizes) {
    assert.ok(sz <= 14, `expected community size <= 14, got ${sz} (sizes=${built.meta.sizes})`);
  }
  assert.equal(built.units.filter((u) => u.kind === 'seam').length, 0);
  const covered = new Set(built.units.flatMap((u) => u.covers.filter((c) => c.startsWith('file:')).map((c) => c.slice(5))));
  assert.equal(covered.size, 50);
});

test('A2.2: pr-review with ARW_GRAPH_PLANNER=auto and ARW_SKIP_SYNTHESIS=on skips W0 plan and W4 synthesis and passes cleanly', async () => {
  const dir = tmpDir('arw-v2-e2e-');
  sh(dir, ['init', '-q', '-b', 'main']);
  for (let i = 1; i <= 5; i += 1) {
    write(dir, `src/mod${i % 2}/svc${i}.py`, `def f${i}(x):\n    return x\n`);
  }
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = sh(dir, ['rev-parse', 'HEAD']);
  for (let i = 1; i <= 5; i += 1) {
    write(dir, `src/mod${i % 2}/svc${i}.py`, `def f${i}(x):\n    return x + ${i}\n`);
  }
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'head']);
  const head = sh(dir, ['rev-parse', 'HEAD']);

  const exec = scriptedExecutor((prompt) => {
    assert.ok(!prompt.includes('planPrompt') && !prompt.includes('"hypotheses"'), 'planner must be skipped by 0-token graph planner');
    const unitMatch = prompt.match(/Unit:\s+([A-Z]\d+)\s+\((\w+)\)\s+—\s+role:\s+(\w+)/);
    const contextMatch = prompt.match(/context_digest:\s+([a-f0-9]+)/);
    const unitId = unitMatch ? unitMatch[1] : 'T1';
    const role = unitMatch ? unitMatch[3] : 'technical';
    const covs = coverageIdsOf(prompt);
    const coverage = covs.map((id) => ({
      id,
      disposition: 'reviewed',
      evidence: id.startsWith('file:')
        ? [{ kind: 'code', path: id.slice(5), start_line: 1, end_line: 1, quote: `def f${id.match(/svc(\d+)/)[1]}(x):` }]
        : [{ kind: 'code', path: 'src/mod0/svc2.py', start_line: 1, end_line: 1, quote: 'def f2(x):' }],
      note: 'clean',
    }));
    return JSON.stringify({
      schema_version: '1.0',
      context_digest: contextMatch ? contextMatch[1] : '0'.repeat(64),
      unit_id: unitId,
      role,
      summary: 'No issues found in this community slice.',
      dependency_refs: [],
      recommendation: 'no_findings',
      coverage,
      item_verdicts: [],
      viewpoint_verdicts: viewpointVerdicts(prompt, []),
      impact_verdicts: impactVerdicts(prompt),
      lead_verdicts: leadVerdicts(prompt),
      findings: [],
    });
  });

  await withEnv(
    {
      ARW_GRAPH_PLANNER: 'auto',
      ARW_SKIP_SYNTHESIS: 'on',
      ARW_SMALL_PR: 'off',
      ARW_GRAPH_MCP: 'off',
      ARW_HUNT_LENSES: '0',
      ARW_PR_INTENT: 'off',
    },
    async () => {
      const res = await reviewPr({
        repo: 'acme/v2-e2e',
        pr: 42,
        prepared: { checkout: dir, head, base, info: { title: 'Medium multi-file cleanup', headRefName: 'feat', baseRefName: 'main', body: '' } },
        executor: exec,
        preflight: false,
        workers: 2,
      });
      assert.equal(res.validation.status, 'EXECUTED_PASS');
      assert.equal(res.validation.synthesis.present, false);
      assert.ok(exec.calls.length >= 1 && exec.calls.length <= 3, `expected 1-3 calls (no plan, no synthesis), got ${exec.calls.length}`);
    },
  );
});

test('A4.1: mcp-graph-server serves all 9 read-only tools over stdio, rejects path traversal, and exits cleanly on stdin EOF', async () => {
  const repo = makeRepo();
  const dir = tmpDir('arw-v2-mcp-');
  const patchFile = path.join(dir, 'review.patch');
  const staticFile = path.join(dir, 'static.json');
  const flowFile = path.join(dir, 'flow-graph.json');
  const manifestFile = path.join(dir, 'mcp-manifest.json');

  fs.writeFileSync(patchFile, git.diffPatch(repo.dir, repo.base, repo.head));
  writeJsonAtomic(staticFile, {
    impact: {
      edges: [
        { level: 1, confidence: 'resolved', to: { path: 'src/main/java/com/acme/OrderService.java', symbol: 'OrderService.discount' }, from: { path: 'src/main/java/com/acme/CheckoutController.java', line: 9, symbol: 'CheckoutController.quote' } },
      ],
    },
    callees: {
      cards: [
        { symbol: 'OrderService.discount', location: 'src/main/java/com/acme/OrderService.java:7', signature: 'BigDecimal discount(boolean member, BigDecimal total)', traits: { nullable_return: false } },
      ],
    },
  });
  writeJsonAtomic(flowFile, {
    global_guards: [{ framework: 'spring', kind: 'security', path: 'SecurityConfig.java', line: 10 }],
    flows: [{ id: 'FL1', entrypoint: { label: 'POST /quote', path: 'CheckoutController.java', line: 8 }, chain: [], sinks: [], entity_siblings: [] }],
    witness_flows: [],
  });
  writeJsonAtomic(manifestFile, {
    checkout: repo.dir,
    head_sha: repo.head,
    base_sha: repo.base,
    static_json: staticFile,
    flow_graph_json: flowFile,
    patch_file: patchFile,
    reviewable: ['src/main/java/com/acme/OrderService.java'],
  });

  const serverPath = path.join(__dirname, '..', 'src', 'lib', 'mcp-graph-server.js');
  const child = spawn(process.execPath, [serverPath, manifestFile], { stdio: ['pipe', 'pipe', 'pipe'] });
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
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'arw_read_lines', arguments: { path: 'src/main/java/com/acme/OrderService.java', start: 7, end: 11 } } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'arw_read_lines', arguments: { path: '../secret.txt', start: 1, end: 5 } } });
  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'arw_diff_hunk', arguments: { path: 'billing/fees.py' } } });
  send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'arw_find_callers', arguments: { symbol: 'discount' } } });
  send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'arw_find_callees', arguments: { query: 'discount' } } });
  send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'arw_flow_trace', arguments: { query: 'CheckoutController' } } });
  send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'arw_scoped_grep', arguments: { pattern: 'THRESHOLD' } } });
  send({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'arw_read_batch', arguments: { requests: [{ path: 'src/main/java/com/acme/OrderService.java', start: 7, end: 11 }] } } });
  child.stdin.end();

  const exitCode = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(exitCode, 0);
  const byId = new Map(replies.map((r) => [r.id, r]));

  assert.equal(byId.get(1).result.serverInfo.name, 'arw-graph-mcp');
  const tools = byId.get(2).result.tools;
  assert.equal(tools.length, 9);
  for (const t of tools) assert.equal(t.annotations.readOnlyHint, true);

  assert.match(byId.get(3).result.content[0].text, /THRESHOLD/);
  assert.equal(byId.get(4).result.isError, true);
  assert.match(byId.get(4).result.content[0].text, /Invalid/);
  assert.match(byId.get(5).result.content[0].text, /def late_fee/);
  assert.match(byId.get(6).result.content[0].text, /CheckoutController\.quote/);
  assert.match(byId.get(7).result.content[0].text, /OrderService\.discount/);
  assert.match(byId.get(8).result.content[0].text, /Global guards/);
  assert.match(byId.get(9).result.content[0].text, /OrderService\.java/);
  const batchReply = JSON.parse(byId.get(10).result.content[0].text);
  assert.equal(batchReply.results[0].status, 'OK');
  assert.strictEqual(batchReply.results[0].text, byId.get(3).result.content[0].text);
});

test('A4.2: codexArgs and codexResumeArgs wire arw_graph MCP server with approval override while keeping sandbox & isolation flags', () => {
  const srv = { name: 'arw_graph', command: process.execPath, args: ['D:\\repo\\src\\lib\\mcp-graph-server.js', 'D:\\runs\\mcp-manifest.json'] };
  withEnv({ ARW_GRAPH_MCP: 'on', CODEX_USE_USER_CONFIG: null }, () => {
    const args = codexArgs({ cwd: '.', outFile: 'o.txt', sandbox: 'read-only', mcpServer: srv });
    assert.ok(args.includes('project_doc_max_bytes=0'));
    assert.ok(args.includes('skills.include_instructions=false'));
    assert.ok(args.includes('--ignore-user-config'));
    assert.ok(args.includes('mcp_servers.arw_graph.default_tools_approval_mode="approve"'), args.join(' '));
    assert.ok(args.some((a) => a.startsWith('mcp_servers.arw_graph.args=') && !a.includes('\\')));

    const rArgs = codexResumeArgs({ threadId: 't-123', outFile: 'o.txt', sandbox: 'read-only', mcpServer: srv });
    assert.ok(rArgs.includes('sandbox_mode="read-only"'));
    assert.ok(rArgs.includes('mcp_servers.arw_graph.default_tools_approval_mode="approve"'));
  });

  withEnv({ ARW_GRAPH_MCP: 'off' }, () => {
    const args = codexArgs({ cwd: '.', outFile: 'o.txt', sandbox: 'read-only', mcpServer: srv });
    assert.ok(!args.some((a) => a.includes('mcp_servers.arw_graph')));
  });
});

// Seen on appsmithorg/appsmith#42390. 149 Java edges repeated only
// four different target lists in both the T1 and V0 first passes.
test('only the frozen compact Reviewer packet factors repeated Java targets, preserving all other prompt bytes', () => {
  const {runDir,context}=freezeSimpleRepo({base:{'A.java':'class A {}'},head:{'A.java':'class A { int n; }'}});
  const links=[];
  for (let line=1;line<=8;line++) for (const target of [1,4,2,4]) {
    links.push({kind:'constructor',from:{file:'A.java',line,symbol:'A.λ'},
      to:{file:'B "untrusted".java',line:target,symbol:'B.λ'},confidence:'CANDIDATE'});
  }
  links.splice(7,0,{...links[0],kind:'static-call'});
  links[6]={...links[6],confidence:'RESOLVED'};
  links[12]={...links[12],kind:'injection'};
  const unit={id:'T1',kind:'technical',desc:'java',covers:['file:A.java'],depends_on:[],roles:['technical'],
    checks:[],impacts:[],leads:[],java_review:{links,ids:['JV03']}};
  const before=JSON.stringify(unit);
  const render=(reviewer,mode)=>packetPrompt(runDir,{...context,
    inputs:reviewer?[...context.inputs,{id:'reviewer-snapshot',kind:'reviewer'}]:context.inputs,
    execution:{...context.execution,context_compaction:mode}},
    {unit,role:'technical',dependencyRefs:[],packetPaths:[]});
  const raw=links.filter(e=>e.kind!=='static-call').map(e=>JSON.stringify(e)).join('\n');
  const grouped=render(true,'compact'),original=render(true,'off');
  assert.ok(original.includes(raw));
  assert.ok(render(false,'compact').includes(raw));
  assert.ok(grouped.length<original.length);
  const cc=require('../src/lib/context-compaction');
  const block=cc.javaLinks(links.filter(e=>e.kind!=='static-call'));
  assert.equal(grouped.replace(block,raw),original);
  const restored=cc.expandJavaLinks(JSON.parse(block.split('\n').at(-1)));
  assert.equal(restored.map(e=>JSON.stringify(e)).join('\n'),raw);
  assert.equal(JSON.stringify(unit),before);
});

test('short Java link sets and unknown edge metadata fall back byte for byte',()=>{
  const cc=require('../src/lib/context-compaction');
  const edge={kind:'call',from:{file:'X',line:2},to:{file:'Y',line:3},confidence:'CANDIDATE'};
  for (const rows of [[],[edge],Array(25).fill({...edge,extra:true})])
    assert.equal(cc.javaLinks(rows),rows.map(r=>JSON.stringify(r)).join('\n'));
});

test('V2.5.1: packetPrompt enforces MCP-first instructions when ARW_GRAPH_MCP=on and preserves shell wording when off', () => {
  const { runDir, context } = freezeSimpleRepo({
    base: { 'src/app.ts': 'export const a = 1;\n' },
    head: { 'src/app.ts': 'export const a = 1;\nexport const b = 2;\n' },
  });
  const unit = { id: 'T1', kind: 'technical', desc: 'app slice', covers: ['file:src/app.ts'], depends_on: [], roles: ['technical'], checks: [], impacts: [], leads: [] };

  withEnv({ ARW_GRAPH_MCP: 'on', ARW_EXECUTOR: 'codex' }, () => {
    const prompt = packetPrompt(runDir, context, { unit, role: 'technical', dependencyRefs: [], packetPaths: [] });
    assert.match(prompt, /TOOL ROUTING \(MCP FIRST\)/);
    assert.match(prompt, /instead of spawning a shell command/);
    assert.ok(!prompt.includes('run a shell command only for code, callees, or callers it does not show'));
    assert.ok(!prompt.includes('use native UTF-8 git commands'));
  });

  withEnv({ ARW_GRAPH_MCP: 'off', ARW_EXECUTOR: 'codex' }, () => {
    const prompt = packetPrompt(runDir, context, { unit, role: 'technical', dependencyRefs: [], packetPaths: [] });
    assert.ok(!prompt.includes('TOOL ROUTING (MCP FIRST)'));
    assert.match(prompt, /use native UTF-8 git commands/);
    assert.match(prompt, /run a shell command only for code, callees, or callers it does not show/);
  });
});

test('V2.5.2a: attachAndBuildFlowUnits triggers F1 in auto mode when flow carries cross-boundary context inside 1 parent unit', () => {
  const makeUnits = () => [{ id: 'T1', kind: 'technical', covers: ['file:src/CheckoutService.java'], depends_on: [], roles: ['technical'], status: 'NOT_RUN' }];
  withEnv({ ARW_FULL_FLOW: 'auto' }, () => {
    const withSiblings = makeUnits();
    const res1 = attachAndBuildFlowUnits(withSiblings, {
      fanout_capped: false,
      flows: [{
        id: 'FL1',
        entrypoint: { label: 'POST /checkout', path: 'src/CheckoutResource.java', symbol: 'checkout', line: 10 },
        files: ['src/CheckoutResource.java', 'src/CheckoutService.java'],
        changed_files: ['src/CheckoutService.java'],
        crosses_outside_diff: false,
        entity_siblings: [{ entity: 'Order', label: 'PUT /order-items/{id}', symbol: 'updateOrderItem', path: 'src/OrderItemResource.java', line: 40 }],
        chain: [],
        sinks: [],
      }],
    });
    assert.equal(res1.added, 1);
    assert.ok(withSiblings.some((u) => u.id === 'F1'));

    const withoutBoundary = makeUnits();
    const res2 = attachAndBuildFlowUnits(withoutBoundary, {
      fanout_capped: false,
      flows: [{
        id: 'FL1',
        entrypoint: { label: 'POST /checkout', path: 'src/CheckoutService.java', symbol: 'checkout', line: 10 },
        files: ['src/CheckoutService.java'],
        changed_files: ['src/CheckoutService.java'],
        crosses_outside_diff: false,
        entity_siblings: [],
        async_consumers: [],
        downstream_repos: [],
        chain: [],
        sinks: [],
      }],
    });
    assert.equal(res2.added, 0);
  });
});

test('V2.5.2b: detectFlowInvariants emits arw.flow.unprotected-state-mutation only when terminal state write has unguarded sibling mutator', () => {
  const patchText = [
    'diff --git a/src/CheckoutService.java b/src/CheckoutService.java',
    '--- a/src/CheckoutService.java',
    '+++ b/src/CheckoutService.java',
    '@@ -10,0 +11,3 @@',
    '+  public void payOrder(Order order) {',
    '+    order.setStatus(OrderStatus.PAID);',
    '+  }',
  ].join('\n');
  const parsed = parsePatch(patchText);
  const flowData = {
    flows: [{
      id: 'FL1',
      entrypoint: { label: 'POST /checkout', path: 'src/CheckoutService.java', symbol: 'payOrder', line: 11 },
      files: ['src/CheckoutService.java'],
      changed_files: ['src/CheckoutService.java'],
      chain: [{ path: 'src/CheckoutService.java', symbol: 'payOrder', start: 10, end: 15, changed: true, tags: [] }],
      sinks: [],
      entity_siblings: [
        { entity: 'Order', label: 'PUT /order-items/{id}', symbol: 'OrderItemResource.updateOrderItem', path: 'src/OrderItemResource.java', line: 3 },
      ],
    }],
    witness_flows: [],
    global_guards: [],
  };

  const unguardedText = [
    'package com.acme;',
    'public class OrderItemResource {',
    '  public OrderItem updateOrderItem(OrderItem item) {',
    '    return orderItemRepository.save(item);',
    '  }',
    '}',
  ].join('\n');
  const leads1 = detectFlowInvariants(flowData, { parsed, readFileText: (p) => (p === 'src/OrderItemResource.java' ? unguardedText : null) });
  assert.ok(leads1.some((l) => l.rule === 'arw.flow.unprotected-state-mutation' && l.line === 12), JSON.stringify(leads1));

  const guardedText = [
    'package com.acme;',
    'public class OrderItemResource {',
    '  public OrderItem updateOrderItem(OrderItem item) {',
    '    if (item.getOrder().getStatus() == OrderStatus.PAID) throw new BadRequestException();',
    '    return orderItemRepository.save(item);',
    '  }',
    '}',
  ].join('\n');
  const leads2 = detectFlowInvariants(flowData, { parsed, readFileText: (p) => (p === 'src/OrderItemResource.java' ? guardedText : null) });
  assert.ok(!leads2.some((l) => l.rule === 'arw.flow.unprotected-state-mutation'), JSON.stringify(leads2));
});

test('V2.5.3: canonicalizeCandidate auto-strips spurious viewpoint:CK-* from coverage while keeping strict file:* validation', () => {
  const { context, sources } = freezeSimpleRepo({
    base: { 'src/app.ts': 'export const x = 1;\n' },
    head: { 'src/app.ts': 'export const x = 2;\n' },
  });
  const unit = { id: 'T1', kind: 'technical', covers: ['file:src/app.ts'], depends_on: [], roles: ['technical'], checks: ['CK-TX-1'], impacts: [], leads: [] };
  const packet = {
    schema_version: '1.0',
    context_digest: context.context_digest,
    unit_id: 'T1',
    role: 'technical',
    summary: 'Clean.',
    dependency_refs: [],
    recommendation: 'no_findings',
    coverage: [
      { id: 'file:src/app.ts', disposition: 'reviewed', evidence: [{ kind: 'code', path: 'src/app.ts', start_line: 1, end_line: 1, quote: 'export const x = 2;' }], note: 'ok' },
      { id: 'viewpoint:CK-TX-1', disposition: 'reviewed', evidence: [{ kind: 'code', path: 'src/app.ts', start_line: 1, end_line: 1, quote: 'export const x = 2;' }], note: 'spurious' },
    ],
    item_verdicts: [],
    viewpoint_verdicts: [{ viewpoint: 'CK-TX-1', verdict: 'cannot_determine', evidence: [], note: 'na' }],
    impact_verdicts: [],
    lead_verdicts: [],
    findings: [],
  };

  withEnv({ ARW_RUNTIME_GROUNDER: 'on' }, () => {
    const changes = canonicalizeCandidate(packet, sources, unit);
    assert.ok(changes.some((c) => c.includes('dropped spurious checklist id "viewpoint:CK-TX-1"')), changes.join('\n'));
    const errors = validatePacket(packet, { sources, unit, role: 'technical', requirements: null, items: [], expectedDependencyRefs: [] });
    assert.deepEqual(errors, []);

    packet.coverage.push({ id: 'file:missing.ts', disposition: 'reviewed', evidence: [], note: 'bad' });
    const badErrors = validatePacket(packet, { sources, unit, role: 'technical', requirements: null, items: [], expectedDependencyRefs: [] });
    assert.ok(badErrors.some((e) => /not a coverage id/.test(e)), badErrors.join('\n'));
  });
});
