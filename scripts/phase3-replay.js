'use strict';
// Offline, read-only replay. Run from the repository root. No model calls.
const assert=require('node:assert/strict');
const {canonicalizeCandidate,makeSources,validateRebuttal,parseRebuttalGates}=require('../src/lib/validate');
const {parseModelJson,sha256Value}=require('../src/lib/util');
const {calibrate}=require('../src/lib/rebuttal-calibration');
const {recover}=require('../src/lib/json-recovery');
const {integrity}=require('../src/lib/packet-completion');
const {attribution}=require('../src/lib/token-attribution');
const fs=require('fs'),p=require('path'),read=f=>JSON.parse(fs.readFileSync(f));
const dirs=d=>fs.existsSync(d)?fs.readdirSync(d,{withFileTypes:true}).filter(x=>x.isDirectory()).map(x=>p.join(d,x.name)):[];
const runs=['runs',...dirs('runs')].flatMap(x=>dirs(p.join(x,'prs'))).flatMap(d=>dirs(p.join(d,'review/revisions')).map(r=>({r,d})));
const out='_study/phase3-reliability/';
fs.mkdirSync(out,{recursive:true});
const csv=(name,rows)=>{
  if(!rows.length)return;
  const keys=Object.keys(rows[0]);
  const line=row=>row.map(v=>'"'+String(v??'').replaceAll('"','""')+'"').join(',');
  fs.writeFileSync(out+name+'.csv',[keys,...rows.map(r=>keys.map(k=>r[k]))].map(line).join('\n')+'\n');
};
const recovery=[],evidence=[],tokens=[],tools=[],summary=[],seen=new Set();
let scanned=0;
for(const {r,d} of runs){
  const arm=p.basename(p.dirname(p.dirname(d)));
  const live=arm==='evidence-ab-p3';
  if(!live)for(const a of dirs(p.join(r,'attempts')).sort()){
    const m=/^rebuttal-((.+)-technical-F\d+)-(\d+)$/.exec(p.basename(a));
    if(!p.basename(a).startsWith('rebuttal-')||!fs.existsSync(a+'/raw-candidate.txt'))continue;
    const raw=fs.readFileSync(a+'/raw-candidate.txt','utf8');
    scanned++;
    try{parseModelJson(raw);continue;}catch{}
    const fixed=recover(raw);
    if(!fixed||!m){recovery.push({arm,attempt:p.basename(a),valid:false});continue;}
    const [,id,unit,n]=m;
    const finding=read(r+'/packets/technical/'+unit+'.json').findings.find(f=>f.id===id);
    const ctx=read(r+'/context.json'),sources=makeSources(d,ctx);
    const x={...fixed.value,schema_version:'1.0',role:'red-team',finding_id:id,context_digest:ctx.context_digest,finding_sha256:sha256Value(finding)};
    canonicalizeCandidate(x,sources);
    const errors=validateRebuttal(x,{finding,sources});
    assert.deepEqual(errors,[]);
    const key=r+'/'+id,first=!seen.has(key);
    seen.add(key);
    const later=Object.values(read(r+'/receipts.json')).flat().filter(t=>first&&t.label==='rebuttal-'+id&&t.attempt>Number(n));
    const v=read(r+'/validation.json');
    const eff=require('../src/lib/outcome').effectiveRebuttalVerdict(x);
    const state={FINDING_STANDS:'stands',FINDING_WITHDRAWN:'withdrawn',UNRESOLVED:'unresolved'}[eff.verdict];
    const replay=calibrate(v.findings.map(f=>f.id===id?{...f,state,rebuttal_gates:parseRebuttalGates(x.defense_attempted)}:f),'on');
    const blocking=replay.findings.some(f=>['P1','P2'].includes(f.severity)&&f.state!=='withdrawn'&&f.bucket==='defect'&&!f.suggestion);
    recovery.push({arm,attempt:p.basename(a),valid:true,removed:fixed.removed_chars,verdict:x.verdict,final:read(r+'/rebuttals/'+id+'.json').verdict,
      state,calibration_alerts:replay.diagnostics?.alerts.length,original:v.recommendation,projected:blocking?'changes_requested':v.gaps.length?'needs_investigation':'no_blocking_findings',
      later_calls:later.length,later_input:later.reduce((s,t)=>s+t.usage.input_tokens,0)});
  }
  if(!['evidence-ab-a1','evidence-ab-a2','evidence-ab-b2','live-camel-31818','evidence-ab-p3'].includes(arm))continue;
  const v=read(r+'/validation.json'),units=read(r+'/units.json').units;
  for(const ref of v.artifacts.packets){
    const file=r+'/attempts/'+ref.unit_id+'-'+ref.role+'-1/draft.json';
    if(!fs.existsSync(file))continue;
    if(!Object.values(read(r+'/receipts.json')).flat().some(t=>t.label===ref.unit_id+'-'+ref.role&&t.attempt>1))continue;
    const rows=integrity(read(file).findings,read(r+'/'+ref.path).findings,units.find(u=>u.id===ref.unit_id));
    for(const row of rows)evidence.push({arm,...row,warning:row.warning||''});
  }
  const t=attribution(d,r);
  const all=[d+'/plan-work',r].flatMap(base=>Object.values(read(base+'/receipts.json')).flat());
  for(const [axis,groups] of Object.entries({stage:t.stages,attempt:t.attempts})){
    for(const metric of ['input','output','cached','uncached','calls'])assert.equal(Object.values(groups).reduce((s,b)=>s+b[metric],0),t.total[metric]);
    for(const [name,b] of Object.entries(groups))tokens.push({arm,axis,name,...b});
  }
  assert.equal(t.total.input,all.reduce((s,b)=>s+b.usage.input_tokens,0));
  tools.push(...t.tools.map(b=>({arm,...b})));
  const queue=p.join(p.dirname(p.dirname(d)),'.jobs/queue.json');
  const job=fs.existsSync(queue)?read(queue).jobs.find(j=>j.target?.id===p.basename(d)):null;
  const wall=job?.finished_at?Date.parse(job.finished_at)-Date.parse(job.started_at):null;
  summary.push({arm,source:"receipts",wall_ms:wall,...t.total,retry_input:t.retry_input,rejected:t.rejected,review_calls:t.calls.filter(c=>c.stage!=='Preflight').length,
    recovered:t.recovered,mcp:t.tools.reduce((s,b)=>s+b.calls,0),cross_reads:t.cross_reads,incomplete_logs:t.incomplete_logs,
    status:v.status,recommendation:v.recommendation,gaps:v.gaps.length,findings:v.findings.length});
}
// Failed preflight predates the first receipt. Include observed usage without
// inventing either review calls or an outcome for this control.
const failed='runs/evidence-ab-b1';
if(fs.existsSync(failed+'/.preflight/events.jsonl')){
  const job=read(failed+'/.jobs/queue.json').jobs[0];
  if(job.status==='failed'){
    const events=fs.readFileSync(failed+'/.preflight/events.jsonl','utf8').trim().split(/\r?\n/).map(JSON.parse);
    const result=require('../src/lib/codex').summarizeEvents(events.map(e=>JSON.stringify(e)).join('\n'));
    const t=require('../src/lib/token-attribution').summarize([{...result,label:'preflight'}]);
    summary.push({arm:'evidence-ab-b1',source:'preflight events',wall_ms:Date.parse(job.finished_at)-Date.parse(job.started_at),
      ...t.total,status:'PREFLIGHT_FAILED',review_calls:0});
  }
}
csv('json-recovery',recovery);
csv('evidence-integrity',evidence);
csv('token-attribution',tokens);
csv('tool-analysis',tools);
csv('live-scorecard',summary);
const baseline={scanned,recovery,evidence,summary:summary.filter(t=>t.arm!=='evidence-ab-p3')};
if(!summary.some(t=>t.arm==='evidence-ab-p3'))fs.writeFileSync(out+'baseline.json',JSON.stringify(baseline,null,2));
console.log({scanned,valid:recovery.filter(x=>x.valid).length,attempts:recovery.length,affected:seen.size,evidence:evidence.length});
