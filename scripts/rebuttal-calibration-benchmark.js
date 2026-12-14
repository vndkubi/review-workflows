'use strict';
// Offline only. Replay the classification step on historical metadata, never
// revalidate a stale run or replace a packet. All output stays in _study.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {performance} = require('node:perf_hooks');
const root = path.resolve(__dirname, '..');
const runs = path.join(root,'runs'), out = path.join(root,'_study/rebuttal-calibration');
fs.mkdirSync(out,{recursive:true});
const dirs = p => fs.existsSync(p) ? fs.readdirSync(p,{withFileTypes:true}).filter(x=>x.isDirectory()).map(x=>path.join(p,x.name)) : [];
const read = p => fs.existsSync(p) ? JSON.parse(fs.readFileSync(p,'utf8')) : {};
const write = (name,x) => fs.writeFileSync(path.join(out,name),JSON.stringify(x,null,2)+'\n');
const hash = x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const csv = (name, rows) => {
  const keys = Object.keys(rows[0] || {});
  const cell = x => '"'+String(x??'').replace(/^[=+@-]/,"'$&").replaceAll('"','""')+'"';
  fs.writeFileSync(path.join(out,name),[keys,...rows.map(o=>keys.map(k=>o[k]))].map(r=>r.map(cell).join(',')).join('\n')+'\n');
};
const samples=[], seen=new Set();
for (const scope of [runs,...dirs(runs)]) for (const d of dirs(path.join(scope,'prs'))) {
  const identity = read(path.join(d,'run.json')).identity || {};
  for (const r of dirs(path.join(d,'review/revisions'))) {
    const v = read(path.join(r,'validation.json'));
    if (!Array.isArray(v.findings)) continue;
    const ctx = read(path.join(r,'context.json'));
    const key = hash([v.context_digest||r,v.validated_at,v.findings,v.recommendation]);
    const info={scope:path.basename(scope),repo:identity.repo,pr:identity.pr,head:ctx.source?.head_sha,
      revision:path.basename(r),model:ctx.execution?.model||'unknown',duplicate:seen.has(key),
      workload:identity.intent==='confirmed'?'spec':identity.intent||identity.ticket?'unconfirmed_or_unknown':'diff_only'};
    seen.add(key);
    samples.push({info,v});
  }
}
const unique=samples.filter(x=>!x.info.duplicate);
const all=unique.flatMap(x=>x.v.findings);
const own=all.filter(x=>['P1','P2'].includes(x.severity)&&x.id===x.rebuttal_from);
const gates=['reachable','pr_introduced','in_repo_contract','concrete_harm'];
const complete=x=>gates.every(k=>['yes','no','unknown'].includes(x.rebuttal_gates?.[k]));
const signature=x=>complete(x)?gates.map(k=>x.rebuttal_gates[k]).join('/'):'missing';
const counts = list => list.reduce((a,k)=>{a[k]=(a[k]||0)+1;return a;},{});
const baseline={snapshots:samples.length,unique:unique.length,findings:all.length,own:own.length,
  by_gates:counts(own.map(signature)),by_workload:counts(unique.map(x=>x.info.workload)),
  by_model:counts(unique.map(x=>x.info.model)),sources:hash(samples)};
console.log(baseline);
if(process.argv.includes('--baseline')) { write('baseline.json',baseline); process.exit(0); }
assert.deepEqual(baseline,read(path.join(out,'baseline.json')),'historical data changed');
const {calibrate} = require('../src/lib/rebuttal-calibration');
const rows=[],clusters=[],scores=[];
// Independently adjudicated Phase 1 findings only. Four line labels are
// one regression. Cluster warnings count as visibility, never confirmation.
const known=new Map([
  ['a4c53f3211232b57',['V0-technical-F1']],
  ['4445272058f44573',['T1-technical-F1','V0-technical-F1']],
  ['e14a207ad2ecb7ef',['T1-technical-F1','V0-technical-F1']],
]);
for (const mode of ['off','shadow','on']) {
  const score={mode,snapshots:unique.length,findings:0,withdrawn:0,needs_verification:0,conflicts:0,withdrawal_warnings:0,
    direct_missing_gates:0,changes:0,blocking_promotions:0,recommendation_changes:0,model_calls:0,
    known_runs:0,detected:0,visible:0,standing:0};
  for (const {info,v} of samples) {
    const res=calibrate(v.findings,mode);
    const alerts=res.diagnostics?.alerts||[];
    if(mode!=='on')assert.deepEqual(res.findings,v.findings);
    for(const a of alerts)clusters.push({...info,mode,type:a.type,cluster:a.cluster_id,ids:a.ids.join('|'),differences:a.differences.join('|')});
    if(!info.duplicate){
      score.conflicts+=alerts.filter(a=>a.type==='CONFLICTING_REBUTTALS').length;
      score.withdrawal_warnings+=alerts.filter(a=>a.type==='MULTIPLE_WITHDRAWN_REGRESSION_CANDIDATES').length;
    }
    const blocks=x=>['P1','P2'].includes(x.severity)&&x.state!=='withdrawn'&&(!x.bucket||x.bucket==='defect')&&!x.suggestion;
    const changed=v.findings.some(blocks)!==res.findings.some(blocks);
    if(!info.duplicate&&changed)score.recommendation_changes++;
    const labels = known.get(info.revision);
    if (labels && !info.duplicate && info.head==='666978f9e10c3815ea8eb1027ae2489d31ccbf7c') {
      score.known_runs++;
      const matched=res.findings.filter(m=>labels.includes(m.id));
      if(matched.length)score.detected++;
      if(matched.some(m=>m.state!=='withdrawn'||m.rebuttal_alert))score.visible++;
      if(matched.some(m=>m.state==='stands'))score.standing++;
    }
    const proposed=new Map(res.diagnostics?.proposals.map(p=>[p.id,p.reason]));
    for(const [i,m] of res.findings.entries()){
      const old=v.findings[i];
      rows.push({...info,mode,id:m.id,severity:m.severity,cluster:m.cluster_id,own:m.id===m.rebuttal_from,
        gates:signature(m),before:old.state,after:m.state,bucket:m.bucket,proposal:proposed.get(m.id),
        alert:m.rebuttal_alert,known_regression:labels?.includes(m.id)?'yes':'unlabelled',
        original_recommendation:v.recommendation,blocking_changed:changed});
      if(info.duplicate)continue;
      score.findings++;
      if(m.state==='withdrawn')score.withdrawn++;
      if(m.bucket==='needs_verification'&&m.state!=='withdrawn')score.needs_verification++;
      if(m.id===m.rebuttal_from&&['P1','P2'].includes(m.severity)&&!complete(m))score.direct_missing_gates++;
      if(old.state!==m.state||old.bucket!==m.bucket)score.changes++;
      if(!blocks(old)&&blocks(m))score.blocking_promotions++;
    }
  }
  const eligible=own.filter(complete);
  if(!eligible.length)throw Error('No eligible direct rebuttals for the timing benchmark');
  const data=Array.from({length:1000},(_,i)=>({...eligible[i%eligible.length],id:String(i),rebuttal_from:String(i),unit_id:String(i),cluster_id:'C'+Math.floor(i/2)}));
  const timings=[];
  for(let i=0;i<35;i++){
    const t=performance.now();calibrate(data,mode);
    if(i>=5)timings.push(performance.now()-t);
  }
  timings.sort((a,b)=>a-b);
  score.median_ms=timings[14].toFixed(3);score.p95_ms=timings[28].toFixed(3);
  scores.push(score);
  assert.equal(score.blocking_promotions,0);
  assert.equal(score.recommendation_changes,0);
  if (mode==='on') assert.equal(score.visible,score.known_runs);
}
assert.equal(hash(samples),baseline.sources);
csv('replay.csv',rows);csv('clusters.csv',clusters);csv('scorecard.csv',scores);
console.table(scores);
