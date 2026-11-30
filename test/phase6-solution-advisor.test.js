'use strict';
// Phase 6G TDD: Opt-in post-review Solution Advisor (ARW_SOLUTION_ADVISOR=on),
// schema validation, non-blocking execution, and report.md rendering.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { tmpDir, makeRepo } = require('./helpers');
const { freezeContext, revisionDir } = require('../src/lib/freeze');
const { writeJsonAtomic, ensureDir } = require('../src/lib/util');
const { enabled, standingDefectClusters, runSolutionAdvisor, loadAdvice } = require('../src/lib/solution-advisor');
const { renderReport } = require('../src/lib/report');
const { STATUS } = require('../src/lib/driver');

test('6G: enabled() defaults to off and activates only for ARW_SOLUTION_ADVISOR=on', () => {
  assert.equal(enabled({}), false);
  assert.equal(enabled({ ARW_SOLUTION_ADVISOR: 'off' }), false);
  assert.equal(enabled({ ARW_SOLUTION_ADVISOR: 'on' }), true);
});

test('6G: runSolutionAdvisor validates options, persists advice, and renders into report.md without altering verdict', async () => {
  const repo = makeRepo();
  const runDir = tmpDir('arw-advisor-');
  const review = { units: [], required_coverage: [] };
  writeJsonAtomic(path.join(runDir, 'run.json'), { schema_version: '1.0', kind: 'pr-review', identity: { repo: 'acme/pay-svc', pr: 12, head_sha: repo.head }, review, phases: {} });
  const ctx = freezeContext({
    runDir,
    checkout: repo.dir,
    base: repo.base,
    head: repo.head,
    changed: [{ status: 'M', path: 'src/pay.js' }],
    reviewable: ['src/pay.js'],
    patch: '',
    review,
    inputs: [],
  });
  const revDir = revisionDir(runDir, ctx.context_id);
  ensureDir(path.join(revDir, 'packets', 'technical'));
  writeJsonAtomic(path.join(revDir, 'packets', 'technical', 'T1.json'), {
    findings: [
      {
        id: 'T1-technical-F1',
        severity: 'P1',
        category: 'defect',
        confidence: 'LIKELY',
        title: 'Duplicate charge on retry without idempotency key',
        asis: 'Retry creates a second payment row.',
        tobe: 'Enforce unique idempotency key per request.',
        impact: 'Double billing on client retry.',
        authority: { kind: 'inferred', id: 'engineering-judgement' },
        trigger: { given: 'timeout after commit', when: 'client retries', then: 'charged twice' },
        fix: { kind: 'code_change', asis: 'insertPayment(req)', tobe: 'upsertPaymentByKey(req.key, req)', reason: 'Deduplicate retries' },
        evidence: [{ kind: 'code', path: 'src/pay.js', start_line: 1, end_line: 1, quote: 'insertPayment(req)' }],
      },
    ],
  });

  const validation = {
    context_id: ctx.context_id,
    context_digest: ctx.context_digest,
    status: 'EXECUTED_PASS',
    complete: true,
    recommendation: 'request_changes',
    gaps: [],
    warnings: [],
    items: [],
    checks: [],
    impacts: [],
    leads: [],
    clusters: [{ cluster_id: 'C1', members: ['T1-technical-F1'] }],
    jobs: [{ unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS', errors: [] }],
    findings: [
      {
        id: 'T1-technical-F1',
        severity: 'P1',
        state: 'stands',
        bucket: 'defect',
        label: 'SUSPECTED',
        evidence_level: 'L1',
        votes: 1,
        cluster_id: 'C1',
      },
    ],
    synthesis: null,
    usage: { calls: 1, repair_calls: 0, input_tokens: 100, cached_input_tokens: 0, output_tokens: 50, plan: { calls: 0, input_tokens: 0, output_tokens: 0 } },
    human_gate: { recorded: 'NOT_RECORDED', bound_to_current_context: false },
  };

  const clusters = standingDefectClusters(runDir, validation);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].cluster_id, 'C1');

  const executor = async () => ({
    ok: true,
    output: JSON.stringify({
      schema_version: '1.0',
      context_digest: ctx.context_digest,
      clusters: [
        {
          cluster_id: 'C1',
          finding_ids: ['T1-technical-F1'],
          options: [
            {
              id: 'opt-1',
              kind: 'minimal_patch',
              summary: 'Guard insert with a unique index and handle duplicate key error',
              effort: 'low',
              risk: 'low',
              tradeoffs: 'Minimal diff, requires DB migration for unique constraint.',
            },
            {
              id: 'opt-2',
              kind: 'design_change',
              summary: 'Introduce an outbox + idempotency ledger table shared across payment endpoints',
              effort: 'high',
              risk: 'medium',
              tradeoffs: 'Clean long-term architecture, too broad for a hotfix PR.',
            },
          ],
          recommended_option_id: 'opt-1',
          rationale: 'Stops duplicate charges immediately with low regression risk.',
          plan_steps: [
            'Add unique constraint on (tenant_id, idempotency_key)',
            'Map unique violation to existing payment response',
            'Add retry integration test',
          ],
          follow_up_pr: 'Consider opt-2 shared idempotency middleware in a follow-up PR.',
        },
      ],
    }),
    exit_code: 0,
    elapsed_ms: 30,
    usage: { input_tokens: 200, output_tokens: 120 },
  });

  const rec = await runSolutionAdvisor({ runDir, validation, executor, log: () => {} });
  assert.equal(rec.status, STATUS.PASS);
  assert.equal(rec.clusters, 1);

  const loaded = loadAdvice(runDir, ctx);
  assert.equal(loaded.status, STATUS.PASS);
  assert.equal(loaded.clusters[0].recommended_option_id, 'opt-1');

  const md = renderReport(runDir, validation, { repo: 'acme/pay-svc', pr: 12, title: 'Fix billing', head_sha: repo.head });
  assert.match(md, /## Solution advisor/);
  assert.match(md, /minimal_patch/);
  assert.match(md, /design_change/);
  assert.match(md, /Add unique constraint on \(tenant_id, idempotency_key\)/);
  assert.match(md, /Consider opt-2 shared idempotency middleware/);
});
