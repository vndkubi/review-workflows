'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {tmpDir,makeRepo}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('arw-split-');
process.env.ARW_WT_DIR=tmpDir('arw-split-wt-');
process.env.ARW_CONTEXT_GUARD='enforce';
process.env.ARW_CONTEXT_SPLIT='auto';
process.env.ARW_COVERAGE_EVIDENCE='shadow';
process.env.ARW_CONTEXT_TELEMETRY='observe';
process.env.ARW_BUDGET_FORECAST='observe';
process.env.ARW_SPLIT_PLANNER='delivery';
const config=require('../src/lib/context-budget').settings();
const root={id:'T1',kind:'technical',roles:['technical'],required:true,depends_on:[],
  checks:['CK-AB-1'],impacts:[{id:'caller',to:{path:'a'}}],covers:['file:a','file:b','file:c','file:d'],
  java_review:{ids:[],links:[],semantic:[{file:'a',line:10,id:'a'},{file:'b',line:3,id:'b'}]}};
const data={anchors:[],edges:[['a','c'],['b','d'],['d','a']]};
test('split preserves graph neighbors, checks, callers, refs and deterministic bounded seams',()=>{
  const {plan,expand}=require('../src/lib/context-split');
  const {ledger,check}=require('../src/lib/coverage-ledger');
  const review={units:[root,{id:'S1',kind:'seam',depends_on:['T1'],covers:['file:a']}]};
  const out=plan(review,data,{...config,context_split_max_depth:1},()=>true);
  assert.deepEqual(out.context_cuts,['T1']);
  assert.deepEqual(out,expand(review,data,config,['T1']));
  assert.deepEqual(out.units.find(u=>u.id==='T1_c1').covers,['file:a','file:c']);
  assert.deepEqual(out.units[0].depends_on,['T1_c1','T1_c2']);
  out.context_data=data;
  check(out);
  const pkts=out.units.slice(1).map(u=>({unit_id:u.id,role:'technical'}));
  assert.equal(ledger(out,pkts)[0].missing,0);
  assert.equal(ledger(out,pkts.slice(0,-1))[0].missing,2);
  assert.throws(()=>expand(review,data,{...config,context_split_max_children:2},['T1','T1_c1']));
  out.units[1].impacts=[];
  assert.throws(()=>check(out),/Incomplete/);
});
test('single file splits at hunk boundaries and never drops unknown locations',()=>{
  const {divide}=require('../src/lib/context-split');
  const a={...root,covers:['file:a'],java_review:{ids:[],links:[],semantic:[{file:'a',line:10},{file:'a'}]}};
  assert.equal(divide(a,data),null);
  const pair=divide(a,{...data,anchors:[10,80].map(n=>({path:'a',id:'H'+n,start:n,end:n+1,revision:'reviewed'}))});
  assert.deepEqual(pair.map(u=>u.java_review.semantic.length),[2,1]);
});
for (const mode of ['off','experimental']) test(mode+' provider rejection replaces parent, revalidates seams and resumes without duplicate billing',async()=>{
  process.env.ARW_SEAM_BATCHING=mode;
  process.env.ARW_SPLIT_REUSE='shadow';
  process.env.ARW_SEMANTIC_SELECTION='shadow';
  process.env.ARW_PROMPT_PREFIX='stable';
  const prefix=mode==='off'?'T1_x':'T1_b';
  const repo=makeRepo();
  const {reviewPr}=require('../src/lib/pr-review');
  const fake=require('./fixtures/fake-review-executor');
  const calls=[],parentBytes=[];
  const executor=async args=>{
    const id=args.prompt.match(/^UNIT: (.*)$/m)?.[1];
    if (id) {
      const unit=JSON.parse(id);
      calls.push(unit.id);
      if (unit.id==='T1') parentBytes.push(Buffer.byteLength(args.prompt));
      if (unit.id==='T1') return {ok:false,error_class:'context_overflow',usage:{input_tokens:123}};
    }
    return fake(args);
  };
  const opts={repo:'acme/split',pr:mode==='off'?1:2,executor,prepared:{info:{title:'split',body:'',headRefName:'feature',baseRefName:'main',url:null},
    checkout:repo.dir,base:repo.base,head:repo.head},skipSynthesis:true,skipRebuttals:true};
  const {validation:v}=await reviewPr(opts);
  assert.ok(v.context_coverage[0].unresolved>0);
  assert.equal(v.context_coverage?.[0]?.missing,0,JSON.stringify(v.jobs));
  assert.ok(parentBytes.length===1 || (parentBytes.length===2 && parentBytes[1]<parentBytes[0]));
  assert.ok(calls.some(id=>id.startsWith(prefix)));
  assert.ok(!v.jobs.some(j=>j.unit_id==='T1'));
  const dir=require('../src/lib/runs').prDir(opts.repo,opts.pr);
  const {runBatch,finish}=require('../src/lib/driver');
  const count=calls.length;
  const initialFile=path.join(dir,'review/revisions',v.context_id,'context-forecast.json');
  assert.equal(JSON.parse(fs.readFileSync(initialFile)).minimum_packet_calls,0,'forecast before resume');
  await runBatch({runDir:dir,executor,skipSynthesis:true,skipRebuttals:true});
  assert.equal(calls.length,count);
  const rev=path.join(dir,'review/revisions',v.context_id);
  const forecast=JSON.parse(fs.readFileSync(path.join(rev,'context-forecast.json')));
  assert.equal(forecast.minimum_packet_calls,0);
  const seam=v.artifacts.packets.find(p=>p.unit_id.startsWith(prefix));
  if(mode==='experimental') {
    const packet=JSON.parse(fs.readFileSync(path.join(rev,seam.path)));
    const row=packet.coverage.find(r=>r.id.startsWith('interaction:'));
    assert.equal(row.evidence.length,2);
    assert.equal(JSON.parse(fs.readFileSync(path.join(rev,'split-reuse.json'))).adopted,0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(rev,'semantic-selection.json'))).context_id,v.context_id);
    assert.equal(JSON.parse(fs.readFileSync(path.join(rev,'coverage-ledger.json'))).roots[0].obligations.find(o=>o.id===row.id).verified,true);
    // Isolated replay with a different context digest but identical inputs.
    // The destination deliberately has no accepted packets.
    const runDir=path.join(tmpDir('arw-shadow-'),'copy');
    fs.cpSync(dir,runDir,{recursive:true});
    const from=require('../src/lib/freeze').loadContext(runDir);
    const binding=JSON.parse(fs.readFileSync(path.join(runDir,'run.json'))).validation_sha256;
    const to={...from,context_id:'1234567890abcdef',context_digest:'1234567890abcdef'.repeat(4)};
    const revision=c=>path.join(runDir,'review/revisions',c.context_id);
    fs.cpSync(revision(from),revision(to),{recursive:true,filter:f=>path.basename(f)!=='packets'});
    const file=path.join(revision(to),'context-recovery.json');
    const manifest=JSON.parse(fs.readFileSync(file));
    fs.writeFileSync(file,JSON.stringify({...manifest,context_digest:to.context_digest}));
    const request={runDir,from,to,grading:{items:[],requirements:[]},binding};
    const {shadowReuse}=require('../src/lib/carry-over');
    assert.equal(shadowReuse(request).eligible.length,3);
    assert.ok(!fs.existsSync(path.join(revision(to),'packets')));
    assert.equal(shadowReuse({...request,to:{...to,tool_sha256:'changed'}}).reason,'contract_changed');
    fs.appendFileSync(path.join(revision(from),seam.path),' ');
    assert.throws(()=>shadowReuse(request),/changed after validation/);
    const original=row.evidence;
    row.disposition='unverified';
    row.evidence=[];
    fs.writeFileSync(path.join(rev,seam.path),JSON.stringify(packet));
    const gap=finish(dir);
    assert.equal(gap.complete,false);
    assert.ok(gap.gaps.some(g=>g.includes('interaction unverified')));
    row.disposition='reviewed';
    row.evidence=original.slice(1);
    fs.writeFileSync(path.join(rev,seam.path),JSON.stringify(packet));
    assert.equal(finish(dir).complete,false);
  }
  fs.unlinkSync(path.join(rev,seam.path));
  const partial=finish(dir);
  assert.equal(partial.complete,false);
  assert.ok(partial.context_coverage[0].missing>0);
  const recovery=path.join(rev,'context-recovery.json');
  fs.writeFileSync(recovery,'{}');
  assert.throws(()=>finish(dir),/recovery binding/);
});

test('frozen plan partitions synthetic semantic input before model calls',()=>{
  const {prefreeze,expand}=require('../src/lib/context-split');
  const facts=Array.from({length:500},(_,i)=>({id:'f'+i,file:'abcd'[i%4],line:i,kind:'WRITE',operation:'process'+i}));
  const review={units:[{...root,java_review:{ids:[],links:[],semantic:facts}}]};
  const cfg={...config,context_max_input_tokens:2500};
  const {cuts,data}=prefreeze(review,'',[],cfg);
  assert.ok(cuts.length>0);
  const result=expand(review,data,cfg,cuts);
  assert.equal(result.units.filter(u=>u.kind!=='seam').flatMap(u=>u.java_review.semantic).length,500);
  assert.ok(result.units.filter(u=>u.kind!=='seam').length<=cfg.context_split_max_children);
});

test('partial multi-role acceptance prevents replacement and budget failures do not trigger fan-out',()=>{
  const {advance,expand}=require('../src/lib/context-split');
  const review={units:[{...root,roles:['business','technical'],kind:'business'}]};
  const current={...expand(review,data,config,[]),context_data:data};
  const c={execution:{context_budget:config}};
  const dir=tmpDir('arw-partial-');
  const overflow={'T1/technical':{context_overflow:true}};
  assert.equal(advance(dir,c,review,current,overflow,new Set(['T1/business'])),null);
  assert.equal(advance(dir,c,review,current,{'T1/technical':{status:'BUDGET_EXCEEDED'}},new Set()),null);
  assert.ok(!fs.existsSync(path.join(dir,'context-recovery.json')));
});
