'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo, sh, write } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-flow-runs-');

const git = require('../src/lib/git');
const { readJson, writeJsonAtomic } = require('../src/lib/util');
const { parsePatch } = require('../src/lib/patch');
const { analyzeImpact } = require('../src/lib/impact');
const { buildFlowSpines, renderFlowSpines } = require('../src/lib/flow-spine');
const { attachAndBuildFlowUnits } = require('../src/lib/plan');
const { scanStructuralLeads } = require('../src/lib/structural-leads');
const { freezeContext, revisionDir } = require('../src/lib/freeze');
const { makeSources } = require('../src/lib/validate');
const { isPreExisting, changedLinesByPath } = require('../src/lib/outcome');
const { buildReview } = require('../src/lib/publish');
const { verifyArtifacts } = require('../src/lib/artifacts');
const { runBatch, finish } = require('../src/lib/driver');
const prompts = require('../src/lib/prompts');

function quoteOf(filePath, lines, pattern, revision) {
  const idx = lines.findIndex((l) => l.includes(pattern));
  assert.ok(idx >= 0, `pattern not found in ${filePath}: ${pattern}`);
  const ev = { kind: 'code', path: filePath, start_line: idx + 1, end_line: idx + 1, quote: lines[idx] };
  if (revision) ev.revision = revision;
  return ev;
}

test('Full-flow spine builder traces Spring entry -> changed -> sinks + siblings, caps fan-out, attaches F1, and keeps causal/deleted findings as PR-caused', () => {
  const dir = tmpDir('arw-spring-flow-');
  sh(dir, ['init', '-q', '-b', 'main']);

  const controller = `package com.acme;

import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;

@RequestMapping("/api/orders")
public class OrderController {
    private final OrderService orderService = new OrderService();

    @PreAuthorize("hasRole('USER')")
    @PostMapping("/charge")
    public void chargeOrder(String orderId) {
        orderService.processCharge(orderId);
    }

    @PostMapping("/retry")
    public void retryOrder(String orderId) {
        orderService.processRetry(orderId);
    }
}
`;

  const service = `package com.acme;

import org.springframework.transaction.annotation.Transactional;

public class OrderService {
    private final LedgerValidator ledgerValidator = new LedgerValidator();
    private final LedgerRepository ledgerRepository = new LedgerRepository();
    private final OutboxPublisher outboxPublisher = new OutboxPublisher();

    @Transactional
    public void processCharge(String orderId) {
        ledgerValidator.validateCharge(orderId);
        ledgerRepository.save(orderId);
        outboxPublisher.publish(orderId);
    }

    public void processRetry(String orderId) {
        ledgerRepository.save(orderId);
    }
}
`;

  const validatorBase = `package com.acme;

public class LedgerValidator {
    public void validateCharge(String orderId) {
        if (orderId == null) {
            throw new IllegalArgumentException("missing orderId");
        }
    }
}
`;

  const validatorHead = `package com.acme;

public class LedgerValidator {
    public void validateCharge(String orderId) {
        // validation temporarily relaxed
    }
}
`;

  const repoClass = `package com.acme;

public class LedgerRepository {
    public void save(String id) {}
}
`;

  const outboxClass = `package com.acme;

public class OutboxPublisher {
    public void publish(String id) {}
}
`;

  write(dir, 'src/main/java/com/acme/OrderController.java', controller);
  write(dir, 'src/main/java/com/acme/OrderService.java', service);
  write(dir, 'src/main/java/com/acme/LedgerValidator.java', validatorBase);
  write(dir, 'src/main/java/com/acme/LedgerRepository.java', repoClass);
  write(dir, 'src/main/java/com/acme/OutboxPublisher.java', outboxClass);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = sh(dir, ['rev-parse', 'HEAD']);

  write(dir, 'src/main/java/com/acme/LedgerValidator.java', validatorHead);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'relax validator check']);
  const head = sh(dir, ['rev-parse', 'HEAD']);

  const patch = git.diffPatch(dir, base, head);
  const parsed = parsePatch(patch);
  let indexes = [];
  const impact = analyzeImpact({ cwd: dir, base, parsed, onIndexes: (list) => { indexes = list; } });

  const flowData = buildFlowSpines({ cwd: dir, head, impact, indexes, parsed, maxEntrypoints: 5 });
  assert.equal(flowData.fanout_capped, false);
  assert.equal(flowData.flows.length, 1);

  const flow = flowData.flows[0];
  assert.equal(flow.entrypoint.kind, 'HTTP');
  assert.equal(flow.entrypoint.label, 'HTTP POST /api/orders/charge');
  assert.ok(flow.entrypoint.tags.includes('auth'), 'controller should detect @PreAuthorize as auth tag');
  assert.ok(flow.chain.some((n) => n.symbol.includes('processCharge') && n.tags.includes('tx')), 'service should carry tx tag');
  assert.ok(flow.chain.some((n) => n.symbol.includes('validateCharge') && n.changed), 'changed validator should be marked changed');
  assert.ok(flow.sinks.some((s) => s.kind === 'DB-write'), 'DB-write sink must be detected');
  assert.ok(flow.sinks.some((s) => s.kind === 'Event/Outbox'), 'Event/Outbox sink must be detected');
  assert.ok(flow.siblings.some((s) => s.label.includes('/api/orders/retry')), 'sibling endpoint /retry must be listed');
  assert.equal(flow.crosses_outside_diff, true);

  const rendered = renderFlowSpines(flowData);
  assert.match(rendered, /Execution flow spines \(entry -> changed -> sink\)/);
  assert.match(rendered, /HTTP POST \/api\/orders\/charge/);
  assert.ok(rendered.length <= 2500);

  // Use the single-controller head commit for F1 unit + prompt + pre-existing verification
  const units = [
    {
      id: 'T1',
      kind: 'technical',
      desc: 'Validator change',
      covers: ['file:src/main/java/com/acme/LedgerValidator.java'],
      depends_on: [],
      required: true,
      roles: ['technical'],
      checks: [],
      impacts: [],
      leads: [],
    },
  ];
  const flowAttached = attachAndBuildFlowUnits(units, flowData, { env: { ARW_FULL_FLOW: 'auto' } });
  assert.equal(flowAttached.added, 1, 'cross-diff flow must spawn F1 under ARW_FULL_FLOW=auto');
  assert.ok(units[0].flows && units[0].flows.length === 1, 'T1 should also carry attached flow spine');
  const f1 = units.find((u) => u.id === 'F1');
  assert.ok(f1 && f1.kind === 'flow');
  assert.deepEqual(f1.depends_on, ['T1']);
  assert.ok(f1.covers.includes('file:src/main/java/com/acme/OrderController.java'));
  assert.ok(f1.covers.includes('file:src/main/java/com/acme/LedgerValidator.java'));

  // Build context and inspect F1 prompt
  const runDir = tmpDir('arw-flow-ctx-');
  const context = freezeContext({
    runDir,
    checkout: dir,
    base,
    head,
    changed: git.changedFiles(dir, base, head),
    reviewable: ['src/main/java/com/acme/LedgerValidator.java'],
    patch,
    review: { units, required_coverage: f1.covers, mode: 'multi-agent' },
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });
  const f1Prompt = prompts.packetPrompt(runDir, context, {
    unit: f1,
    role: 'technical',
    dependencyRefs: [{ unit_id: 'T1', role: 'technical', path: 'packets/technical/T1.json', sha256: 'a'.repeat(64) }],
    packetPaths: ['/tmp/T1.json'],
    inlineSchema: false,
  });
  assert.match(f1Prompt, /^JOB: full-flow packet for unit F1, role technical\./m);
  assert.match(f1Prompt, /FULL-FLOW REVIEW MANDATE:/);
  assert.match(f1Prompt, /FLOW-1 \[HTTP POST \/api\/orders\/charge\]/);

  // isPreExisting: guard deletion (revision: base) AND cross-file causal finding (changed + unchanged entrypoint) must be PR-caused (false)!
  const sources = makeSources(runDir, context);
  const changedMap = changedLinesByPath(patch);
  const valBaseLines = validatorBase.split('\n');
  const ctrlLines = controller.split('\n');
  const deletedGuardFinding = {
    evidence: [quoteOf('src/main/java/com/acme/LedgerValidator.java', valBaseLines, 'if (orderId == null)', 'base')],
  };
  assert.equal(isPreExisting(deletedGuardFinding, { changedMap, sources }), false, 'deleted base guard line must NOT be dismissed as pre-existing');

  const valHeadLines = validatorHead.split('\n');
  const causalFinding = {
    evidence: [
      quoteOf('src/main/java/com/acme/LedgerValidator.java', valHeadLines, 'validation temporarily relaxed'),
      quoteOf('src/main/java/com/acme/OrderController.java', ctrlLines, 'orderService.processCharge(orderId);'),
    ],
  };
  assert.equal(isPreExisting(causalFinding, { changedMap, sources }), false, 'finding linking changed code and unchanged entrypoint must NOT be dismissed as pre-existing');

  const pureUnchangedFinding = {
    evidence: [quoteOf('src/main/java/com/acme/OrderController.java', ctrlLines, 'orderService.processRetry(orderId);')],
  };
  assert.equal(isPreExisting(pureUnchangedFinding, { changedMap, sources }), true, 'finding strictly on unchanged code with zero changed evidence stays pre-existing');

  // publish.js caps Pre-existing section to ARW_PREEXISTING_MIN_SEVERITY (default P2)
  const pubRunDir = tmpDir('arw-pub-cap-');
  const pubReview = { units: [{ ...units[0], flows: undefined }], required_coverage: ['file:src/main/java/com/acme/LedgerValidator.java'], mode: 'multi-agent' };
  const pubCtx = freezeContext({
    runDir: pubRunDir,
    checkout: dir,
    base,
    head,
    changed: git.changedFiles(dir, base, head),
    reviewable: ['src/main/java/com/acme/LedgerValidator.java'],
    patch,
    review: pubReview,
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });
  writeJsonAtomic(path.join(pubRunDir, 'run.json'), {
    identity: { repo: 'acme/flow', pr: 1, base_sha: base, head_sha: head, title: 'flow test' },
    phases: {},
    review: pubReview,
  });
  const valEv = quoteOf('src/main/java/com/acme/LedgerValidator.java', valHeadLines, 'validation temporarily relaxed');
  const evCharge = quoteOf('src/main/java/com/acme/OrderController.java', ctrlLines, 'chargeOrder');
  const evRetry = quoteOf('src/main/java/com/acme/OrderController.java', ctrlLines, 'retryOrder');
  const evClass = quoteOf('src/main/java/com/acme/OrderController.java', ctrlLines, 'OrderController');
  writeJsonAtomic(path.join(revisionDir(pubRunDir, pubCtx.context_id), 'packets', 'technical', 'T1.json'), {
    schema_version: '1.0',
    context_digest: pubCtx.context_digest,
    unit_id: 'T1',
    role: 'technical',
    summary: 'pre-existing items',
    dependency_refs: [],
    coverage: [{ id: 'file:src/main/java/com/acme/LedgerValidator.java', disposition: 'reviewed', evidence: [valEv], note: 'ok' }],
    item_verdicts: [],
    viewpoint_verdicts: [],
    impact_verdicts: [],
    lead_verdicts: [],
    findings: [
      { id: 'T1-technical-F1', severity: 'P2', category: 'defect', confidence: 'LIKELY', title: 'P2 preexisting auth issue', asis: 'no auth', tobe: 'add auth', impact: 'high', items: [], evidence: [evCharge], fix: { kind: 'not_code', asis: '', tobe: '', reason: 'add role check' }, authority: { kind: 'inferred', id: 'engineering-judgement', source: evCharge }, trigger: { given: 'caller', when: 'charge', then: 'allowed' }, verification: { method: 'inspected', detail: 'checked controller', evidence: [evCharge] } },
      { id: 'T1-technical-F2', severity: 'P3', category: 'defect', confidence: 'LIKELY', title: 'P3 minor preexisting note', asis: 'no check', tobe: 'check arg', impact: 'low', items: [], evidence: [evRetry], fix: { kind: 'not_code', asis: '', tobe: '', reason: 'minor' }, authority: { kind: 'inferred', id: 'engineering-judgement', source: evRetry }, trigger: { given: 'caller', when: 'retry', then: 'minor' }, verification: { method: 'inspected', detail: 'checked controller', evidence: [evRetry] } },
      { id: 'T1-technical-F3', severity: 'P4', category: 'defect', confidence: 'LIKELY', title: 'P4 nit preexisting note', asis: 'nit', tobe: 'clean', impact: 'tiny', items: [], evidence: [evClass], fix: { kind: 'not_code', asis: '', tobe: '', reason: 'nit' }, authority: { kind: 'inferred', id: 'engineering-judgement', source: evClass }, trigger: { given: 'any', when: 'any', then: 'nit' }, verification: { method: 'inspected', detail: 'checked controller', evidence: [evClass] } },
    ],
    recommendation: 'findings',
  });
  finish(pubRunDir);
  const published = buildReview(pubRunDir);
  assert.match(published.body, /P2 preexisting auth issue/);
  assert.doesNotMatch(published.body, /P3 minor preexisting note/);
  assert.doesNotMatch(published.body, /P4 nit preexisting note/);
  assert.match(published.body, /\(\+2 lower-severity pre-existing item\(s\) omitted; see report\.md\)/);

  // Fan-out guard test: 6 endpoints calling LedgerValidator.validateCharge exceeds cap=5
  let manyCtrl = `package com.acme;\nimport org.springframework.web.bind.annotation.PostMapping;\npublic class ManyController {\n  private final LedgerValidator ledgerValidator = new LedgerValidator();\n`;
  for (let i = 1; i <= 6; i += 1) {
    manyCtrl += `  @PostMapping("/ep${i}") public void ep${i}(String id) { ledgerValidator.validateCharge(id); }\n`;
  }
  manyCtrl += `}\n`;
  write(dir, 'src/main/java/com/acme/ManyController.java', manyCtrl);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'add many endpoints']);
  const headMany = sh(dir, ['rev-parse', 'HEAD']);
  const patchMany = git.diffPatch(dir, base, headMany);
  const parsedMany = parsePatch(patchMany);
  let idxMany = [];
  const impactMany = analyzeImpact({ cwd: dir, base, parsed: parsedMany, onIndexes: (list) => { idxMany = list; } });
  const cappedData = buildFlowSpines({ cwd: dir, head: headMany, impact: impactMany, indexes: idxMany, parsed: parsedMany, maxEntrypoints: 5 });
  assert.equal(cappedData.fanout_capped, true, 'fan-out > 5 entrypoints must cap');
  assert.equal(cappedData.flows.length, 0);
  assert.match(renderFlowSpines(cappedData), /Flow expansion capped/);
});

test('Zero-token structural leads Wave 3 detects semantic-arg-mismatch, spring-tx-self-call, and py-optional-attr without false positives', () => {
  const dir = tmpDir('arw-wave3-leads-');
  sh(dir, ['init', '-q', '-b', 'main']);

  write(dir, 'src/UserAppService.java', 'package com.acme;\npublic class UserAppService {}\n');
  write(dir, 'src/TxClassLevelService.java', 'package com.acme;\npublic class TxClassLevelService {}\n');
  write(dir, 'billing/profile.py', 'def stub(): pass\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = sh(dir, ['rev-parse', 'HEAD']);

  const javaBad = `package com.acme;
import org.springframework.scheduling.annotation.Async;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

public class UserAppService {
    private UserRepo repo;
    private OtherService otherService;

    public void create(Req req, Order order) {
        repo.findById(req.getName());
        repo.findById(req.getUserId());
        repo.findByName(order.getId());
        repo.findByName(order.getName());
        this.saveLedger();
        this.runAsyncJob();
        otherService.saveExternal();
    }

    @Transactional
    public void saveLedger() {}

    @Async
    public void runAsyncJob() {}
}
`;

  const javaCleanClassTx = `package com.acme;
import org.springframework.transaction.annotation.Transactional;

@Transactional
public class TxClassLevelService {
    public void outer() {
        innerTx();
    }

    @Transactional
    public void innerTx() {}
}
`;

  const pyMixed = `from typing import Optional

def get_user_email(user: Optional[object], payload: dict) -> str:
    profile = payload.get("profile")
    a = user.email
    b = profile.city
    if user is not None:
        c = user.email
    return c if user is not None else a
`;

  write(dir, 'src/UserAppService.java', javaBad);
  write(dir, 'src/TxClassLevelService.java', javaCleanClassTx);
  write(dir, 'billing/profile.py', pyMixed);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'wave3 cases']);
  const head = sh(dir, ['rev-parse', 'HEAD']);

  const parsed = parsePatch(git.diffPatch(dir, base, head));
  const leads = scanStructuralLeads({ checkout: dir, head, parsed });

  const semHits = leads.filter((l) => l.rule === 'arw.struct.semantic-arg-mismatch');
  assert.equal(semHits.length, 2, `expected exactly 2 semantic-arg-mismatch hits, got ${JSON.stringify(semHits)}`);
  assert.ok(semHits.some((h) => h.message.includes('findById')));
  assert.ok(semHits.some((h) => h.message.includes('findByName')));

  const txHits = leads.filter((l) => l.rule === 'arw.struct.spring-tx-self-call');
  assert.equal(txHits.length, 2, `expected 2 self-call hits (saveLedger + runAsyncJob), zero on TxClassLevelService, got ${JSON.stringify(txHits)}`);
  assert.equal(txHits.some((h) => h.path.includes('TxClassLevelService')), false, 'class-level @Transactional same-class call must NOT fire');

  const pyHits = leads.filter((l) => l.rule === 'arw.struct.py-optional-attr');
  assert.equal(pyHits.length, 2, `expected 2 py-optional-attr hits (unguarded user.email and profile.city, not guarded branch), got ${JSON.stringify(pyHits)}`);
});

test('Shuffled 2-pass hotspot voting runs parallel W1 vote job in reversed file order and promotes matching defect to CORROBORATED', async () => {
  const repo = makeRepo();
  const runDir = tmpDir('arw-vote-run-');
  const ORDER = 'src/main/java/com/acme/OrderService.java';
  const CTRL = 'src/main/java/com/acme/CheckoutController.java';
  const FEES = 'billing/fees.py';
  const patch = git.diffPatch(repo.dir, repo.base, repo.head);

  const b1 = {
    id: 'B1',
    kind: 'business',
    desc: 'Order + Controller',
    covers: [`file:${ORDER}`, `file:${CTRL}`],
    depends_on: [],
    required: true,
    effort_boost: true,
    risk: 500,
    roles: ['technical'],
    status: 'NOT_RUN',
  };
  const t1 = {
    id: 'T1',
    kind: 'technical',
    desc: 'Fees',
    covers: [`file:${FEES}`],
    depends_on: [],
    required: true,
    risk: 100,
    roles: ['technical'],
    status: 'NOT_RUN',
  };
  const review = { units: [b1, t1], required_coverage: [`file:${ORDER}`, `file:${CTRL}`, `file:${FEES}`], mode: 'multi-agent' };
  const context = freezeContext({
    runDir,
    checkout: repo.dir,
    base: repo.base,
    head: repo.head,
    changed: git.changedFiles(repo.dir, repo.base, repo.head),
    reviewable: [ORDER, CTRL, FEES],
    patch,
    review,
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });
  writeJsonAtomic(path.join(runDir, 'run.json'), {
    identity: { repo: 'acme/vote', pr: 9, base_sha: repo.base, head_sha: repo.head, title: 'vote' },
    phases: {},
    review,
  });

  const orderLines = fs.readFileSync(path.join(repo.dir, ORDER), 'utf8').split('\n');
  const ctrlLines = fs.readFileSync(path.join(repo.dir, CTRL), 'utf8').split('\n');
  const feesLines = fs.readFileSync(path.join(repo.dir, FEES), 'utf8').split('\n');
  const orderEv = quoteOf(ORDER, orderLines, 'total.compareTo(THRESHOLD) > 0');
  const ctrlEv = quoteOf(CTRL, ctrlLines, 'orders.discount');
  const feesEv = quoteOf(FEES, feesLines, 'if days > 30:');

  let votePromptSeen = null;
  const executor = async (opts) => {
    const p = opts.prompt;
    const usage = { input_tokens: 50, cached_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 0 };
    const ok = (obj) => ({
      ok: true, output: JSON.stringify(obj), exit_code: 0, elapsed_ms: 5, usage, turns: 1, commands: 0,
      error_class: null, error_message: null, model: 'fake', prompt_bytes: p.length,
    });
    if (p.includes('JOB: red-team rebuttal of finding')) {
      const m = p.match(/JOB: red-team rebuttal of finding (\S+)\./);
      const fid = m[1];
      return ok({
        schema_version: '1.0',
        context_digest: context.context_digest,
        finding_id: fid,
        finding_sha256: 'b'.repeat(64),
        role: 'red-team',
        verdict: 'FINDING_STANDS',
        defense_attempted: 'checked CheckoutController.quote caller',
        reason: 'Threshold check uses > instead of >= in OrderService discount helper.',
        evidence: [ctrlEv],
      });
    }
    const jm = p.match(/^JOB:\s+\S+\s+packet for unit\s+(\S+),\s+role\s+(\S+)\./m);
    assert.ok(jm, `unexpected prompt: ${p.slice(0, 200)}`);
    const unitId = jm[1];
    const role = jm[2];
    if (unitId === 'B1_vote') {
      votePromptSeen = p;
      return ok({
        schema_version: '1.0',
        context_digest: context.context_digest,
        unit_id: 'B1_vote',
        role,
        summary: 'reversed vote pass',
        dependency_refs: [],
        coverage: [{ id: 'viewpoint:B1_vote', disposition: 'reviewed', evidence: [ctrlEv], note: 'checked' }],
        item_verdicts: [],
        viewpoint_verdicts: [],
        impact_verdicts: [],
        lead_verdicts: [],
        findings: [
          {
            id: 'B1_vote-technical-F1',
            severity: 'P2',
            category: 'defect',
            confidence: 'LIKELY',
            title: 'Boundary excludes exact threshold 1000000',
            asis: 'uses > 0 instead of >= 0',
            tobe: 'uses >= 0',
            impact: 'exact 1M orders miss discount',
            items: [],
            evidence: [orderEv],
            fix: { kind: 'code_change', asis: orderEv.quote, tobe: '        if (member && total.compareTo(THRESHOLD) >= 0) {', reason: 'include boundary' },
            authority: { kind: 'inferred', id: 'engineering-judgement', source: orderEv },
            trigger: { given: 'total=1000000', when: 'discount()', then: 'returns 0' },
            verification: { method: 'inspected', detail: 'checked OrderService.java', evidence: [orderEv] },
          },
        ],
        recommendation: 'findings',
      });
    }
    if (unitId === 'B1') {
      return ok({
        schema_version: '1.0',
        context_digest: context.context_digest,
        unit_id: 'B1',
        role,
        summary: 'primary pass',
        dependency_refs: [],
        coverage: [
          { id: `file:${ORDER}`, disposition: 'reviewed', evidence: [orderEv], note: 'ok' },
          { id: `file:${CTRL}`, disposition: 'reviewed', evidence: [ctrlEv], note: 'ok' },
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
            title: 'Boundary excludes exact threshold 1000000',
            asis: 'uses > 0',
            tobe: 'uses >= 0',
            impact: 'exact threshold missed',
            items: [],
            evidence: [orderEv],
            fix: { kind: 'code_change', asis: orderEv.quote, tobe: '        if (member && total.compareTo(THRESHOLD) >= 0) {', reason: 'include boundary' },
            authority: { kind: 'inferred', id: 'engineering-judgement', source: orderEv },
            trigger: { given: 'total=1000000', when: 'discount()', then: 'returns 0' },
            verification: { method: 'inspected', detail: 'checked OrderService.java', evidence: [orderEv] },
          },
        ],
        recommendation: 'findings',
      });
    }
    return ok({
      schema_version: '1.0',
      context_digest: context.context_digest,
      unit_id: 'T1',
      role,
      summary: 'clean',
      dependency_refs: [],
      coverage: [{ id: `file:${FEES}`, disposition: 'reviewed', evidence: [feesEv], note: 'ok' }],
      item_verdicts: [],
      viewpoint_verdicts: [],
      impact_verdicts: [],
      lead_verdicts: [],
      findings: [],
      recommendation: 'no_findings',
    });
  };

  const prev = process.env.ARW_HOTSPOT_VOTE;
  process.env.ARW_HOTSPOT_VOTE = 'on';
  try {
    const val = await runBatch({ runDir, executor, workers: 3, skipSynthesis: true });
    assert.equal(val.status, 'EXECUTED_PASS', JSON.stringify(val.gaps));
    assert.ok(votePromptSeen, 'B1_vote must run in W1 when ARW_HOTSPOT_VOTE=on');
    assert.match(votePromptSeen, /HOTSPOT INDEPENDENT VOTE \(B1_vote\)/);
    assert.match(votePromptSeen, new RegExp(`${CTRL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')},\\s*${ORDER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'vote files must be in reversed order');
    const b1Finding = val.findings.find((f) => f.id === 'B1-technical-F1');
    assert.ok(b1Finding, 'B1-technical-F1 must be present in validation');
    assert.ok(b1Finding.votes >= 2, `expected cluster votes >= 2, got ${b1Finding.votes}`);
    assert.equal(b1Finding.corroborated, true);
    assert.equal(b1Finding.trust_tier, 'CORROBORATED');
    const runDoc = readJson(path.join(runDir, 'run.json'));
    assert.doesNotThrow(() => verifyArtifacts(runDir, val, runDoc));
  } finally {
    if (prev === undefined) delete process.env.ARW_HOTSPOT_VOTE;
    else process.env.ARW_HOTSPOT_VOTE = prev;
  }
});
