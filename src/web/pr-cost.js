'use strict';

const path = require('node:path');
const { readJsonIfExists, sha256Value } = require('../lib/util');
const { sumUsage, packetRel, STATUS } = require('../lib/driver');
const { missingInput } = require('../lib/context-budget');

const count = n => Number.isSafeInteger(n) && n >= 0;
const knownCache = row => count(row.usage?.cached_input_tokens) &&
  row.usage.cached_input_tokens <= row.usage.input_tokens && !row.missing_usage?.includes('cached_input_tokens');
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
        if (!knownCache(row)) cacheKnown = false;
        if (row.mode === 'repair') repairs += (u?.input_tokens || 0) + (u?.output_tokens || 0);
      }
    }
    return { groups, missing, repairs, cacheKnown, models, unattributed, invalid, proof: proof.length === sums.calls ? proof : null };
  } catch {
    return null;
  }
}

// Keep matched stages readable even when the other receipt file is absent.
// These display fields never complete a snapshot or qualify a comparison.
function stageCost(stage, usage) {
  if (!stage) return null;
  const complete = !stage.invalid && !stage.missing && count(usage.input_tokens + usage.output_tokens);
  return {
    missingCalls: stage.missing,
    cachedInput: complete && stage.cacheKnown ? usage.cached_input_tokens : null,
    repairTokens: complete ? stage.repairs : null,
  };
}

function costDetail(dir, revision, validation, frozen, identity, packets, {stagesOnly = false} = {}) {
  const v = validation.usage;
  const plan = stage(path.join(dir, 'plan-work'), v?.plan);
  const review = stage(revision, v);
  const costStages = { planning:stageCost(plan, v?.plan), review:stageCost(review, v) };
  if (stagesOnly) return { costStages }; // Reviewer sessions have a separate ledger, including preflight.
  const s = snapshot(validation, frozen, identity, plan, review);
  const row = checkedRow(validation, frozen, identity, plan, review, s);
  return {
    costSnapshot: s,
    costStages,
    jobCosts: !row.reason && s.totalTokens != null && packets
      ? jobCosts(validation.jobs, v, review.groups, packets) : null,
  };
}

// A label can span different jobs. Join by the packet's path within this
// revision, then cross-check its label. Keep the JSON export independent.
function jobCosts(jobs, usage, groups, packets) {
  if (!jobs.length) return null;
  const amount = r => r.usage.input_tokens + r.usage.output_tokens;
  const known = new Set();
  const rows = [];
  let other = usage.input_tokens + usage.output_tokens;
  for (const {unit_id, role, status} of jobs) {
    const key = packetRel(unit_id, role);
    if (known.has(key) || !Object.values(STATUS).includes(status)) return null;
    known.add(key);
    const attempts = groups[key] || [];
    if (attempts.some(r => r.label !== unit_id + '-' + role)) return null;
    const tokens = attempts.reduce((n, r) => n + amount(r), 0);
    other -= tokens;

    // A restart can reset the attempt counter or change the execution.
    // Count all calls, but split them only within a single ordered chain.
    const ordered = attempts.every((r, i) =>
      r.attempt === i + 1 && r.execution_generation === attempts[0].execution_generation &&
      typeof r.at === 'string' && Number.isFinite(Date.parse(r.at)) &&
      (!i || Date.parse(r.at) > Date.parse(attempts[i - 1].at)));
    const followup = !ordered ? null : attempts.length ? tokens - amount(attempts[0]) : 0;
    let prior = null;
    if (status === STATUS.PASS) {
      const hash = packets.get(key);
      if (!hash) return null;
      // A proposed candidate, duplicate output or later retry cannot tell us
      // which attempt supplied the result. Keep the job total in that case.
      const matches = attempts.filter(r => r.output_sha256 === hash ||
        r.salvage_outcome?.output_sha256 === hash);
      if (ordered && matches.length === 1 && matches[0] === attempts.at(-1)) prior = tokens - amount(matches[0]);
    }
    const row = {calls:attempts.length, tokens, prior, followup};
    // A restart can obscure call order without changing the recorded amounts.
    if (attempts.length) {
      row.input = attempts.reduce((n,r)=>n+r.usage.input_tokens,0);
      row.cached = attempts.every(knownCache) ?
        attempts.reduce((n,r)=>n+r.usage.cached_input_tokens,0) : null;
    }
    rows.push(row);
  }
  if (Object.keys(groups).some(k => k.startsWith('packets/') && !known.has(k))) return null;
  return {planning:usage.plan.input_tokens + usage.plan.output_tokens, other, rows};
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
function reviewCostRow(dir, revision, validation, frozen, identity, { preview = false } = {}) {
  if (!validation) return {reason:'No saved validation'};
  const plan = stage(path.join(dir, 'plan-work'), validation.usage?.plan);
  const review = stage(revision, validation.usage);
  const s = snapshot(validation, frozen, identity, plan, review);
  const row = checkedRow(validation, frozen, identity, plan, review, s);
  if (!preview) return row;
  if (row.kind !== 'pr' || row.missing || s.totalTokens == null || s.head === s.base ||
      ![s.head,s.base].every(oid => typeof oid === 'string' && /^[a-f0-9]{40}$/.test(oid))) return null;
  return {head:s.head, complete:row.complete, calls:row.calls, input:s.reportedInput,
    cached:s.cachedInput, unattributed:row.unattributed};
}

function checkedRow(validation, frozen, identity, plan, review, s) {
  if (!frozen?.source || !frozen.source.head_sha || !frozen.source.base_sha ||
      frozen.source.head_sha !== identity.head_sha || frozen.source.base_sha !== identity.base_sha)
    return {reason:'Revision does not match this review'};
  if (!Array.isArray(validation.drift) || validation.drift.length) return {reason:'Drift check missing or failed'};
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

module.exports = { costDetail, reviewCostRow };
