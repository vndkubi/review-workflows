'use strict';
// Executor-supplied context samples must reflect actual occupancy. A completed
// turn may include multiple requests and is deliberately kept separate.
function telemetry(res) {
  const count=x=>Number.isSafeInteger(x)&&x>=0?x:null;
  const samples=Array.isArray(res.context_samples)?res.context_samples.filter(x=>count(x)!==null):[];
  return {peak_context_tokens:samples.length?samples.reduce((a,b)=>Math.max(a,b)):null,
    context_samples:samples.length,cumulative_input:count(res.usage?.input_tokens),
    cached_input:count(res.usage?.cached_input_tokens),max_turn_input:count(res.max_turn_input),
    compactions:count(res.compactions)};
}
module.exports={telemetry};
