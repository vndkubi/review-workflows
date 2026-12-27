'use strict';

const path = require('node:path');
const { readJsonIfExists } = require('../lib/util');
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
    const sums = sumUsage(groups);
    if (fields.some(k => expected[k] !== sums[k])) return null;
    let missing = 0, repairs = 0, cacheKnown = true;
    for (const rows of Object.values(groups)) {
      for (const row of rows) {
        const u = row.usage;
        if (row.missingInput || missingInput(row) || !count(u?.output_tokens) || row.missing_usage?.includes('output_tokens')) missing++;
        if (!count(u?.cached_input_tokens) || u.cached_input_tokens > u.input_tokens ||
            row.missing_usage?.includes('cached_input_tokens')) cacheKnown = false;
        if (row.mode === 'repair') repairs += (u?.input_tokens || 0) + (u?.output_tokens || 0);
      }
    }
    return { missing, repairs, cacheKnown };
  } catch {
    return null;
  }
}

function costSnapshot(dir, revision, validation, frozen) {
  const v = validation.usage;
  const plan = stage(path.join(dir, 'plan-work'), v?.plan);
  const review = stage(revision, v);
  const total = key => count(v?.[key]) && count(v.plan?.[key]) && count(v[key] + v.plan[key])
    ? v[key] + v.plan[key] : null;
  const input = total('input_tokens'), output = total('output_tokens');
  const reported = input !== null && output !== null && count(input + output) ? input + output : null;
  const missing = plan && review ? plan.missing + review.missing : null;
  const complete = missing === 0 && reported !== null && total('calls') !== null;
  return {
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

module.exports = { costSnapshot };
