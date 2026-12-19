'use strict';
// Offline, deterministic regression. A "correct" case includes dispatch,
// schema validation, exact evidence and the final hypothesis matrix.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {scenario,names,policyCases,manifest,checklist}=require('../test/fixtures/phase2');
const lib=n=>require('../src/lib/'+n);
function measureCase(c,enabled=true,challenge=false,answer=true){
  const {unit,plan,family,sources,parsed,language,spec,variant,expected}=c;
  const h=lib('hypotheses'),v=lib('validate'),policy=lib('project-policy');
  const id=[family,variant,spec?'spec':'diff'].join('/');
  const hash=lib('util').sha256Value([plan,parsed,sources.context,c.answer('fixture')]);
  if(policy.attachAssurance&&enabled)policy.attachAssurance([unit],parsed,{scenarios:[plan],rules:[]},
    {head_sha:sources.context.source.head_sha,approved:spec,specDigest:spec?sources.context.inputs[0].sha256:null});
  const o=unit.obligations?.[0],asked=!!o&&h.prompt(unit,'technical').includes(o.id);
  if(!asked)return {id,hash,language,asked,ok:false,status:'NOT_ASSIGNED'};
  if(!answer)return {id,hash,language,asked,ids:o.required_checks,ok:false,status:h.matrix([unit],[])[0].verdict};
  const packet=c.answer(o.id),env={unit,sources,role:'technical',items:[],requirements:null,expectedDependencyRefs:[]};
  const errors=v.validatePacket(packet,env);
  const packets=errors.length?[]:[{unit_id:'T1',role:'technical',packet}];
  const row=h.matrix([unit],packets)[0];
  const tampered=structuredClone(packet);
  tampered.hypothesis_verdicts[0].checks.find(x=>x.id==='caller').evidence_indices=[0];
  const badRejected=v.validatePacket(tampered,env).length>0;
  const unresolved=structuredClone(packet);
  const review=unresolved.hypothesis_verdicts[0];
  review.verdict='cannot_determine';
  review.finding_ids=[];
  unresolved.findings=[];
  unresolved.recommendation='no_findings';
  for(const check of review.checks)if(!['invariant','entry','caller','change','write','receiver'].includes(check.id))check.result='unknown';
  const pending=[{unit_id:'T1',role:'technical',packet:unresolved}];
  const challengeErrors=v.validatePacket(unresolved,env);
  const target=challenge&&!challengeErrors.length?lib('assurance').independentTarget([unit],pending,[],sources):null;
  const ids=o.required_checks;
  const ok=!errors.length&&row.verdict===expected&&badRejected&&JSON.stringify(ids)===JSON.stringify(c.keys);
  return {id,hash,language,asked,ids,status:row.verdict,errors,badRejected,ok,
    escalation:!!target,challengeErrors,unchanged:h.matrix([unit],pending)[0].verdict==='cannot_determine',
    next:row.verdict==='cannot_determine'?'REQUEST_EVIDENCE':row.verdict==='supported'?'REVIEW_FINDING':'CHECK_COUNTER_EVIDENCE'};
}
function policies(root){
  const project=lib('project-policy'),vp=lib('viewpoint-checks');
  return policyCases.map(([name,file,type,expected,blocked=false])=>{
    process.env.ARW_PROJECTS_DIR=path.join(root,name);
    const dir=project.projectDir(manifest.repo);
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(dir+'.assurance.json',JSON.stringify(manifest));
    const list=path.join(dir,'checklist.md');
    if(name!=='missing')fs.writeFileSync(list,name==='wrong'?checklist.replace('ADR-PAY-01','WRONG'):checklist);
    let assigned=[],reason;
    try{
      const p=project.loadProject(manifest.repo),units=[{kind:'technical',id:'T1',roles:['technical'],covers:['file:'+file]}];
      const parsed=[{path:file,...(name==='moved'?{old_path:'products/payments/Charge.java'}:{}),hunks:[{lines:[{type,text:'change'}]}]}];
      vp.assignChecks(units,parsed,'',p.rules,{hasSpec:false});
      if(name==='drift'){fs.appendFileSync(list,'\n');project.loadProject(manifest.repo);}
      project.attachAssurance?.(units,parsed,p.assurance,{});
      assigned=units[0].checks;
      const required=units[0].required_policy?.map(r=>r.id);
      if(required&&JSON.stringify(required)!==JSON.stringify(expected))throw Error('Required policy mismatch');
    }catch(e){reason=e.message;}
    return {name,expected,assigned,reason,ok:blocked?/approved checklist/i.test(reason||''):!reason&&JSON.stringify(assigned)===JSON.stringify(expected)};
  });
}
function historical(file){
  if(!file)return [];
  return Object.entries(JSON.parse(fs.readFileSync(file,'utf8'))).map(([name,x])=>{
    const units=[...new Set(x.rows.map(r=>r.owner))].map(id=>({id,checks:[]}));
    const checks=x.assignedSecurity.map(r=>({unit_id:r.unit,viewpoint:r.check,verdict:r.verdict}));
    for(const c of checks){
      let unit=units.find(u=>u.id===c.unit_id);
      if(!unit)units.push(unit={id:c.unit_id,checks:[]});
      unit.checks.push(c.viewpoint);
    }
    const result=lib('security-coverage').coverage({units,checks,assessment:'NOT_RUN'});
    return {name,status:result.status,assigned:result.rows.length,open:result.open,fail:result.counts.fail,independent:result.independent,
      required:result.required?.status||'UNKNOWN',actions:lib('security-coverage').details(result)};
  });
}
function benchmark(root,history){
  const stages=[];
  const input=()=>names.flatMap(group=>['risk','guard','missing'].flatMap(variant=>[false,true].map(spec=>scenario(group,variant,spec))));
  const configs=lib('project-policy').attachAssurance?[0,1,2,3,4,5,6,7]:[-1];
  for(const stage of configs){
    const enabled=names.slice(0,Math.max(0,stage));
    const rows=input().map(c=>measureCase(c,stage>=0,stage===7,enabled.includes(c.family)));
    stages.push({stage,enabled,assigned:rows.filter(r=>r.asked).length,validated:rows.filter(r=>r.ok).length,
      eligible:rows.filter(r=>r.escalation).length,rows});
  }
  return {digest:lib('freeze').toolDigest(),stages,policies:policies(root),historical:historical(history)};
}
if(require.main===module){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'arw-p2-'));
  Object.assign(process.env,{ARW_RUNS_DIR:root,ARW_ENV_FILE:path.join(root,'none')});
  delete process.env.ARW_UNIT_CHECKS;
  try{
    const result=benchmark(root,process.argv[3]);
    fs.writeFileSync(process.argv[2],JSON.stringify(result,null,2),{flag:'wx'});
    console.log(result.stages.map(s=>[s.stage,s.assigned,s.validated,s.eligible]),result.policies.filter(p=>p.ok).length);
    const failed=result.stages.at(-1).rows.find(r=>r.errors?.length);
    if(failed)console.error(failed.id,failed.errors);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
}
module.exports={measureCase,policies,historical};
