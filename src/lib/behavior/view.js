'use strict';
const path=require('node:path');
const {sha256,readJsonIfExists}=require('../util');
const execution=require('./execution');
function fingerprint({elapsed_ms,context_digest,context_id,...body}){
  return sha256(JSON.stringify(body));
}
function load(runDir,expected){
  const freeze=require('../freeze'),ctx=freeze.loadContext(runDir);
  if(expected&&ctx.context_id!==expected)throw Error('Stale behavior context');
  const dir=freeze.revisionDir(runDir,ctx.context_id);
  const record=readJsonIfExists(path.join(dir,'behavior.json'));
  if(!record)return null;
  return verifyRecord(ctx,dir,record);
}
function verifyRecord(ctx,dir,record){
  const b=record.data;
  if(!b||b.context_digest!==ctx.context_digest||b.context_id!==ctx.context_id||record.digest!==sha256(JSON.stringify(b)))
    throw Error('Invalid behavior digest');
  const binding=ctx.inputs.find(i=>i.id==='behavior-binding');
  if(binding||b.version===2){
    if(b.version!==2||!binding||binding.sha256!==sha256(fingerprint(b))||b.head!==ctx.source.head_sha||b.base!==ctx.source.base_sha||b.repo!==ctx.project)
      throw Error('Unbound behavior snapshot');
  }
  return {b,dir,checkout:ctx.source.checkout};
}
function inspect(runDir,action='show',args={}){
  const saved=load(runDir,args.context);
  return inspectSaved(saved,action,args);
}

// The dashboard needs raw changes and verified observations from the same bytes.
// Legacy records predate the v2 binding and only have the validation digest.
function dashboardSnapshot(runDir,validation){
  const freeze=require('../freeze');
  const dir=freeze.revisionDir(runDir,validation.context_id);
  const record=readJsonIfExists(path.join(dir,'behavior.json'));
  if(!record)return null;
  const b=record.data;
  if(!b||b.context_id!==validation.context_id||b.context_digest!==validation.context_digest)throw Error('Stale analysis');
  if(b.version!==2){
    if(record.digest!==sha256(JSON.stringify(b)))throw Error('Invalid behavior digest');
    return {b,view:null};
  }
  const saved=verifyRecord(freeze.loadContext(runDir),dir,record);
  return {b,view:inspectSaved(saved,'show',{})};
}

function inspectSaved(saved,action,args){
  if(!saved){
    if(action==='import')throw Error('Missing behavior snapshot');
    return {legacy:true,gaps:[{reason:'NO_BEHAVIOR_SNAPSHOT'}]};
  }
  const {b,dir,checkout}=saved;
  if(args.repo&&b.repo!==args.repo)throw Error('Wrong repository');
  if(action==='import'){
    if(!args.bundle||b.version!==2)throw Error('Import needs --bundle and a v2 context');
    return execution.ingest(dir,args.bundle,b,undefined,checkout);
  }
  const results=execution.records(dir,b,undefined,checkout);
  const info={version:b.version,context_id:b.context_id,context_digest:b.context_digest,repo:b.repo,base:b.base,head:b.head};
  if(action==='verify')return {...info,imports:results};
  const assessments=(b.assessments||[]).map(a=>({...a,observations:results.filter(x=>x.assessment_id===a.id)}));
  const selected=args.change;
  if(action==='trace'&&!selected)throw Error('Expected --change');
  if(selected&&!b.changes.some(c=>c.id===selected))throw Error('Unknown change');
  const pick=list=>(list||[]).filter(x=>!selected||x.change_id===selected);
  const gaps=(b.gaps||[]).filter(x=>!selected||!x.change_id||x.change_id===selected);
  if(action==='gaps')return {...info,gaps};
  const paths=pick(b.causal_paths),ids=new Set(paths.map(p=>p.observable_id));
  const observables=(b.observables||[]).filter(o=>!selected||ids.has(o.id));
  if(action==='observables')return {...info,observables};
  return {...info,diagnostics:require('./diagnostics').select(b.diagnostics,selected,Infinity),coverage:b.coverage,assessments:pick(assessments),imports:results,
    changes:b.changes.filter(c=>!selected||c.id===selected),observables,gaps,
    ...(action==='trace'?{paths,states:pick(b.effective_states),counter_evidence:pick(b.counter_evidence),readers:pick(b.readers)}:{})};
}
// Only a fresh, explicitly opted-in review can consume previous observations.
// Match source revisions, stable assessment and observable IDs. Copy no payloads.
function carry(runDir,next){
  if(next?.config?.mode!=='review'||!next.assessments?.length)return;
  try{
    const saved=load(runDir);
    if(!saved||saved.b.repo!==next.repo||saved.b.base!==next.base||saved.b.head!==next.head)return;
    const items=execution.records(saved.dir,saved.b,undefined,saved.checkout);
    for(const a of next.assessments){
      const refs=items.filter(r=>r.assessment_id===a.id&&a.observable_ids.includes(r.observable_id)&&
        ['OBSERVED_DIFFERENCE','OBSERVED_EQUAL','CONFLICTING_EVIDENCE'].includes(r.status));
      if(refs.length)a.verified_imports=refs.map(({id,observable_id,status})=>({id,observable_id,status}));
    }
  }catch{next.gaps.push({reason:'PREVIOUS_OBSERVATIONS_UNAVAILABLE'});}
}
function lines(b,imports=[]){
  if(!b?.coverage)return b?.gaps?.some(g=>g.reason==='ANALYZER_UNAVAILABLE')?
    ['','## Observable behavior','','Analysis unavailable. Execution unknown.','']:[];
  const c=b.coverage;
  return ['','## Observable behavior','',
    '- Mode '+b.config.mode+' · indexed Java only · '+c.state_changes+' state changes · '+c.with_readers+' with readers · '+c.test_only+' test-only.',
    '- '+b.observables.length+' possible boundaries · '+b.causal_paths.length+' paths · '+b.gaps.length+' gaps.',
    '- '+(Object.entries(c.statuses).map(([k,v])=>k+' '+v).join(' · ')||'No state assessments.'),
    '- Coverage limits — '+([...new Set(b.gaps.map(g=>g.reason))].slice(0,20).join(', ')||'none reported'),
    '- Static differences do not establish defects. Imports apply only to the signed scenario at report generation.',
    ...(b.diagnostics?['- Static diagnostics (not executed) '+JSON.stringify(b.diagnostics.modes),
      ...['readers','comparisons','negative_paths','gaps'].flatMap(k=>{
        const list=b.diagnostics[k]||[];
        return ['- '+k+' ('+list.length+', first 10)',...list.slice(0,10).map(r=>'    '+JSON.stringify(r))];
      })]:[]),
    ...imports.slice(0,100).map(r=>'- '+r.status+' · '+(r.reason||r.assessment_id+' · '+r.observable_id+' · '+r.scenario_id+' · '+r.attribution)),
    ...(imports.length>100?['- Additional observations available via the behavior CLI.']:[]),
    ...b.assessments.slice(0,100).map(a=>'- '+a.change_id+' · '+a.scope+' · '+a.status+' · '+a.reason+
      (a.entry?' · '+(a.sink||'paired path')+' · inputs '+JSON.stringify(a.inputs):'')),
    ...(b.assessments.length>100?['- Additional assessments available via the behavior CLI.']:[]),''];
}
module.exports={inspect,load,fingerprint,carry,lines,dashboardSnapshot};
