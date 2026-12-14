'use strict';
const {region,classify,feasibility}=require('./conditions');
const {boundaries}=require('./boundaries');
const {sha256}=require('../util');
function settings(env=process.env){
 const mode=env.ARW_BEHAVIORAL_IMPACT||'shadow';
 const hops=Number(env.ARW_BEHAVIOR_MAX_SERVICE_HOPS||2);
 if(!['off','shadow','review'].includes(mode)||!Number.isInteger(hops)||hops<1||hops>5)throw Error('Invalid behavioral analysis configuration');
 const limit=(name,d,max)=>{
   const n=Number(env['ARW_BEHAVIOR_'+name]??d);
   if(!Number.isInteger(n)||n<1||n>max)throw Error('Invalid behavior '+name);
   return n;
 };
 return {mode,diagnostics:require('./diagnostics').modes(env,mode),observables:env.ARW_BEHAVIOR_OBSERVABLES!=='off',effective:env.ARW_BEHAVIOR_EFFECTIVE_STATE!=='off',
   expand:env.ARW_BEHAVIOR_EXPAND==='on',pairs:limit('PATH_PAIRS',64,1024),atoms:limit('PREDICATE_ATOMS',32,256),
   definitions:limit('MAX_DEFINITIONS',32,256),context_chars:limit('CONTEXT_CHARS',6000,100000),transaction:env.ARW_BEHAVIOR_TRANSACTION!=='off',async:env.ARW_BEHAVIOR_ASYNC!=='off',
   cross:env.ARW_BEHAVIOR_CROSS_SERVICE!=='off',hops,depth:Number(env.ARW_FLOW_MAX_HOPS||5),visits:Number(env.ARW_FLOW_MAX_VISITS||300)};
}
function asyncSignals(facts){
 const out=[];
 for(const f of facts){
   if(f.kind==='MUTATION'&&f.callback){
     out.push({kind:'WRITES_SHARED_STATE',source:f.id,objects:f.objects,guards:f.callback.guards});
     if(f.callback.operator==='flatMap'&&!f.callback.guards?.includes('concurrency=1'))out.push({kind:'MAY_RUN_CONCURRENTLY',source:f.id});
   }
   if(f.kind!=='CALL'||f.resolution!=='RESOLVED'||!(/^(reactor\.core\.publisher\.(Mono|Flux)|java\.util\.concurrent\.|java\.lang\.Thread)/.test(f.owner)))continue;
   const op=f.operation;
   const kind=/^(join|get|block|allOf)$/.test(op)?'AWAITED_BY':/^(onError\w+|exceptionally|handle)$/.test(op)?'RECOVERED_BY':
     /^(flatMap|subscribeOn|publishOn|runAsync|supplyAsync|start|submit|execute|then\w+Async)$/.test(op)?'SCHEDULES':
     /^(map|zip|then|thenApply|thenCompose|concatMap)$/.test(op)?'ASYNC_STAGE':null;
   if(kind)out.push({kind,source:f.id,operator:op,guards:f.guards,objects:f.objects});
 }
 return out;
}
function analyze(input,env=process.env){
 const config=settings(env),start=performance.now();
 if(config.mode==='off')return null;
 const {analysis,semantic,head,base,repo}=input;
 const gaps=[],impacts=[],summaries=[],changes=[],readers=[],byField=new Map();
 const boundary=input.boundary||boundaries(input,config,gaps);
 if(!analysis||!semantic)gaps.push({reason:'SEMANTIC_UNAVAILABLE'});
 if(semantic?.gaps?.length)gaps.push({reason:'SEMANTIC_PARTIAL',count:semantic.gaps.length});
 const methods=new Map(),incoming=new Map(),owners=new Map();
 for(const f of analysis?.facts||[]){
   if(f.field&&f.kind==='READ'){
     if(!byField.has(f.field))byField.set(f.field,[]);
     byField.get(f.field).push(f);
   }
   if(f.kind==='DECLARATION'&&!f.symbol)owners.set(f.method,(owners.get(f.method)||0)+1);
   if(!methods.has(f.method))methods.set(f.method,[]);
   methods.get(f.method).push(f);
   if(f.kind==='CALL'&&f.target&&f.resolution==='RESOLVED'){
     if(!incoming.has(f.target))incoming.set(f.target,[]);
     incoming.get(f.target).push(f);
   }
 }
 const summaryByMethod=new Map();
 for(const [method,list] of methods){
   const decl=list.find(x=>x.kind==='DECLARATION'&&!x.symbol);
   if(!decl||owners.get(method)!==1||decl.resolution!=='RESOLVED'){
     gaps.push({reason:'AMBIGUOUS_MAPPING',method});continue;
   }
   const ids=k=>list.filter(f=>f.kind===k).map(f=>f.id);
   const effects=op=>list.filter(f=>f.kind==='SIDE_EFFECT'&&f.operation===op).map(f=>f.id);
   const tx=boundary.facts.filter(f=>f.repo===repo&&f.path===decl.file&&f.kind==='TRANSACTION'&&f.line<=decl.line&&f.line>=decl.line-3);
   const local=boundary.facts.filter(f=>f.repo===repo&&f.path===decl.file&&f.line>=decl.line&&f.line<=decl.end);
   const summary={method,path:decl.file,line:decl.line,reads:ids('READ'),writes:ids('WRITE'),returns:ids('RETURN_FLOW'),
     mutations:ids('MUTATION'),exceptions:ids('THROW'),persistence:effects('PERSISTENCE'),events:effects('EVENT_PUBLICATION'),
     transaction:tx,async:config.async?asyncSignals(list):[],calls:ids('CALL'),
     local_boundaries:local,external_calls:local.filter(x=>x.kind==='HTTP_CLIENT'),
     possible_handlers:local.filter(x=>x.kind==='EXCEPTION_HANDLER')};
   for(const item of local)if(item.kind==='PUBLISHES')summary.events.push(item);
   summaries.push(summary);summaryByMethod.set(method,summary);
 }
 for(const c of semantic?.changes||[]){
   const kind=classify(c);
   const r=region(c);
   if(c.field&&c.head){
     const candidates=byField.get(c.field)||[];
     for(const f of candidates.slice().sort((a,b)=>Number(b.object_key===c.object_key)-Number(a.object_key===c.object_key)).slice(0,config.visits)){
       const exact=c.object_key&&c.object_key===f.object_key&&c.head.binding==='RESOLVED'&&f.resolution==='RESOLVED'
         && !c.object_key.endsWith('#this')&&(!c.object_key.includes('@')||c.method===f.method);
       readers.push({change_id:c.id,method:f.method,path:f.file,line:f.line,field:f.field,object_key:f.object_key,
         binding:exact?'EXACT':'FIELD_ONLY',execution:'UNKNOWN',source:f.id});
     }
     if(candidates.length>config.visits)gaps.push({reason:'READER_LIMIT',change_id:c.id,remaining:candidates.length-config.visits});
   }
   changes.push({id:c.id,...(c.field?{field:c.field,object_key:c.object_key,origin:c.origin,context_kind:c.context_kind,state_category:c.category,base:c.base,head:c.head}:{}),method:c.method,path:c.file,line:c.head?.line||c.base?.line,category:kind,region:r});
   if(!c.head){gaps.push({reason:'BASE_ONLY_CHANGE',change_id:c.id});continue;}
   const summary=summaryByMethod.get(c.method);
   if(!summary||summary.path!==c.file){gaps.push({reason:'AMBIGUOUS_MAPPING',change_id:c.id});continue;}
   const guard=methods.get(c.method).find(f=>f.kind==='GUARD'&&f.line===c.head.line);
   const initial=[];
   if(summary.external_calls.length)initial.push('HTTP_DEPENDENT');
   for(const [field,type] of Object.entries({writes:'STATE',mutations:'STATE',exceptions:'EXCEPTION',events:'EVENT',persistence:'PERSISTENCE',transaction:'TRANSACTION',async:'ASYNC'}))
     if(summary[field].length)initial.push(type+'_DEPENDENT');
   const queue=[{method:c.method,chain:[],effects:[...new Set(initial)],returned:true}],seen=new Set();
   for(let i=0;i<queue.length;i++){
     const cur=queue[i],next= incoming.get(cur.method)||[];
     if(cur.chain.length>=config.depth){
       if(next.length)gaps.push({reason:'DEPTH_LIMIT',change_id:c.id,method:cur.method});continue;
     }
     for(const call of next){
       const caller=summaryByMethod.get(call.method);
       if(!caller){gaps.push({reason:'AMBIGUOUS_MAPPING',method:call.method});continue;}
       const state=[call.id,cur.returned,cur.effects.join(',')].join('|');
       if(seen.has(state)||cur.chain.includes(call.id))continue;
       if(seen.size>=config.visits){gaps.push({reason:'PROPAGATION_LIMIT',change_id:c.id,remaining:queue.length-i});i=queue.length;break;}
       seen.add(state);
       const chain=[call.id,...cur.chain];
       const dependencies=new Set(cur.effects);
       const used=cur.returned&&call.returns!=='void'&&['VARIABLE','ASSIGNMENT','RETURN','METHOD_INVOCATION'].includes(call.usage);
       if(used)dependencies.add('RETURN_DEPENDENT');
       if(caller.transaction.length)dependencies.add('TRANSACTION_DEPENDENT');
       if(caller.async.length)dependencies.add('ASYNC_DEPENDENT');
       const condition=chain.length===1?feasibility(c,call,guard):{feasibility:'UNKNOWN'};
       impacts.push({change_id:c.id,category:kind,caller:call.method,path:call.file,line:call.line,chain,
         evidence:[...chain,...summary.exceptions,...summary.mutations,...summary.writes],
         transaction:caller.transaction,async:caller.async,handlers:caller.possible_handlers,
         dependencies:dependencies.size?[...dependencies]:['CALL_ONLY'],return_unused:call.usage==='EXPRESSION_STATEMENT',
         ...condition,binding:'RESOLVED',execution:'UNKNOWN',confidence:'CANDIDATE'});
       queue.push({method:call.method,chain,effects:[...dependencies].filter(x=>x!=='RETURN_DEPENDENT'),returned:used&&call.usage==='RETURN'});
     }
   }
 }
 const signature=({sha,line,...f})=>JSON.stringify(f);
 for(const [side,other,revision] of [[boundary.facts,boundary.prior,'reviewed'],[boundary.prior,boundary.facts,'base']]){
   const keys=new Set(other.map(signature));
   for(const f of side)if(f.repo===repo&&!keys.has(signature(f)))changes.push({id:sha256(JSON.stringify(f)).slice(0,24),
     path:f.path,line:f.line,revision,category:f.kind==='TRANSACTION'?'TRANSACTION_CHANGE':f.destination?(f.protocol?'EVENT_CHANGE':'CONTRACT_CHANGE'):f.kind+'_CHANGE',binding:'CANDIDATE'});
 }
 if(boundary.links.length)gaps.push({reason:'RUNTIME_ROUTING_UNKNOWN'});
 if(boundary.facts.some(f=>f.kind==='TRANSACTION'))gaps.push({reason:'TRANSACTION_INTERCEPTION_UNKNOWN'});
 if(summaries.some(s=>s.async.length))gaps.push({reason:'ASYNC_SCHEDULING_UNKNOWN'});
 const extra=config.observables?require('./observable').build(input,config,readers,boundary,gaps):{};
 const result={version:2,...extra,config,repo,base,head,execution:'UNKNOWN',summaries,changes,impacts,readers,boundary,gaps,elapsed_ms:Math.round(performance.now()-start)};
 const diagnostics=require('./diagnostics').run(input,result);
 if(diagnostics)result.diagnostics=diagnostics;
 result.elapsed_ms=Math.round(performance.now()-start);
 return result;
}
module.exports={settings,analyze,asyncSignals};
