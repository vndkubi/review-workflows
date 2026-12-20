'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo, scriptedExecutor } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-tier-w3-runs-');

const git = require('../src/lib/git');
const { sha256Value, writeJsonAtomic } = require('../src/lib/util');
const { freezeContext, revisionDir, reviewDir } = require('../src/lib/freeze');
const { computeOutcome } = require('../src/lib/outcome');
const { runBatch } = require('../src/lib/driver');
const { buildReview } = require('../src/lib/publish');
const { renderReport } = require('../src/lib/report');
const { loadBrief } = require('../src/lib/brief');
const { validationDigest, packetHashes } = require('../src/lib/artifacts');
const prompts = require('../src/lib/prompts');

const ORDER = 'src/main/java/com/acme/OrderService.java';
const FEES = 'billing/fees.py';

function mkFinding(id, evPath, line, quote, overrides = {}) {
  return {
    id,
    severity: 'P2',
    category: 'defect',
    confidence: 'LIKELY',
    title: `Defect ${id}`,
    asis: `Defect behavior on ${id}`,
    tobe: `Expected behavior on ${id}`,
    impact: 'Customer impact',
    items: [],
    evidence: [{ kind: 'code', path: evPath, start_line: line, end_line: line, quote }],
    fix: { kind: 'code_change', asis: quote, tobe: `${quote} // fixed`, reason: 'fix defect' },
    authority: { kind: 'inferred', id: 'engineering-judgement', source: { kind: 'code', path: evPath, start_line: line, end_line: line, quote } },
    trigger: { given: 'member true', when: 'discount called', then: 'wrong amount' },
    verification: {
      method: 'inspected',
      detail: 'checked code',
      evidence: [{ kind: 'code', path: evPath, start_line: line, end_line: line, quote }],
    },
    ...overrides,
  };
}

function setupRepoAndRun() {
  const repo = makeRepo();
  const runDir = tmpDir('arw-w3-flow-run-');
  const patch = git.diffPatch(repo.dir, repo.base, repo.head);
  const b1 = { id: 'B1', kind: 'business', desc: 'Order discount', covers: [`file:${ORDER}`], depends_on: [], required: true, roles: ['technical', 'business'], status: 'NOT_RUN' };
  const t1 = { id: 'T1', kind: 'technical', desc: 'Late fee', covers: [`file:${FEES}`], depends_on: [], required: true, roles: ['technical', 'business'], status: 'NOT_RUN' };
  const t2 = { id: 'T2', kind: 'technical', desc: 'Order multiplication', covers: [`file:${ORDER}`], depends_on: [], required: true, roles: ['technical'], status: 'NOT_RUN' };
  const context = freezeContext({
    runDir,
    checkout: repo.dir,
    base: repo.base,
    head: repo.head,
    changed: git.changedFiles(repo.dir, repo.base, repo.head),
    reviewable: [ORDER, FEES],
    patch,
    review: { units: [b1, t1, t2], required_coverage: [`file:${ORDER}`, `file:${FEES}`], mode: 'multi-agent' },
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });
  const orderLines = fs.readFileSync(path.join(repo.dir, ORDER), 'utf8').split('\n');
  const feesLines = fs.readFileSync(path.join(repo.dir, FEES), 'utf8').split('\n');
  writeJsonAtomic(path.join(runDir, 'run.json'), {
    identity: { repo: 'acme/shop', pr: 42, base_sha: repo.base, head_sha: repo.head, title: 'W3 flow context test' },
    phases: {},
    review: { units: [b1, t1, t2], required_coverage: [`file:${ORDER}`, `file:${FEES}`], mode: 'multi-agent' },
  });
  return { repo: { ...repo, orderLines, feesLines }, runDir, context, b1, t1, t2 };
}

test('1. rebuttalPrompt renders bounded EXECUTION FLOW & GLOBAL GUARDS and CALLEE CONTRACTS blocks', () => {
  const { runDir, context, repo } = setupRepoAndRun();
  const finding = mkFinding('B1-technical-F1', ORDER, 8, repo.orderLines[7]);

  const plainPrompt = prompts.rebuttalPrompt(runDir, context, { finding, inlineSchema: false });
  const plainJobSection = plainPrompt.slice(plainPrompt.indexOf('JOB: red-team rebuttal'));
  assert.doesNotMatch(plainJobSection, /EXECUTION FLOW & GLOBAL GUARDS/);
  assert.doesNotMatch(plainJobSection, /CALLEE CONTRACTS/);

  const flowSpines = [{
    id: 'FLOW-1',
    entrypoint: { kind: 'HTTP', label: 'HTTP POST /api/orders/checkout', routes: ['/api/orders/checkout'], path: 'src/Controller.java', symbol: 'Controller.checkout', line: 12, tags: ['tx'] },
    chain: [
      { path: 'src/Controller.java', symbol: 'Controller.checkout', line: 12, changed: false, tags: ['tx'] },
      { path: ORDER, symbol: 'OrderService.discount', line: 8, changed: true, tags: [] },
    ],
    sinks: [{ kind: 'External-HTTP', symbol: 'restTemplate.post', path: 'src/Client.java', line: 22, in_tx: true }],
    global_guards: [{ framework: 'spring', kind: 'auth', route_prefix: '/api/orders/**', permit_all: false, path: 'src/SecurityConfig.java', line: 9, detail: '.authenticated()' }],
  }];
  const calleeCards = [{
    symbol: 'PricingHelper.apply',
    source: 'repo',
    location: 'src/PricingHelper.java:10-20',
    traits: { returns_null: true, throws: false, empty_fallback: false },
    lines: ['public BigDecimal apply(BigDecimal total) {', '  if (total == null) return null;', '  return total;', '}'],
  }];

  const enrichedPrompt = prompts.rebuttalPrompt(runDir, context, {
    finding,
    flowSpines,
    globalGuards: flowSpines[0].global_guards,
    calleeCards,
    inlineSchema: false,
  });
  assert.match(enrichedPrompt, /EXECUTION FLOW & GLOBAL GUARDS/);
  assert.match(enrichedPrompt, /HTTP POST \/api\/orders\/checkout/);
  assert.match(enrichedPrompt, /SecurityConfig\.java:9/);
  assert.match(enrichedPrompt, /CALLEE CONTRACTS/);
  assert.match(enrichedPrompt, /PricingHelper\.apply/);

  // Hard cap <= 2500 chars for the injected flow + callee blocks even with oversized input.
  const hugeFlows = Array.from({ length: 10 }, (_, i) => ({
    ...flowSpines[0],
    id: `FLOW-${i + 1}`,
    entrypoint: { ...flowSpines[0].entrypoint, label: `HTTP POST /api/very/long/endpoint/path/${'x'.repeat(200)}/${i}` },
  }));
  const hugeCards = Array.from({ length: 10 }, (_, i) => ({
    ...calleeCards[0],
    symbol: `Helper${i}.work_${'y'.repeat(180)}`,
    lines: Array.from({ length: 10 }, () => '  // ' + 'z'.repeat(80)),
  }));
  const cappedPrompt = prompts.rebuttalPrompt(runDir, context, {
    finding,
    flowSpines: hugeFlows,
    globalGuards: Array.from({ length: 8 }, (_, i) => ({ ...flowSpines[0].global_guards[0], route_prefix: `/api/r${i}/${'w'.repeat(120)}` })),
    calleeCards: hugeCards,
    inlineSchema: false,
  });
  const start = cappedPrompt.indexOf('EXECUTION FLOW & GLOBAL GUARDS (read-only context');
  const end = cappedPrompt.indexOf('INDEPENDENT EVIDENCE:');
  assert.ok(start >= 0 && end > start);
  const injectedSize = end - start;
  assert.ok(injectedSize <= 2550, `injected flow+callee section must stay bounded (~<=2500 chars), got ${injectedSize}`);
});

test('2. Smart W3 prioritizes SINGLE_PASS first, skips redundant multi+tool clusters, and injects flow/callee context', async () => {
  const { repo, runDir, context } = setupRepoAndRun();

  writeJsonAtomic(path.join(runDir, 'flow-graph.json'), {
    schema_version: '1.0',
    fanout_mode: 'full',
    entrypoints: 1,
    fanout_capped: false,
    max_entrypoints: 5,
    global_guards: [{ framework: 'spring', kind: 'auth', route_prefix: '/api/**', permit_all: false, path: 'src/Sec.java', line: 4, detail: '.authenticated()' }],
    flows: [{
      id: 'FLOW-1',
      entrypoint: { kind: 'HTTP', label: 'HTTP POST /api/discount', routes: ['/api/discount'], path: 'src/Ctrl.java', symbol: 'Ctrl.discount', line: 5, tags: ['auth'] },
      chain: [{ path: ORDER, symbol: 'OrderService.discount', line: 8, changed: true, tags: [] }],
      sinks: [{ kind: 'DB-write', symbol: 'repo.save', path: ORDER, line: 10, in_tx: false }],
      global_guards: [{ framework: 'spring', kind: 'auth', route_prefix: '/api/**', permit_all: false, path: 'src/Sec.java', line: 4, detail: '.authenticated()' }],
    }],
    witness_flows: [],
  });
  writeJsonAtomic(path.join(runDir, 'static.json'), {
    linters: [
      // Tool hit ONLY on FEES line 2 (multi+tool cluster), NOT on ORDER lines 8/9!
      { tool: 'semgrep', hits: [{ path: FEES, line: 2, rule: 'acme.fee-boundary', message: 'fee threshold check' }], total: 1 },
    ],
    callees: {
      cards: [{ symbol: 'OrderService.discount', source: 'repo', location: `${ORDER}:7-10`, traits: { returns_null: false, throws: false, empty_fallback: false }, lines: [repo.orderLines[6], repo.orderLines[7]] }],
      traitsByCall: [],
    },
    impact: { edges: [] },
  });

  // Pre-seed valid W1 packets:
  // - Cluster 1 (multi + tool): T1-technical-F1 & T1-business-F1 (same issue on FEES line 2, matches semgrep hit)
  // - Cluster 2 (multi NO tool): B1-technical-F1 & B1-business-F1 (both report same issue on ORDER line 8, NO tool hit)
  // - Cluster 3 (SINGLE_PASS): T2-technical-F1 (votes=1 on ORDER line 9, NO tool hit)
  const dir = revisionDir(runDir, context.context_id);
  fs.mkdirSync(path.join(dir, 'packets', 'technical'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'packets', 'business'), { recursive: true });

  const evOrd8 = { kind: 'code', path: ORDER, start_line: 8, end_line: 8, quote: repo.orderLines[7] };
  const evOrd9 = { kind: 'code', path: ORDER, start_line: 9, end_line: 9, quote: repo.orderLines[8] };
  const evFee2 = { kind: 'code', path: FEES, start_line: 2, end_line: 2, quote: repo.feesLines[1] };
  const covOrd = [{ id: `file:${ORDER}`, disposition: 'reviewed', evidence: [evOrd8], note: 'ok' }];
  const covFee = [{ id: `file:${FEES}`, disposition: 'reviewed', evidence: [evFee2], note: 'ok' }];

  const fMultiToolA = mkFinding('T1-technical-F1', FEES, 2, repo.feesLines[1], { title: 'Fee cutoff uses strict >', asis: 'strict > skips day 30', tobe: 'use >=' });
  const fMultiToolB = mkFinding('T1-business-F1', FEES, 2, repo.feesLines[1], { title: 'Fee cutoff uses strict >', asis: 'strict > skips day 30', tobe: 'use >=' });
  const fMultiNoToolA = mkFinding('B1-technical-F1', ORDER, 8, repo.orderLines[7], { title: 'Missing member validation', asis: 'member unchecked', tobe: 'validate member' });
  const fMultiNoToolB = mkFinding('B1-business-F1', ORDER, 8, repo.orderLines[7], { title: 'Missing member validation', asis: 'member unchecked', tobe: 'validate member' });
  const fSinglePass = mkFinding('T2-technical-F1', ORDER, 9, repo.orderLines[8], { title: 'Precision loss in multiply', asis: 'unscaled BigDecimal multiply leaves extra decimals', tobe: 'use setScale' });

  const jobs = {};
  const writePkt = (unitId, role, list, cov) => {
    const rel = `packets/${role}/${unitId}.json`;
    writeJsonAtomic(path.join(dir, rel), {
      schema_version: '1.0',
      context_digest: context.context_digest,
      unit_id: unitId,
      role,
      summary: 'done',
      dependency_refs: [],
      coverage: cov,
      item_verdicts: [],
      viewpoint_verdicts: [],
      impact_verdicts: [],
      lead_verdicts: [],
      findings: list,
      recommendation: 'findings',
    });
    jobs[`${unitId}/${role}`] = { status: 'EXECUTED_PASS', errors: [], at: '2026-12-07T00:00:00.000Z' };
  };
  writePkt('B1', 'technical', [fMultiNoToolA], covOrd);
  writePkt('B1', 'business', [fMultiNoToolB], covOrd);
  writePkt('T1', 'technical', [fMultiToolA], covFee);
  writePkt('T1', 'business', [fMultiToolB], covFee);
  writePkt('T2', 'technical', [fSinglePass], covOrd);
  writeJsonAtomic(path.join(dir, 'jobs.json'), jobs);

  const w3Order = [];
  const w3Prompts = [];
  const exec = scriptedExecutor((prompt) => {
    if (prompt.includes('JOB: red-team rebuttal')) {
      w3Prompts.push(prompt);
      const idM = /finding\s+([A-Za-z0-9_-]+)/.exec(prompt);
      const fid = idM ? idM[1] : '';
      w3Order.push(fid);
      const allF = {
        'B1-technical-F1': fMultiNoToolA,
        'B1-business-F1': fMultiNoToolB,
        'T1-technical-F1': fMultiToolA,
        'T1-business-F1': fMultiToolB,
        'T2-technical-F1': fSinglePass,
      };
      const targetFinding = allF[fid] || fSinglePass;
      const ev = { kind: 'code', path: ORDER, start_line: 1, end_line: 2, quote: repo.orderLines.slice(0, 2).join('\n') };
      return JSON.stringify({
        schema_version: '1.0',
        context_digest: context.context_digest,
        finding_id: targetFinding.id,
        finding_sha256: sha256Value(targetFinding),
        role: 'red-team',
        verdict: 'FINDING_STANDS',
        defense_attempted: 'Checked surrounding context and callers.',
        reason: 'Reachable defect.',
        evidence: [ev],
      });
    }
    if (prompt.includes('JOB: coordinator synthesis')) {
      return JSON.stringify({
        schema_version: '1.0',
        context_digest: context.context_digest,
        role: 'coordinator',
        packet_refs: [
          { unit_id: 'B1', role: 'technical', path: 'packets/technical/B1.json', sha256: '0'.repeat(64) },
          { unit_id: 'B1', role: 'business', path: 'packets/business/B1.json', sha256: '0'.repeat(64) },
          { unit_id: 'T1', role: 'technical', path: 'packets/technical/T1.json', sha256: '0'.repeat(64) },
          { unit_id: 'T1', role: 'business', path: 'packets/business/T1.json', sha256: '0'.repeat(64) },
          { unit_id: 'T2', role: 'technical', path: 'packets/technical/T2.json', sha256: '0'.repeat(64) },
        ],
        aliases: [],
        overview: [{ flow: 'order discount', change: 'updated threshold', finding_ids: ['B1-technical-F1'] }],
        unverified: [],
        recommendation: 'changes_requested',
      });
    }
    throw new Error('Unexpected job prompt');
  });

  const prevSmart = process.env.ARW_SMART_W3;
  const prevStream = process.env.ARW_STREAM_W3;
  process.env.ARW_SMART_W3 = 'on';
  process.env.ARW_STREAM_W3 = 'off';
  try {
    // Use workers=1 so W3 execution order matches priority queue order deterministically.
    const validation = await runBatch({ runDir, executor: exec, workers: 1 });

    // 1. multi+tool (T1-*-F1) was skipped by Smart W3, while multi-without-tool (B1-*-F1) and SINGLE_PASS (T2-technical-F1) ran.
    assert.ok(!w3Order.includes('T1-technical-F1') && !w3Order.includes('T1-business-F1'), `redundant multi+tool cluster should skip W3, got ${w3Order}`);
    assert.equal(w3Order.length, 2, `expected 2 W3 calls, got ${w3Order}`);

    // 2. SINGLE_PASS (T2-technical-F1) must run BEFORE non-tool multi-voter (B1-*-F1).
    assert.equal(w3Order[0], 'T2-technical-F1', `SINGLE_PASS must be challenged first, got order ${w3Order}`);

    // 3. Rebuttal prompt targeting ORDER must carry injected EXECUTION FLOW & CALLEE CONTRACTS.
    const orderRebPrompt = w3Prompts.find((p) => p.includes('Missing member validation'));
    assert.ok(orderRebPrompt, 'expected B1 rebuttal prompt');
    assert.match(orderRebPrompt, /EXECUTION FLOW & GLOBAL GUARDS/);
    assert.match(orderRebPrompt, /HTTP POST \/api\/discount/);
    assert.match(orderRebPrompt, /CALLEE CONTRACTS/);
    assert.match(orderRebPrompt, /OrderService\.discount/);

    // 4. Outcome preserves multi+tool skipped cluster as state='stands', trust_tier='CORROBORATED'.
    const mMultiTool = validation.findings.find((m) => m.id === 'T1-technical-F1');
    assert.equal(mMultiTool.state, 'stands');
    assert.equal(mMultiTool.rebuttal_skipped, 'corroborated:multi+tool');
    assert.equal(mMultiTool.trust_tier, 'CORROBORATED');
    // Seen on apache/camel#31818. A skipped rebuttal must not read as a
    // successful challenge, even if another cluster member was challenged.
    const md = renderReport(runDir, validation, { repo:'acme/shop', pr:1, title:'test', head_sha:repo.head });
    const line = md.split('\n').find(s=>s.includes('T1-technical-F1') && s.includes('confidence'));
    assert.ok(line);
    assert.match(line,/rebuttal skipped.*reviewers.*tool/i);
    assert.doesNotMatch(line,/red-team defense failed/);
  } finally {
    if (prevSmart === undefined) delete process.env.ARW_SMART_W3; else process.env.ARW_SMART_W3 = prevSmart;
    if (prevStream === undefined) delete process.env.ARW_STREAM_W3; else process.env.ARW_STREAM_W3 = prevStream;
  }
});

test('3. A3 Trust-Tier Gating routes SINGLE_PASS unverified to review body, keeps SINGLE_PASS W3-verified inline, and surfaces tiers in report/brief', t => {
  const repo = makeRepo();
  const orderLines = fs.readFileSync(path.join(repo.dir, ORDER), 'utf8').split('\n');
  const feesLines = fs.readFileSync(path.join(repo.dir, FEES), 'utf8').split('\n');
  const runDir = tmpDir('arw-a3-pub-');
  const contextId = '1122334455667788';
  const patch = git.diffPatch(repo.dir, repo.base, repo.head);
  const contextBody = {
    schema_version: '1.0',
    project: null,
    source: { checkout: repo.dir, base_sha: repo.base, head_sha: repo.head, patch_sha256: sha256Value(patch), changed_files: [ORDER, FEES], reviewable: [ORDER, FEES] },
    plan_sha256: 'a'.repeat(64),
    tool_sha256: 'b'.repeat(64),
    execution: {},
    inputs: [],
  };
  const contextDigest = sha256Value(contextBody);
  const context = { ...contextBody, context_id: contextId, context_digest: contextDigest, frozen_at: '2026-12-07T00:00:00.000Z' };
  const dir = revisionDir(runDir, contextId);
  fs.mkdirSync(path.join(dir, 'packets', 'technical'), { recursive: true });
  fs.mkdirSync(reviewDir(runDir), { recursive: true });
  writeJsonAtomic(path.join(reviewDir(runDir), 'context.json'), { context_id: contextId, context_digest: contextDigest });
  writeJsonAtomic(path.join(dir, 'context.json'), context);
  fs.writeFileSync(path.join(dir, 'review.patch'), patch);

  const fCor = mkFinding('T1-technical-F1', ORDER, 8, orderLines[7], { severity: 'P2', title: 'Corroborated boundary bug' });
  const fSingleStands = mkFinding('T1-technical-F2', ORDER, 9, orderLines[8], { severity: 'P1', title: 'Single-pass W3-verified bug' });
  const fSingleUnverified = mkFinding('T1-technical-F3', FEES, 2, feesLines[1], { severity: 'P2', title: 'Single-pass unverified bug' });

  const packet = { schema_version: '1.0', context_digest: contextDigest, unit_id: 'T1', role: 'technical', summary: 'ok', dependency_refs: [], coverage: [], item_verdicts: [], findings: [fCor, fSingleStands, fSingleUnverified], recommendation: 'findings' };
  writeJsonAtomic(path.join(dir, 'packets', 'technical', 'T1.json'), packet);
  writeJsonAtomic(path.join(dir, 'synthesis.json'), { overview: [], unverified: [], aliases: [] });
  const jobs = [{ unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS', errors: [] }];

  const validation = {
    context_id: contextId,
    context_digest: contextDigest,
    status: 'EXECUTED_PASS',
    complete: true,
    recommendation: 'changes_requested',
    human_gate: { recorded: 'NOT_RECORDED', bound_to_current_context: false },
    findings: [
      { ...fCor, bucket: 'defect', state: 'stands', votes: 2, corroborated: true, trust_tier: 'CORROBORATED', canonical: true, suggestion: false },
      { ...fSingleStands, bucket: 'defect', state: 'stands', votes: 1, corroborated: false, trust_tier: 'SINGLE_PASS', canonical: true, suggestion: false },
      { ...fSingleUnverified, bucket: 'defect', state: 'unverified', votes: 1, corroborated: false, trust_tier: 'SINGLE_PASS', canonical: true, suggestion: false },
    ],
    jobs,
    gaps: [],
    items: [],
    checks: [],
    impacts: [],
    warnings: [],
    size: null,
    opt_outs: [],
    carried_over: null,
    synthesis: { present: true, valid: true, errors: [] },
    usage: { calls: 1, repair_calls: 0, input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, elapsed_ms: 1, plan: { calls: 0, input_tokens: 0, output_tokens: 0 } },
  };
  validation.artifacts = { packets: packetHashes(runDir, contextId, jobs) };
  const identity = { repo: 'acme/shop', pr: 7, head_sha: repo.head, base_sha: repo.base, title: 'A3 publish test' };
  const run = { identity, phases: {}, validation_sha256: validationDigest(validation) };
  writeJsonAtomic(path.join(runDir, 'run.json'), run);
  writeJsonAtomic(path.join(dir, 'validation.json'), validation);

  const prev = process.env.ARW_TRUST_TIER_INLINE;
  try {
    // Default (unset) and explicit 'on' both gate SINGLE_PASS unverified to review body.
    delete process.env.ARW_TRUST_TIER_INLINE;
    const original = fs.readFileSync;
    const reads = t.mock.method(fs,'readFileSync',function(...args){return original.apply(this,args);});
    const reviewDefault = buildReview(runDir, { minSeverity: 'P3' });
    reads.mock.restore();
    const packetFile = path.join(dir,'packets','technical','T1.json');
    assert.equal(reads.mock.calls.filter(c=>c.arguments[0]===packetFile).length,1);
    assert.deepEqual(reviewDefault.comments.map((c) => c.finding_id), ['T1-technical-F1', 'T1-technical-F2']);

    process.env.ARW_TRUST_TIER_INLINE = 'on';
    const reviewOn = buildReview(runDir, { minSeverity: 'P3' });
    const inlineIds = reviewOn.comments.map((c) => c.finding_id);
    assert.deepEqual(inlineIds, ['T1-technical-F1', 'T1-technical-F2'], 'CORROBORATED and SINGLE_PASS+stands go inline; SINGLE_PASS unverified stays in review body');
    assert.match(reviewOn.comments[0].body, /CORROBORATED/);
    assert.match(reviewOn.comments[1].body, /SINGLE_PASS · W3 verified/);
    assert.equal(reviewOn.needsVerification.length, 1);
    assert.equal(reviewOn.needsVerification[0].finding_id, 'T1-technical-F3');
    assert.match(reviewOn.body, /## Needs verification \(single-pass \/ unverified\)/);
    assert.match(reviewOn.body, /Single-pass unverified bug/);

    // Opt-out keeps legacy inline behavior
    process.env.ARW_TRUST_TIER_INLINE = 'off';
    const reviewOff = buildReview(runDir, { minSeverity: 'P3' });
    assert.equal(reviewOff.comments.length, 3, 'ARW_TRUST_TIER_INLINE=off keeps all inline');
    assert.equal(reviewOff.needsVerification.length, 0);

    // Report and brief include trust_tier & state
    const md = renderReport(runDir, validation, identity);
    assert.match(md, /CORROBORATED/);
    assert.match(md, /SINGLE_PASS/);
    const brief = loadBrief(runDir, validation, identity);
    assert.ok(brief.verdict.blocking.every((b) => typeof b.trust_tier === 'string' && typeof b.state === 'string'));
    assert.equal(brief.verdict.blocking.find((b) => b.source === 'T1-technical-F2').trust_tier, 'SINGLE_PASS');
    fs.appendFileSync(packetFile, ' ');
    assert.throws(()=>buildReview(runDir), /changed after validation/);
  } finally {
    if (prev === undefined) delete process.env.ARW_TRUST_TIER_INLINE; else process.env.ARW_TRUST_TIER_INLINE = prev;
  }
});
