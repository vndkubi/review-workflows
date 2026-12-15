'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path');
const {tmpDir}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('arw-ctx-web-');
const {contextEvents}=require('../src/web/insights');
test('context events are bounded, tolerate partial writes and omit source',()=>{
  const dir=process.env.ARW_RUNS_DIR;
  assert.deepEqual(contextEvents(dir),[]);
  const line=JSON.stringify({version:1,decision:'OVERSIZED',blocked:true,label:'u',prompt:'secret'.repeat(1000)});
  fs.writeFileSync(path.join(dir,'context-events.jsonl'),(line+'\n').repeat(50)+'{"label"');
  const events=contextEvents(dir);
  assert.ok(events.length && events.length<=10);
  assert.equal(events[0].blocked,true);
  assert.ok(!JSON.stringify(events).includes('secret'));
});
test('advisory forecast omits raw fields and ignores oversized or partial data',()=>{
  const {readForecast}=require('../src/web/insights');
  const file=path.join(process.env.ARW_RUNS_DIR,'context-forecast.json');
  for(const data of ['{','x'.repeat(4500),'{}']) {
    fs.writeFileSync(file,data);
    assert.equal(readForecast(process.env.ARW_RUNS_DIR),null);
  }
  fs.writeFileSync(file,JSON.stringify({version:1,status:'LOWER_BOUND',minimum_packet_calls:1,estimated_input:99,secret:'omit'}));
  assert.deepEqual(readForecast(process.env.ARW_RUNS_DIR),{status:'LOWER_BOUND',minimum_packet_calls:1,estimated_input:99});
});
