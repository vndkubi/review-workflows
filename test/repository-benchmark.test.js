'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const base = fs.mkdtempSync(path.join(os.tmpdir(),'arw-bench-'));
process.env.ARW_RUNS_DIR = path.join(base,'runs');
test.after(()=>fs.rmSync(base,{recursive:true,force:true}));
const {seal,verify} = require('../scripts/repository-benchmark/snapshot');

test('a pinned benchmark detects one changed byte, added, deleted and resealed inputs',()=>{
  const dir=path.join(base,'locked');
  fs.mkdirSync(dir);
  const f=path.join(dir,'input');
  fs.writeFileSync(f,'abc');
  const digest = seal(dir);
  verify(dir,digest);
  fs.writeFileSync(f,'abb');
  assert.throws(()=>verify(dir,digest),/drift/);
  fs.unlinkSync(f);
  assert.throws(()=>verify(dir,digest),/drift/);
  fs.writeFileSync(f,'abc');
  fs.writeFileSync(path.join(dir,'another'),'abc');
  assert.throws(()=>verify(dir,digest),/drift/);
  fs.unlinkSync(path.join(dir,'seal.json'));
  seal(dir);
  assert.throws(()=>verify(dir,digest),/seal/);
});

test('capture replays only same-run inputs, rejects an added answer key even after re-sealing',async()=>{
  const {capture,reproduce}=require('../scripts/repository-benchmark/snapshot');
  const {replay}=require('../scripts/repository-benchmark/replay');
  const {buildLabels}=require('../scripts/repository-benchmark/lock-labels');
  const {sha256}=require('../src/lib/util');
  const {write,sh,scriptedExecutor}=require('./helpers');
  const {answer}=require('./fixtures/fake-repository-executor');
  const {reviewRepository}=require('../src/lib/repository-review');
  const repo=path.join(base,'repo');
  write(repo,'module.py','writeTwice(order)\n');
  write(repo,'.env','NOT_SENT=private-marker');
  sh(repo,['init','-q']);
  sh(repo,['add','--','module.py','.env']);
  sh(repo,['commit','-qm','Fixture']);
  const executor=scriptedExecutor((prompt,opts,i)=>{
    assert.doesNotMatch(prompt,/private-marker/);
    fs.writeFileSync(path.join(opts.attemptDir,'prompt.txt'),prompt);
    if(i===0) return '{';
    const packet=answer(prompt);
    if(i===1) packet.rows[0].line=0;
    return JSON.stringify(packet);
  });
  const report=await reviewRepository({dir:repo,model:'gpt-6-luna',workers:1,executor});
  const dest=path.join(base,'baseline');
  const snap=capture(dest,repo,[report.id]);
  assert.ok(reproduce(dest,snap.seal,repo).verified);
  const result=replay(dest,snap.seal);
  assert.deepEqual(result[0].distribution,{accepted:2,rejected:1,syntax:1,provider:0});
  assert.equal(result[0].prompts_verified,4);
  const {compare} = require('../scripts/repository-benchmark/compare');
  const evaluation=compare(dest,snap.seal);
  assert.equal(evaluation.selectors.lines,1);
  assert.equal(evaluation.results[0].id_round_trips,2);
  assert.equal(evaluation.results[0].recovered,0);
  assert.equal(evaluation.results[0].corrections,0);
  assert.deepEqual(evaluation.results[0].earliest,{packets:1,ranges:1,lines:1,files:1});
  assert.deepEqual(evaluation.results[0].hindsight,evaluation.results[0].earliest);
  const grade={A:{id:report.id,rows:[{id:'U1-F1',key:'order'}],provisional:[]},
    catalog:[{key:'order',status:'yes',domain:'runtime',oracle:[]}]};
  assert.deepEqual(buildLabels(result,grade).keep,['order']);
  assert.throws(()=>buildLabels(result,{...grade,catalog:[]}),/Unlabelled/);
  assert.throws(()=>buildLabels(result,{...grade,catalog:grade.catalog.concat(grade.catalog)}),/Duplicate category/);
  assert.throws(()=>buildLabels(result,{...grade,extra:grade.A}),/one grade/);
  assert.throws(()=>buildLabels(result,{...grade,catalog:[{...grade.catalog[0],status:'typo'}]}),/Invalid grade/);
  const wrong=path.join(base,'wrong');
  const oracle=JSON.stringify({sha:'different'});
  write(wrong,'oracle.json',oracle);
  write(wrong,'start.json',JSON.stringify({sha:'different',oracleSha256:sha256(oracle)}));
  const {lock}=require('../scripts/repository-benchmark/lock-labels');
  assert.throws(()=>lock(dest,snap.seal,wrong,path.join(base,'invalid')),/different revision/);
  // A new seal on plausible but uninformed controls must not change the
  // denominator or turn an unconfirmed regression into a verified one.
  const cases={sha:snap.sha,tag:'old',primary:[['regression','fix','second write']],supplementary:[]};
  const variants={old:{results:{regression:{meets:false},N1:{meets:true}}},
    fixed:{results:{regression:{meets:true},N1:{meets:true}}}};
  const attempt=(patch={})=>{
    const bytes=JSON.stringify(patch.oracle||cases);
    const hash=sha256(bytes);
    write(wrong,'oracle.json',bytes);
    write(wrong,'start.json',JSON.stringify({sha:snap.sha,oracleSha256:hash}));
    write(wrong,'controls.json',JSON.stringify({releases:patch.releases||variants}));
    const audit={version:snap.sha,oracle_sha256:hash};
    write(wrong,'final-comparison.json',JSON.stringify({A:{...grade.A,audit},
      catalog:[{...grade.catalog[0],oracle:[patch.label||'regression']}]}));
    return lock(dest,snap.seal,wrong,path.join(base,'invalid'));
  };
  assert.throws(()=>attempt({releases:{old:variants.fixed,fixed:variants.fixed}}),/not reproduced/);
  assert.throws(()=>attempt({releases:{old:variants.old,fixed:variants.old}}),/no passing control/);
  assert.throws(()=>attempt({oracle:{...cases,supplementary:cases.primary}}),/Duplicate case/);
  assert.throws(()=>attempt({releases:{...variants,extra:{results:{...variants.fixed.results,N2:{meets:true}}}}}),/Negative controls/);
  assert.throws(()=>attempt({label:'unregistered'}),/Unknown case/);
  assert.ok(!fs.existsSync(path.join(base,'invalid')));
  assert.equal(attempt().reported,1);
  const data=path.join(dest,'data',report.id);
  const prompt=path.join(data,'1.prompt');
  fs.appendFileSync(prompt,'\nAnswer key from a different arm.');
  const index=path.join(data,'attempts.json');
  const records=JSON.parse(fs.readFileSync(index));
  records[1].prompt_sha256=sha256(fs.readFileSync(prompt));
  fs.writeFileSync(index,JSON.stringify(records));
  fs.unlinkSync(path.join(dest,'seal.json'));
  const seal2=seal(dest);
  assert.throws(()=>replay(dest,seal2),/Unexpected prompt input/);
});

test('an experimental run can be independently captured and replayed through one failed repair and a judgement',async()=>{
  const {capture,reproduce}=require('../scripts/repository-benchmark/snapshot');
  const {replay}=require('../scripts/repository-benchmark/replay');
  const {write,sh,scriptedExecutor}=require('./helpers');
  const {answer}=require('./fixtures/fake-repository-executor');
  const {reviewRepository}=require('../src/lib/repository-review');
  const dir=path.join(base,'dual-source');
  write(dir,'test.kt','writeTwice(order)\nend\n');
  sh(dir,['init','-q']);
  sh(dir,['add','--','test.kt']);
  sh(dir,['commit','-qm','Second fixture']);
  const ids=[];
  for (const evidenceMode of ['quote','id']) {
    const executor=scriptedExecutor((prompt,opts,i)=>{
      fs.writeFileSync(path.join(opts.attemptDir,'prompt.txt'),prompt);
      const packet=answer(prompt);
      if(evidenceMode==='quote' && packet.rows) packet.rows[0].line=2;
      if(!i) {
        if(evidenceMode==='id') packet.rows[0].ref='missing';
        else packet.findings[0].evidence[0].quote='absent';
      }
      return JSON.stringify(packet);
    });
    const r=await reviewRepository({dir,model:'gpt-6-luna',workers:1,executor,evidenceMode});
    assert.equal(r.status,'EXECUTED_PASS');
    ids.push(r.id);
  }
  const dest=path.join(base,'variants');
  const saved=capture(dest,dir,ids);
  assert.ok(reproduce(dest,saved.seal,dir).verified);
  const both=replay(dest,saved.seal);
  for(const trace of both) {
    assert.deepEqual(trace.distribution,{accepted:2,rejected:1,syntax:0,provider:0});
    assert.equal(trace.prompts_verified,3);
    assert.equal(trace.report_findings,1);
  }
  assert.equal(both[0].calls[0].diagnostics[0].code,'QUOTE_TEXT');
  assert.equal(both[1].calls[0].diagnostics[0].code,'LINE_ID_UNKNOWN');
});

test('an early valid packet and a later new claim are counted separately in a sealed offline comparison',async()=>{
  const {capture}=require('../scripts/repository-benchmark/snapshot');
  const {compare}=require('../scripts/repository-benchmark/compare');
  const {write,sh,scriptedExecutor}=require('./helpers');
  const {answer}=require('./fixtures/fake-repository-executor');
  const {reviewRepository}=require('../src/lib/repository-review');
  const dir=path.join(base,'deferred');
  write(dir,'file.dsl','writeTwice(order)\nend\n');
  sh(dir,['init','-q']);
  sh(dir,['add','--','file.dsl']);
  sh(dir,['commit','-qm','Later claim']);
  const executor=scriptedExecutor((prompt,opts,i)=>{
    fs.writeFileSync(path.join(opts.attemptDir,'prompt.txt'),prompt);
    const packet=answer(prompt);
    if(i===0) {
      packet.rows[0].line=2;
      packet.findings=[];
    }
    return JSON.stringify(packet);
  });
  const r=await reviewRepository({dir,model:'gpt-6-luna',workers:1,executor});
  assert.equal(r.status,'EXECUTED_PASS');
  const dest=path.join(base,'late');
  const snapshot=capture(dest,dir,[r.id]);
  const [row]=compare(dest,snapshot.seal).results;
  assert.deepEqual(row.first_review,{jobs:1,before:0,after:1});
  assert.equal(row.later_only.length,1);
  assert.equal(row.later_only[0].reported,true);
  assert.equal(row.corrections,1);
  assert.equal(row.recovered,1);
  assert.equal(row.id_round_trips,3);
});
