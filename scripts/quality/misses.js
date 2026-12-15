'use strict';
const crypto=require('node:crypto');
const {adjudicatedRootHits}=require('./analysis');

// File assignment and a matching location are observations, never a causal verdict.
function trace(label,units,findings,raw) {
  const paths=label.path?[label.path]:label.paths||[];
  const assigned=units.filter(u=>paths.some(p=>u.covers.includes('file:'+p)));
  const matches=findings.filter(f=>f.candidate);
  const candidates=new Set();
  if(!paths.length||label.approx||matches.length) candidates.add('LABEL_AMBIGUOUS');
  if(!raw&&paths.length&&!assigned.length) candidates.add('PLAN_GAP');
  if(assigned.length) candidates.add('REVIEW_MISS');
  if(paths.length>1&&!assigned.some(u=>paths.every(p=>u.covers.includes('file:'+p)))) candidates.add('CROSS_UNIT_GAP');
  for(const f of matches) {
    if(f.state==='withdrawn') candidates.add('INCORRECT_WITHDRAWAL');
    else if(f.hidden) candidates.add('SYNTHESIS_LOSS');
  }
  return {reason:'UNKNOWN',candidates:[...candidates],paths,lines:label.lines,units:assigned.map(u=>u.id),
    location_matches:matches.map(f=>f.id),source_reads:'UNKNOWN',behavior_verified:'UNKNOWN'};
}

function order(queue) {
  const seen=new Map();
  return queue.map(q=>{
    const key=[q.r.corpus,q.r.case_id,q.f.visible,q.f.severity].join('/');
    const index=seen.get(key)||0;
    seen.set(key,index+1);
    return {...q,index};
  }).sort((a,b)=>Number(b.f.visible)-Number(a.f.visible)||a.f.severity.localeCompare(b.f.severity)||a.index-b.index);
}

function reports(rows,write,identity) {
  const eligible=rows.filter(r=>r.status==='ELIGIBLE');
  const ref=r=>({...identity(r),workload:r.workload,head:r.head,base:r.base,artifact_digest:r.artifact_digest,labels_hash:r.labels_hash});
  const misses=eligible.flatMap(r=>r.labels.filter(l=>!l.found).map(l=>({...ref(r),label:l.id,...l.trace})));
  const execution=rows.filter(r=>r.status==='INCOMPLETE').map(r=>({...ref(r),reason:'EXECUTION_GAP',failures:r.failures,gaps:r.gaps}));
  write('miss-analysis.json',{misses,execution});
  write('finding-lifecycle.json',eligible.map(r=>({...ref(r),findings:r.findings,labels:r.labels})));
  write('miss-analysis.md',['# Missed labels','',misses.length+' unmatched observations across '+eligible.length+
    ' eligible runs. Candidate causes require adjudication. See finding-lifecycle.json for packet IDs.',
    ...misses.map(m=>'- '+[m.corpus,m.case_id,m.run,m.repeat,m.label,m.reason,m.candidates.join(', ')].join(' / '))].join('\n'));
  const lines=['# Quality baseline','','Historical observations only. Unknowns are not negatives.'];
  const groups=Object.create(null);
  for(const r of eligible) (groups[[r.corpus,r.workload,r.config,r.quality||'standard'].join(' / ')]??=[]).push(r);
  for(const [name,rs] of Object.entries(groups)){
    const labels=rs.flatMap(r=>r.labels),visible=rs.flatMap(r=>r.findings).filter(f=>f.visible);
    const tp=visible.filter(f=>f.decision==='CONFIRMED_TP').length,fp=visible.filter(f=>f.decision==='CONFIRMED_FP').length;
    const sens=rs.reduce((n,r)=>n+(r.sensitivity?.sensitive_hits||0),0);
    const adjRoots=adjudicatedRootHits(rs);
    lines.push('- '+name+' | label hits '+labels.filter(l=>l.found).length+'/'+labels.length+
      ' (sensitive '+sens+', adjudicated roots '+adjRoots+') | TP '+tp+' FP '+fp+' unknown '+(visible.length-tp-fp)+' | unmatched '+labels.filter(l=>!l.found).length);
  }
  write('quality-baseline.md',lines.join('\n'));
  const complexity=eligible.map(r=>({...ref(r),config:r.config,quality:r.quality,files:r.coverage?.files??null,hunks:r.diff_hunks??null,
    graph_edges:r.coverage?.graph_edges??null,semantic_bytes:r.coverage?.semantic_bytes??null,
    callers:r.coverage?.callers??null,interactions:r.coverage?.interactions??null,seams:r.coverage?.seams??null,
    input:r.cost?.input_tokens??null,wall_ms:r.wall_ms,roots:r.roots,withdrawals:r.rebuttal}));
  // Relative upper quartile of each workload. One observation per case avoids overweighting repeats.
  const samples=new Map(),group=x=>JSON.stringify([x.corpus,x.workload]);
  for(const x of complexity){
    if(!samples.has(group(x))) samples.set(group(x),new Map());
    if(x.hunks!=null) samples.get(group(x)).set(x.case_id,x.hunks);
  }
  for(const [name,cases] of samples) samples.set(name,[...cases.values()].sort((a,b)=>a-b));
  for(const row of complexity){
    const sizes=samples.get(group(row));
    row.diff_group=sizes.length<4||row.hunks==null?'UNKNOWN':
      row.hunks>=sizes[Math.ceil(.75*sizes.length)-1]?'upper_quartile':'other';
  }
  write('complexity.json',complexity);
}

function sample(items,lookup,write,blind) {
  const byCorpus=new Map();
  for(const x of items){
    const key=lookup[x.blind_id].corpus;
    if(!byCorpus.has(key)) byCorpus.set(key,[]);
    byCorpus.get(key).push(x);
  }
  const batches={};
  for(const [name,all] of byCorpus){
    const random=all.filter(x=>lookup[x.blind_id].visible);
    for(let i=random.length-1;i>0;i--){const j=crypto.randomInt(i+1);[random[i],random[j]]=[random[j],random[i]];}
    const ids=random.slice(0,30).map(x=>x.blind_id);
    const rest=all.filter(x=>!ids.includes(x.blind_id));
    batches[name]={random:ids,priority:rest.filter(x=>lookup[x.blind_id].visible).slice(0,30).map(x=>x.blind_id),
      hidden:all.filter(x=>!lookup[x.blind_id].visible).map(x=>x.blind_id),
      controls:all.filter(x=>lookup[x.blind_id].control).map(x=>x.blind_id)};
  }
  write('batches.json',batches,blind);
}
// Match an exact source line in a saved prompt, never infer that it was understood.
function delivery(labels,lines,jobs,rev,bytes){
  const targets=[];
  for(const {trace:t} of labels){
    t.prompt_matches=[];
    if(!t.lines||t.paths.length!==1) continue;
    const path=t.paths[0],source=lines({kind:'code',path});
    const line=source?.[t.lines[0]-1]?.trim();
    t.source_available=source?!!line:null;
    if(line&&line.length>=12) targets.push({t,path,line});
  }
  if(!targets.length) return;
  for(const j of jobs){
    if(!j.attempt_dir||['plan','red team','synthesis'].includes(j.stage)) continue;
    let prompt;
    try{prompt=bytes(rev,j.attempt_dir+'/prompt.txt').toString();}catch{continue;}
    for(const {t,path,line} of targets) if(prompt.includes(path)&&prompt.includes(line))
      t.prompt_matches.push({job:j.job,stage:j.stage,attempt:j.attempt_dir});
  }
}
module.exports={trace,order,reports,sample,delivery};
