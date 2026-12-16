'use strict';
const fs=require('node:fs'),path=require('node:path');
const {hash,inside}=require('../lean/artifacts');
const {planDigest}=require('../../src/lib/freeze');
const {sha256Value}=require('../../src/lib/util');
const {validationDigest}=require('../../src/lib/artifacts');
const {quoteMatchesAt}=require('../../src/lib/validate');
const {assignProse,hitsLabel,labelSensitivity,labelsDigest,matches,resolveCaseRepo}=require('../../src/lib/eval');
const {jobStage,findingStage}=require('../../src/lib/eval-yield');
const {comparableDiff}=require('../../src/lib/eval-patch');
const git=require('../../src/lib/git');
const {metrics,stageSummary,packetUnit,avoidanceTelemetry}=require('./analysis');
const digest=o=>hash(JSON.stringify(o));
const safeFile=f=>typeof f==='string'&&f.length&&!path.isAbsolute(f)&&!/[\\:\0\r\n]/.test(f)&&!f.split('/').includes('..');
const sha=s=>/^[a-f0-9]{40}$/.test(s);
function requireTrue(ok,reason) { if(!ok) throw Error(reason); }

function verifyQuote(e,lines) {
  if(!e||!safeFile(e.path)||typeof e.quote!=='string'||!e.quote.trim()) return 'EVIDENCE_INVALID';
  if(e.repo||!['code','input'].includes(e.kind)) return 'INSUFFICIENT_CONTEXT';
  if(e.kind==='code'&&!['base','reviewed','head',undefined].includes(e.revision)) return 'EVIDENCE_INVALID';
  const source=lines(e);
  if(!source) return 'INSUFFICIENT_CONTEXT';
  if(e.end_line>source.length) return 'EVIDENCE_INVALID';
  const match=quoteMatchesAt(source,e.start_line,e.end_line,e.quote);
  return match.ok&&!match.how?.includes('end_slack')?'VERIFIED':'EVIDENCE_INVALID';
}
function adjudicate(evidence,label) {
  if(evidence!=='VERIFIED') return 'UNLABELLED';
  return label==='tp'?'CONFIRMED_TP':label==='fp'?'CONFIRMED_FP':'UNLABELLED';
}

function inventory(root) {
  root=path.resolve(root);
  const cases=new Map();
  for(const name of fs.readdirSync(root).filter(f=>f.endsWith('.json')).sort()) {
    const raw=fs.readFileSync(inside(root,name)),c=JSON.parse(raw);
    requireTrue(c.id+'.json'===name && !cases.has(c.id),'Invalid case identity');
    const ids=c.expected.map(e=>e.id);
    requireTrue(new Set(ids).size===ids.length,'Duplicate expected label');
    c.repo=resolveCaseRepo(c.repo);
    const info={id:c.id,base:c.base,requested_base:c.source?.requested_base||c.base,effective_base:null,head:c.head,case_hash:hash(raw),
      labels_hash:digest([c.expected,c.not_expected,c.clean]),expected:ids,
      negative:(c.not_expected||[]).length,confirmed:Object.fromEntries(c.expected.filter(e=>e.root_cause_id).map(e=>[e.id,e.root_cause_id])),
      diff:null,fix_available:null};
    try {
      requireTrue(sha(c.base)&&sha(c.head),'Invalid SHA');
      const mbs=git.mergeBases(c.repo,c.base,c.head);
      requireTrue(mbs.length===1,mbs.length>1?'Ambiguous merge-base':'Merge-base unavailable');
      info.effective_base=mbs[0];
      requireTrue(info.effective_base!==c.head,'Effective base equals head');
      const patch=git.diffPatch(c.repo,info.effective_base,c.head);
      requireTrue(Boolean(patch&&patch.trim()),'Empty diff');
      info.diff=comparableDiff(patch);
      if(sha(c.source?.fix)) info.fix_available=git.git(c.repo,['cat-file','-t',c.source.fix],{allowFail:true})?.trim()==='commit';
    } catch {info.source_error='Revision or diff unavailable';}
    cases.set(c.id,{c,info,cache:new Map()});
  }
  return cases;
}

// Findings are checked against the trusted case clone, never an archived checkout path.
function sourceReader(entry,findings,ctx,revision,bytes) {
  const {c,info,cache}=entry,inputs=new Map();
  const baseRev=info.effective_base||c.base;
  for(const side of ['base','head']) {
    const paths=new Set();
    for(const f of findings) for(const e of f.evidence||[]) if(e.kind==='code'&&!e.repo&&safeFile(e.path)&&
      (e.revision==='base'?'base':'head')===side&&!cache.has(side+'/'+e.path)) paths.add(e.path);
    if(!paths.size) continue;
    let blobs;
    try {blobs=git.readBlobs(c.repo,side==='base'?baseRev:c.head,[...paths]);} catch {blobs=new Map();}
    for(const file of paths) cache.set(side+'/'+file,blobs.get(file)?.split(/\r?\n/));
  }
  return e=>{
    if(e.kind==='code') return cache.get((e.revision==='base'?'base':'head')+'/'+e.path);
    const input=ctx?.inputs.find(i=>i.id===e.path);
    if(!input) return null;
    if(!inputs.has(input.id)) inputs.set(input.id,bytes(revision,input.snapshot,input.sha256).toString().split(/\r?\n/));
    return inputs.get(input.id);
  };
}

function inspectRun(dir,card,s,entry,corpus) {
  const row={corpus,run:card.id,case_id:s.id,repeat:s.repeat||1,config:card.config,flags:card.config_flags||{},
    model:card.model,effort:card.effort,executor:card.executor,tool:card.tool_sha256,wall_ms:s.wall_ms??null,
    stopped:card.stopped||null,original_status:s.status,stored_cost:s.cost,issues:[],hashes:[]};
  const bytes=(folder,file,expected)=>{
    const buf=fs.readFileSync(inside(folder,file)),h=hash(buf);
    requireTrue(!expected||h===expected,'Artifact hash mismatch');
    row.hashes.push(h);
    return buf;
  };
  const read=(...args)=>JSON.parse(bytes(...args));
  try {
    if(!entry) return Object.assign(row,{status:'INCOMPATIBLE',issues:['Case unavailable']});
    const {c,info}=entry;
    const expectedBase=info.effective_base||c.base;
    Object.assign(row,{base:expectedBase,requested_base:info.requested_base||c.base,effective_base:info.effective_base||null,
      ...(info.effective_base&&info.effective_base!==c.base?{base_normalized:true}:{}),
      head:c.head,labels_hash:info.labels_hash,diff:info.diff});
    dir=path.resolve(dir);
    if(!s.run_dir) return Object.assign(row,{status:'MISSING_ARTIFACT',issues:['Missing run directory']});
    const base=inside(dir,s.run_dir),raw=fs.existsSync(path.join(base,'raw-review.json'));
    let ctx,rev,meta=[],packets=[],full=[],files=[],units=new Map(),jobs=[],source,validation;
    row.workload='diff';
    if(raw) {
      const r=read(base,'raw-review.json');
      source={base_sha:r.base,head_sha:r.head};
      requireTrue(r.status===s.status&&(!card.model||r.model===card.model)&&(!card.effort||r.effort===card.effort),'Raw result mismatch');
      if(r.prompt_sha256) bytes(base,'prompt.txt',r.prompt_sha256);
      if(r.diff_sha256&&info.diff) {
        const patch=git.diffPatch(c.repo,expectedBase,c.head);
        requireTrue(hash(patch)===r.diff_sha256||r.comparable_sha256===info.diff,'Raw diff mismatch');
      } else row.reconstructed_diff=true;
      full=r.findings;
      jobs=r.receipts.map(r=>({...r,stage:'raw'}));
    } else {
      const ptr=read(base,'review/context.json');
      requireTrue(/^[a-f0-9]{16}$/.test(ptr.context_id),'Invalid context ID');
      rev=inside(base,'review/revisions/'+ptr.context_id);
      ctx=read(rev,'context.json');
      const {quality_mode,quality_stage,...controls}=ctx.execution||{};
      row.controls=ctx.execution?digest(controls):null;
      row.quality=ctx.execution?.quality_mode==='deep'?ctx.execution.quality_stage:ctx.execution?.quality_mode||'standard';
      if(card.quality_mode&&card.quality_mode!==(ctx.execution?.quality_mode||'standard')||
         card.quality_stage&&card.quality_stage!==ctx.execution?.quality_stage) row.issues.push('Quality configuration mismatch');
      const {context_digest,context_id,frozen_at,...body}=ctx;
      requireTrue(context_id===ptr.context_id&&context_digest===ptr.context_digest&&sha256Value(body)===context_digest,'Context digest mismatch');
      source=ctx.source;
      const plan=read(rev,'units.json'),v=read(rev,'validation.json'),run=read(base,'run.json');
      validation=v;
      requireTrue(planDigest(plan)===ctx.plan_sha256,'Plan mismatch');
      requireTrue(ctx.tool_sha256===card.tool_sha256,'Tool mismatch');
      requireTrue(v.context_digest===context_digest&&v.context_id===context_id&&v.status===s.status&&!v.drift?.length,'Validation mismatch');
      if(card.model&&ctx.execution?.model&&card.model!==ctx.execution.model) row.issues.push('Model mismatch');
      if(card.effort&&ctx.execution?.effort&&card.effort!==ctx.execution.effort) row.issues.push('Effort mismatch');
      if(!run.validation_sha256||!v.artifacts?.packets) row.issues.push('Legacy validation without packet hashes');
      else requireTrue(validationDigest(v)===run.validation_sha256,'Validation binding mismatch');
      const patch=bytes(rev,'review.patch',source.patch_sha256).toString();
      row.diff_hunks=require('../../src/lib/anchors').hunkAnchors(patch).length;
      if(info.diff&&comparableDiff(patch)!==info.diff) row.issues.push('Diff mismatch');
      row.model??=ctx.execution?.model;
      row.effort??=ctx.execution?.effort;
      row.workload=ctx.inputs.some(i=>i.id==='spec')?'spec':ctx.inputs.some(i=>['requirements','review-items'].includes(i.id))?'ticket':'diff';
      if(row.workload!=='diff') row.grading=digest(ctx.inputs.filter(i=>['spec','requirements','review-items'].includes(i.id)));
      files=source.reviewable||[];
      units=new Map(plan.units.map(u=>[u.id,u]));
      meta=v.findings;
      row.gaps=v.gaps||[];
      const passed=new Set(v.jobs.filter(j=>j.status==='EXECUTED_PASS').map(j=>j.unit_id+'/'+j.role));
      for(const a of v.artifacts?.packets||[]) {
        requireTrue(a.sha256&&a.path==='packets/'+a.role+'/'+a.unit_id+'.json','Invalid packet reference');
        const packet=read(rev,a.path,a.sha256);
        requireTrue(packet.context_digest===context_digest&&packet.unit_id===a.unit_id&&packet.role===a.role&&passed.delete(a.unit_id+'/'+a.role),'Packet binding mismatch');
        packets.push(packet);
        full.push(...packet.findings);
      }
      if(v.artifacts?.packets) requireTrue(!passed.size,'Missing accepted packet');
      for(const [folder,rel] of [[base,'plan-work/receipts.json'],[rev,'receipts.json']]) {
        if(folder===base&&!fs.existsSync(path.join(base,rel))) continue;
        for(const [job,list] of Object.entries(read(folder,rel))) {
          const name=folder===base?'plan':jobStage(job,units);
          const stage=name==='business'?name+'/'+job.split('/')[1]:name;
          for(const receipt of list) jobs.push({...receipt,stage,job});
        }
      }
    }
    row.cost=metrics(jobs);
    row.failures={quota:jobs.filter(j=>/quota|rate.limit|usage.limit/i.test(j.error_class||'')).length,
      budget:s.status==='BUDGET_EXCEEDED'||!!row.gaps?.some(x=>/budget/i.test(x)),attempts:jobs.filter(j=>j.error_class).length};
    row.timeline={longest_attempt_ms:jobs.length?Math.max(...jobs.map(j=>j.elapsed_ms??0)):null,
      active_ms:row.cost.active_ms,wall_ms:row.wall_ms,critical_path_ms:null};
    // No causal dependency timestamps in historical receipts. Do not
    // interpret the sum or union of model durations as a critical path.
    const mismatch=['calls','input_tokens','output_tokens','cached_input_tokens'].filter(k=>row.cost[k]!=null&&s.cost?.[k]!=null&&row.cost[k]!==s.cost[k]);
    const unknown=['calls','input_tokens','output_tokens','cached_input_tokens'].some(k=>s.cost?.[k]==null||row.cost[k]==null);
    row.accounting=mismatch.length?'MISMATCH':unknown||row.cost.uncached_input_tokens==null?'UNKNOWN':'MATCHED';
    if(mismatch.length) row.issues.push('Receipt mismatch '+mismatch.join(','));
    if(!info.diff||info.effective_base===null||source.base_sha!==expectedBase||source.head_sha!==c.head) row.issues.push('Source unavailable or revision mismatch');
    if(s.inputs?.diff_sha256&&s.inputs.diff_sha256!==source.patch_sha256&&!raw) row.issues.push('Scorecard diff differs');
    if(s.inputs?.labels_sha256&&s.inputs.labels_sha256!==labelsDigest(c)) row.issues.push('Label version differs');
    if(row.accounting==='UNKNOWN') row.issues.push('Missing usage');
    row.status=!s.complete||s.status!=='EXECUTED_PASS'||s.gap||validation?.complete===false||row.gaps?.length?'INCOMPLETE':row.issues.length?'INCOMPATIBLE':'ELIGIBLE';
    const baseMatchesScorecard=!s.inputs?.base||s.inputs.base===expectedBase||(s.inputs.base===c.base&&source.base_sha===expectedBase);
    if(!baseMatchesScorecard||(s.inputs?.head&&s.inputs.head!==c.head)) {
      row.issues.push('Scorecard revision differs');
      if(row.status==='ELIGIBLE') row.status='INCOMPATIBLE';
    }
    if(s.inputs?.preflight_drift||s.inputs?.artifact_drift||s.inputs?.verification_status==='DRIFT'||s.inputs?.verification_status==='UNVERIFIED') {
      row.issues.push(s.inputs?.verification_status==='UNVERIFIED'?'Unverified run provenance':'Preflight revision or diff drift');
      if(row.status==='ELIGIBLE') row.status='INCOMPATIBLE';
    }
    if(!row.tool||!row.model||!row.executor||!row.effort) {
      row.issues.push('Missing configuration');
      if(row.status==='ELIGIBLE') row.status='INCOMPATIBLE';
    }
    if(!info.diff||info.effective_base===null||source.base_sha!==expectedBase||source.head_sha!==c.head||(!raw&&!validation.artifacts?.packets)){
      row.stages=stageSummary(jobs,[],[],{});
      return row;
    }
    return analyze({row,c,info,entry,ctx,rev,meta,packets,full,files,units,jobs,validation,bytes,s,raw});
  } catch(e) {
    row.status=['ENOENT','ENOTDIR'].includes(e.code)?'MISSING_ARTIFACT':'INVALID';
    row.issues.push(e.code||e.message.slice(0,100));
    return row;
  } finally {
    row.artifact_digest=digest(row.hashes);
    delete row.hashes;
  }
}

function analyze({row,c,info,entry,ctx,rev,meta,packets,full,files,units,jobs,validation,bytes,s,raw}) {
  const labelEvidence=c.expected.filter(l=>l.path&&l.lines).map(l=>({kind:'code',path:l.path}));
  const lines=sourceReader(entry,[...full,{evidence:labelEvidence}],ctx,rev,bytes);
  const visible=new Set(s.details.findings.map(f=>f.id));
  const byId=new Map(full.map(f=>[f.id,f]));
  requireTrue(byId.size===full.length&&[...visible].every(id=>byId.has(id)),'Finding list mismatch');
  if(raw) requireTrue(visible.size===full.length,'Raw visibility mismatch');
  else requireTrue([...visible].every(id=>meta.some(m=>m.id===id&&m.state!=='withdrawn')),'Finding visibility mismatch');
  const expected=c.expected.filter(l=>l.excluded===undefined);
  const shown=full.filter(f=>visible.has(f.id)),assigned=assignProse(shown,expected);
  const labels=expected.map(l=>{
    const by=shown.filter(f=>l.approx?assigned[l.id]?.includes(f.id):hitsLabel(f,l)).map(f=>f.id);
    return {id:l.id,by,found:by.length>0,approx:!!l.approx};
  });
  row.labels=labels;
  row.sensitivity=labelSensitivity(shown,expected);
  row.avoidance=avoidanceTelemetry({packets,units,visible,jobs});
  row.archived={hits:s.found,total:s.expected};
  const packetsByFinding=new Map(packets.flatMap(x=>x.findings.map(f=>[f.id,x])));
  const findings=[];

  for(const f of full) {
    const state=meta.find(m=>m.id===f.id),packet=packetsByFinding.get(f.id),unit=packetUnit(units,packet?.unit_id);
    const checks=(f.evidence||[]).map(e=>verifyQuote(e,lines));
    const status=checks.includes('EVIDENCE_INVALID')?'EVIDENCE_INVALID':
      !checks.length||checks.includes('INSUFFICIENT_CONTEXT')?'INSUFFICIENT_CONTEXT':'VERIFIED';
    const hits=labels.filter(l=>l.by.includes(f.id)).map(l=>l.id);
    const own=(f.evidence||[]).filter(e=>e.kind==='code'&&!e.repo);
    const refs=own.map(e=>digest([e.path,e.revision||'reviewed',e.start_line,e.end_line,e.quote]));

    const cited=own.some(e=>unit?.covers.includes('file:'+e.path));
    const duplicate=state?.canonical===false||hits.length>1||meta.some(m=>m.id!==f.id&&m.cluster_id&&m.cluster_id===state?.cluster_id);
    // Location/keyword matches and screened case labels do not adjudicate a finding.
    const anchors=l=>[l,...(l.anchors||[])].some(a=>a.from_finding===f.id&&a.title===f.title&&
      own.some(e=>e.path===a.path&&e.start_line===a.lines?.[0]&&e.end_line===a.lines?.[1]));
    const positive=expected.some(l=>anchors(l)&&hitsLabel(f,l));
    const negative=(c.not_expected||[]).some(l=>!l.approx&&anchors(l)&&matches(f,l));
    const decision=adjudicate(status,positive===negative?null:positive?'tp':'fp');
    let stage=findingStage(f.id,units,raw);
    if(stage==='business') stage+='/'+packet.role;
    const baseRev=info.effective_base||c.base;
    const record={id:f.id,stage,severity:f.severity,visible:visible.has(f.id),state:state?.state||null,
      hidden:!visible.has(f.id)&&state?.state!=='withdrawn',evidence:status,quotes:checks.length,
      linked_file:unit?cited:null,decision,labels:hits,duplicate_candidate:duplicate,
      fingerprint:digest([baseRev,c.head,f.title,refs])};
    Object.defineProperty(record,'blind',{value:{severity:f.severity,title:f.title,asis:f.asis,tobe:f.tobe,impact:f.impact,
      evidence:own.map(e=>({path:e.path,start_line:e.start_line,end_line:e.end_line,quote:e.quote,
        commit:e.revision==='base'?baseRev:c.head}))}});
    findings.push(record);
  }
  for(const [i,l] of labels.entries()) if(!l.found) {
    const label=expected[i];
    l.trace=require('./misses').trace(label,[...units.values()],findings.map((f,j)=>({
      ...f,candidate:!label.approx&&hitsLabel(full[j],label)
    })),raw);
  }
  const missed=labels.filter(l=>l.trace);
  if(missed.length) require('./misses').delivery(missed,lines,raw?[]:jobs,rev,bytes);
  row.findings=findings;
  row.stages=stageSummary(jobs,findings,labels,info.confirmed);
  const withdrawn=findings.filter(f=>f.state==='withdrawn');
  row.rebuttal={withdrawn:withdrawn.length,withdrawn_tp:withdrawn.filter(f=>f.decision==='CONFIRMED_TP').length,
    withdrawn_fp:withdrawn.filter(f=>f.decision==='CONFIRMED_FP').length,
    withdrawn_unknown:withdrawn.filter(f=>f.decision==='UNLABELLED').length,
    retained_tp:findings.filter(f=>f.state==='stands'&&f.decision==='CONFIRMED_TP').length};
  const all=[...units.values()],assignedFiles=new Set(all.filter(u=>!u.hunt).flatMap(u=>u.covers));
  const count=k=>all.reduce((n,u)=>n+(u[k]?.length||0),0);
  row.coverage=raw?null:{files:files.length,unassigned:files.filter(f=>!assignedFiles.has('file:'+f)).length,
    checks:count('checks'),callers:count('impacts'),hunks:count('context_hunks')||null,
    flows:count('flows'),seams:all.filter(u=>u.kind==='seam').length,
    interactions:count('context_pairs')||null,split:validation.context_coverage?.map(x=>({required:x.required,verified:x.verified,missing:x.missing}))};
  // File assignment is an inventory measure. It is not proof that the
  // reviewer followed a particular flow or proved a defect.
  const locations=expected.map(l=>({id:l.id,paths:l.path?[l.path]:l.paths||[]}));
  const inUnit=(u,file)=>u.covers.includes('file:'+file);
  row.alignment=locations.map(({id,paths})=>({id,located:!!paths.length,
    business:all.some(u=>u.kind==='business'&&paths.some(f=>inUnit(u,f))),
    flow:all.some(u=>(u.kind==='flow'||u.flows?.length)&&paths.some(f=>inUnit(u,f))),
    caller:all.some(u=>u.impacts?.some(i=>paths.some(f=>[i.from?.path,i.to?.path].includes(f))))}));
  for(const [name,stats] of Object.entries(row.stages)) {
    const scoped=all.filter(u=>jobStage('packets/technical/'+u.id+'.json',units)===name.split('/')[0]&&
      (!name.includes('/')||u.roles.includes(name.split('/')[1])));
    const n=k=>scoped.reduce((v,u)=>v+(u[k]?.length||0),0);
    stats.assigned=scoped.length?{files:new Set(scoped.flatMap(u=>u.covers.filter(x=>x.startsWith('file:')))).size,
      checks:n('checks'),callers:n('impacts'),hunks:n('context_hunks')||null,interactions:n('context_pairs')||null}:null;
  }
  const risk=[];
  if(all.some(u=>u.depends_on?.length||['seam','flow'].includes(u.kind)||u.flows?.length)) risk.push('dependency');
  if(all.some(u=>u.impacts?.length||u.java_review?.links?.length)) risk.push('callers');
  if(row.coverage?.unassigned) risk.push('unassigned');
  if(!raw) {
    const doc=ctx.inputs.find(i=>i.id==='static');
    if(!doc) risk.push('missing_static');
    else {
      const impact=readStatic(bytes,rev,doc);
      row.coverage.graph_edges=impact&&!impact.truncated&&Array.isArray(impact.edges)?impact.edges.length:null;
      if(!impact||impact.truncated||!Array.isArray(impact.edges)) risk.push('unknown_graph');
      else if(impact.edges.length) risk.push('graph_edges');
    }
    // Historical plans generally do not certify the absence of contract changes.
    const facts=all.flatMap(u=>u.java_review?.semantic||[]);
    row.coverage.semantic_bytes=Buffer.byteLength(JSON.stringify(facts));
    if(!facts.length) risk.push('unknown_semantics');
    if(facts.some(x=>!['READ','REFERENCE'].includes(x.kind))) risk.push('potential_effect');
    if(!all.some(u=>u.hunt&&!u.plain)) risk.push('missing_v0');
  }
  if(!raw&&!ctx.inputs.some(i=>i.id==='flow-graph')) risk.push('unknown_flow');
  row.risk=risk;
  const lenses=[...new Set(all.filter(u=>u.hunt&&!u.plain).map(u=>u.lens||'general'))];
  row.replan=raw?null:require('./analysis').replan(files,{ARW_HUNT_LENSES:lenses.join(',')||'0',
    ARW_HUNT_SCOPE:all.some(u=>u.hunt_scope==='top-risk')?'top-risk':'all',ARW_VIEWPOINT_FILES:'25'});
  if(row.replan) {
    row.replan.assumed=files.length>25&&!all.some(u=>u.hunt_scope==='top-risk');
    row.replan.actual_v0=all.filter(u=>u.hunt&&!u.plain).length;
    if(row.replan.actual_v0!==row.replan.before) row.replan.assumed=true;
  }
  Object.defineProperty(row,'attempts',{value:jobs.filter(j=>j.mcp_calls>0).map(j=>({
    folder:j.stage==='plan'?path.resolve(rev,'../../..'):rev,rel:j.attempt_dir,count:j.mcp_calls,stage:j.stage}))});
  row.reuse=overlaps(jobs,meta,byId,rev,bytes);
  return row;
}
function readStatic(bytes,dir,input) {
  return JSON.parse(bytes(dir,input.snapshot,input.sha256)).impact;
}

// A quote shared by distinct, non-P1 rebuttals is an upper bound on reusable
// material. Count only quotes actually found in the original attempt prompt.
function overlaps(jobs,meta,byId,rev,bytes) {
  const seen=new Map(),read=new Set();
  let total=0,shared=0,missing=0,quoteBytes=0,repeated=0;
  for(const job of jobs) {
    if(job.stage!=='red team') continue;
    const id=path.basename(job.job,'.json'),m=meta.find(x=>x.id===id),f=byId.get(id);
    if(!job.attempt_dir||!f||!m){missing++;continue;}
    let text;
    try {text=bytes(rev,job.attempt_dir+'/prompt.txt').toString();} catch {missing++;continue;}
    total+=Buffer.byteLength(text);
    if(f.severity==='P1'||!m.cluster_id||m.withdrawal_overruled||
        meta.some(x=>x.cluster_id===m.cluster_id&&(x.severity==='P1'||x.state!==m.state))) continue;
    for(const e of f.evidence||[]) {
      if(e.kind!=='code'||e.repo||!e.quote) continue;
      const escaped=JSON.stringify(e.quote).slice(1,-1);
      if(!text.includes(e.quote)&&!text.includes(escaped)) continue;
      const k=digest([e.path,e.revision||'reviewed',e.start_line,e.end_line,e.quote]);
      if(!seen.has(k)) seen.set(k,new Map());
      const groups=seen.get(k);
      if(groups.has(m.cluster_id)) continue;
      if(groups.size&&[...groups.values()].every(state=>state===m.state)) shared+=Buffer.byteLength(e.quote);
      groups.set(m.cluster_id,m.state);
    }
  }
  for(const f of byId.values()) for(const e of f.evidence||[]) {
    if(e.kind!=='code'||!e.quote) continue;
    const k=digest(e);
    quoteBytes+=Buffer.byteLength(e.quote);
    if(read.has(k)) repeated+=Buffer.byteLength(e.quote);
    read.add(k);
  }
  return {prompt_bytes:total,shared_bytes:shared,missing_prompts:missing,quote_bytes:quoteBytes,repeated_quote_bytes:repeated};
}
module.exports={overlaps,inventory,inspectRun,digest,verifyQuote,adjudicate};
