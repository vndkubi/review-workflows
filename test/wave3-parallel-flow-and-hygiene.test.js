'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo, sh, write } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-wave3-runs-');

const git = require('../src/lib/git');
const { sha256, sha256Value, readJson, writeJsonAtomic } = require('../src/lib/util');
const { freezeContext, revisionDir } = require('../src/lib/freeze');
const { runBatch, finish } = require('../src/lib/driver');
const { canonicalizeCandidate, canonicalizeSynthesis, makeSources, validatePacket } = require('../src/lib/validate');
const { findingClusters } = require('../src/lib/cluster');
const { concepts } = require('../src/lib/semantic');
const prompts = require('../src/lib/prompts');

function quoteOf(filePath, lines, pattern) {
  const idx = lines.findIndex((l) => l.includes(pattern));
  assert.ok(idx >= 0, `pattern not found in ${filePath}: ${pattern}`);
  return { kind: 'code', path: filePath, start_line: idx + 1, end_line: idx + 1, quote: lines[idx] };
}

const ORDER = 'src/main/java/com/acme/OrderService.java';
const CTRL = 'src/main/java/com/acme/CheckoutController.java';
const SIBLING_CTRL = 'src/main/java/com/acme/OrderAdminController.java';
const CONSUMER = 'src/main/java/com/acme/OrderEventConsumer.java';
const SEC_CFG = 'src/main/java/com/acme/SecurityConfig.java';
const ORDER_REPO_PORT = 'src/main/java/com/acme/OrderRepository.java';

function makeFlowFixtureRepo() {
  const repo = makeRepo();
  write(repo.dir, ORDER_REPO_PORT, [
    'package com.acme;',
    'public class OrderRepository {',
    '    public void saveOrder(String id) {}',
    '}',
  ].join('\n') + '\n');
  write(repo.dir, SIBLING_CTRL, [
    'package com.acme;',
    'public class OrderAdminController {',
    '    public void reopenOrder(String id) {',
    '        new OrderRepository().saveOrder(id);',
    '    }',
    '}',
  ].join('\n') + '\n');
  write(repo.dir, CONSUMER, [
    'package com.acme;',
    'public class OrderEventConsumer {',
    '    public void onOrderPlaced(String payload) {',
    '        if (payload == null) return;',
    '    }',
    '}',
  ].join('\n') + '\n');
  write(repo.dir, SEC_CFG, [
    'package com.acme;',
    'public class SecurityConfig {',
    '    public String policy() {',
    '        return "/api/orders/**";',
    '    }',
    '}',
  ].join('\n') + '\n');
  sh(repo.dir, ['add', '-A']);
  sh(repo.dir, ['commit', '-q', '--amend', '--no-edit']);
  const head = sh(repo.dir, ['rev-parse', 'HEAD']);
  return { dir: repo.dir, base: repo.base, head };
}

function buildFlowUnit(repo) {
  const b1 = {
    id: 'B1',
    kind: 'business',
    desc: 'OrderService discount change',
    covers: [`file:${ORDER}`],
    depends_on: [],
    required: true,
    roles: ['technical'],
    status: 'NOT_RUN',
    checks: [],
    impacts: [],
    leads: [],
  };
  const f1 = {
    id: 'F1',
    kind: 'flow',
    desc: 'Full-flow CheckoutController.quote -> OrderService.discount',
    covers: [`file:${CTRL}`, `file:${ORDER}`],
    depends_on: ['B1'],
    required: true,
    roles: ['technical'],
    status: 'NOT_RUN',
    checks: [],
    impacts: [],
    leads: [],
    flows: [
      {
        id: 'FL1',
        entrypoint: { kind: 'http', label: 'POST /api/orders/checkout', path: CTRL, symbol: 'CheckoutController.quote', line: 6 },
        chain: [
          { path: CTRL, symbol: 'CheckoutController.quote', line: 6, changed: false },
          { path: ORDER, symbol: 'OrderService.discount', line: 7, changed: true },
        ],
        sinks: [{ kind: 'db', path: ORDER_REPO_PORT, symbol: 'OrderRepository.saveOrder', line: 3 }],
        entity_siblings: [{ entity: 'Order', path: SIBLING_CTRL, symbol: 'OrderAdminController.reopenOrder', line: 3, label: 'PUT /api/orders/{id}' }],
        siblings: [{ path: CTRL, symbol: 'CheckoutController.quote', line: 6, label: 'POST /api/orders/checkout' }],
        async_consumers: [{ via: '@KafkaListener', topic_or_event: 'order.placed', path: CONSUMER, symbol: 'OrderEventConsumer.onOrderPlaced', line: 3 }],
        global_guards: [{ framework: 'spring', kind: 'auth', path: SEC_CFG, line: 4, route_prefix: '/api/orders/**', permit_all: false }],
      },
    ],
  };
  return { b1, f1 };
}

test('1-3. ARW_PARALLEL_FLOW schedules F1 in parallel W1 with streaming W3, falls back to W2 when off, and accepts historical non-empty dependency_refs', async () => {
  const runCase = async (parallelSetting) => {
    const repo = makeFlowFixtureRepo();
    const runDir = tmpDir(`arw-w3-par-${parallelSetting}-`);
    const patch = git.diffPatch(repo.dir, repo.base, repo.head);
    const { b1, f1 } = buildFlowUnit(repo);
    const review = { units: [b1, f1], required_coverage: [`file:${ORDER}`, `file:${CTRL}`], mode: 'multi-agent' };
    const context = freezeContext({
      runDir,
      checkout: repo.dir,
      base: repo.base,
      head: repo.head,
      changed: git.changedFiles(repo.dir, repo.base, repo.head),
      reviewable: [ORDER, CTRL],
      patch,
      review,
      inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
    });
    writeJsonAtomic(path.join(runDir, 'run.json'), {
      identity: { repo: 'acme/flow', pr: 33, base_sha: repo.base, head_sha: repo.head, title: 'parallel flow' },
      phases: {},
      review,
    });

    const orderLines = fs.readFileSync(path.join(repo.dir, ORDER), 'utf8').split('\n');
    const ctrlLines = fs.readFileSync(path.join(repo.dir, CTRL), 'utf8').split('\n');
    const sibLines = fs.readFileSync(path.join(repo.dir, SIBLING_CTRL), 'utf8').split('\n');
    const orderEv = quoteOf(ORDER, orderLines, 'total.compareTo(THRESHOLD) > 0');
    const ctrlEv = quoteOf(CTRL, ctrlLines, 'orders.discount');
    const sibEv = quoteOf(SIBLING_CTRL, sibLines, 'saveOrder(id)');

    const callOrder = [];
    let f1Prompt = null;
    const executor = async (opts) => {
      const p = opts.prompt;
      const usage = { input_tokens: 50, cached_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 0 };
      const ok = (obj) => ({
        ok: true, output: JSON.stringify(obj), exit_code: 0, elapsed_ms: 5, usage, turns: 1, commands: 0,
        error_class: null, error_message: null, model: 'fake', prompt_bytes: p.length,
      });
      if (p.includes('JOB: red-team rebuttal of finding')) {
        const fid = p.match(/JOB: red-team rebuttal of finding (\S+)\./)[1];
        callOrder.push(`rebuttal:${fid}`);
        return ok({
          schema_version: '1.0',
          context_digest: context.context_digest,
          finding_id: fid,
          finding_sha256: 'a'.repeat(64),
          role: 'red-team',
          verdict: 'FINDING_STANDS',
          defense_attempted: 'checked sibling controller',
          reason: 'Verified cross-endpoint reopen bypass in OrderAdminController.',
          evidence: [ctrlEv],
        });
      }
      if (p.includes('JOB: coordinator synthesis')) {
        callOrder.push('synthesis');
        return ok({
          schema_version: '1.0',
          context_digest: context.context_digest,
          role: 'coordinator',
          packet_refs: [],
          // Inject both a no-op self-alias and a duplicate alias entry to prove canonicalizeSynthesis cleans them pre-validation.
          aliases: [
            { id: 'F1-technical-F1', duplicate_of: 'F1-technical-F1', reason: 'no-op self alias' },
          ],
          overview: [{ flow: 'Checkout -> OrderAdmin', change: 'discount', finding_ids: ['F1-technical-F1'], evidence: [orderEv] }],
          unverified: [],
          recommendation: 'changes_requested',
        });
      }
      const jm = p.match(/^JOB:\s+.*?\bpacket for unit\s+(\S+),\s+role\s+(\S+)\./m);
      assert.ok(jm, `unexpected prompt: ${p.slice(0, 180)}`);
      const unitId = jm[1];
      const role = jm[2];
      callOrder.push(`${unitId}/${role}`);
      if (unitId === 'B1') {
        return ok({
          schema_version: '1.0',
          context_digest: context.context_digest,
          unit_id: 'B1',
          role,
          summary: 'b1 ok',
          dependency_refs: [],
          coverage: [{ id: `file:${ORDER}`, disposition: 'reviewed', evidence: [orderEv], note: 'ok' }],
          item_verdicts: [],
          viewpoint_verdicts: [],
          impact_verdicts: [],
          lead_verdicts: [],
          findings: [],
          recommendation: 'no_findings',
        });
      }
      f1Prompt = p;
      return ok({
        schema_version: '1.0',
        context_digest: context.context_digest,
        unit_id: 'F1',
        role,
        summary: 'f1 cross-endpoint defect',
        dependency_refs: [],
        coverage: [
          { id: `file:${CTRL}`, disposition: 'reviewed', evidence: [ctrlEv], note: 'ok' },
          { id: `file:${ORDER}`, disposition: 'reviewed', evidence: [orderEv], note: 'ok' },
        ],
        item_verdicts: [],
        viewpoint_verdicts: [],
        impact_verdicts: [],
        lead_verdicts: [],
        findings: [
          {
            id: 'F1-technical-F1',
            severity: 'P2',
            category: 'defect',
            confidence: 'LIKELY',
            title: 'Sibling OrderAdminController bypasses discount check',
            asis: 'reopenOrder saves without checking threshold',
            tobe: 'validate before save',
            impact: 'bypass',
            items: [],
            evidence: [sibEv, orderEv],
            fix: { kind: 'not_code', asis: '', tobe: '', reason: 'add guard' },
            authority: { kind: 'inferred', id: 'engineering-judgement', source: orderEv },
            trigger: { given: 'paid order', when: 'reopenOrder', then: 'bypass' },
            verification: { method: 'inspected', detail: 'checked sibling', evidence: [sibEv] },
          },
        ],
        recommendation: 'findings',
      });
    };

    const prevParallel = process.env.ARW_PARALLEL_FLOW;
    const prevVote = process.env.ARW_HOTSPOT_VOTE;
    process.env.ARW_PARALLEL_FLOW = parallelSetting;
    process.env.ARW_HOTSPOT_VOTE = 'off';
    try {
      const val = await runBatch({ runDir, executor, workers: 3 });
      assert.equal(val.status, 'EXECUTED_PASS', JSON.stringify(val.gaps));
      const f1Pkt = readJson(path.join(revisionDir(runDir, context.context_id), 'packets', 'technical', 'F1.json'));
      const receipts = readJson(path.join(revisionDir(runDir, context.context_id), 'receipts.json'));
      return { callOrder, f1Prompt, f1Pkt, receipts, val, runDir, context, b1, f1 };
    } finally {
      if (prevParallel === undefined) delete process.env.ARW_PARALLEL_FLOW;
      else process.env.ARW_PARALLEL_FLOW = prevParallel;
      if (prevVote === undefined) delete process.env.ARW_HOTSPOT_VOTE;
      else process.env.ARW_HOTSPOT_VOTE = prevVote;
    }
  };

  // Parallel mode (default / on): F1 gets independent prompt, dependency_refs=[], W3 streams before synthesis, self-alias canonicalized with 0 repairs.
  const par = await runCase('on');
  assert.match(par.f1Prompt, /INDEPENDENT FULL-FLOW END-TO-END REVIEW: do not read other units' packets/);
  assert.doesNotMatch(par.f1Prompt, /- dependency packet:/);
  assert.deepEqual(par.f1Pkt.dependency_refs, []);
  assert.ok(par.callOrder.includes('rebuttal:F1-technical-F1'), 'W3 rebuttal must run for F1 finding');
  assert.ok(par.callOrder.indexOf('rebuttal:F1-technical-F1') < par.callOrder.indexOf('synthesis'));
  assert.equal(par.receipts['synthesis.json'].length, 1, 'canonicalizeSynthesis must prevent synthesis repair call');

  // Historical backward compatibility: non-empty dependency_refs on F1.json still validates cleanly even with ARW_PARALLEL_FLOW=on.
  const prevParCompat = process.env.ARW_PARALLEL_FLOW;
  process.env.ARW_PARALLEL_FLOW = 'on';
  try {
    const dir = revisionDir(par.runDir, par.context.context_id);
    const b1Rel = 'packets/technical/B1.json';
    const b1Ref = { unit_id: 'B1', role: 'technical', path: b1Rel, sha256: sha256(fs.readFileSync(path.join(dir, b1Rel))) };
    const f1Rel = 'packets/technical/F1.json';
    const seqF1 = { ...par.f1Pkt, dependency_refs: [b1Ref] };
    writeJsonAtomic(path.join(dir, f1Rel), seqF1);
    const newF1Sha = sha256(fs.readFileSync(path.join(dir, f1Rel)));
    const synFile = path.join(dir, 'synthesis.json');
    const syn = readJson(synFile);
    syn.packet_refs = syn.packet_refs.map((r) => (r.unit_id === 'F1' ? { ...r, sha256: newF1Sha } : r));
    writeJsonAtomic(synFile, syn);
    const compatVal = finish(par.runDir);
    assert.equal(compatVal.status, 'EXECUTED_PASS', `historical F1 packet must pass finish(): ${JSON.stringify(compatVal)}`);
  } finally {
    if (prevParCompat === undefined) delete process.env.ARW_PARALLEL_FLOW;
    else process.env.ARW_PARALLEL_FLOW = prevParCompat;
  }

  // Sequential fallback (off): B1 before F1, dependency_refs populated, - dependency packet: present in prompt.
  const seq = await runCase('off');
  assert.ok(seq.callOrder.indexOf('B1/technical') < seq.callOrder.indexOf('F1/technical'), 'B1 must complete before F1 in sequential W2 mode');
  assert.match(seq.f1Prompt, /- dependency packet: .*B1\.json/);
  assert.equal(seq.f1Pkt.dependency_refs.length, 1);
  assert.equal(seq.f1Pkt.dependency_refs[0].unit_id, 'B1');
});

test('4. buildUnitDossier enriches flow units with entity/controller siblings, async consumers, and global guards', () => {
  const repo = makeFlowFixtureRepo();
  const runDir = tmpDir('arw-w3-dossier-');
  const patch = git.diffPatch(repo.dir, repo.base, repo.head);
  const { b1, f1 } = buildFlowUnit(repo);
  // Make sibling line outside CTRL's main entrypoint range so FLOW SIBLING block isn't deduplicated as already covered.
  write(repo.dir, SIBLING_CTRL, [
    'package com.acme;',
    'public class OrderAdminController {',
    '    public void helper() {}',
    '    public void reopenOrder(String id) {',
    '        new OrderRepository().saveOrder(id);',
    '    }',
    '}',
  ].join('\n') + '\n');
  sh(repo.dir, ['add', '-A']);
  sh(repo.dir, ['commit', '-q', '--amend', '--no-edit']);
  const head = sh(repo.dir, ['rev-parse', 'HEAD']);
  f1.flows[0].siblings = [{ path: SIBLING_CTRL, symbol: 'OrderAdminController.helper', line: 3, label: 'PUT /api/orders/helper' }];

  const review = { units: [b1, f1], required_coverage: [`file:${ORDER}`, `file:${CTRL}`], mode: 'multi-agent' };
  const context = freezeContext({
    runDir,
    checkout: repo.dir,
    base: repo.base,
    head,
    changed: git.changedFiles(repo.dir, repo.base, head),
    reviewable: [ORDER, CTRL],
    patch: git.diffPatch(repo.dir, repo.base, head),
    review,
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });

  const dossier = prompts.buildUnitDossier(runDir, context, f1, 'technical');
  assert.match(dossier, /FLOW ENTRYPOINT FL1/);
  assert.match(dossier, /FLOW SINK FL1/);
  assert.match(dossier, /FLOW ENTITY SIBLING FL1/);
  assert.match(dossier, /FLOW ASYNC CONSUMER FL1/);
  assert.match(dossier, /FLOW GLOBAL GUARD FL1/);

  const prevFlowChars = process.env.ARW_FLOW_DOSSIER_CHARS;
  const prevUnitChars = process.env.ARW_UNIT_DOSSIER_CHARS;
  try {
    process.env.ARW_FLOW_DOSSIER_CHARS = '260';
    const smallDossier = prompts.buildUnitDossier(runDir, context, f1, 'technical');
    assert.ok(smallDossier.includes('ARW_FLOW_DOSSIER_CHARS budget'), `truncated note must reference ARW_FLOW_DOSSIER_CHARS: ${smallDossier}`);

    process.env.ARW_UNIT_DOSSIER_CHARS = '0';
    assert.equal(prompts.buildUnitDossier(runDir, context, f1, 'technical'), '', 'ARW_UNIT_DOSSIER_CHARS=0 must disable flow dossier');
  } finally {
    if (prevFlowChars === undefined) delete process.env.ARW_FLOW_DOSSIER_CHARS;
    else process.env.ARW_FLOW_DOSSIER_CHARS = prevFlowChars;
    if (prevUnitChars === undefined) delete process.env.ARW_UNIT_DOSSIER_CHARS;
    else process.env.ARW_UNIT_DOSSIER_CHARS = prevUnitChars;
  }
});

test('5. canonicalizeSynthesis strips self-aliases and duplicate alias keys while preserving valid aliases', () => {
  const cand = {
    aliases: [
      { id: 'A-1', duplicate_of: 'A-1', reason: 'self' },
      { id: 'B-1', duplicate_of: 'A-1', reason: 'dup 1' },
      { id: 'B-1', duplicate_of: 'C-1', reason: 'duplicate key' },
      { id: 'C-1', duplicate_of: 'A-1', reason: 'valid second' },
    ],
  };
  const changes = canonicalizeSynthesis(cand);
  assert.equal(changes.length, 2);
  assert.deepEqual(cand.aliases, [
    { id: 'B-1', duplicate_of: 'A-1', reason: 'dup 1' },
    { id: 'C-1', duplicate_of: 'A-1', reason: 'valid second' },
  ]);
});

test('6. canonicalizeCandidate repairs/drops punctuation-only secondary quote when evidence.length > 1, but still rejects sole punctuation quote', () => {
  const repo = makeRepo();
  const runDir = tmpDir('arw-w3-punct-');
  const orderLines = fs.readFileSync(path.join(repo.dir, ORDER), 'utf8').split('\n');
  const braceLineIdx = orderLines.findIndex((l) => l.trim() === '}');
  assert.ok(braceLineIdx > 0);
  const validEv = quoteOf(ORDER, orderLines, 'total.compareTo(THRESHOLD) > 0');
  const braceEv = { kind: 'code', path: ORDER, start_line: braceLineIdx + 1, end_line: braceLineIdx + 1, quote: '}' };

  const review = {
    units: [{ id: 'B1', kind: 'business', desc: 'order', covers: [`file:${ORDER}`], depends_on: [], required: true, roles: ['technical'], status: 'NOT_RUN', checks: [], impacts: [], leads: [] }],
    required_coverage: [`file:${ORDER}`],
    mode: 'multi-agent',
  };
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
  const sources = makeSources(runDir, context);

  // Case A: secondary punctuation quote expands to include previous alphanumeric line.
  const pktMulti = {
    findings: [{ evidence: [validEv, { ...braceEv }], authority: { kind: 'inferred', id: 'engineering-judgement', source: validEv } }],
  };
  const chA = canonicalizeCandidate(pktMulti, sources, review.units[0]);
  assert.ok(chA.some((c) => c.includes('expanded punctuation-only quote') || c.includes('dropped redundant punctuation-only')), chA.join('\n'));
  assert.match(pktMulti.findings[0].evidence[1].quote, /[A-Za-z0-9]/);

  // Case B: out-of-range unexpandable secondary punctuation quote is dropped when valid evidence exists.
  const pktDrop = {
    findings: [{ evidence: [validEv, { kind: 'code', path: ORDER, start_line: 9999, end_line: 9999, quote: '}' }], authority: { kind: 'inferred', id: 'engineering-judgement', source: validEv } }],
  };
  const chB = canonicalizeCandidate(pktDrop, sources, review.units[0]);
  assert.ok(chB.some((c) => c.includes('dropped redundant punctuation-only secondary quote')), chB.join('\n'));
  assert.equal(pktDrop.findings[0].evidence.length, 1);

  // Case C: sole punctuation-only evidence must NOT be dropped and must still fail validation.
  const pktSole = {
    schema_version: '1.0',
    context_digest: context.context_digest,
    unit_id: 'B1',
    role: 'technical',
    summary: 'bad quote',
    dependency_refs: [],
    coverage: [{ id: `file:${ORDER}`, disposition: 'reviewed', evidence: [validEv], note: 'ok' }],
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
        title: 'Sole bad quote',
        asis: 'x',
        tobe: 'y',
        impact: 'z',
        items: [],
        evidence: [{ ...braceEv }],
        fix: { kind: 'not_code', asis: '', tobe: '', reason: 'r' },
        authority: { kind: 'inferred', id: 'engineering-judgement', source: validEv },
        trigger: { given: 'g', when: 'w', then: 't' },
        verification: { method: 'inspected', detail: 'd', evidence: [validEv] },
      },
    ],
    recommendation: 'findings',
  };
  canonicalizeCandidate(pktSole, sources, review.units[0]);
  assert.equal(pktSole.findings[0].evidence.length, 1);
  const errs = validatePacket(pktSole, { sources, unit: review.units[0], role: 'technical', requirements: null, items: [], expectedDependencyRefs: [] });
  assert.ok(errs.some((e) => e.includes('quote has no letters or digits')), errs.join('\n'));
});

test('7. semantic concurrency terms and findingClusters merge stock oversell duplicates while keeping disjoint classes apart', () => {
  assert.ok(concepts('Stock read-modify-write has no transaction concurrency guard').has('#concurrency'));
  assert.ok(concepts('Concurrent checkouts can oversell product stock').has('#concurrency'));

  const fA = {
    id: 'B1-technical-F5',
    severity: 'P2',
    category: 'defect',
    title: 'Stock read-modify-write has no transaction concurrency guard',
    asis: 'CheckoutService reads product.getStock() and subtracts quantity with saveAndFlush inside non-atomic update without optimistic lock or atomic DB decrement under load.',
    evidence: [{ kind: 'code', path: 'src/main/java/com/acme/CheckoutService.java', start_line: 82, end_line: 92, quote: 'product.setStock(...)' }],
    fix: { kind: 'not_code', asis: '', tobe: '', reason: 'use atomic update' },
  };
  const fB = {
    id: 'B1_vote-technical-F1',
    severity: 'P2',
    category: 'defect',
    title: 'Concurrent checkouts can oversell product stock',
    asis: 'Two parallel checkout requests observe identical stock count before either commits, driving inventory negative.',
    evidence: [{ kind: 'code', path: 'src/main/java/com/acme/CheckoutService.java', start_line: 85, end_line: 95, quote: 'productRepository.save(product)' }],
    fix: { kind: 'not_code', asis: '', tobe: '', reason: 'use atomic update' },
  };
  const fDisjoint = {
    id: 'T1-technical-F1',
    severity: 'P2',
    category: 'defect',
    title: 'Missing null check on product triggers NullPointerException',
    asis: 'product may be null when dereferenced during stock lookup.',
    evidence: [{ kind: 'code', path: 'src/main/java/com/acme/CheckoutService.java', start_line: 84, end_line: 90, quote: 'product.getStock()' }],
    fix: { kind: 'not_code', asis: '', tobe: '', reason: 'null guard' },
  };

  const clusters = findingClusters([
    { finding: fA, voter: 'B1/technical' },
    { finding: fB, voter: 'B1_vote/technical' },
    { finding: fDisjoint, voter: 'T1/technical' },
  ]);
  const merged = clusters.find((c) => c.members.includes('B1-technical-F5'));
  assert.ok(merged);
  assert.equal(merged.votes, 2);
  assert.ok(merged.members.includes('B1_vote-technical-F1'), `expected B1_vote-technical-F1 to merge with B1-technical-F5: ${JSON.stringify(clusters)}`);
  assert.ok(!merged.members.includes('T1-technical-F1'), 'disjoint NPE finding must remain separate');
});
