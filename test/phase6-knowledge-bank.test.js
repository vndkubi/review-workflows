'use strict';
// Phase 6D TDD: Curated repository knowledge bank (kb.js), 0-token run
// distillation (knowledge.js), {status, path} normalization, withdrawn/rejected
// exclusion, non-citable orientation label, and carry-over VOLATILE stability.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo } = require('./helpers');
const { normalizeChangedPaths, loadCuratedKb, renderKbOrientation } = require('../src/lib/kb');
const { distillRun, loadKnowledge } = require('../src/lib/knowledge');
const { freezeContext, revisionDir } = require('../src/lib/freeze');
const { writeJsonAtomic, ensureDir } = require('../src/lib/util');

test('6D: normalizeChangedPaths handles both string paths and {status, path} objects without [object Object]', () => {
  const mixed = [
    { status: 'M', path: 'src/billing/refund.js' },
    { status: 'A', path: 'src\\payments\\ledger.java' },
    'src/common/util.js',
    null,
    {},
  ];
  assert.deepEqual(normalizeChangedPaths(mixed), [
    'src/billing/refund.js',
    'src/payments/ledger.java',
    'src/common/util.js',
  ]);
});

test('6D: loadCuratedKb + renderKbOrientation matches {status, path} objects against globs and labels block non-citable', () => {
  const projectsRoot = tmpDir('arw-proj-kb-');
  const kbDir = path.join(projectsRoot, 'acme', 'pay-svc', 'kb');
  fs.mkdirSync(kbDir, { recursive: true });
  fs.writeFileSync(
    path.join(kbDir, 'billing.md'),
    '---\ntopic: Billing Ledger\npaths: src/billing/**, src/payments/*.java\n---\nEvery refund must be idempotent by transaction_id.\n',
  );
  fs.writeFileSync(
    path.join(kbDir, 'unrelated.md'),
    '---\ntopic: UI Theme\npaths: web/css/**\n---\nUse dark mode tokens.\n',
  );
  fs.writeFileSync(
    path.join(kbDir, 'kb.json'),
    JSON.stringify({ entries: [{ topic: 'Global Auth', paths: [], summary: 'All endpoints require tenant scoping.', invariants: ['Never skip tenant_id filter'] }] }),
  );

  const entries = loadCuratedKb('acme/pay-svc', { projectsRoot });
  assert.equal(entries.length, 3);

  const rendered = renderKbOrientation({
    repo: 'acme/pay-svc',
    changedFiles: [{ status: 'M', path: 'src/billing/refund.js' }],
    projectsRoot,
  });
  assert.match(rendered, /PRODUCT KNOWLEDGE BANK/);
  assert.match(rendered, /NEVER cite this block as authority or evidence/i);
  assert.match(rendered, /Billing Ledger/);
  assert.match(rendered, /Global Auth/);
  assert.doesNotMatch(rendered, /UI Theme/);
});

test('6D: distillRun extracts standing defects, call chains, and result codes while excluding withdrawn findings', () => {
  const repo = makeRepo();
  const runDir = tmpDir('arw-distill-');
  const knowledgeDir = tmpDir('arw-know-');
  const ctx = freezeContext({
    runDir,
    checkout: repo.dir,
    base: repo.base,
    head: repo.head,
    changed: [{ status: 'M', path: 'src/pay.js' }],
    reviewable: ['src/pay.js'],
    patch: '',
    review: { units: [], required_coverage: [] },
    inputs: [],
  });
  const revDir = revisionDir(runDir, ctx.context_id);
  ensureDir(path.join(revDir, 'packets', 'technical'));
  writeJsonAtomic(path.join(revDir, 'packets', 'technical', 'T1.json'), {
    findings: [
      {
        id: 'T1-technical-F1',
        severity: 'P2',
        category: 'defect',
        title: 'Missing PAY_IDEMPOTENCY_CONFLICT handling on duplicate refund',
        asis: 'Duplicate refund returns 500 instead of PAY_IDEMPOTENCY_CONFLICT',
        tobe: 'Return PAY_IDEMPOTENCY_CONFLICT',
        authority: { kind: 'inferred', id: 'engineering-judgement' },
        evidence: [{ kind: 'code', path: 'src/pay.js', start_line: 1, end_line: 2, quote: 'x' }],
      },
      {
        id: 'T1-technical-F2',
        severity: 'P2',
        category: 'defect',
        title: 'Withdrawn bogus issue',
        asis: 'Withdrawn',
        tobe: 'Nothing',
        authority: { kind: 'inferred', id: 'engineering-judgement' },
        evidence: [{ kind: 'code', path: 'src/pay.js', start_line: 3, end_line: 4, quote: 'y' }],
      },
    ],
  });
  writeJsonAtomic(path.join(runDir, 'static.json'), {
    impact: {
      edges: [
        { from: { path: 'src/api.js', symbol: 'handleRefund' }, to: { path: 'src/pay.js', symbol: 'refund' }, confidence: 'resolved' },
        { from: { path: 'src/noise.js', symbol: 'other' }, to: { path: 'src/pay.js', symbol: 'refund' }, confidence: 'name-only' },
      ],
    },
  });

  const validation = {
    context_id: ctx.context_id,
    status: 'EXECUTED_PASS',
    jobs: [{ unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS' }],
    findings: [
      { id: 'T1-technical-F1', severity: 'P2', state: 'stands', bucket: 'defect' },
      { id: 'T1-technical-F2', severity: 'P2', state: 'withdrawn', bucket: 'defect' },
    ],
  };

  const distilled = distillRun({
    runDir,
    validation,
    identity: { repo: 'acme/pay-svc', pr: 7, head_sha: repo.head },
    knowledgeDir,
  });
  assert.ok(distilled);
  assert.equal(distilled.runs_distilled, 1);
  assert.equal(distilled.defect_hotspots['src/pay.js'].count, 1);
  assert.equal(distilled.domain_rules.length, 1);
  assert.match(distilled.domain_rules[0].title, /PAY_IDEMPOTENCY_CONFLICT/);
  assert.ok(distilled.result_codes.includes('PAY_IDEMPOTENCY_CONFLICT'));
  assert.equal(distilled.call_chains.length, 1);
  assert.equal(distilled.call_chains[0].from_symbol, 'handleRefund');

  const reloaded = loadKnowledge('acme/pay-svc', { knowledgeDir });
  assert.equal(reloaded.runs_distilled, 1);

  const rendered = renderKbOrientation({
    repo: 'acme/pay-svc',
    changedFiles: [{ status: 'M', path: 'src/pay.js' }],
    distilled: reloaded,
    projectsRoot: tmpDir('arw-empty-proj-'),
  });
  assert.match(rendered, /Distilled Repository Memory/);
  assert.match(rendered, /PAY_IDEMPOTENCY_CONFLICT/);
  assert.match(rendered, /handleRefund/);
});
