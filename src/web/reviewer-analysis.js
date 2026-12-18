'use strict';
const {metrics,repairMetrics}=require('../lib/reviewer-study');

// An observed critical tail at the synthesis barrier. Only measure intervals
// recorded by the scheduler. Earlier dependency and queue waits are unknown.
function timeline(calls) {
  const intervals=calls.map(c=>({label:c.label,start:Date.parse(c.at),end:Date.parse(c.finished)}));
  if (!intervals.length || intervals.some(c=>!Number.isFinite(c.start+c.end) || c.start>c.end)) return null;
  const synthesis=intervals.filter(c=>c.label==='synthesis').sort((a,b)=>a.start-b.start);
  const work=intervals.filter(c=>c.label!=='synthesis' && c.label!=='preflight').sort((a,b)=>b.end-a.end);
  if (!synthesis.length || !work.length || work[0].end>synthesis[0].start) return null;
  const last=work[0], peer=work.find(c=>c.label!==last.label);
  const solo=Math.max(0,last.end-Math.max(last.start,peer?.end??last.start));
  return {last:last.label,lastMs:last.end-last.start,solo,
    barrier:synthesis[0].start-last.end,synthesis:synthesis.at(-1).end-synthesis[0].start};
}

function cost(ledger,receipts) {
  const calls=ledger.calls;
  // Never count a failed dispatch with placeholder zeroes as measured.
  function totals(group) {
    const m=metrics(group,{});
    const missing=group.filter(c=>c.status!=='returned' || c.missingInput ||
      c.missing_usage?.length || metrics([c],{}).total_tokens==null).length;
    const measured=group.filter(c=>c.status==='returned' && !c.missingInput && !c.missing_usage?.length &&
      metrics([c],{}).total_tokens!=null);
    const known=metrics(measured,{});
    return {calls:group.length,missing,tokens:missing?null:m.total_tokens,known:m.known_tokens,
      fresh:measured.length?known.fresh_input:null,cached:measured.length?known.cached:null,
      output:measured.length?known.output:null,reasoning:measured.length?known.reasoning:null,worker:m.worker_ms};
  }
  const groups=new Map();
  for (const c of calls) {
    if (!groups.has(c.label)) groups.set(c.label,[]);
    groups.get(c.label).push(c);
  }
  const byTask=[...groups].map(([label,calls])=>{
    const repair=repairMetrics(receipts,label);
    return {label,...totals(calls),repairs:repair?.calls??null,repairTokens:repair?.tokens??null};
  }).sort((a,b)=>b.known-a.known);
  const repairs=repairMetrics(receipts);
  return {...totals(calls),byTask,critical:timeline(calls),phases:ledger.phases,
    repairs:repairs?.calls??null,repairTokens:repairs?.tokens??null,transport:repairs?.transportRetries??null,
    timeline:calls.map(({label,at,finished,status,elapsed_ms})=>({label,at,finished,status,elapsed_ms}))};
}

function quality(row,assessments) {
  const count=label=>assessments.entries.filter(x=>x.label===label).length;
  const confirmed=count('Confirmed'),falsePositives=count('False positive'),graded=confirmed+falsePositives;
  const elapsed=Date.parse(row.decisionAt)-Date.parse(row.started);
  return {confirmed,falsePositives,missed:assessments.missed.length,assessed:assessments.entries.length,
    total:row.findings.length,graded,precision:graded ? confirmed/graded : null,
    timeToDecision:Number.isFinite(elapsed) && elapsed>=0 && row.decision!=='NOT_RECORDED' ? elapsed : null};
}
module.exports={cost,quality,timeline};
