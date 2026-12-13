'use strict';
const {sha256}=require('../util');
const outcomes=require('./outcomes');
const {definitions,lifecycle}=require('./reaching');
const {dependencies,testFile}=require('./dependencies');
const {expand}=require('./expand');
const hash=x=>sha256(JSON.stringify(x)).slice(0,24);
function build(input,config,readers,boundary,gaps){
 const changes=(input.semantic?.changes||[]).filter(c=>c.field);
 const expansion=expand(input,changes,config,gaps);
 if(changes.length&&!config.expand)gaps.push({reason:'READER_SCOPE_INDEX_ONLY'});
 const before=outcomes.index([...(input.previous?.program||[]),...(expansion.previous||[])]);
 const after=outcomes.index([...(input.analysis?.program||[]),...(expansion.current||[])]);
 const custom=new Map((input.adapters||[]).map(a=>[a.target,a.kind]));
 const assessments=[],effective_states=[],causal_paths=[],observables=[],counter_evidence=[];
 const known=new Set();
 function add(c,outcome,path,side){
   const id=hash([side,outcome.kind,outcome.location]);
   if(!known.has(id)){
     known.add(id);
     observables.push({id,kind:outcome.kind,revision:side,...outcome.location,scope:outcome.scope,binding:outcome.binding});
   }
   const steps=path.map(step=>({...step,revision:side}));
   causal_paths.push({id:hash([c.id,id,steps]),observable_id:id,change_id:c.id,steps,execution:'UNKNOWN'});
   return id;
 }
 for(const c of changes){
   const db=c.head?after:before,analysis=c.head?input.analysis:input.previous;
   const side=c.head?'reviewed':'base',point=c.head||c.base;
   const refs=[];
   const reach=config.effective&&definitions(analysis,{...c,head:point,file:point.file},config);
   const life=config.effective?{base:lifecycle(before,c),head:lifecycle(after,c)}:{};
   const context={change_id:c.id,revision:side,...life};
   if(reach?.reason)gaps.push({change_id:c.id,reason:reach.reason});
   if(reach?.reads){
     context.reaching=[...reach.reads].slice(0,config.visits).map(([id,defs])=>({reader:id,definitions:[...defs]}));
     if(reach.reads.size>config.visits)gaps.push({reason:'READER_LIMIT',change_id:c.id});
     if(reach.kills.length)counter_evidence.push({change_id:c.id,kind:'OVERWRITTEN_BY',facts:reach.kills,certainty:'ON_PATH'});
   }
   const result=config.effective?outcomes.assess(before,after,c,config,input.fixture):null;
   const {trace,prior_trace,...verdict}=result||{};
   const scope=testFile(c.file)?'TEST_ONLY':'PRODUCTION';
   if(trace){
     context.before=result.before;context.after=result.after;
     context.status=result.reason==='OVERWRITTEN'?'OVERWRITTEN':result.before===result.after?'VALUE_EQUIVALENT':'VALUE_CHANGED';
     for(const [steps,revision] of [[trace,'reviewed'],[prior_trace,'base']]){
       const end=steps.find(x=>x.sink===result.sink)||steps.find(x=>x.sink);
       if(end)refs.push(add(c,{kind:end.sink,location:{path:end.path,line:end.line,method:end.method},scope,binding:'RESOLVED'},steps,revision));
     }
     if(['MASKED_ON_PATH','EXCLUDED_IN_SCOPE'].includes(result.status))
       counter_evidence.push({change_id:c.id,kind:'MASKED_BY',reason:result.reason,entry:result.entry,inputs:result.inputs});
   }
   if(!context.status)context.status=life.base?.last_explicit_write||life.head?.last_explicit_write?'MAY_CHANGE':'UNKNOWN';
   effective_states.push(context);
   const paths=dependencies(db,c,config,custom,input.fixture,gaps);
   for(const p of paths){
     const origin={path:point.file,line:point.line,method:c.method,kind:'WRITES',binding:point.binding};
     refs.push(add(c,p,[origin,...p.steps],side));
     if(p.kind==='DATABASE'||p.kind==='EVENT')gaps.push({change_id:c.id,reason:p.kind==='DATABASE'?'COMMIT_UNKNOWN':'DELIVERY_UNKNOWN'});
     if(p.kind==='ASYNC')gaps.push({change_id:c.id,reason:'ASYNC_ORDER_UNKNOWN'});
   }
   if(!trace&&paths.length&&paths.every(p=>p.scope==='TEST_ONLY'))context.test_only=true;
   const proven=trace&&['STATIC_DIFFERENCE','CONDITIONAL_IMPACT'].includes(result.status);
   const assessment={id:hash([input.repo,input.base,input.head,c.id]),change_id:c.id,scope:context.test_only||trace?.some(s=>testFile(s.path))?'TEST_ONLY':scope,...verdict,
     status:result?.status||(!input.previous?'UNKNOWN':paths.length?'POTENTIAL_IMPACT':'UNKNOWN'),
     reason:result?.reason||(!input.previous?'BASE_ANALYSIS_UNAVAILABLE':paths.length?'STATIC_DEPENDENCY':'NO_VERIFIED_PATH'),
     observable_id:refs[0],observable_ids:[...new Set(refs)],attribution:proven?'POSSIBLE':'UNATTRIBUTED',
     execution:'NOT_EXECUTED',coverage:trace?'ENTRY_AND_INPUTS':'INDEXED_CANDIDATES'};
   if(!input.previous)assessment.status='UNKNOWN';
   if(assessment.status==='UNKNOWN')gaps.push({reason:assessment.reason,change_id:c.id});
   assessments.push(assessment);
 }
 const statuses={};
 for(const a of assessments)statuses[a.status]=(statuses[a.status]||0)+1;
 return {assessments,effective_states,causal_paths,observables,counter_evidence,
   coverage:{statuses,scope:'INDEXED_JAVA',state_changes:changes.length,expanded_files:expansion.extra||0,
     with_readers:new Set(readers.map(r=>r.change_id)).size,unavailable:!input.previous||!input.analysis,
     test_only:assessments.filter(a=>a.scope==='TEST_ONLY').length,gaps:gaps.length}};
}
module.exports={build};
