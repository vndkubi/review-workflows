'use strict';
const fs = require('node:fs');
const path = require('node:path');

function settings(env = process.env) {
  const out = {};
  for (const [name, fallback, choices, min, max] of [["ARW_CONTEXT_GUARD","observe",["observe","enforce"],0,100000000],["ARW_CONTEXT_WINDOW_TOKENS",0,null,0,100000000],["ARW_CONTEXT_MAX_INPUT_TOKENS",0,null,0,100000000],["ARW_CONTEXT_OUTPUT_RESERVE",0,null,0,100000000],["ARW_CONTEXT_OVERHEAD_TOKENS",0,null,0,100000000],["ARW_CONTEXT_SAFETY_PERCENT",20,null,0,99],["ARW_CONTEXT_MAX_RECOVERY",1,null,0,2],["ARW_SEMANTIC_DELIVERY","inline",["inline","compact","hybrid"],0,100000000],["ARW_CONTEXT_SPLIT","off",["off","auto"],0,100000000],["ARW_CONTEXT_SPLIT_MAX_DEPTH",3,null,1,8],["ARW_CONTEXT_SPLIT_MAX_CHILDREN",8,null,2,64]]) {
    const raw = env[name];
    out[name.slice(4).toLowerCase()] = choices ? (choices.includes(raw) ? raw : fallback)
      : (/^\d+$/.test(raw) ? Math.max(min, Math.min(max, Number(raw))) : fallback);
  }
  return out;
}

// Proxy for visible input only. Never infer session occupancy from billed usage.
function measure(prompt, {schema, images, resume, config = settings(), recovery = 0} = {}) {
  const window = config.context_window_tokens;
  const cap = config.context_max_input_tokens;
  const available = window ? Math.max(0, Math.floor(window * (100-config.context_safety_percent)/100)
    - config.context_output_reserve - config.context_overhead_tokens) : null;
  const limit = cap ? Math.min(cap, available ?? cap) : available;
  const bytes = Buffer.byteLength(prompt);
  const schemaBytes = schema ? Buffer.byteLength(JSON.stringify(schema)) : 0;
  const estimate = Math.ceil((bytes + schemaBytes)/3);
  const partial = !!(resume || images?.length);
  const decision = limit != null && estimate > limit ? 'OVERSIZED'
    : !window || partial ? 'UNKNOWN' : estimate >= limit * .85 ? 'WARN' : 'ALLOW';
  return {version:1, window_tokens:window || null, effective_limit:limit, estimated_input_tokens:estimate,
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

async function direct(executor, args, dir, label=args.label) {
  const info = measure(args.prompt);
  event(dir,label,info);
  if (info.blocked) return {ok:false,preflight:true,error_class:'context_overflow'};
  return {...normalize(await executor(args)),context_budget:info};
}
module.exports = {settings,measure,event,normalize,direct};
