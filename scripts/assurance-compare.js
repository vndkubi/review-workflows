'use strict';
// Offline guardrails around the existing paired statistics. Never promote automatically.
const {loadRun,pairedStats} = require('../src/lib/eval');
const {sha256Value} = require('../src/lib/util');

function summarize(card) {
  const rows=card.cases;
  const planned=card.planned_cases.length*card.repeat;
  const sum=key=>rows.reduce((n,r)=>n+(r[key] || 0),0);
  const tokenComplete=rows.length>0 && rows.every(r=>r.usage_complete && r.cost);
  const tokens=key=>tokenComplete ? rows.reduce((n,r)=>n+r.cost[key],0) : null;
  const clean=rows.filter(r=>r.clean && r.complete);
  const sorted=rows.map(r=>r.wall_ms).filter(Number.isFinite).sort((a,b)=>a-b);
  const percentile=p=>sorted[Math.ceil(p*sorted.length)-1] ?? null;
  const completed=rows.filter(r=>r.complete).length;
  return {planned,attempted:rows.length,completed,unrun:planned-rows.length,
    incomplete:rows.length-completed,expected_scored:sum('expected'),found:sum('found'),
    recall_scored:sum('expected') ? sum('found')/sum('expected') : null,
    unlabelled:sum('unlabelled'),clean_completed:clean.length,
    clean_alarm_rate:clean.length ? clean.filter(r=>r.clean_alarm).length/clean.length : null,
    verification_gaps:rows.length && rows.every(r=>Number.isInteger(r.verification_gaps)) ? sum('verification_gaps') : null,
    input:tokens('input_tokens'),output:tokens('output_tokens'),cached:tokens('cached_input_tokens'),
    p50_ms:percentile(.5),p95_ms:percentile(.95),wall_samples:sorted.length};
}

function compare(a,b) {
  const reasons=[];
  for (const key of ['tool_sha256','corpus_sha256','config_sha256','assurance_controls','repeat','model','effort','executor','planned_cases']) {
    if (a[key]==null || b[key]==null || sha256Value(a[key])!==sha256Value(b[key])) reasons.push(key);
  }
  if (a.assurance_mode!=='shadow' || b.assurance_mode!=='review') reasons.push('expected shadow vs review');
  if (a.model!=='gpt-6-luna') reasons.push('model not pinned to Luna');
  if(!a.planned_cases || !b.planned_cases) return {status:'INCOMPARABLE',reasons};
  const before=summarize(a),after=summarize(b);
  const keyed=card=>new Map(card.cases.map(r=>[JSON.stringify([r.id,r.repeat||1]),r]));
  const left=keyed(a),right=keyed(b);
  if (left.size!==a.cases.length || right.size!==b.cases.length) reasons.push('duplicate pair');
  const lost=[],gained=[];
  for (const [key,row] of left) {
    const other=right.get(key);
    if (!row.complete || !other?.complete) continue;
    const labels=new Map((other.details?.expected || []).map(e=>[e.id,e]));
    for (const e of row.details?.expected || []) {
      const next=labels.get(e.id);
      if (!next) { reasons.push('changed label '+key); continue; }
      if (e.found!==next.found) (e.found?lost:gained).push({case:row.id,repeat:row.repeat||1,label:e.id});
    }
  }
  const invalid=reasons.length>0;
  for (const card of [a,b]) {
    const rows=keyed(card);
    for(const id of card.planned_cases) for(let i=1;i<=card.repeat;i++)
      if (!rows.get(JSON.stringify([id,i]))?.complete) reasons.push('incomplete '+card.id+' '+id+' #'+i);
  }
  const partial=reasons.length>0;
  if (invalid) return {status:'INCOMPARABLE', reasons, before, after, paired:null};
  if (before.unlabelled || after.unlabelled) reasons.push('blind adjudication required');
  if (before.input==null || after.input==null) reasons.push('unknown token usage');
  if (lost.length) reasons.push('review lost labels');
  if (before.clean_alarm_rate==null || after.clean_alarm_rate==null) reasons.push('missing clean controls');
  else if (after.clean_alarm_rate>before.clean_alarm_rate) reasons.push('clean alarms increased');
  return {status:invalid?'INCOMPARABLE':partial?'PARTIAL':reasons.length?'REVIEW_REQUIRED':'PAIRED',
    reasons,before,after,...(invalid?{}:{lost,gained}),paired:partial?null:pairedStats(a,b)};
}
if(require.main===module){
  const [a,b]=process.argv.slice(2);
  if (!a || !b) throw Error('usage: node scripts/assurance-compare.js <before> <after>');
  const result=compare(loadRun(a),loadRun(b));
  console.log(JSON.stringify(result,null,2));
  if (result.status!=='PAIRED') process.exitCode=2;
}
module.exports={compare,summarize};
