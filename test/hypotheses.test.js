'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('../src/lib/hypotheses');
const {hypothesisVerdicts,tmpDir,scriptedExecutor}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('arw-hypothesis-test-');
const {validateAgainst,outputSchema}=require('../src/lib/schema');
const {computeOutcome}=require('../src/lib/outcome');
const env = { ARW_HYPOTHESIS_REVIEW: 'on' };
const fact = { file:'A.java', line:9, kind:'MUTATION', callback:{}, origins:[['A.java',3,'List']] };
const unit = () => ({id:'V0',roles:['business','technical'],java_review:{semantic:[fact],ids:[]}});
test('callback sites are owned once and the consumer being absent does not clear a write',()=>{
  const a=unit(), b={...unit(),id:'V1'};
  h.attach([a,b],{head_sha:'abc'},env);
  assert.equal(a.obligations.length,1);
  assert.equal(b.obligations,undefined);
  assert.equal(h.assigned(a,'business').length,0);
  assert.match(h.prompt(a,'technical'),/write_failure/);
  assert.equal(h.matrix([a,b],[])[0].verdict,'not_answered');
  const c=unit();
  h.attach([c],{},{});
  assert.equal(c.obligations,undefined);
});

test('packet schema, assignment, evidence and unresolved coverage stay consistent',()=>{
  const u=unit();
  h.attach([u],{},env);
  const v=hypothesisVerdicts(h.prompt(u,'technical'))[0];
  const packet={hypothesis_verdicts:[v],findings:[],coverage:[],item_verdicts:[]};
  const validate=(role='technical',verify=()=>[])=>h.validate(packet,u,role,verify);
  assert.deepEqual(validateAgainst('review',v,'hypothesisVerdict'),[]);
  assert.ok(validateAgainst('review',{...v,checks:'invalid'},'hypothesisVerdict').length);
  assert.ok(!outputSchema('review','packet').properties.hypothesis_verdicts);
  assert.ok(outputSchema('review','packet',true).properties.hypothesis_verdicts);
  assert.deepEqual(validate(),[]);
  assert.ok(validate('business').length);
  assert.ok(h.validate({findings:[]},u,'technical',()=>[]).length);
  const out=computeOutcome({units:[u],packets:[{unit_id:u.id,role:'technical',packet}],jobs:[],clusters:[],rebuttals:{},items:[]});
  assert.ok(out.gaps.some(g=>g.includes(v.id)));
  assert.equal(out.recommendation,'needs_investigation');
  packet.hypothesis_verdicts.push(v);
  assert.ok(validate().length);
  packet.hypothesis_verdicts.pop();
  v.verdict='refuted';
  assert.ok(validate().length);
  v.evidence.push({kind:'code',path:'A.java',start_line:9,end_line:9,quote:'a.add(x);'});
  Object.assign(v.checks[1],{result:'refuted',reason:'caller serializes writes',evidence_indices:[0]});
  assert.deepEqual(validate(),[]);
  assert.deepEqual(validate('technical',()=>['fabricated quote']),['fabricated quote']);
  v.verdict='supported';
  assert.ok(validate().length);
  v.checks.forEach(c=>Object.assign(c,{result:'supported',evidence_indices:[0]}));
  v.finding_ids=['F1'];
  assert.ok(validate().length);
  packet.findings=[{id:'F1',evidence:v.evidence}];
  assert.deepEqual(validate(),[]);
  v.evidence[0].revision='base';
  assert.ok(validate().length);
});

test('later read and throw rules are independent of shared write checks',()=>{
  const u=unit();
  u.java_review={ids:['JV06'],semantic:[{...fact,laterSourceReads:[11]},{kind:'THROW',file:'A.java',line:12}]};
  h.attach([u],{},{...env,ARW_HYPOTHESIS_RULES:'H02,H03'});
  assert.deepEqual(u.obligations.map(o=>o.rule),['H03','H02']);
  assert.throws(()=>h.settings({...env,ARW_HYPOTHESIS_RULES:'all'}));
});

test('hint snapshots exclude self, other repositories and unapproved or corrupt data',()=>{
  const fs=require('node:fs'),path=require('node:path'),{sha256}=require('../src/lib/util');
  const file=path.join(tmpDir(),'approved.json');
  const hints=[{id:'a',scope:'r/a',rule:'H01',approved_at:'2025-01-01',text:'Check scheduler.',
    sources:[1,2].map(pr=>({pr,repo:'r/a',base:'b',head:'h'+pr,at:'2024-01-01'}))}];
  const flags={ARW_FEEDBACK_HINTS:'on',ARW_FEEDBACK_HINTS_FILE:file};
  const save=()=>fs.writeFileSync(file,JSON.stringify({digest:sha256(JSON.stringify(hints)),hints}));
  save();
  const run=(repo,pr,head_sha)=>{
    const u=unit();
    h.attach([u],{repo,pr,head_sha},flags);
    return h.prompt(u,'technical');
  };
  assert.match(run('r/a',3,'new'),/Check scheduler/);
  assert.equal(run('r/a',1,'new'),'');
  assert.equal(run('r/a',3,'h2'),'');
  assert.equal(run('r/b',3,'new'),'');
  fs.writeFileSync(file,JSON.stringify({digest:'bad',hints}));
  assert.throws(()=>run('r/a',3,'new'),/checksum/);
  delete hints[0].approved_at;
  save();
  assert.throws(()=>run('r/a',3,'new'));
});

test('experiment arms and gates distinguish quality, pending labels and cost',()=>{
  const {cells}=require('../scripts/java-review-matrix');
  const [a,b]=cells('fast-hypothesis');
  assert.deepEqual(Object.keys(a.env).filter(k=>a.env[k]!==b.env[k]),['ARW_HYPOTHESIS_REVIEW']);
  assert.equal(a.env.ARW_JAVA_ANALYSIS_LEVEL,'diff');
  assert.deepEqual(cells('pilot-combined').map(c=>c.name),['A','B','C','D']);
  const {decide}=require('../scripts/hypothesis-matrix');
  const base={precision:1,finding_precision:1,activated:0,fp:0,recall:.75,macro:.625,root_recall:.6,full:2,tokens:100,wall_ms:100,p95_ms:100};
  const better={...base,activated:1,recall:.875,macro:.875,root_recall:.8,full:3};
  const run=(extra,opts)=>decide(base,{...better,...extra},{missing:[],...opts});
  assert.equal(run({}),'PILOT_IMPROVED');
  assert.equal(run({tokens:116}),'OVER_BUDGET');
  assert.equal(run({precision:null}),'INCONCLUSIVE');
  assert.equal(run({},{lost:true}),'REGRESSION');
  assert.equal(run({},{holdout:true,ci:{lo:0}}),'INCONCLUSIVE');
});

// Seen on appsmithorg/appsmith#39971. A no-op consumer alone cleared the write.
test('a no-op consumer does not refute an unexamined failure at the write',async()=>{
  const u=unit();
  h.attach([u],{head_sha:'a'},env);
  const exec=scriptedExecutor(prompt=>{
    const [v]=hypothesisVerdicts(prompt);
    v.verdict='refuted';
    v.evidence=[{kind:'code',path:'A.java',start_line:9,end_line:9,quote:'items.add(value);'},
      {kind:'code',path:'A.java',start_line:15,end_line:15,quote:'return empty();'}];
    v.checks=['shared_state','feasible_overlap','missing_protection','observable_failure'].map((id,i)=>({
      id,result:i===3?'refuted':'supported',evidence_indices:[i===3?1:0],
      reason:i===3?'The consumer ignores the list. No write failure established.':'Shared callback mutation.'}));
    return JSON.stringify({hypothesis_verdicts:[v],findings:[]});
  });
  const res=await exec({prompt:h.prompt(u,'technical'),attemptDir:tmpDir('arw-hypothesis-attempt-')});
  const packet=JSON.parse(res.output);
  const validate=()=>h.validate(packet,u,'technical',()=>[]);
  assert.match(validate().join(' '),/write_failure/);
  const v=packet.hypothesis_verdicts[0];
  v.checks[3].id='consumer_effect';
  v.checks.push({id:'write_failure',result:'unknown',reason:'No scheduling evidence',evidence_indices:[]});
  assert.ok(validate().length);
  v.verdict='cannot_determine';
  assert.deepEqual(validate(),[]);
  v.verdict='refuted';
  Object.assign(v.checks[4],{result:'refuted',reason:'consumer is empty',evidence_indices:[1]});
  assert.ok(validate().length);
  Object.assign(v.checks[4],{reason:'The write is covered by recovery',evidence_indices:[0,1]});
  assert.deepEqual(validate(),[]);
});
