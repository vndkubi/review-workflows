'use strict';
// Opt-in post-review Solution Advisor (ARW_SOLUTION_ADVISOR=on, default off).
// Runs after validation as a non-blocking lane beside the review verdict
// (same isolation model as refactor.js). Never alters review.schema.json or
// computeOutcome: proposes structured remediation options (minimal_patch,
// refactor, contract_change, design_change), trade-offs, plan steps, and
// follow-up PR guidance per standing defect cluster.
const fs = require('node:fs');
const path = require('node:path');
const { readJsonIfExists, writeJsonAtomic, ensureDir, nowIso } = require('./util');
const { loadContext, revisionDir } = require('./freeze');
const { validateAgainst, outputSchema } = require('./schema');
const { runModelJob, packetRel, STATUS } = require('./driver');
const { makeSources } = require('./validate');
const { SEVERITY_RANK } = require('./cluster');
const prompts = require('./prompts');

function enabled(env = process.env) {
  return env.ARW_SOLUTION_ADVISOR === 'on';
}

// Collect open, standing defect clusters from validated artifacts.
function standingDefectClusters(runDir, validation) {
  if (!validation || validation.status === 'INVALIDATED') return [];
  const dir = revisionDir(runDir, validation.context_id);
  const findings = new Map();
  for (const job of validation.jobs || []) {
    if (job.status !== 'EXECUTED_PASS') continue;
    const packet = readJsonIfExists(path.join(dir, packetRel(job.unit_id, job.role)), null);
    for (const f of (packet && packet.findings) || []) findings.set(f.id, f);
  }
  const byCluster = new Map();
  for (const meta of validation.findings || []) {
    if (meta.state === 'withdrawn' && !meta.withdrawal_overruled) continue;
    const bucket = meta.bucket || (meta.suggestion ? 'suggestion' : 'defect');
    if (bucket !== 'defect') continue;
    const f = findings.get(meta.id);
    if (!f) continue;
    const cid = meta.cluster_id || meta.id;
    const group = byCluster.get(cid) || { cluster_id: cid, severity: meta.severity, findings: [] };
    if (SEVERITY_RANK[meta.severity] < SEVERITY_RANK[group.severity]) group.severity = meta.severity;
    const codeEv = (f.evidence || []).find((e) => e && e.kind === 'code');
    group.findings.push({
      id: f.id,
      severity: meta.severity,
      title: f.title,
      path: codeEv ? `${codeEv.path}:${codeEv.start_line}-${codeEv.end_line}` : null,
      asis: f.asis,
      tobe: f.tobe,
      fix_kind: f.fix ? f.fix.kind : null,
      fix_reason: f.fix ? f.fix.reason : null,
    });
    byCluster.set(cid, group);
  }
  return [...byCluster.values()]
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.cluster_id.localeCompare(b.cluster_id))
    .slice(0, 12);
}

function validateAdvice(candidate, { context, expectedClusters }) {
  const errors = validateAgainst('advisor', candidate);
  if (errors.length) return errors;
  if (candidate.context_digest !== context.context_digest) {
    errors.push(`$.context_digest: must be ${context.context_digest}`);
  }
  const expectedMap = new Map(expectedClusters.map((c) => [c.cluster_id, new Set(c.findings.map((f) => f.id))]));
  const seen = new Set();
  candidate.clusters.forEach((c, i) => {
    const at = `$.clusters[${i}]`;
    if (!expectedMap.has(c.cluster_id)) errors.push(`${at}.cluster_id: unknown cluster "${c.cluster_id}"`);
    if (seen.has(c.cluster_id)) errors.push(`${at}.cluster_id: duplicate cluster "${c.cluster_id}"`);
    seen.add(c.cluster_id);
    const validFids = expectedMap.get(c.cluster_id);
    if (validFids) {
      for (const fid of c.finding_ids) {
        if (!validFids.has(fid)) errors.push(`${at}.finding_ids: "${fid}" does not belong to ${c.cluster_id}`);
      }
    }
    const optIds = new Set(c.options.map((o) => o.id));
    if (optIds.size !== c.options.length) errors.push(`${at}.options: duplicate option id`);
    if (!optIds.has(c.recommended_option_id)) {
      errors.push(`${at}.recommended_option_id: "${c.recommended_option_id}" is not one of [${[...optIds].join(', ')}]`);
    }
  });
  for (const cid of expectedMap.keys()) {
    if (!seen.has(cid)) errors.push(`$.clusters: missing entry for cluster "${cid}"`);
  }
  return errors;
}

async function runSolutionAdvisor({ runDir, validation, executor, models = {}, log = () => {} }) {
  const context = loadContext(runDir);
  const dir = revisionDir(runDir, context.context_id);
  const advisorDir = ensureDir(path.join(dir, 'advisor'));
  const statusFile = path.join(advisorDir, 'status.json');

  const clusters = standingDefectClusters(runDir, validation);
  if (!clusters.length) {
    const record = { status: STATUS.SKIPPED, at: nowIso(), reason: 'no open standing defect clusters', clusters: 0 };
    writeJsonAtomic(statusFile, record);
    return record;
  }

  const receiptsFile = path.join(dir, 'receipts.json');
  const receipts = readJsonIfExists(receiptsFile, {});
  const env = {
    runDir,
    context,
    executor,
    log,
    receipts,
    flushReceipts: () => writeJsonAtomic(receiptsFile, receipts),
    sources: makeSources(runDir, context),
  };

  log(`solution-advisor: analyzing ${clusters.length} standing defect cluster(s)`);
  const res = await runModelJob(env, {
    label: 'solution-advisor',
    outRel: 'advisor/advice.json',
    model: models.judge || models.review,
    effort: models.effort || 'medium',
    outputSchema: outputSchema('advisor'),
    fill: (candidate) => {
      const changes = [];
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return changes;
      if (candidate.schema_version !== '1.0') {
        candidate.schema_version = '1.0';
        changes.push('$.schema_version: filled by runtime');
      }
      if (candidate.context_digest !== context.context_digest) {
        candidate.context_digest = context.context_digest;
        changes.push('$.context_digest: filled by runtime');
      }
      return changes;
    },
    buildPrompt: (repair) => prompts.advisorPrompt(runDir, context, { clusters, repair }),
    validate: (candidate) => validateAdvice(candidate, { context, expectedClusters: clusters }),
  });

  const record = {
    status: res.status,
    at: nowIso(),
    clusters: res.status === STATUS.PASS ? res.value.clusters.length : 0,
    ...(res.errors && res.errors.length ? { reason: res.errors[0] } : {}),
  };
  writeJsonAtomic(statusFile, record);
  return record;
}

function loadAdvice(runDir, context) {
  if (!context) return null;
  const dir = revisionDir(runDir, context.context_id);
  const status = readJsonIfExists(path.join(dir, 'advisor', 'status.json'), null);
  if (!status) return null;
  const advice = readJsonIfExists(path.join(dir, 'advisor', 'advice.json'), null);
  if (status.status !== STATUS.PASS || !advice) {
    return { status: status.status, reason: status.reason || null, clusters: [] };
  }
  const errors = validateAgainst('advisor', advice);
  if (errors.length || advice.context_digest !== context.context_digest) {
    return { status: STATUS.FAIL, reason: errors[0] || 'context_digest mismatch', clusters: [] };
  }
  return { status: STATUS.PASS, reason: null, clusters: advice.clusters || [] };
}

module.exports = {
  enabled,
  standingDefectClusters,
  validateAdvice,
  runSolutionAdvisor,
  loadAdvice,
};
