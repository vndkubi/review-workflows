'use strict';
// Seen on Anuken/Mindustry#12594: a real command-picker regression was
// withdrawn twice, and a different run returned opposite verdicts in C1.
const test=require('node:test');
const assert=require('node:assert/strict');
process.env.ARW_RUNS_DIR=require('./helpers').tmpDir('arw-calibration-');
const {computeOutcome,effectiveAliases}=require('../src/lib/outcome');
const yes={reachable:'yes',pr_introduced:'yes',in_repo_contract:'yes',concrete_harm:'yes'};
const contract={...yes,in_repo_contract:'no'};
const both={...contract,concrete_harm:'no'};
function run(rows,mode='on',options={}){
  const ids=rows.map((_,i)=>'T'+i+'-technical-F1');
  const packets=ids.map((id,i)=>({unit_id:'T'+i,role:'technical',packet:{findings:[{id,title:'Picker lost',severity:'P2',evidence:[],...options.fields}],coverage:[],item_verdicts:[],viewpoint_verdicts:[],impact_verdicts:[]}}));
  const rebuttals=new Map();
  rows.forEach((g,i)=>{if(g)rebuttals.set(ids[i],{verdict:'FINDING_WITHDRAWN',defense_attempted:'[GATES '+Object.entries(g).map(([k,v])=>k+'='+v).join(' ')+'] checked'});});
  return computeOutcome({packets,rebuttals,jobs:[],units:[],items:[],
    clusters:[{id:'C1',members:ids,canonical_id:ids[0],votes:ids.length}],
    env:{ARW_REBUTTAL_CALIBRATION:mode,...options.env}});
}
test('Luna: flag the contract-only withdrawal without hiding the standing P2',()=>{
  const r=run([contract,yes]);
  assert.equal(r.findings[0].bucket,'needs_verification');
  assert.equal(r.findings[0].state,'disputed');
  assert.equal(r.findings[0].trust_tier,'DISPUTED');
  assert.equal(r.findings[0].rebuttal_calibration.original_state,'withdrawn');
  assert.equal(r.findings[1].state,'stands');
  assert.equal(r.recommendation,'changes_requested');
  assert.deepEqual(r.rebuttal_calibration.alerts[0].differences,['in_repo_contract']);
  assert.equal(r.rebuttal_calibration.alerts[0].type,'CONFLICTING_REBUTTALS');
  assert.equal(effectiveAliases({aliases:[{id:r.findings[1].id,duplicate_of:r.findings[0].id}]},r.findings).length,0);
});
test('DeepSeek: two own withdrawals show one caution, neither blocks',()=>{
  const r=run([both,both]);
  assert.deepEqual(r.findings.map(m=>m.state),['withdrawn','withdrawn']);
  assert.equal(r.rebuttal_calibration.alerts[0].type,'MULTIPLE_WITHDRAWN_REGRESSION_CANDIDATES');
  assert.equal(r.recommendation,'no_blocking_findings');
  assert.equal(r.complete,true);
});
test('preserve stronger policy and keep unknown separate from withdrawal',()=>{
  assert.equal(run([contract]).recommendation,'no_blocking_findings');
  const unknown={...contract,in_repo_contract:'unknown'};
  const r=run([unknown]);
  assert.equal(r.findings[0].state,'unresolved');
  assert.equal(r.findings[0].bucket,'needs_verification');
  assert.equal(run([unknown],'on',{env:{ARW_UNRESOLVED_BLOCKS:'on'}}).recommendation,'changes_requested');
  assert.equal(run([contract],'on',{env:{ARW_REDTEAM_ACTION:'flag'}}).recommendation,'changes_requested');
});
test('off and shadow preserve decisions, shadow only records proposals',()=>{
  const off=run([contract,yes],'off'),shadow=run([contract,yes],'shadow');
  assert.equal(off.rebuttal_calibration,undefined);
  assert.equal(shadow.rebuttal_calibration.proposals.length,1);
  const {rebuttal_calibration,...unchanged}=shadow;
  assert.deepEqual(unchanged,off);
  assert.deepEqual(run([contract,yes]),run([contract,yes]));
});
test('no resurrection of rebutted, legacy, single, suggestion, test-only or pre-existing findings',()=>{
  for(const g of [both,{...contract,reachable:'no'},{...contract,pr_introduced:'no'}]){
    const r=run([g]);
    assert.equal(r.findings[0].state,'withdrawn');
    assert.deepEqual(r.rebuttal_calibration.alerts,[]);
  }
  for(const fields of [{severity:'P3'},{severity:'P4'},{category:'test_gap'},{evidence:[{kind:'code',path:'tests/test.js'}]}]){
    assert.equal(run([contract],'on',{fields}).rebuttal_calibration.proposals.length,0);
  }
  const {calibrate}=require('../src/lib/rebuttal-calibration');
  const base=run([contract],'off').findings[0];
  for(const delta of [{pre_existing:true},{suggestion:true},{test_only:true},{rebuttal_gates:null},{rebuttal_gates:{}},{rebuttal_from:'other'}]){
    const m={...base,...delta};
    assert.deepEqual(calibrate([m],'on').findings,[m]);
  }
});
test('distinct direct rebuttals and cluster membership are both required',()=>{
  const {calibrate}=require('../src/lib/rebuttal-calibration');
  const [a,b]=run([both,both],'off').findings;
  for(const delta of [{unit_id:a.unit_id},{cluster_id:'C2'},{rebuttal_from:a.id},{severity:'P4'},{test_only:true},{pre_existing:true},{rebuttal_gates:{...both,reachable:'no'}}]){
    assert.deepEqual(calibrate([a,{...b,...delta}],'on').diagnostics.alerts,[]);
  }
  assert.deepEqual(run([yes,yes]).rebuttal_calibration.alerts,[]);
  assert.deepEqual(run([yes,null]).rebuttal_calibration.alerts,[]);
});
