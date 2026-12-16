'use strict';
// Runs inside an isolated child process spawned by `src/lib/demo.js` with a
// scrubbed environment (isolated ARW_RUNS_DIR, ARW_WT_DIR, ARW_REPOS_FILE,
// ARW_ENV_FILE, ARW_EVAL_DIR; no host credentials or custom executor).
// Builds a real synthetic Git repository and executes the real `reviewPr()`
// pipeline with an internal deterministic scripted executor so validation,
// clustering, rebuttals, synthesis, computeOutcome(), and report rendering
// all run genuinely.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { reviewPr } = require('./pr-review');
const { gateState } = require('./runs');
const { revisionDir } = require('./freeze');
const { effectiveAliases } = require('./outcome');
const { parseArgs, readJsonIfExists } = require('./util');

function git(cwd, args) {
  const hooksDir = process.env.ARW_DEMO_HOOKS_DIR || path.join(cwd, '.git-empty-hooks');
  const isolatedArgs = [
    '-c', 'commit.gpgsign=false',
    '-c', 'tag.gpgsign=false',
    '-c', 'core.autocrlf=false',
    '-c', `core.hooksPath=${hooksDir}`,
    ...args,
  ];
  return execFileSync('git', isolatedArgs, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_AUTHOR_NAME: 'ARW Demo',
      GIT_AUTHOR_EMAIL: 'demo@arw.local',
      GIT_COMMITTER_NAME: 'ARW Demo',
      GIT_COMMITTER_EMAIL: 'demo@arw.local',
    },
  });
}

function buildSyntheticRepo(repoDir) {
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  git(repoDir, ['init', '-q']);
  git(repoDir, ['config', 'user.name', 'ARW Demo']);
  git(repoDir, ['config', 'user.email', 'demo@arw.local']);

  const billingBase = [
    'function chargeInvoice(gateway, invoice) {',
    '  return gateway.charge(invoice.id, invoice.totalCents);',
    '}',
    '',
    'function guardRefund(amountCents) {',
    '  if (amountCents <= 0) throw new Error("refund amount must be positive");',
    '  return amountCents;',
    '}',
    '',
    'module.exports = { chargeInvoice, guardRefund };',
    '',
  ].join('\n');

  const auditBase = [
    'function recordAudit(store, event) {',
    '  return store.append({ type: event.type, at: Date.now() });',
    '}',
    'module.exports = { recordAudit };',
    '',
  ].join('\n');

  fs.writeFileSync(path.join(repoDir, 'src', 'billing.js'), billingBase, 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'audit.js'), auditBase, 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-q', '-m', 'base: initial billing and audit services']);
  const base = git(repoDir, ['rev-parse', 'HEAD']).trim();

  const billingHead = [
    'function chargeInvoice(gateway, invoice) {',
    '  // Retry loop sends duplicate charge without passing an idempotency key.',
    '  for (let attempt = 0; attempt < 3; attempt += 1) {',
    '    const res = gateway.charge(invoice.id, invoice.totalCents);',
    '    if (res && res.ok) return res;',
    '  }',
    '  throw new Error("charge failed after retries");',
    '}',
    '',
    'function refundAmount(gateway, invoiceId, amountCents) {',
    '  const safeAmount = guardRefund(amountCents);',
    '  return gateway.refund(invoiceId, safeAmount);',
    '}',
    '',
    'function guardRefund(amountCents) {',
    '  if (amountCents <= 0) throw new Error("refund amount must be positive");',
    '  return amountCents;',
    '}',
    '',
    'module.exports = { chargeInvoice, refundAmount, guardRefund };',
    '',
  ].join('\n');

  const auditHead = [
    'function recordAudit(store, event, retentionDays) {',
    '  return store.append({ type: event.type, retentionDays, at: Date.now() });',
    '}',
    'module.exports = { recordAudit };',
    '',
  ].join('\n');

  fs.writeFileSync(path.join(repoDir, 'src', 'billing.js'), billingHead, 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'audit.js'), auditHead, 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-q', '-m', 'feat: retry billing charges, add refunds, and tag audit retention']);
  const head = git(repoDir, ['rev-parse', 'HEAD']).trim();

  return { base, head, billingLines: billingHead.split('\n'), auditLines: auditHead.split('\n') };
}

function makeDemoExecutor(billingLines) {
  const lineEv = (file, lineNo) => ({
    kind: 'code',
    path: file,
    start_line: lineNo,
    end_line: lineNo,
    quote: billingLines[lineNo - 1].trim(),
  });
  const spanEv = (file, start, end) => ({
    kind: 'code',
    path: file,
    start_line: start,
    end_line: end,
    quote: billingLines.slice(start - 1, end).join('\n'),
  });

  function okResult(obj, prompt) {
    const output = JSON.stringify(obj);
    return {
      ok: true,
      output,
      exit_code: 0,
      elapsed_ms: 5,
      usage: { input_tokens: Math.ceil(prompt.length / 4), cached_input_tokens: 0, output_tokens: Math.ceil(output.length / 4), reasoning_output_tokens: 0 },
      turns: 1,
      commands: 0,
      error_class: null,
      error_message: null,
      model: 'demo-synthetic',
      prompt_bytes: prompt.length,
    };
  }

  function viewpointVerdictsFromPrompt(prompt) {
    const m = prompt.match(/^VIEWPOINT CHECKS \(required\): give exactly one viewpoint_verdicts entry for each of (.*?) \(text/m);
    if (!m) return [];
    return m[1].split(', ').map((viewpoint) => ({
      viewpoint,
      verdict: 'cannot_determine',
      evidence: [],
      note: 'synthetic demo walkthrough',
    }));
  }

  function coverageIdsForUnit(unit) {
    return require('./validate').coverageIds(unit);
  }

  return async function demoExecutor(opts) {
    fs.mkdirSync(opts.attemptDir, { recursive: true });
    const p = opts.prompt;

    if (p.startsWith('You are a read-only planner')) {
      return okResult({
        schema_version: '1.0',
        hypotheses: [],
        units: [
          { id: 'T1', kind: 'technical', desc: 'Billing retries and refund validation', files: ['src/billing.js'], items: [] },
          { id: 'T2', kind: 'technical', desc: 'Billing retries and audit retention metadata', files: ['src/billing.js', 'src/audit.js'], items: [] },
        ],
        gaps: [],
        notes: 'Synthetic demo plan creating two independent voters on billing retries and an unverified audit retention boundary.',
      }, p);
    }

    if (p.includes('JOB: coordinator synthesis.')) {
      const digest = p.match(/context_digest: ([a-f0-9]{64})/)?.[1] || '0'.repeat(64);
      const recMatch = p.match(/recommendation computed by the runtime \(copy it\): "([^"]+)"/);
      const clustersMatch = p.match(/^duplicate_clusters .*?: (\[[\s\S]*?\])$/m);
      const clusters = clustersMatch ? JSON.parse(clustersMatch[1]) : [];
      const aliases = [];
      let canonId = 'T1-technical-F1';
      for (const cl of clusters) {
        const members = Array.isArray(cl.members) ? cl.members : [];
        if (members.length >= 2) {
          const canon = cl.canonical_id || members.find((id) => id.startsWith('T1-technical-')) || members[0];
          canonId = canon;
          for (const dup of members) {
            if (dup !== canon) {
              aliases.push({
                id: dup,
                duplicate_of: canon,
                reason: 'Both T1 and T2 independently reported the same missing idempotency key in chargeInvoice()',
              });
            }
          }
        }
      }
      return okResult({
        schema_version: '1.0',
        context_digest: digest,
        role: 'coordinator',
        packet_refs: [],
        aliases,
        overview: [
          {
            flow: 'Invoice charge retries and refunds',
            change: 'chargeInvoice() retries gateway.charge() without an idempotency key (corroborated across T1 and T2); refundAmount() already delegates validation to guardRefund() (withdrawn by red-team).',
            finding_ids: [canonId],
            evidence: [spanEv('src/billing.js', 3, 6)],
          },
        ],
        unverified: ['file:src/audit.js'],
        recommendation: recMatch ? recMatch[1] : 'changes_requested',
      }, p);
    }

    if (p.includes('JOB: red-team rebuttal')) {
      const digest = p.match(/context_digest: ([a-f0-9]{64})/)?.[1] || '0'.repeat(64);
      const claim = JSON.parse(p.match(/^FINDING \(blind mode .*?\): (\{[\s\S]*?^\})/m)[1]);
      const fSha = (p.match(/FINDING SHA256: ([a-f0-9]{64})/) || [])[1] || '0'.repeat(64);

      if (claim.title.toLowerCase().includes('refund')) {
        // Withdraw F3 with verbatim counter-evidence proving guardRefund() rejects non-positive amounts
        return okResult({
          schema_version: '1.0',
          context_digest: digest,
          finding_id: claim.id,
          finding_sha256: fSha,
          role: 'red-team',
          verdict: 'FINDING_WITHDRAWN',
          defense_attempted: '[GATES reachable=no pr_introduced=no in_repo_contract=yes concrete_harm=no] checked guardRefund() called directly by refundAmount()',
          reason: 'refundAmount() calls guardRefund(amountCents), which throws whenever amountCents <= 0 before invoking gateway.refund().',
          evidence: [spanEv('src/billing.js', 15, 18)],
        }, p);
      }

      // F1 stands with independent verbatim quote proving retries throw without tracking an idempotency key
      return okResult({
        schema_version: '1.0',
        context_digest: digest,
        finding_id: claim.id,
        finding_sha256: fSha,
        role: 'red-team',
        verdict: 'FINDING_STANDS',
        defense_attempted: '[GATES reachable=yes pr_introduced=yes in_repo_contract=yes concrete_harm=yes] checked chargeInvoice() and module exports for any idempotency key or deduplication guard',
        reason: 'chargeInvoice() retries gateway.charge(invoice.id, invoice.totalCents) up to 3 times with no idempotency key; a timeout after gateway commit causes duplicate billing.',
        evidence: [lineEv('src/billing.js', 7)],
      }, p);
    }

    if (p.includes('JOB: ')) {
      const digest = p.match(/context_digest: ([a-f0-9]{64})/)?.[1] || '0'.repeat(64);
      const unit = JSON.parse(p.match(/^UNIT: (.*)$/m)[1]);
      const role = p.match(/^JOB: .* role (business|technical)\.$/m)[1];
      const isHunt = Boolean(unit.hunt || unit.kind === 'viewpoint' || unit.id === 'V0');
      const covIds = isHunt ? [`viewpoint:${unit.id}`] : coverageIdsForUnit(unit);
      const chargeEv = spanEv('src/billing.js', 3, 6);
      const refundEv = spanEv('src/billing.js', 10, 13);
      const coverage = covIds.map((id) => {
        if (id === 'file:src/audit.js') {
          return {
            id,
            disposition: 'unverified',
            evidence: [],
            note: 'External retention scheduler configuration is outside this repository snapshot; retentionDays bounds could not be verified.',
          };
        }
        return {
          id,
          disposition: 'reviewed',
          evidence: [lineEv('src/billing.js', 1)],
          note: isHunt ? 'Free-review pass over billing diff' : 'Inspected chargeInvoice and refundAmount',
        };
      });

      const dupFinding = {
        id: `${unit.id}-${role}-F1`,
        severity: 'P2',
        confidence: 'LIKELY',
        title: 'Retry loop in chargeInvoice sends duplicate charges without an idempotency key',
        asis: 'chargeInvoice() retries gateway.charge(invoice.id, invoice.totalCents) up to 3 times without passing an idempotency key.',
        tobe: 'Generate a stable idempotency key per invoice charge attempt and pass it to gateway.charge() across retries.',
        trigger: { given: 'a gateway call succeeds remotely but times out before returning res.ok', when: 'chargeInvoice() retries the loop', then: 'the customer is billed multiple times for the same invoice' },
        impact: 'Direct duplicate customer charges and billing reconciliation failures.',
        evidence: [chargeEv],
        fix: {
          kind: 'code_change',
          asis: 'const res = gateway.charge(invoice.id, invoice.totalCents);',
          tobe: 'const res = gateway.charge(invoice.id, invoice.totalCents, { idempotencyKey: `inv-${invoice.id}` });',
          reason: 'Ensure retries of the same invoice charge are deduplicated by the payment gateway.',
        },
        verification: { method: 'inspected', detail: 'Verified retry loop passes only invoice.id and totalCents.', evidence: [] },
        authority: { kind: 'inferred', id: 'engineering-judgement', source: chargeEv },
        items: [],
      };

      const isSeam = unit.kind === 'seam';
      const findings = isSeam ? [] : [dupFinding];
      if (!isHunt && !isSeam && unit.id === 'T1' && role === 'technical') {
        findings.push({
          id: `${unit.id}-${role}-F2`,
          severity: 'P2',
          confidence: 'LIKELY',
          title: 'refundAmount may allow negative refund amounts',
          asis: 'refundAmount() passes amountCents to gateway.refund() without checking for negative inputs inline.',
          tobe: 'Reject negative or zero refund amounts before calling gateway.refund().',
          trigger: { given: 'amountCents <= 0', when: 'refundAmount() is called', then: 'gateway.refund() could credit a negative amount' },
          impact: 'Incorrect billing ledger adjustments.',
          evidence: [refundEv],
          fix: {
            kind: 'code_change',
            asis: 'const safeAmount = guardRefund(amountCents);',
            tobe: 'if (amountCents <= 0) throw new Error("invalid refund");\nconst safeAmount = guardRefund(amountCents);',
            reason: 'Validate refund amount before calling the payment gateway.',
          },
          verification: { method: 'inspected', detail: 'Inspected refundAmount() body.', evidence: [] },
          authority: { kind: 'inferred', id: 'engineering-judgement', source: refundEv },
          items: [],
        });
      }

      return okResult({
        schema_version: '1.0',
        context_digest: digest,
        unit_id: unit.id,
        role,
        summary: `Reviewed billing changes (${unit.id}/${role}).`,
        dependency_refs: [],
        coverage,
        item_verdicts: [],
        viewpoint_verdicts: viewpointVerdictsFromPrompt(p),
        impact_verdicts: [],
        findings,
        recommendation: findings.length ? 'findings' : 'no_findings',
      }, p);
    }

    throw new Error(`demo executor: unexpected prompt ${p.slice(0, 80)}`);
  };
}

async function run() {
  const args = parseArgs(process.argv.slice(2), ['noServe', 'noOpen']);
  const demoDir = path.resolve(String(args.demoDir || process.cwd()));
  const repoDir = path.join(demoDir, 'demo-repo');
  const { base, head, billingLines } = buildSyntheticRepo(repoDir);

  const executor = makeDemoExecutor(billingLines);
  const res = await reviewPr({
    repo: 'demo/billing-service',
    pr: 1,
    prIntent: false,
    executor,
    models: {
      plan: 'demo-synthetic',
      review: 'demo-synthetic',
      hunt: null,
      judge: 'demo-synthetic',
      requirements: 'demo-synthetic',
      audit: 'demo-synthetic',
      analysis: 'demo-synthetic',
      effort: 'demo',
    },
    workers: 2,
    prepared: {
      info: {
        title: 'Add bulk invoice retries, refunds, and audit retention',
        body: 'Synthetic ARW demo PR showcasing verified findings, duplicate clustering, rebuttal withdrawal, and explicit coverage gaps.',
        headRefName: 'feat/billing-retries',
        baseRefName: 'main',
        url: null,
      },
      checkout: repoDir,
      source: repoDir,
      head,
      base,
      local: { mode: 'range', branch: 'feat/billing-retries', base: 'main', dir: repoDir },
    },
    log: () => {},
  });

  const v = res.validation;
  const g = gateState(res.runDir, 'REVIEW');
  const prId = path.basename(res.runDir);
  const revDir = revisionDir(res.runDir, v.context_id);
  const synthPacket = v.synthesis && v.synthesis.valid ? readJsonIfExists(path.join(revDir, 'synthesis.json')) : null;
  const aliases = effectiveAliases(synthPacket, v.findings || []);
  const aliasedIds = new Set(aliases.map((a) => a.id));
  const openFindings = (v.findings || []).filter((f) => f.state !== 'withdrawn' && !aliasedIds.has(f.id));
  const withdrawnFindings = (v.findings || []).filter((f) => f.state === 'withdrawn');
  const meta = {
    demo_dir: demoDir,
    runs_dir: process.env.ARW_RUNS_DIR,
    repo_dir: repoDir,
    pr_id: prId,
    status: v.status,
    recommendation: v.recommendation,
    complete: v.complete,
    gate_approved: g.decision === 'approved',
    open_findings: openFindings.length,
    duplicate_aliases: aliases.length,
    withdrawn_findings: withdrawnFindings.length,
    coverage_gaps: (v.gaps || []).length,
    report: res.report,
  };

  if (args.noServe) {
    process.stdout.write(JSON.stringify(meta, null, 2) + '\n');
    return 0;
  }

  const { startDashboard } = require('../web/server');
  const port = args.port == null ? 8787 : Number(args.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid --port "${args.port}" (expected integer 0..65535)`);
  }
  const server = await startDashboard({ port, open: !args.noOpen, demoMode: true });
  const actualPort = server.address().port;
  process.stdout.write(JSON.stringify({ ...meta, url: `http://127.0.0.1:${actualPort}/#/pr/${encodeURIComponent(prId)}` }, null, 2) + '\n');
  return new Promise(() => {});
}

if (require.main === module) {
  run().then(
    (code) => process.exit(code || 0),
    (err) => {
      console.error(`demo-runner error: ${err.message}`);
      process.exit(2);
    },
  );
}
