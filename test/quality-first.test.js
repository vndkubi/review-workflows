'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {trace,order}=require('../scripts/quality/misses');
test('withdrawal with location alone remains a hypothesis',()=>{
  const missed=trace({path:'x',lines:[1,1]},[{id:'U',covers:['file:x']}],
    [{id:'f',state:'withdrawn',candidate:true}],false);
  assert.equal(missed.reason,'UNKNOWN');
  assert.ok(missed.candidates.includes('INCORRECT_WITHDRAWAL'));
});
test('queue starts with visible P1 and rotates cases at equal severity',()=>{
  const q=(case_id,severity)=>({r:{case_id},f:{severity,visible:true}});
  assert.deepEqual(order([q('a','P2'),q('a','P2'),q('b','P2'),q('b','P1')]).map(x=>x.r.case_id),['b','a','b','a']);
});

const {tmpDir,makeRepo}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('quality-runs-');
process.env.ARW_WT_DIR=tmpDir('quality-wt-');
const quality=require('../src/lib/quality');
const units=[{id:'T1',kind:'technical',covers:['file:a']},{id:'T2',kind:'technical',covers:['file:b']}];
test('independent questions and cross-unit evidence on both sides',()=>{
  const plan=quality.plan(units,[{from:{path:'a'},to:{path:'b'}}]);
  const cross=plan.find(u=>u.quality.includes('Q3'));
  assert.ok(cross);
  assert.deepEqual(cross.depends_on,[]);
  const row={id:'viewpoint:Q3',disposition:'reviewed',evidence:[{kind:'code',path:'a'}]};
  assert.equal(quality.supports(cross,row),false);
  row.evidence.push({kind:'code',path:'b'});
  assert.equal(quality.supports(cross,row),true);
});
for(const mode of ['standard','shadow','deep']) test('offline review '+mode,async()=>{
  process.env.ARW_QUALITY_MODE=mode;
  const repo=makeRepo(),fake=require('./fixtures/fake-review-executor');
  const calls=[];
  const opts={repo:'acme/quality',pr:10+['standard','shadow','deep'].indexOf(mode),executor:async args=>{
    const id=args.prompt.match(/^UNIT: (.*)$/m)?.[1];
    if(id) calls.push(JSON.parse(id).id);
    return fake(args);
  },prepared:{info:{title:'quality',body:'',headRefName:'feature',baseRefName:'main',url:null},
    checkout:repo.dir,base:repo.base,head:repo.head},skipSynthesis:true,skipRebuttals:true};
  const {validation:v,report}=await require('../src/lib/pr-review').reviewPr(opts);
  if(mode!=='standard') assert.match(require('node:fs').readFileSync(report,'utf8'),/Quality review/);
  assert.equal(calls.some(id=>id.startsWith('QF')),mode==='deep');
  if(mode==='standard') return assert.equal(v.quality,undefined);
  assert.equal(v.quality.mode,mode);
  assert.ok(v.quality.rows.length);
  if(mode==='deep'){
    assert.ok(v.gaps.some(g=>g.includes('quality')),JSON.stringify(v.jobs));
    assert.notEqual(v.recommendation,'no_blocking_findings');
    assert.ok(calls.includes('QF1_r1'),JSON.stringify(calls));
    assert.ok(!calls.includes('QF1_r2'));
    const dir=require('../src/lib/runs').prDir(opts.repo,opts.pr);
    const {runBatch,finish}=require('../src/lib/driver');
    const count=calls.length;
    await runBatch({runDir:dir,executor:opts.executor,skipSynthesis:true,skipRebuttals:true});
    assert.equal(calls.length,count);
    assert.deepEqual(finish(dir).quality,v.quality);
  }
});

test('human decisions bind to the artifact and explicitly confirm root mappings',()=>{
  const {applyDecisions}=require('../scripts/quality/adjudication');
  const key={corpus:'main',run:'r',case_id:'c',repeat:1,artifact_digest:'digest',labels_hash:'hash',finding:'F',fingerprint:'F-hash'};
  const f={id:'F',visible:true,decision:'UNLABELLED',evidence:'VERIFIED',fingerprint:'F-hash'};
  const r={...key,status:'ELIGIBLE',findings:[f],stages:{}};
  const entry={id:'c',corpus:'main',labels_hash:'hash',confirmed:{},labels:[{id:'L'}]};
  const decision={B1:{decision:'tp',reason:'Reviewed on the pinned revision',root:'R',labels:['L']}};
  assert.throws(()=>applyDecisions([r],[entry],{B1:{...key,artifact_digest:'stale'}},decision),/stale/);
  assert.throws(()=>applyDecisions([r],[entry],{B1:key},{B1:{...decision.B1,labels:['wrong']}}),/Conflicting/);
  assert.equal(f.decision,'UNLABELLED');
  assert.equal(applyDecisions([r],[entry],{B1:key},decision),1);
  assert.equal(f.decision,'CONFIRMED_TP');
  assert.equal(entry.confirmed.L,'R');
});
test('missing evidence and context split cannot silently close a boundary',()=>{
  const cross=quality.plan(units,[{from:{path:'a'},to:{path:'b'}}]).at(-1);
  const u={...cross,covers:['file:a','viewpoint:Q3']};
  assert.equal(quality.supports(u,{id:'viewpoint:Q3',disposition:'reviewed',evidence:[{kind:'code',path:'a'}]}),false);
  const gaps=[];
  quality.audit([u],[],[{id:'F',severity:'P1',state:'unverified'}],new Map(),gaps);
  assert.equal(gaps.length,3);
});
test('targeted rounds require progress and stop after two rounds',()=>{
  const u=quality.plan(units)[0],quote={kind:'code',path:'a'};
  const answer=(unit_id,ids)=>({unit_id,role:'technical',packet:{coverage:ids.map(id=>({id,disposition:'reviewed',evidence:[quote]}))}});
  const packets=[answer(u.id,['file:a']),answer(u.id+'_r1',['viewpoint:Q1'])];
  const second=quality.inspect([u],packets).pending[0];
  assert.equal(second.id,u.id+'_r2');
  assert.ok(!second.quality.includes('Q1'));
  packets.push(answer(second.id,['viewpoint:Q2']));
  const {pending,rows}=quality.inspect([u],packets);
  assert.equal(pending.length,0);
  assert.ok(rows.some(r=>!r.verified));
});
test('regression checks need both revisions and cannot use related repo evidence',()=>{
  const u=quality.plan(units)[0],ev={kind:'code',path:'a'};
  const row={id:'viewpoint:Q7',disposition:'reviewed',evidence:[ev,{...ev,revision:'base',repo:'external'}]};
  assert.equal(quality.supports(u,row),false);
  row.evidence.push({...ev,revision:'base'});
  assert.equal(quality.supports(u,row),true);
});
test('a prompt match is recorded independently of actual retrieval and reasoning',()=>{
  const t=trace({path:'file',lines:[1,1]},[],[],false);
  require('../scripts/quality/misses').delivery([{trace:t}],()=>['important line'],[{attempt_dir:'job',stage:'technical'}],'.',()=>Buffer.from('file important line'));
  assert.equal(t.prompt_matches.length,1);
  assert.equal(t.source_reads,'UNKNOWN');
  assert.equal(t.behavior_verified,'UNKNOWN');
});

test('deep complete evidence permits a clean outcome with no follow-up',async()=>{
  process.env.ARW_QUALITY_MODE='deep';
  process.env.ARW_QUALITY_STAGE='full';
  const repo=makeRepo(),fake=require('./fixtures/fake-review-executor');
  const {sh}=require('./helpers');
  const files=sh(repo.dir,['diff','--name-only',repo.base,repo.head]).split(/\r?\n/).filter(Boolean);
  const base=new Map();
  for(const file of files.filter(p=>!p.endsWith('package-lock.json'))){
    const quote=sh(repo.dir,['show',repo.base+':'+file]).split(/\r?\n/)[0];
    base.set(file,{kind:'code',revision:'base',path:file,start_line:1,end_line:1,quote});
  }
  const calls=[];
  const executor=async args=>{
    const answer=await fake(args);
    const unit=JSON.parse(args.prompt.match(/^UNIT: (.*)$/m)?.[1]||'null');
    if(!unit?.id.startsWith('QF')) return answer;
    calls.push(unit.id);
    const packet=JSON.parse(answer.output);
    const head=packet.coverage.filter(c=>c.id.startsWith('file:')).flatMap(c=>c.evidence);
    for(const c of packet.coverage.filter(c=>c.id.startsWith('viewpoint:'))){
      c.disposition='reviewed';
      c.evidence=c.id==='viewpoint:Q7'?head.concat(head.map(e=>base.get(e.path)).filter(Boolean)):head;
      c.note='Checked behavior in fixture';
    }
    return {...answer,output:JSON.stringify(packet)};
  };
  const {validation:v}=await require('../src/lib/pr-review').reviewPr({repo:'acme/quality',pr:20,executor,
    prepared:{info:{title:'quality',body:'',headRefName:'feature',baseRefName:'main',url:null},
    checkout:repo.dir,base:repo.base,head:repo.head},skipSynthesis:true});
  assert.ok(v.quality.rows.length&&v.quality.rows.every(r=>r.verified),JSON.stringify(v.jobs));
  assert.ok(!calls.some(x=>/_r\d/.test(x)));
  assert.equal(v.recommendation,'no_blocking_findings',JSON.stringify(v.gaps));
  const dir=require('../src/lib/runs').prDir('acme/quality',20);
  const copy=tmpDir('arw-quality-drift-');
  require('node:fs').cpSync(dir,copy,{recursive:true});
  process.env.ARW_QUALITY_MODE='standard';
  const stale=require('../src/lib/driver').finish(copy);
  assert.equal(stale.status,'INVALIDATED');
  assert.equal(stale.recommendation,'needs_investigation');
  assert.ok(stale.gaps.some(g=>g.includes('drift')));
});
test('quality stage order and pilot matrix agree',()=>{
  const cells=require('../config/baselines/matrix-quality.json');
  assert.equal(cells.length,4);
  const plans=cells.slice(1).map(c=>quality.plan(units,[],[],c.env.ARW_QUALITY_STAGE));
  assert.ok(!plans[0][0].quality.includes('Q4'));
  assert.ok(plans[1][0].quality.includes('Q4'));
  assert.equal(plans[2][0].quality_stage,'full');
});

test('quality gates refuse unmatched runs, unknowns and confirmed root regression',()=>{
  const {pilot}=require('../scripts/quality/pilot');
  const f={visible:true,evidence:'VERIFIED',decision:'CONFIRMED_TP',human_root:'R1'};
  const row={run:'A',quality:'standard',status:'ELIGIBLE',config:'multi-agent',controls:'a',
    corpus:'main',case_id:'fixture',base:'b',head:'h',diff:'d',labels_hash:'l',tool:'t',
    executor:'custom',model:'test',effort:'high',workload:'diff',repeat:1,findings:[f],
    labels:[],cost:{},rebuttal:{}};
  assert.equal(pilot([row]).status,'NOT_RUN');
  const candidate={...row,run:'B',quality:'flow',findings:[{...f,human_root:'R2'}]};
  assert.equal(pilot([row,{...candidate,head:'different'}]).status,'INCONCLUSIVE');
  const result=pilot([row,candidate]);
  assert.equal(result.status,'STOP');
  assert.deepEqual(result.results[0].missing_roots,['R1']);
  assert.equal(pilot([row,{...candidate,findings:[f]}]).status,'INCONCLUSIVE');
});
test('deep synthesis cannot hide a valid finding behind a withdrawn target',()=>{
  const sha='a'.repeat(64);
  const refs=[{unit_id:'T1',role:'technical',path:'packets/technical/T1.json',sha256:sha}];
  const synthesis={schema_version:'1.0',context_digest:sha,role:'coordinator',packet_refs:refs,
    aliases:[{id:'F1',duplicate_of:'F2',reason:'same logic'}],
    overview:[{flow:'test',change:'fixture change',finding_ids:['F1'],
      evidence:[{kind:'code',path:'a',start_line:1,end_line:1,quote:'a valid quote'}]}],
    unverified:[],recommendation:'needs_investigation'};
  const env={sources:{context:{context_digest:sha},code:()=>['a valid quote']},expectedPacketRefs:refs,
    findingIds:new Set(['F1','F2']),recommendation:synthesis.recommendation,
    qualityFindings:[{id:'F1',cluster_id:'x'},{id:'F2',cluster_id:'x',state:'withdrawn'}]};
  const {validateSynthesis}=require('../src/lib/validate');
  const errors=validateSynthesis(synthesis,env);
  assert.ok(errors.some(e=>e.includes('visible target')),JSON.stringify(errors));
  env.qualityFindings[1].state='stands';
  assert.deepEqual(validateSynthesis(synthesis,env),[]);
});
test('random sample stays separate from priority and hidden checks',()=>{
  const {sample}=require('../scripts/quality/misses');
  const items=Array.from({length:70},(_,i)=>({blind_id:'B'+i}));
  const lookup=Object.fromEntries(items.map(({blind_id},i)=>[blind_id,{corpus:'main',visible:i<65}]));
  sample(items,lookup,(_,batches)=>{
    const {random,priority,hidden}=batches.main;
    assert.equal(new Set([...random,...priority,...hidden]).size,65);
    assert.equal(random.length,30);
    assert.equal(priority.length,30);
  });
});

test('verified findings remain visible with coverage gaps and each receives a blind rebuttal',async()=>{
  process.env.ARW_QUALITY_MODE='deep';
  process.env.ARW_QUALITY_STAGE='verify';
  const repo=makeRepo(),fake=require('./fixtures/fake-review-executor');
  const {sh}=require('./helpers'),fs=require('node:fs');
  fs.appendFileSync(require('node:path').join(repo.dir,'billing/fees.py'),'\nvalue = 3 # BUG: wrong amount\n');
  sh(repo.dir,['commit','-am','fixture change']);
  const calls=[];
  const executor=async args=>{
    if(args.prompt.includes('JOB: red-team rebuttal')) calls.push(args.prompt);
    return fake(args);
  };
  const {validation:v,report}=await require('../src/lib/pr-review').reviewPr({repo:'acme/quality',pr:21,executor,
    prepared:{info:{title:'quality',body:'',headRefName:'feature',baseRefName:'main',url:null},
    checkout:repo.dir,base:repo.base,head:sh(repo.dir,['rev-parse','HEAD'])},skipSynthesis:true});
  assert.ok(v.findings.length>=2,JSON.stringify(v.jobs));
  assert.ok(v.gaps.length>0);
  assert.ok(!v.jobs.some(j=>/_r[12]$/.test(j.unit_id)));
  assert.ok(calls.every(p=>p.includes('search upstream guards')));
  const text=fs.readFileSync(report,'utf8');
  for(const f of v.findings){
    assert.equal(f.state,'stands',JSON.stringify(f));
    assert.ok(calls.some(p=>p.includes(f.id)));
    assert.ok(text.includes(f.id));
  }
  assert.match(text,/wrong amount/);
  assert.match(text,/Finding audit/);
});
