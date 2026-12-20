'use strict';
// Scorer only. Input format is the pair of historical, independently graded
// repository runs. Never place this directory inside the reviewer's inputs.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {loadEnv,sha256,sha256Value}=require('../../src/lib/util');
const {replay,keyOf}=require('./replay');
const {seal}=require('./snapshot');

function buildLabels(runs,comparison) {
  const categories=new Map(comparison.catalog.map(c=>[c.key,c]));
  assert.equal(categories.size,comparison.catalog.length,'Duplicate category');
  for(const c of categories.values()){
    assert.ok(typeof c.key==='string' && c.key.trim() && ['yes','no','unknown'].includes(c.status),'Invalid grade');
  }
  const rows=[];
  for (const run of runs) {
    const grades=Object.values(comparison).filter(c=>c?.id===run.id);
    assert.equal(grades.length,1,'Expected exactly one grade for run');
    const [grade]=grades;
    const byId=new Map(grade.rows.map(row=>[row.id,row.key]));
    const provisional=new Map(grade.provisional.map(q=>[q.unit+'/'+keyOf(q),q.key]));
    const keys=new Set();
    for (const call of run.calls) for (const item of call.findings||[]) {
      const fingerprint=call.unit+'/'+item.claim;
      if (keys.has(fingerprint)) continue;
      keys.add(fingerprint);
      const matched=item.report_ids.map(id=>byId.get(id));
      if (!matched.length) matched.push(provisional.get(fingerprint));
      for (const key of matched) {
        const g=categories.get(key);
        assert.ok(g,'Unlabelled claim');
        rows.push({run:run.id,fingerprint,first:call.receipt,reported:item.report_ids.length>0,
          group:key,status:g.status,oracle:g.oracle,domain:g.domain});
      }
    }
    assert.equal(rows.filter(r=>r.run===run.id&&r.reported).length,grade.rows.length);
    assert.equal(rows.filter(r=>r.run===run.id&&!r.reported).length,grade.provisional.length);
    assert.equal(byId.size,grade.rows.length);
    assert.equal(provisional.size,grade.provisional.length);
  }
  const keep=[...new Set(rows.filter(r=>r.status==='yes').map(r=>r.group))].sort();
  return {rows,keep};
}

function checkCases(oracle,controls,catalog) {
  const labels=new Set();
  assert.ok(oracle.primary.length>0,'Expected at least one primary case');
  for(const entry of [...oracle.primary,...oracle.supplementary]) {
    assert.ok(Array.isArray(entry)&&typeof entry[0]==='string'&&entry[0].trim(),'Invalid case');
    const id=entry[0];
    assert.ok(!labels.has(id),'Duplicate case '+id);
    labels.add(id);
  }
  for(const c of catalog) for(const id of [...(c.oracle||[]),...(c.partial||[])]) {
    assert.ok(labels.has(id),'Unknown case '+id);
  }
  const releases=Object.entries(controls.releases);
  const original=releases.find(([k])=>k===oracle.tag)?.[1];
  assert.ok(original,'Missing results for the labelled revision');
  const negativeIds=release=>Object.keys(release.results).filter(k=>/^N\d+$/.test(k)).sort();
  const negatives=negativeIds(original);
  assert.ok(negatives.length>0,'Missing negative controls');
  for(const [tag,release] of releases) {
    if(release.tag!==undefined)assert.equal(release.tag,tag,'Control release tag mismatch');
    assert.deepEqual(negativeIds(release),negatives,'Negative controls differ across releases');
    for(const id of negatives) {
      assert.ok(!labels.has(id),'Duplicate case '+id);
      assert.equal(release.results[id].meets,true,'Negative control failed '+id);
    }
    for(const [id] of oracle.primary) assert.equal(typeof release.results[id]?.meets,'boolean','Missing outcome for '+id);
  }
  for(const [id] of oracle.primary) {
    assert.equal(original.results[id].meets,false,'Case not reproduced at the labelled revision '+id);
    assert.ok(releases.some(([tag,r])=>tag!==oracle.tag && r.results[id].meets),'Case has no passing control '+id);
  }
  return negatives;
}

function lock(base,digest,pilot,target) {
  // Reconstruct all sent prompts using only the sealed source and the
  // corresponding earlier responses BEFORE opening any scoring material.
  const runs=replay(base,digest);
  const inputs={};
  function read(name) {
    const bytes=fs.readFileSync(path.join(pilot,name));
    inputs[name]=sha256(bytes);
    return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
  }
  const start=read('start.json'), oracle=read('oracle.json');
  assert.equal(start.oracleSha256.toLowerCase(),inputs['oracle.json']);
  assert.equal(start.sha,oracle.sha);
  const index=JSON.parse(fs.readFileSync(path.join(base,'index.json'),'utf8'));
  assert.equal(oracle.sha,index.sha,'Labels describe a different revision');
  const controls=read('controls.json');
  const comparison=read('final-comparison.json');
  const locked=buildLabels(runs,comparison);
  for (const run of runs) {
    const grade=Object.values(comparison).find(c=>c?.id===run.id);
    assert.equal(grade.audit.version,oracle.sha);
    assert.equal(grade.audit.oracle_sha256,inputs['oracle.json']);
  }
  const negatives=checkCases(oracle,controls,comparison.catalog);
  const scoring={version:1,baseline:digest,inputs,trace_sha256:sha256Value(runs),negatives,
    primary:oracle.primary.length,supplementary:oracle.supplementary.length,
    reported:locked.rows.filter(r=>r.reported).length,unreported:locked.rows.filter(r=>!r.reported).length,
    keep_groups:locked.keep.length,verified_prompts:runs.reduce((s,r)=>s+r.prompts_verified,0),
    grouping:'Same mechanism, triggering condition and observable effect. Preserve multiplicity in the raw ledger.',
    acceptance:'Zero false evidence or lost prior claims. Compare discovery, reported and supported findings separately. No live winner from retrospective replay.'};
  fs.mkdirSync(target,{mode:0o700});
  for(const [name,obj] of Object.entries({scoring,oracle,controls,locked,catalog:comparison.catalog})) {
    fs.writeFileSync(path.join(target,name+'.json'),JSON.stringify(obj,null,2)+'\n',{flag:'wx',mode:0o600});
  }
  return {...scoring,seal:seal(target)};
}
if (require.main===module) {
  loadEnv();
  console.log(JSON.stringify(lock(...process.argv.slice(2))));
}
module.exports={buildLabels,lock};
