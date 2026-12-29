'use strict';

const path = require('node:path');
const { readJsonIfExists, sha256Value } = require('../lib/util');
const { sumUsage } = require('../lib/driver');
const { missingInput } = require('../lib/context-budget');

const count = n => Number.isSafeInteger(n) && n >= 0;
const fields = ['calls', 'repair_calls', 'input_tokens', 'output_tokens', 'cached_input_tokens'];

// The plan is outside the revision folder and can change after validation.
// Never supplement a saved total with rows from a different accounting period.
function stage(dir, expected) {
  if (!expected || !fields.every(k => count(expected[k]))) return null;
  try {
    const groups = readJsonIfExists(path.join(dir, 'receipts.json'), {});
    if (!groups || Array.isArray(groups) || typeof groups !== 'object' ||
        !Object.values(groups).every(Array.isArray)) return null;
    const proof = [];
    const sums = sumUsage(groups);
    if (fields.some(k => expected[k] !== sums[k])) return null;
    const models = new Set();
    let missing = 0, repairs = 0, cacheKnown = true, unattributed = 0, invalid = false;
    for (const rows of Object.values(groups)) {
      for (const row of rows) {
        const u = row.usage;
        if (typeof row.model === 'string' && row.model.trim()) models.add(row.model);
        else unattributed++;
        if ([u?.input_tokens,u?.output_tokens].some(n => n != null && !count(n))) invalid = true;
        const output = row.output_sha256 || row.candidate_sha256;
        if (typeof row.at === 'string' && row.at && typeof output === 'string' && /^[a-f0-9]{64}$/.test(output)) proof.push([row.at, output]);
        if (row.missingInput || missingInput(row) || !count(u?.output_tokens) || row.missing_usage?.includes('output_tokens')) missing++;
        if (!count(u?.cached_input_tokens) || u.cached_input_tokens > u.input_tokens ||
            row.missing_usage?.includes('cached_input_tokens')) cacheKnown = false;
        if (row.mode === 'repair') repairs += (u?.input_tokens || 0) + (u?.output_tokens || 0);
      }
    }
    return { missing, repairs, cacheKnown, models, unattributed, invalid, proof: proof.length === sums.calls ? proof : null };
  } catch {
    return null;
  }
}

function costSnapshot(dir, revision, validation, frozen, identity) {
  const v = validation.usage;
  const plan = stage(path.join(dir, 'plan-work'), v?.plan);
  const review = stage(revision, v);
  return snapshot(validation, frozen, identity, plan, review);
}

function snapshot(validation, frozen, identity, plan, review) {
  const v = validation.usage;
  const total = key => count(v?.[key]) && count(v.plan?.[key]) && count(v[key] + v.plan[key])
    ? v[key] + v.plan[key] : null;
  const input = total('input_tokens'), output = total('output_tokens');
  const reported = input !== null && output !== null && count(input + output) ? input + output : null;
  const missing = plan && review ? plan.missing + review.missing : null;
  const complete = missing === 0 && reported !== null && total('calls') !== null;
  const {context_id, context_digest, frozen_at, ...body} = frozen || {};
  const bound = context_digest && validation.context_digest === context_digest &&
    validation.context_id === context_id && sha256Value(body) === context_digest;
  const inputs = bound && Array.isArray(body.inputs) && body.inputs.length &&
    body.inputs.every(x => x?.id && x.kind && typeof x.sha256 === 'string' && /^[a-f0-9]{64}$/.test(x.sha256));
  return {
    snapshotVersion: 1,
    prKey: identity?.repo && identity.pr ? sha256Value([identity.repo, String(identity.pr)]) : null,
    execution: bound && body.execution ? sha256Value(body.execution) : null,
    inputs: inputs ? sha256Value(body.inputs.map(x => [x.id, x.kind, x.sha256])) : null,
    receipts: complete && plan.proof && review.proof && total('calls') > 0
      ? sha256Value([plan.proof, review.proof]) : null,
    context: validation.context_id, tool: frozen?.tool_sha256 ?? null,
    patch: frozen?.source?.patch_sha256 ?? null, plan: frozen?.plan_sha256 ?? null,
    base: frozen?.source?.base_sha ?? null, head: frozen?.source?.head_sha ?? null,
    model: frozen?.execution?.model ?? null, effort: frozen?.execution?.effort ?? null,
    reviewComplete: validation.complete === true, status: validation.status,
    gaps: validation.gaps?.length ?? null,
    calls: total('calls'), planningCalls: v?.plan?.calls ?? null, repairCalls: total('repair_calls'),
    reportedInput: input, reportedOutput: output, reportedTokens: reported, missingCalls: missing,
    totalTokens: complete ? reported : null,
    cachedInput: complete && plan.cacheKnown && review.cacheKnown ? total('cached_input_tokens') : null,
    repairTokens: complete ? plan.repairs + review.repairs : null,
  };
}

// The Insights rollup uses the same counters as Diagnostics. Keep the
// extra receipt checks local to this view and the exported snapshot stable.
function reviewCostRow(dir, revision, validation, frozen, identity) {
  if (!validation) return {reason:'No saved validation'};
  if (!frozen?.source || !frozen.source.head_sha || !frozen.source.base_sha ||
      frozen.source.head_sha !== identity.head_sha || frozen.source.base_sha !== identity.base_sha)
    return {reason:'Revision does not match this review'};
  if (!Array.isArray(validation.drift) || validation.drift.length) return {reason:'Drift check missing or failed'};
  const plan = stage(path.join(dir, 'plan-work'), validation.usage?.plan);
  const review = stage(revision, validation.usage);
  const s = snapshot(validation, frozen, identity, plan, review);
  if (!s.execution || !s.model) return {reason:'Context does not match validation'};
  if (!plan || !review || s.reportedTokens == null || s.calls == null || plan.invalid || review.invalid)
    return {reason:'Receipts missing or inconsistent'};
  if (!s.calls) return {reason:'No recorded calls'};
  if ([...review.models].some(model => model !== s.model && model !== frozen.execution.judge_model))
    return {reason:'Review model differs from the saved configuration'};
  return {
    kind: identity.local ? 'local' : 'pr', context: s.context,
    complete: s.reviewComplete && s.status === 'EXECUTED_PASS' && Array.isArray(validation.gaps) && s.gaps === 0,
    tokens: s.reportedTokens, calls: s.calls, missing: s.missingCalls,
    unattributed: plan.unattributed + review.unattributed,
  };
}

module.exports = { costSnapshot, reviewCostRow };
