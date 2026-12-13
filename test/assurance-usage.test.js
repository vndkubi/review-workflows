'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {summarize}=require('../scripts/assurance-usage');

test('telemetry counts attempts and separates missing data from zero',()=>{
  const a={stage:'spec',usage:{input_tokens:12,output_tokens:1,cached_input_tokens:9},elapsed_ms:22};
  const b={stage:'spec',mode:'repair',usage:{input_tokens:10,output_tokens:0,cached_input_tokens:0},elapsed_ms:23};
  const stats=summarize([a,b,{stage:'analysis'}]);
  assert.equal(stats.total.calls,3);
  assert.equal(stats.total.repairs,1);
  assert.equal(stats.total.missing_usage,1);
  assert.equal(stats.total.input_tokens,null);
  assert.equal(stats.stages.spec.input_tokens,22);
  assert.equal(stats.stages.spec.cached_input_tokens,9);
  assert.equal(stats.stages.spec.summed_model_ms,45);
});
