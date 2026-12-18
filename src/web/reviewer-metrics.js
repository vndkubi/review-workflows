'use strict';
const path = require('node:path');
const {readJsonIfExists} = require('../lib/util');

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
  for (const row of calls) {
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
  return metrics;
}

module.exports = {reviewerMetrics};
