'use strict';
// Advisory only. Never reserve calls, mutate the schedule or waive checks.
function forecast(jobs,receipts,limits) {
  const required=jobs.filter(j=>j.required);
  const calls=required.length;
  const used=receipts.reduce((n,r)=>n+(r.usage?.input_tokens||0),0);
  const unknown=receipts.some(r=>!Number.isSafeInteger(r.usage?.input_tokens) || r.usage.input_tokens<0);
  const availableCalls=limits.calls?Math.max(0,limits.calls-receipts.length):null;
  const availableTokens=limits.input&&!unknown?Math.max(0,limits.input-used):null;
  const estimated=required.reduce((n,j)=>n+(j.estimate||0),0);
  const risk=(availableCalls!=null && availableCalls<calls)||(availableTokens!=null && availableTokens<estimated);
  return {version:1,minimum_packet_calls:calls,estimated_input:estimated,
    children:required.filter(j=>j.child).length,seams:required.filter(j=>j.seam).length,
    remaining_calls:availableCalls,remaining_input:availableTokens,
    possible_repairs:calls*limits.repairs,partial:true,
    status:risk?'BUDGET_AT_RISK':(unknown||required.some(j=>j.estimate==null))?'UNKNOWN':'LOWER_BOUND'};
}

// No correspondence between CLI cumulative counters and exact request tokens.
// Require an explicit, locally calibrated tokenizer. Unknown models stay on the
// conservative legacy fallback. No network and no implicit model substitution.
function estimate(text,model) {
  const fallback=Math.ceil(Buffer.byteLength(text)/3);
  if (!model) return {tokens:fallback,method:'utf8-bytes/3',calibration:'UNKNOWN'};
  const encode=localEncoder(model);
  if (!encode) return {tokens:fallback,method:'utf8-bytes/3',calibration:'UNKNOWN'};
  try {
    const n=encode(text);
    return {tokens:Math.max(n,fallback),method:'max(local,utf8-bytes/3)',local_tokens:n,calibration:'LOCAL'};
  } catch {return {tokens:fallback,method:'utf8-bytes/3',calibration:'UNKNOWN'};}
}
const encoders=new Map();
function localEncoder(model) {
  if (!encoders.has(model)) {
    let fn=null;
    try {
      const enc=require('js-tiktoken').encodingForModel(model);
      fn=s=>enc.encode(s,[],[]).length;
    } catch { /* optional offline dependency */ }
    encoders.set(model,fn);
  }
  return encoders.get(model);
}
module.exports={forecast,estimate,localEncoder};
