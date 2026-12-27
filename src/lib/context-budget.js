'use strict';
const fs = require('node:fs');
const path = require('node:path');

// A provider may initialize counters before it receives usage. Older
// executors can report a total without the optional turn diagnostics.
function missingInput(receipt) {
  const n = receipt.usage?.input_tokens;
  if (!Number.isSafeInteger(n) || n < 0 || receipt.missing_usage?.includes('input_tokens')) return true;
  if (receipt.turns !== undefined && (!Number.isSafeInteger(receipt.turns) || receipt.turns < 1)) return true;
  const events = receipt.usage_events;
  if (!events) return false;
  return !Number.isSafeInteger(events.completed) || events.completed < 1 ||
    events.started > events.completed || events.reported !== events.completed;
}

function settings(env = process.env) {
  const out = {};
  for (const {key:name,default:def,options:choices,range} of require('./settings').ENV_SETTINGS) {
    if (!/^(ARW_CONTEXT_(GUARD|WINDOW_TOKENS|MAX_INPUT_TOKENS|OUTPUT_RESERVE|OVERHEAD_TOKENS|SAFETY_PERCENT|MAX_RECOVERY|SPLIT(_MAX_DEPTH|_MAX_CHILDREN)?)|ARW_SEMANTIC_(DELIVERY|PRESENTATION)|ARW_(COVERAGE_EVIDENCE|CONTEXT_TELEMETRY|SPLIT_PLANNER|SEMANTIC_INDEX|TOKEN_ESTIMATOR|BUDGET_FORECAST|SEAM_BATCHING|SEMANTIC_SELECTION|PROMPT_PREFIX|SPLIT_REUSE))$/.test(name)) continue;
    const fallback=choices ? def : Number(def);
    const [min,max]=range || [];
    const raw = env[name];
    out[name.slice(4).toLowerCase()] = choices ? (choices.includes(raw) ? raw : fallback)
      : (/^\d+$/.test(raw) ? Math.max(min, Math.min(max, Number(raw))) : fallback);
  }
  return out;
}

// Proxy for visible input only. Never infer session occupancy from billed usage.
function measure(prompt, {model, schema, images, resume, config = settings(), recovery = 0} = {}) {
  const window = config.context_window_tokens;
  const cap = config.context_max_input_tokens;
  const available = window ? Math.max(0, Math.floor(window * (100-config.context_safety_percent)/100)
    - config.context_output_reserve - config.context_overhead_tokens) : null;
  const limit = cap ? Math.min(cap, available ?? cap) : available;
  const bytes = Buffer.byteLength(prompt);
  const schemaBytes = schema ? Buffer.byteLength(JSON.stringify(schema)) : 0;
  const estimate = Math.ceil((bytes + schemaBytes)/3);
  // Shadow calibration only. A tokenizer is not necessarily the provider's
  // encoding and cannot relax admission or change the frozen schedule.
  const calibration=config.token_estimator==='calibrated'
    ? require('./context-forecast').estimate(prompt+(schema?JSON.stringify(schema):''),model) : null;
  const partial = !!(resume || images?.length);
  const decision = limit != null && estimate > limit ? 'OVERSIZED'
    : !window || partial ? 'UNKNOWN' : estimate >= limit * .85 ? 'WARN' : 'ALLOW';
  return {version:1, ...(calibration?{calibration}:{}), window_tokens:window || null, effective_limit:limit, estimated_input_tokens:estimate,
    prompt_bytes:bytes, schema_bytes:schemaBytes, estimator:'utf8-bytes/3', partial, peak_context_tokens:null,
    decision, recovery_attempt:recovery, blocked:config.context_guard === 'enforce' && decision === 'OVERSIZED'};
}

function event(dir, label, info, log = ()=>{}) {
  if (info.decision === 'ALLOW') return;
  if (dir) fs.appendFileSync(path.join(dir,'context-events.jsonl'), JSON.stringify({at:new Date().toISOString(),label,...info})+'\n');
  log('[context] '+label+' '+info.decision+' estimated='+info.estimated_input_tokens+' limit='+(info.effective_limit ?? 'unknown'));
}

function normalize(res) {
  if (!res.ok && (!res.error_class || ['error','config'].includes(res.error_class)) &&
      require('./codex').classifyError([res.error?.code,res.error_code,res.error_message,res.error?.message].join(' ')) === 'context_overflow')
    return {...res, error_class:'context_overflow'};
  return res;
}

async function execute(executor,args) {
  try {
    return normalize(await executor(require('./payment-data').paymentRequest(args)));
  } catch (err) {
    const res=normalize({ok:false,error_code:err?.code || err?.error?.code,error_message:err?.message,usage:null});
    if (res.error_class!=='context_overflow') throw err;
    return res;
  }
}

async function direct(executor, args, dir, label=args.label) {
  const info = measure(args.prompt,{model:args.model});
  event(dir,label,info);
  if (info.blocked) return {ok:false,preflight:true,error_class:'context_overflow'};
  return {...await execute(executor,args),context_budget:info};
}
module.exports = {missingInput,settings,measure,event,execute,direct};
