'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {tmpDir} = require('./helpers');
const {sha256Value, sha256File, writeJsonAtomic} = require('../src/lib/util');
const {priorUsage} = require('../src/web/reviewer-metrics');

const old = 'a'.repeat(32), id = 'b'.repeat(32);
const call = (input, output) => ({status:'returned', usage:{input_tokens:input, cached_input_tokens:10, output_tokens:output}});
function example(t, calls, earlier = 0) {
  const root = tmpDir('prior-usage-');
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const reviewer = path.join(root,'reviewer');
  const dir = path.join(reviewer,'attempts',id);
  const parent = path.join(reviewer,'attempts',old);
  const ledger = path.join(parent,'ledger.json');
  writeJsonAtomic(ledger,{calls});
  const prior = {id:old,calls:calls.length,previousCalls:earlier,progress:{ledger:sha256File(ledger)}};
  writeJsonAtomic(path.join(parent,'result.json'),prior);
  const result = {id,continuedFrom:old,previousCalls:earlier+calls.length};
  const session = {id,continueFrom:old,parent:{id:old,result:sha256Value(prior),calls:result.previousCalls}};
  writeJsonAtomic(path.join(dir,'session.json'),session);
  writeJsonAtomic(path.join(dir,'result.json'),result);
  writeJsonAtomic(path.join(reviewer,'current.json'),{id,session:sha256Value(session),result:sha256Value(result)});
  return {dir,parent,ledger,session,result,read:()=>priorUsage(dir,result)};
}

test('previous attempt counts retries once, excludes siblings and separates earlier calls',t=>{
  const f=example(t,[call(100,5),{...call(70,6),status:'failed'}],3);
  writeJsonAtomic(path.join(f.dir,'../','c'.repeat(32),'ledger.json'),{calls:[call(900,8)]});
  assert.deepEqual(f.read(),{calls:2,missing:0,input:170,output:11,earlier:3});
  assert.equal(priorUsage(f.dir,{id}),null);
});

test('previous token subtotal only includes calls with complete input and output',t=>{
  const f=example(t,[call(90,2),{status:'failed'}, {...call(99,2),missingInput:true},
    {...call(99,2),missing_usage:['output_tokens']},call(-1,5),call(11,1.5),{...call(90,5),status:'reserved'}]);
  assert.deepEqual(f.read(),{calls:7,missing:6,input:90,output:2,earlier:0});
  assert.equal(example(t,[call(Number.MAX_SAFE_INTEGER,0),call(12,0)]).read(),null);
});

test('prior usage is unavailable if the receipt chain changes or disappears',t=>{
  for(const change of [
    f=>fs.unlinkSync(f.ledger),
    f=>fs.appendFileSync(f.ledger,' '),
    f=>writeJsonAtomic(path.join(f.parent,'result.json'),{}),
    f=>writeJsonAtomic(path.join(f.dir,'session.json'),{...f.session,continueFrom:old.replace('a','c')}),
    f=>writeJsonAtomic(path.join(f.dir,'result.json'),{}),
    f=>writeJsonAtomic(path.join(f.dir,'../../current.json'),{}),
    f=>fs.writeFileSync(f.ledger,'{')
  ]) {
    const f=example(t,[call(50,2)]);
    change(f);
    assert.equal(f.read(),null);
  }
});

test('reviewer labels a partial subtotal and distinguishes unavailable history from zero',()=>{
  const ui=fs.readFileSync(path.join(__dirname,'../src/web/public/app.js'),'utf8');
  const render=require('node:vm').runInNewContext(ui.slice(ui.indexOf('function previousAttemptUsage('),
    ui.indexOf('function reviewerStatus('))+'\npreviousAttemptUsage',{fmtNum:String,h:(_tag,_props,...parts)=>parts.join('')});
  assert.match(render(null),/unavailable/);
  const usage={calls:3,input:0,output:0,missing:3,earlier:6};
  const empty=render(usage);
  assert.match(empty,/No reported token counts/);
  assert.doesNotMatch(empty,/0 input tokens/);
  const partial=render({...usage,input:91,output:11,missing:1});
  assert.match(partial,/91 input tokens including cache.*11 output tokens/);
  assert.match(partial,/2 of 3 calls.*Excludes 6 earlier calls/);
  assert.doesNotMatch(render({...usage,missing:0,earlier:0}),/Incomplete|Excludes/);
});
