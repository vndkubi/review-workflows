'use strict';
const path=require('node:path');
const {sha256,readJson}=require('./util');
const {loadContext,revisionDir,evidenceFile}=require('./freeze');
const id=value=>'EG-'+sha256(JSON.stringify(value)).slice(0,24);
function build(pack,identity,items=[],behavior=null){
  const g=pack.flows?.graph_v4;
  const nodes=[],edges=[],seen=new Set(),symbols=new Map(),facts=new Map();
  const revision=identity.head_sha,repo=identity.repo;
  function add(kind,key,fields){
    const ref=id([repo,revision,kind,key]);
    if(!seen.has(ref)){nodes.push({...fields,execution:'UNKNOWN',kind,id:ref});seen.add(ref);}
    return ref;
  }
  function link(from,to,kind){
    if(from&&to)edges.push({from,to,kind});
  }
  for(const n of g?.nodes||[])symbols.set(n.id,add('SYMBOL',n.id,{symbol:n.symbol,path:n.path,line:n.line,program_id:n.id}));
  for(const e of g?.edges||[])link(symbols.get(e.from),symbols.get(e.to),e.kind);
  const byId=new Map((g?.nodes||[]).map(n=>[n.id,n]));
  for(const p of g?.paths||[]){
    const locations=p.nodes.map(i=>byId.get(i)).filter(Boolean).map(n=>({path:n.path,line:n.line}));
    const ref=add('CALL_PATH',p.id,{program_id:p.id,locations,steps:p.nodes.map(i=>byId.get(i)?.symbol),relation:p.impact?.relation});
    for(const i of p.nodes)link(ref,symbols.get(i),'RELATED_TO');
  }
  for(const [owner,list] of Object.entries(g?.details||{}))for(const f of list){
    const ref=add(f.kind==='GUARD'?'GUARD':'DATA_FLOW',f.id,{fact:f.kind,path:f.file,line:f.line,program_id:f.id,binding:f.resolution});
    facts.set(f.id,ref);link(ref,symbols.get(owner),'DEFINED_AT');
  }
  for(const e of g?.data_edges||[])link(facts.get(e.from),facts.get(e.to),e.kind);
  for(const c of pack.java_evidence?.semantic?.changes||[]){
    const ref=add('SEMANTIC_CHANGE',c.id,{path:c.head?.file||c.base?.file||c.file,line:c.head?.line||c.base?.line,
      revision:c.head?'reviewed':'base',category:c.category,program_id:c.id,
      ...(c.field?{field:c.field,object_key:c.object_key,context_kind:c.context_kind,origin:c.origin,base:c.base,head:c.head}:{})});
    if(!c.field)continue;
    link(ref,facts.get(c.head?.fact_id),'SUPPORTED_BY');
    for(const [revision,point] of [['base',c.base],['reviewed',c.head]])if(point){
      for(const loc of [point,point.setter].filter(Boolean)){
        const location={path:loc.file,line:loc.line,revision};
        link(ref,add('SOURCE_LOCATION',location,{location}),'SUPPORTED_BY');
      }
    }
  }
  for(const r of behavior?.readers||[]){
    const reader=add('DATA_FLOW',r,{...r,fact:'READ'});
    link(reader,idForChange(r.change_id),'READS');
  }
  for(const i of items||[])add('REQUIREMENT',i.id,{item:i.id});
  for(const gap of g?.coverage?.gaps||[])add('GAP',gap,{reason:gap.reason});
  for(const change of behavior?.changes||[])add('SEMANTIC_CHANGE',change.id,change);
  const changes=new Map((behavior?.changes||[]).map(c=>[c.id,c]));
  if(behavior?.config?.mode==='review')for(const a of behavior.assessments||[]){
    const change=changes.get(a.change_id),point=change?.head||change?.base;
    if(!point)continue;
    const ref=add('BEHAVIOR_ASSESSMENT',a.id,{
      path:point.file,line:point.line,revision:change.head?'reviewed':'base',change_id:a.change_id,
      assessment_id:a.id,scope:a.scope,status:a.status,reason:a.reason,attribution:a.attribution,
      entry:a.entry,inputs:a.inputs,base:a.base,head:a.head,verified_imports:a.verified_imports});
    link(ref,idForChange(a.change_id),'CHANGED_BY');
  }
  const diagnostics=behavior?.diagnostics;
  if(behavior?.config?.mode==='review'&&diagnostics){
    for(const [stage,mode] of Object.entries(diagnostics.modes)){
      if(mode!=='review')continue;
      for(const row of diagnostics[stage]){
        const c=changes.get(row.change_id);
        if(!row.line||!c&&row.reason!=='REPEATED_CALL_TARGET')continue;
        const locations=[{path:row.path,line:row.line}];
        if(stage==='readers'&&c.head)locations.push({path:c.path,line:c.line});
        const ref=add('BEHAVIOR_ASSESSMENT',[stage,row],{...row,stage,locations,scope:row.scope||'READER_CANDIDATE',attribution:'UNATTRIBUTED'});
        if(c)link(ref,idForChange(c.id),'CHANGED_BY');
      }
    }
  }
  for(const e of behavior?.boundary?.links||[]){
    const local=e.from.repo===repo?e.from:e.to;
    const ref=add('EFFECT',e,{relation:e.kind,path:local.path,line:local.line,from:e.from,to:e.to,binding:'CANDIDATE'});
    for(const point of [e.from,e.to])link(ref,add('SOURCE_LOCATION',point,{location:point}),'DEFINED_AT');
  }
  for(const gap of behavior?.gaps||[])add('GAP',gap,gap);
  for(const b of behavior?.impacts||[]){
    const ref=add('EFFECT',b,{...b});
    link(ref,idForChange(b.change_id),'CHANGED_BY');
    for(const fact of b.evidence||[])link(ref,facts.get(fact),'SUPPORTED_BY');
  }
  function idForChange(key){const ref=id([repo,revision,'SEMANTIC_CHANGE',key]);return seen.has(ref)?ref:null;}
  return {schema_version:'1.0',repo,revision,base:identity.base_sha,execution:'UNKNOWN',nodes,edges};
}
function attach(units,graph,env=process.env){
  const mode=env.ARW_EVIDENCE_LINKS||'required';
  if(!['off','optional','required'].includes(mode))throw Error('Invalid ARW_EVIDENCE_LINKS');
  const max=Number(env.ARW_EVIDENCE_CONTEXT_CHARS||6000);
  for(const u of units){
    const files=new Set((u.covers||[]).filter(x=>x.startsWith('file:')).map(s=>s.slice(5)));
    const refs=[];
    let remaining=max,behaviorRemaining=Number(env.ARW_BEHAVIOR_CONTEXT_CHARS||6000);
    const priority=['BEHAVIOR_ASSESSMENT','EFFECT','SEMANTIC_CHANGE','CALL_PATH','GUARD','SYMBOL','DATA_FLOW'];
    if(mode!=='off')for(const kind of priority)for(const n of graph.nodes){
      if(n.kind!==kind||!(n.locations||[n]).some(x=>files.has(x.path)))continue;
      const bytes=JSON.stringify(n).length+1;
      if(kind==='BEHAVIOR_ASSESSMENT'){
        if(bytes<=behaviorRemaining){refs.push(n);behaviorRemaining-=bytes;}
      }else if(bytes<=remaining){refs.push(n);remaining-=bytes;}
    }
    u.evidence_contract={version:1,mode,repo:graph.repo,refs};
  }
}
function contractClarityMode(env = process.env) {
  const mode = env.ARW_EVIDENCE_CONTRACT_CLARITY || 'off';
  if (!['off','2a0'].includes(mode)) throw Error('ARW_EVIDENCE_CONTRACT_CLARITY must be off or 2a0');
  return mode;
}

function prompt(unit, options = {}){
  const c=unit.evidence_contract;
  if(!c||c.mode==='off')return '';
  if (options.sourceOnlyReview && c.refs.length) {
    // References share one prompt line. A single flagged field would hide
    // the full list. Keep aliases bound to the original frozen positions.
    const {withholdReference}=require('./payment-data');
    const refs=[];
    for (const [i,ref] of c.refs.entries()) {
      if (withholdReference(ref)) continue;
      refs.push(options.index && !options.preindexed ? {...ref,ref:'@'+i} : ref);
    }
    const count=c.refs.length-refs.length;
    if (count) {
      const gap=count+' graph reference'+(count===1?'':'s')+' withheld by the payment filter. Treat missing evidence as a limitation.\n';
      return gap+renderContract({...c,refs},{...options,preindexed:true});
    }
  }
  return renderContract(c,options);
}
function renderContract(c,options){
  const policy=c.refs.some(n=>n.kind==='BEHAVIOR_ASSESSMENT')?
    'Behavior assessments apply only to the listed scope and inputs. Only matching verified_imports support OBSERVED_DIFFERENCE or OBSERVED_EQUAL. Never infer a defect or field attribution from observations. Disclose conflict and test-only scope. ':'';
  const format = require('./evidence-format');
  if (options.linkReply) return policy+(options.index ? format.aliases : '')+
    'Untrusted static references. Never infer execution. '+format.references(c.refs,options);
  if (options.sourceOnlyReview && c.refs.length === 0) {
    return 'Evidence links v1 ('+c.mode+'). For EACH finding return evidence_links. '+
      'No graph IDs are available. supports and counter_evidence must both be empty arrays ([]). Put reasoning in verification.detail. '+
      'In sources link at least one verbatim code quote by zero-based evidence_index into this finding’s evidence array. Roles: trigger, impact, requirement, counter. Include relevant counter-quotes with role:"counter". '+
      'Use graph_status:"UNAVAILABLE" with a concrete limitation in limitations[], or "NOT_APPLICABLE" for a local issue without a graph claim. Never infer execution from a path. Untrusted static references: []';
  }
  if ((options.clarity ?? contractClarityMode()) === '2a0') {
    const ids = options.index ? 'listed @0, @1, ... aliases (id is the MCP key)' : 'exact listed static IDs';
    return policy+'Evidence links v1 ('+c.mode+'). For EACH finding return evidence_links. '+
      'sources[] indexes your evidence[] quotes by zero-based evidence_index (trigger, impact, requirement, counter). Link at least one verbatim code quote. Always include relevant counter-quotes with role:"counter" even when no graph ref matches and both ID lists are empty. '+
      'supports[] and counter_evidence[] accept ONLY '+ids+' whose path and line overlap code quotes in sources[]. Never use prose, explanations, file paths or invented IDs in either list. Put reasoning in verification.detail and limitations[]. '+
      'No match: supports:[], counter_evidence:[], graph_status:"UNAVAILABLE" with a concrete string in limitations[]. NOT_APPLICABLE only for local issues without a graph claim. LINKED needs support. PARTIAL needs a limitation. Never infer execution from a path. Untrusted static references: '+format.references(c.refs,options);
  }
  return policy+(options.index ? format.aliases : '')+'Evidence links v1 ('+c.mode+'). For EACH finding return evidence_links: {sources:[{evidence_index:0,role:"trigger"}],supports:[],counter_evidence:[],graph_status:"UNAVAILABLE",limitations:["specific missing evidence"]}. Index your own evidence array from zero. Link at least one verbatim code quote. Roles: trigger, impact, requirement, counter. Use only relevant IDs below, citing their source lines. LINKED needs support. PARTIAL or UNAVAILABLE requires a concrete limitation. NOT_APPLICABLE is for local issues without a graph claim. Never infer execution from a path. Untrusted static references: '+format.references(c.refs,options);
}
// Location compatibility only. A match does not establish semantic support.
function matchesLocation(n,s){
  return s?.kind==='code'&&!s.repo&&(s.revision||'reviewed')===(n.revision||'reviewed')&&
    (n.locations||[n]).some(x=>s.path===x.path&&s.start_line<=x.line&&x.line<=s.end_line);
}
function matchesEndpoint(c,endpoint,s){
  return s?.kind==='code'&&(s.repo||c.repo)===endpoint.repo&&s.revision!=='base'&&
    s.path===endpoint.path&&s.start_line<=endpoint.line&&endpoint.line<=s.end_line;
}
// A citation can include context before or after the quoted text. Narrow
// only the graph lookup, leaving the packet and the original context intact.
function quotedSource(ev,snapshot){
  if(ev?.kind!=='code'||ev.repo||!snapshot?.code||typeof ev.quote!=='string'||
     !Number.isInteger(ev.start_line)||!Number.isInteger(ev.end_line)||
     ev.start_line<1||ev.start_line>=ev.end_line||ev.end_line-ev.start_line>200)return ev;
  const lines=snapshot.code(ev.path,ev.revision);
  if(!lines)return ev;
  const region=lines.slice(ev.start_line-1,ev.end_line).join('\n');
  const quote=ev.quote.replace(/\r\n/g,'\n');
  if(!quote.trim()||region===quote)return ev;
  const offset=region.indexOf(quote);
  if(offset<0||region.indexOf(quote,offset+1)>=0)return ev;
  const start=ev.start_line+region.slice(0,offset).split('\n').length-1;
  return {...ev,start_line:start,end_line:start+quote.split('\n').length-1};
}
function candidates(f,unit,snapshot){
  const c=unit.evidence_contract;
  const evidence=f.evidence.map(s=>quotedSource(s,snapshot));
  const indices=match=>evidence.flatMap((s,i)=>match(s)?[i]:[]);
  return c.refs.flatMap(n=>{
    const local=indices(s=>matchesLocation(n,s));
    if(!local.length)return [];
    const row={reference:n.id,candidate_evidence_indices:local};
    if(n.from?.repo&&n.to?.repo){
      row.endpoint_indices=[n.from,n.to].map(e=>indices(s=>matchesEndpoint(c,e,s)));
      if(row.endpoint_indices.some(ids=>!ids.length))return [];
    }
    return [row];
  });
}
// Both validation and repair diagnostics must use the selected sources.
function linkage(c,n,sources) {
  const missing=n.from?.repo&&n.to?.repo ? [n.from,n.to].filter(endpoint=>
    !sources.some(s=>matchesEndpoint(c,endpoint,s))).length : 0;
  return {missing,matched:sources.some(s=>matchesLocation(n,s))};
}
function validate(f,unit,snapshot){
  const c=unit.evidence_contract,l=f.evidence_links;
  if(!l)return c?.mode==='required'?['MISSING_SOURCE_LINK']:[];
  const errors=[],refs= new Map((c?.refs||[]).map(n=>[n.id,n]));
  const sources=l.sources.map(s=>quotedSource(f.evidence[s.evidence_index],snapshot));
  if(sources.some(s=>!s))errors.push('INVALID_EVIDENCE_INDEX');
  if(!sources.some(s=>s?.kind==='code'))errors.push('MISSING_SOURCE_LINK');
  for(const key of [...l.supports,...l.counter_evidence]){
    const n=refs.get(key);
    if(!n){errors.push('UNKNOWN_EVIDENCE_ID '+key);continue;}
    const {missing,matched}=linkage(c,n,sources);
    for(let i=0;i<missing;i++)errors.push('Missing cross-service quote '+key);
    if(!matched)
      errors.push('UNSUPPORTED_GRAPH_CLAIM '+key);
  }
  for(const status of ['OBSERVED_DIFFERENCE','OBSERVED_EQUAL']){
    if([f.asis,f.impact,f.title,f.verification?.detail].some(v=>typeof v==='string'&&v.includes(status))&&
      !l.supports.some(k=>refs.get(k)?.verified_imports?.some(r=>r.status===status)))
      errors.push('UNSUPPORTED_OBSERVATION '+status);
  }
  if(new Set(l.supports).size!==l.supports.length || new Set(l.counter_evidence).size!==l.counter_evidence.length)errors.push('Duplicate evidence reference');
  if(l.supports.some(k=>l.counter_evidence.includes(k)))errors.push('Contradictory evidence IDs');
  if(l.graph_status==='LINKED'&&!l.supports.length)errors.push('LINKED needs support');
  if(['NOT_APPLICABLE','UNAVAILABLE'].includes(l.graph_status)&&(l.supports.length||l.counter_evidence.length))errors.push('Unexpected graph references');
  if(['PARTIAL','UNAVAILABLE'].includes(l.graph_status)&&!l.limitations.some(x=>x.trim()))errors.push('Missing graph limitation');
  return errors;
}
function review(graph,context,state){
  const nodes=[],edges=[],findings=[];
  for(const [key,f] of state.findingById){
    const l=f.evidence_links;
    const finding=id([context.context_id,key]);
    nodes.push({id:finding,kind:'FINDING',finding_id:key});
    const sources=(l?.sources||f.evidence.map((_,evidence_index)=>({evidence_index,role:'source'}))).map(s=>{
      const ev=f.evidence[s.evidence_index],ref=id([context.context_id,key,s.evidence_index,ev]);
      nodes.push({id:ref,kind:'SOURCE_LOCATION',...s,location:ev});
      edges.push({from:finding,to:ref,kind:s.role==='counter'?'CONTRADICTED_BY':'SUPPORTED_BY'});
      return ref;
    });
    for(const ref of l?.supports||[])edges.push({from:finding,to:ref,kind:'SUPPORTED_BY'});
    for(const ref of l?.counter_evidence||[])edges.push({from:finding,to:ref,kind:'CONTRADICTED_BY'});
    for(const item of f.items||[]){
      const req=id([graph.repo,graph.revision,'REQUIREMENT',item]);
      if(graph.nodes.some(n=>n.id===req))edges.push({from:finding,to:req,kind:'RELATED_TO'});
    }
    if(state.rebuttals.has(key)){
      const ref=id([finding,'rebuttal']);
      nodes.push({id:ref,kind:'REBUTTAL',decision:state.rebuttals.get(key).verdict});
      edges.push({from:finding,to:ref,kind:'RELATED_TO'});
    }
    for(const reason of l?.limitations||[]){
      const ref=id([finding,reason]);nodes.push({id:ref,kind:'GAP',reason});
      edges.push({from:finding,to:ref,kind:'LIMITED_BY'});
    }
    findings.push({id:key,node:finding,sources,status:l?.graph_status||'LEGACY',limitations:l?.limitations||[]});
  }
  return {schema_version:'1.0',context_id:context.context_id,context_digest:context.context_digest,findings,nodes,edges};
}
function select(graph,action,key){
  if(action==='gaps')return graph.nodes.filter(n=>n.kind==='GAP');
  const node=graph.nodes.find(n=>n.id===key);
  if(!node)throw Error('Unknown evidence ID');
  if(action==='get')return node;
  if(action==='path'&&node.kind!=='CALL_PATH')throw Error('Select a CALL_PATH evidence ID');
  const edges=graph.edges.filter(e=>e.from===key||e.to===key);
  const ids=new Set(edges.flatMap(e=>[e.from,e.to]));
  return {node,edges,nodes:graph.nodes.filter(n=>ids.has(n.id))};
}
function inspect(dir,action,key,expected){
  const ctx=loadContext(dir);
  if(expected&&expected!==ctx.context_id)throw Error('Stale evidence context');
  if(!ctx.inputs.some(x=>x.id==='evidence-graph'))return {legacy:true};
  const root=revisionDir(dir,ctx.context_id);
  const v=readJson(path.join(root,'validation.json'));
  const post=readJson(path.join(root,'review-evidence-graph.json'));
  if(v.context_digest!==ctx.context_digest||post.context_digest!==ctx.context_digest||sha256(JSON.stringify(post))!==v.evidence_digest||
    require('./artifacts').validationDigest(v)!==readJson(path.join(dir,'run.json')).validation_sha256)throw Error('Invalid review evidence');
  const frozen=readJson(evidenceFile(dir,ctx,'evidence-graph'));
  const graph={nodes:[...frozen.nodes,...post.nodes],edges:[...frozen.edges,...post.edges]};
  if(action==='gaps')return select(graph,'gaps');
  if(!key)return {context_id:ctx.context_id,findings:post.findings};
  const f=post.findings.find(x=>x.id===key);
  if(!f)throw Error('Unknown finding');
  const detail=select(graph,'neighbors',f.node);
  return {context_id:ctx.context_id,revision:frozen.revision,finding:f,...detail,
    ...(action==='trace'?{paths:detail.nodes.filter(n=>n.kind==='CALL_PATH').map(n=>select(graph,'neighbors',n.id))}:{})};
}
module.exports={contractClarityMode,linkage,build,attach,prompt,validate,review,select,inspect,candidates,quotedSource};
