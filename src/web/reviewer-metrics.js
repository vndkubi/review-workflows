'use strict';
const path = require('node:path');
const {missingInput} = require('../lib/context-budget');
const {readJsonIfExists, readJson, sha256Value, sha256} = require('../lib/util');

// One source for Progress, Cost and the session header. Receipts are a
// subset of this ledger (e.g. preflight has no packet receipt).
function reviewerMetrics(dir, active = false, finishedAt) {
  const read = key => readJsonIfExists(path.join(dir, key + '.json'));
  const session = read('session');
  if (!session) return null;
  const result = read('result');
  const end = result?.at || finishedAt;
  const ledger = read('ledger');
  const calls = ledger?.calls || [];
  const {inputFloor,reservation} = require('../lib/reviewer-session');
  const floor = session.inputBudget ? inputFloor(calls) : 0;
  const metrics = {workers:session.workers,calls:calls.length, maxCalls:session.maxCalls, inputBudget:session.inputBudget,
    remaining_ms:active && !end && session.workUntil ? Math.max(0,session.workUntil-Date.now()) : null,
    inflight:0, missing_usage:0, tokens_in:0, tokens_out:0, cached:0, reserved_input:0, sampled_input:0,
    exhausted:ledger?.exhausted || [], stop:ledger?.stop, eta_ms:null,
    elapsed_ms: Math.max(0, (end ? Date.parse(end) : active ? Date.now() : NaN) - Date.parse(session.started)) || 0};
  if(session.study) {
    metrics.study=session.study;
    const id=read('review/context')?.context_id;
    if(typeof id==='string' && /^[a-f0-9]+$/.test(id))
      metrics.repairs=require('../lib/reviewer-study').repairMetrics(read('review/revisions/'+id+'/receipts'));
    metrics.runningLabels=active&&!end?calls.filter(c=>c.status==='reserved').map(c=>c.label):[];
  }
  // The legacy cached subtotal defaults to zero even for omitted counters.
  // Only display a rate when every completed call supplied its own count.
  const count = n => Number.isSafeInteger(n) && n >= 0;
  metrics.cacheKnown = calls.length > 0;
  for (const row of calls) {
    const usage = row.usage;
    if (row.status === 'reserved' || row.missingInput || row.missing_usage?.length ||
        missingInput(row) || !count(usage.output_tokens) ||
        !count(usage.cached_input_tokens) || usage.cached_input_tokens > usage.input_tokens)
      metrics.cacheKnown = false;
    // This is only the unreported portion. Never add a sample to a
    // completed turn, or count it twice with the pending estimate.
    if (row.missingInput || !Number.isSafeInteger(row.usage?.input_tokens)) {
      metrics.sampled_input += Math.max(0,(row.sampledInput || 0) - (row.usage?.input_tokens || 0));
    }
    if (row.status === 'reserved' && active && !end) {
      metrics.inflight++;
      metrics.reserved_input += reservation(row, floor);
      continue;
    }
    if (row.missingInput || row.missing_usage?.length || !Number.isSafeInteger(row.usage?.input_tokens) || !Number.isSafeInteger(row.usage?.output_tokens)) metrics.missing_usage++;
    metrics.tokens_in += row.usage?.input_tokens || 0;
    metrics.tokens_out += row.usage?.output_tokens || 0;
    metrics.cached += row.usage?.cached_input_tokens || 0;
  }
  if (!count(metrics.tokens_in) || !count(metrics.cached)) metrics.cacheKnown = false;
  return metrics;
}

// The current session binds the previous result, which binds its ledger.
// That result does not bind the previous session. Stop after one hop.
function priorUsage(dir, receipt) {
  const id = receipt?.continuedFrom;
  if (!/^[a-f0-9]{32}$/.test(id) || id === receipt.id) return null;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  try {
    const pointer = readJson(path.join(dir, '../../current.json'));
    const session = readJson(path.join(dir, 'session.json'));
    const result = readJson(path.join(dir, 'result.json'));
    if (pointer.id !== path.basename(dir) || pointer.id !== receipt.id ||
        pointer.session !== sha256Value(session) || pointer.result !== sha256Value(result) ||
        session.id !== pointer.id || result.id !== pointer.id || result.continuedFrom !== id ||
        session.continueFrom !== id || session.parent?.id !== id ||
        result.previousCalls !== receipt.previousCalls || session.parent.calls !== result.previousCalls) return null;
    const parent = path.join(dir, '..', id);
    const prior = readJson(path.join(parent, 'result.json'));
    const earlier = prior.previousCalls ?? 0;
    if (prior.id !== id || sha256Value(prior) !== session.parent.result || !prior.progress?.ledger ||
        !count(earlier) || !count(prior.calls) || !count(result.previousCalls) ||
        prior.calls + earlier !== result.previousCalls) return null;
    const bytes = require('node:fs').readFileSync(path.join(parent, 'ledger.json'));
    if (sha256(bytes) !== prior.progress.ledger) return null;
    const {calls} = JSON.parse(bytes);
    if (!Array.isArray(calls) || calls.length !== prior.calls) return null;
    let input = 0, output = 0, missing = 0;
    for (const row of calls) {
      const usage = row?.usage;
      if (row?.status === 'reserved' || row?.missingInput || row?.missing_usage?.length ||
          !count(usage?.input_tokens) || !count(usage?.output_tokens)) {
        missing++;
        continue;
      }
      input += usage.input_tokens;
      output += usage.output_tokens;
    }
    if (!count(input) || !count(output)) return null;
    return {calls:prior.calls,missing,input,output,earlier};
  } catch {
    // Unavailable history must not hide the current review.
    return null;
  }
}

module.exports = {reviewerMetrics,priorUsage};
