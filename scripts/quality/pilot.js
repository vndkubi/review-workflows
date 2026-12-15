'use strict';
const {matchKey,precision}=require('./analysis');

// No model calls and no automatic promotion. Keep incomplete runs, including
// missing repeats, in the denominator for the readiness decision.
const stages=['standard','flow','verify','full'];
function pilot(rows) {
  const results=[];
  const index=new Map();
  const eligible=rows.filter(r=>r.config==='multi-agent'&&stages.includes(r.quality));
  function key(r) {
    const match=matchKey(r);
    return match&&JSON.stringify([match,r.grading||null,r.flags||{},r.controls]);
  }
  for(const r of eligible){
    const k=key(r);
    if(k==null||r.quality!=='standard') continue;
    if(!index.has(k)) index.set(k,[]);
    index.get(k).push(r);
  }
  const confirmed=r=>new Set(r.findings.filter(f=>f.visible&&f.decision==='CONFIRMED_TP'&&f.human_root).map(f=>f.human_root));
  for(const r of eligible.filter(r=>r.quality!=='standard')){
    const result={corpus:r.corpus,workload:r.workload,run:r.run,case_id:r.case_id,repeat:r.repeat,
      quality:r.quality,status:r.status,stop:[],unknown:[]};
    results.push(result);
    if(r.status!=='ELIGIBLE'){
      result.stop.push('incomplete or excluded run');
      continue;
    }
    const matches=index.get(key(r))||[];
    if(matches.length!==1||!r.controls){
      result.unknown.push('missing or ambiguous matched standard');
      continue;
    }
    const a=matches[0];
    result.standard=a.run;
    const open=r.findings.filter(f=>f.visible);
    const known=open.filter(f=>f.decision==='CONFIRMED_TP');
    const p=precision(open.map(f=>f.decision));
    result.precision=p;
    const roots=confirmed(r),baseline=confirmed(a);
    result.missing_roots=[...baseline].filter(id=>!roots.has(id));
    result.extra_roots=[...roots].filter(id=>!baseline.has(id));
    result.duplicates=known.length&&known.every(f=>f.human_root)?1-roots.size/known.length:null;
    result.unmatched=r.labels.filter(l=>!l.found).map(l=>l.id);
    result.cost=[a,r].map(x=>({input:x.cost.input_tokens,uncached:x.cost.uncached_input_tokens,
      output:x.cost.output_tokens,repairs:x.cost.repairs,wall_ms:x.wall_ms}));
    if(r.executor==='custom'||r.model!=='gpt-6-luna') result.unknown.push('fixture or non-Luna model');
    if(result.missing_roots.length) result.stop.push('confirmed root regression');
    if(open.some(f=>f.evidence!=='VERIFIED')) result.stop.push('unverified evidence');
    if(r.rebuttal.withdrawn_tp) result.stop.push('confirmed TP withdrawn');
    if(p.unknown||p.value===null) result.unknown.push('precision unresolved');
    else if(p.value<.95) result.stop.push('precision below target');
    if(result.duplicates==null||p.unknown) result.unknown.push('duplicates unresolved');
    else if(result.duplicates>.05+Number.EPSILON) result.stop.push('duplicates above target');
    if(a.findings.some(f=>f.visible&&(f.decision==='UNLABELLED'||f.decision==='CONFIRMED_TP'&&!f.human_root)))
      result.unknown.push('standard lacks confirmed roots');
    if(result.unmatched.length) result.unknown.push('unmatched labels need severity and root review');
  }
  const repeats=new Map();
  for(const r of results){
    const group=JSON.stringify([r.run,r.corpus,r.case_id,r.quality,r.workload]);
    if(!repeats.has(group)) repeats.set(group,new Set());
    if(r.standard) repeats.get(group).add(r.repeat);
  }
  const complete=new Set(eligible.filter(r=>r.quality==='standard').map(r=>JSON.stringify([r.corpus,r.workload,r.case_id,r.repeat])));
  const scopes=new Map();
  for(const r of results) {
    const key=JSON.stringify([r.corpus,r.workload,r.case_id,r.repeat]);
    if(!scopes.has(key)) scopes.set(key,new Set());
    scopes.get(key).add(r.quality);
    if(repeats.get(JSON.stringify([r.run,r.corpus,r.case_id,r.quality,r.workload])).size<3)
      r.unknown.push('fewer than three comparable repeats');
    r.decision=r.stop.length?'STOP':r.unknown.length?'INCONCLUSIVE':'REVIEW_HOLDOUT';
  }
  const missing=[...complete].filter(k=>scopes.get(k)?.size!==3);
  return {status:results.some(r=>r.stop.length)?'STOP':!results.length?'NOT_RUN':
    results.some(r=>r.unknown.length)||missing.length?'INCONCLUSIVE':'REVIEW_HOLDOUT',
    missing_observations:results.length?missing.length:null,independent_validation:'UNKNOWN',results};
}
module.exports={pilot};
