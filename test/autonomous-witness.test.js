'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {sha256,sha256Value} = require('../src/lib/util');
const {inspect,markdown} = require('../scripts/autonomous/witness');
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

test('CLI reads newline-terminated ARW reports and still rejects duplicate JSON keys', t=>{
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'arw-witness-'));
  const report = path.join(dir,'report.json'), input = path.join(dir,'observations.json');
  t.after(()=>{for(const f of [report,input]) if(fs.existsSync(f))fs.unlinkSync(f);fs.rmdirSync(dir);});
  const s = sample();
  const run = () => spawnSync(process.execPath,[require.resolve('../scripts/autonomous/witness'),report,input,
    sha256Value(s.data)],{encoding:'utf8'});
  fs.writeFileSync(report,JSON.stringify(s.report,null,2)+'\n');
  fs.writeFileSync(input,JSON.stringify(s.data)+'\r\n');
  const first = run();
  assert.equal(first.status,2,first.stderr);
  assert.deepEqual(JSON.parse(first.stdout),s.run());
  fs.writeFileSync(report,'{"kind":"x",'+JSON.stringify(s.report).slice(1));
  assert.equal(run().status,1);
});

function sample() {
  const f = {id:'U1-F1',trigger:'Call paired(0, 1), then call paired(1, 0).',
    impact:'The first call returns true and the second false.',
    assessment:{verdict:'disputed',reason:'The implementation returns false in both orders.'},
    evidence:[{path:'span.py',line:3,quote:'    return x >= y'}]};
  const report = {kind:'repository',sha:'a'.repeat(40),status:'EXECUTED_PASS',findings:[f]};
  const data = {version:1,reportHash:sha256Value(report),revision:report.sha,
    sourceHash:sha256('source'),oracleHash:sha256('oracle'),runnerHash:sha256('runner'),
    path:'span.py',line:3,quoteHash:sha256(f.evidence[0].quote),symbol:'paired',
    arity:2,notation:'call',runs:[1,2,3].map(id=>({id:String(id),rows:[
      {args:[0,1],actual:false,expected:false},{args:[1,0],actual:true,expected:false}
    ]}))};
  const run=()=>inspect(report,data,sha256Value(data));
  const rebind=()=>{data.reportHash=sha256Value(report);};
  return {report,f,data,run,rebind};
}

// Q461 A2-C described both calls in reverse. The rebuttal missed the second result.
test('independent observations distinguish a real mismatch from the stated direction',()=>{
  const s=sample(), before=JSON.stringify(s.report);
  const d=s.run();
  assert.deepEqual(d.findings[0].examples.map(v=>[v.impact,v.assessment,v.behavior]),[
    ['CONTRADICTED','MATCH','AS_EXPECTED'],['CONTRADICTED','CONTRADICTED','DIFFERS']]);
  assert.equal(JSON.stringify(s.report),before);
  assert.equal(d.release,false);
});
test('a correct prediction does not by itself reproduce a defect',()=>{
  const s=sample();
  s.f.trigger='Call paired(0,1).';s.f.impact='The method returns false.';
  s.f.assessment=null;s.rebind();
  const v=s.run().findings[0].examples[0];
  assert.equal(v.impact,'MATCH');
  assert.equal(v.behavior,'AS_EXPECTED');
  assert.equal(v.assessment,'UNKNOWN');
});
test('a supported assessment cannot overrule observations',()=>{
  const s=sample();
  s.f.trigger='Call paired(1,0).';s.f.impact='Returns false.';
  s.f.assessment={verdict:'supported',reason:'The method returns false.'};s.rebind();
  const v=s.run().findings[0].examples[0];
  assert.equal(v.impact,'CONTRADICTED');assert.equal(v.assessment,'CONTRADICTED');
  assert.equal(v.behavior,'DIFFERS');
});
test('missing or unstable observations keep the affected example unknown',()=>{
  for(const fn of [s=>s.data.runs.pop(),s=>s.data.runs[0].rows.pop(),
    s=>s.data.runs[2].rows[1].actual=false,s=>s.data.runs[1].rows[1].expected=true]){
    const s=sample();fn(s);
    const v=s.run().findings[0].examples[1];
    assert.deepEqual([v.impact,v.assessment,v.behavior],['UNKNOWN','UNKNOWN','UNKNOWN']);
  }
});
test('unrelated, out of range and nonliteral examples are never evaluated',()=>{
  for(const trigger of ['other(1,0)','unpaired(1,0)','paired(1,x)','paired(1,2,0)',
    'paired(1,0) then paired(x,0)','paired(0x1,0)','paired(9007199254740993,0)']){
    const s=sample();s.f.trigger=trigger;s.rebind();
    const f=s.run().findings[0];assert.equal(f.status,'UNKNOWN',trigger);
  }
});
test('ambiguous wording and reordered assessment inputs remain unknown',()=>{
  for(const impact of ['The method should return false.','Returns false or true.',
    'If the method returns false, retry.','Returns false && true.','The method never returns true.']){
    const s=sample();s.f.trigger='Call paired(1,0).';s.f.impact=impact;
    s.f.assessment.reason='For paired(0,1), the method returns false.';s.rebind();
    const v=s.run().findings[0].examples[0];
    assert.equal(v.impact,'UNKNOWN',impact);assert.equal(v.assessment,'UNKNOWN');
  }
});
test('reject stale report, observation digest, revision, duplicate or malformed records',()=>{
  const s=sample();assert.throws(()=>inspect(s.report,s.data,'b'.repeat(64)));
  for(const fn of [v=>v.f.impact='Returns true.',v=>v.data.revision='b'.repeat(40),
    v=>v.data.runs[2].id='1',v=>v.data.runs[0].rows.push(v.data.runs[0].rows[0]),
    v=>v.data.runs[0].rows[0].actual='false',v=>v.data.runnerHash='missing',
    v=>v.data.symbol='paired.*',v=>v.data.arity=0]){
    const t=sample();fn(t);assert.throws(t.run);
  }
});
test('path, line and quoted source must all agree',()=>{
  for(const fn of [s=>s.data.path='elsewhere',s=>s.data.line++,s=>s.data.quoteHash='a'.repeat(64)]){
    const s=sample();fn(s);assert.equal(s.run().findings[0].status,'UNKNOWN');
  }
});
test('no findings in an incomplete report is not proof of correctness',()=>{
  const s=sample();s.report.status='EXECUTED_FAIL';s.report.findings=[];s.rebind();
  const d=s.run();assert.equal(d.status,'UNKNOWN');assert.equal(d.reviewStatus,'EXECUTED_FAIL');
});
test('the local table preserves false and never interpolates finding text as Markdown',()=>{
  const s=sample();s.f.id='[bad](example)';s.rebind();
  const table=markdown(s.run());
  assert.match(table,/false \| false \| CONTRADICTED \| MATCH/);
  assert.match(table,/true \| false \| CONTRADICTED \| CONTRADICTED \| DIFFERS/);
  assert.doesNotMatch(table,/bad|The first call/);
});
test('integer intervals require explicit notation, consistent calls and an exact target',()=>{
  const s=sample();
  s.data.arity=4;
  s.data.runs.forEach(r=>r.rows=[{args:[0,1,1,3],actual:false,expected:false}]);
  s.f.trigger='Call paired with spans [0,1) and [1,3).';
  s.f.impact='Returns true even though no points are shared.';
  s.rebind();
  assert.equal(s.run().status,'UNKNOWN');
  s.data.notation='half-open-pairs';
  assert.equal(s.run().findings[0].examples[0].impact,'CONTRADICTED');
  s.f.trigger='For b == c (for example [0,1) and [1,3)), call paired(0,1,1,3).';
  s.rebind();
  assert.equal(s.run().status,'COMPARED');
  s.f.trigger='For [0,1) and [1,3), call paired(1,3,0,1).';
  s.rebind();
  assert.equal(s.run().status,'UNKNOWN');
});
test('unrelated clauses, uncertain language and non-swapped inputs are not attributed',()=>{
  const s=sample();
  s.f.trigger='Call paired(1,0).';
  s.f.impact='The cache is empty, but the method returns false.';s.rebind();
  assert.equal(s.run().findings[0].examples[0].impact,'CONTRADICTED');
  for(const impact of ['The cache returns false.', 'Returns false, or true on retry.',
    'Returns false, unless the input changes.', 'Returns true. Actually returns false.']){
    s.f.impact=impact;s.rebind();
    assert.equal(s.run().findings[0].examples[0].impact,'UNKNOWN',impact);
  }
  s.f.trigger='Call paired(1,0), then paired(1,0).';s.rebind();
  assert.equal(s.run().findings[0].examples[0].assessment,'UNKNOWN');
});
