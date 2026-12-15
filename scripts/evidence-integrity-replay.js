'use strict';
// Offline only. Supply revision directories, never change or revalidate runs in place.
const fs=require('node:fs');
const path=require('node:path');
const {sha256}=require('../src/lib/util');
const {compare}=require('../src/lib/evidence-integrity');

// Measure role-specific retention only for comparable findings. Missing
// findings, malformed drafts and claim edits need separate adjudication.
function retention(rows,draft,packet,unit) {
  const refs=new Map(unit.evidence_contract.refs.map(n=>[n.id,n]));
  const result={excluded:0,supports:{linked:0,kept:0},counter_evidence:{linked:0,kept:0}};
  for(const row of rows) {
    if(row.diagnostics.some(d=>['UNKNOWN','FINDING_REMOVED','CLAIM_CHANGED','SOURCES_CHANGED'].includes(d.code))){
      result.excluded++;
      continue;
    }
    const a=draft.findings.find(f=>f.id===row.id),b=packet.findings.find(f=>f.id===row.id);
    const sources=a.evidence_links.sources.map(s=>a.evidence[s.evidence_index]);
    for(const role of ['supports','counter_evidence'])for(const id of a.evidence_links[role]){
      const ref=refs.get(id);
      if(!ref)continue;
      const link=require('../src/lib/evidence-graph').linkage(unit.evidence_contract,ref,sources);
      if(!link.matched||link.missing)continue;
      result[role].linked++;
      if(b.evidence_links[role].includes(id))result[role].kept++;
    }
  }
  return result;
}

function replay(dir) {
  const read=file=>JSON.parse(fs.readFileSync(path.join(dir,file),'utf8'));
  const validation=read('validation.json'),receipts=read('receipts.json');
  const units=new Map(read('units.json').units.map(u=>[u.id,u]));
  const skipped=[],pairs=[];
  const context=read('context.json');
  for(const ref of validation.artifacts.packets) {
    const skip=reason=>skipped.push({unit:ref.unit_id,reason});
    if(!/^packets\/[\w-]+\/[\w-]+\.json$/.test(ref.path)){skip('unsupported packet path');continue;}
    const unit=units.get(ref.unit_id)||units.get(ref.unit_id.replace(/_vote$/,''));
    if(!Array.isArray(unit?.evidence_contract?.refs)||unit.evidence_contract.mode==='off'){skip('no frozen graph');continue;}
    const history=receipts[ref.path]||[];
    if(!fs.existsSync(path.join(dir,ref.path))){skip('missing packet');continue;}
    const accepted=history.findLastIndex(r=>r.output_sha256===ref.sha256);
    if(accepted<0||!ref.sha256||sha256(fs.readFileSync(path.join(dir,ref.path)))!==ref.sha256){
      skip('no hash-matched receipt');continue;
    }
    if(!accepted){skip('first attempt accepted');continue;}
    const final=history[accepted];
    const rejected=history.slice(history.slice(0,accepted).findLastIndex(r=>r.output_sha256)+1,accepted);
    if(rejected.some(r=>['auth','billing','quota','rate_limit','config','integrity'].includes(r.error_class))){
      skip('environment or integrity block');continue;
    }
    const previous=rejected.findLast(r=>r.validation_errors>0);
    if(!previous||!/^attempts\/[\w-]+$/.test(previous.attempt_dir)||
      !fs.existsSync(path.join(dir,previous.attempt_dir,'draft.json'))){skip('missing rejected draft');continue;}
    const draft=read(previous.attempt_dir+'/draft.json'),packet=read(ref.path);
    if(!Array.isArray(draft.findings)||!Array.isArray(packet.findings)){skip('malformed findings');continue;}
    const rows=compare(draft.findings,packet.findings,unit);
    const mode=final.evidence_repair?'targeted':final.completion_mode==='targeted'?'other patch':'full';
    const transitions=[];
    let prior=null;
    for(const receipt of rejected) {
      if(!receipt.validation_errors)continue;
      if(!/^attempts\/[\w-]+$/.test(receipt.attempt_dir)||!fs.existsSync(path.join(dir,receipt.attempt_dir,'draft.json'))){
        prior=null;continue;
      }
      const current=read(receipt.attempt_dir+'/draft.json').findings;
      if(prior)transitions.push({from:prior.attempt,to:receipt.attempt,rows:compare(prior.findings,current,unit)});
      prior={attempt:receipt.attempt,findings:current};
    }
    pairs.push({transitions,retention:retention(rows,draft,packet,unit),unit:ref.unit_id,role:ref.role,model:final.model,mode,from:previous.attempt,to:final.attempt,
      old:final.evidence_integrity?.map(r=>({id:r.id,warning:r.warning}))??null,
      usage:final.usage??null,rows});
  }
  return {context:context.context_id,pairs,skipped};
}

function score(runs) {
  const pairs=runs.flatMap(r=>r.pairs),rows=pairs.flatMap(p=>p.rows);
  const full=pairs.filter(p=>p.mode==='full').flatMap(p=>p.rows);
  const sum=(rs,k)=>rs.reduce((n,r)=>n+(r[k]||0),0);
  const diagnostics={};
  for(const r of rows)for(const d of r.diagnostics)diagnostics[d.code]=(diagnostics[d.code]||0)+d.count;
  const skippedByReason={};
  for(const s of runs.flatMap(r=>r.skipped))skippedByReason[s.reason]=(skippedByReason[s.reason]||0)+1;
  const byModelAndMode={};
  for(const p of pairs){
    const key=(p.model||'unknown')+' / '+p.mode;
    const g=byModelAndMode[key]??={jobs:0,findings:0,invalid_removed:0,unknown:0,legacy_warnings:0,missing_legacy:0};
    g.jobs++;
    g.findings+=p.rows.length;
    g.invalid_removed+=sum(p.rows,'invalid_removed');
    g.unknown+=p.rows.filter(r=>r.warning==='UNKNOWN').length;
    if(!p.old)g.missing_legacy++;
    else g.legacy_warnings+=p.old.filter(r=>r.warning).length;
  }
  const comparable={excluded:sum(pairs.map(p=>p.retention),'excluded')};
  for(const role of ['supports','counter_evidence']){
    const data=pairs.map(p=>p.retention[role]);
    const linked=sum(data,'linked'),kept=sum(data,'kept');
    comparable[role]={linked,kept,rate:linked?kept/linked:null};
  }
  return {comparable,skippedByReason,byModelAndMode,revisions:runs.length,pairs:pairs.length,skipped:runs.reduce((n,r)=>n+r.skipped.length,0),
    rows:rows.length,diagnostics,full_repair:{jobs:pairs.filter(p=>p.mode==='full').length,
      known_removed:sum(full,'known_removed'),unsupported_removed:sum(full,'unsupported_removed'),
      supported_removed:sum(full,'supported_removed'),counter_removed:sum(full,'counter_removed'),
      unchanged_claim_and_sources_losses:full.filter(r=>(r.supported_removed||r.counter_removed)&&
        !r.diagnostics.some(d=>['CLAIM_CHANGED','SOURCES_CHANGED'].includes(d.code))).length},
    model_effect:'NOT_RUN',semantic_precision:'UNKNOWN'};
}
if(require.main===module){
  const dirs=[...new Set(process.argv.slice(2).map(p=>path.resolve(p)))];
  if(!dirs.length)throw Error('Supply one or more review/revisions/<id> directories');
  const runs=dirs.map(replay);
  console.log(JSON.stringify({summary:score(runs),runs},null,2));
}
module.exports={score,replay};
