'use strict';
// A work page is a prompt boundary only. No budget drops or verdict inheritance.
const path=require('node:path');
const {readJson,writeJsonAtomic}=require('./util');
const api=require('./reviewer-records');

function plan(u) {
  const owners=[],seen=new Set();
  function add(type,keys,weight) {
    for(const k of keys) {
      if(seen.has(k)) throw Error('Duplicate obligation '+k);
      seen.add(k);
    }
    const slot=owners.length+1;
    owners.push({id:u.id+'.'+slot,unit:u.id,slot,type,keys,weight});
  }
  function pack(type,entries,max) {
    let keys=[],weight=0;
    for(const [ids,cost] of entries) {
      if(keys.length && weight+cost>max) {add(type,keys,weight);keys=[];weight=0;}
      keys.push(...ids);
      weight+=cost;
    }
    if(keys.length) add(type,keys,weight);
  }
  const files=new Map(),special=new Map(u.special_files?.map(x=>[x.path,x.peer]));
  const sizes=new Map(u.chunks.flatMap(g=>g.paths.map(p=>[p,Math.ceil((g.lines||0)/g.paths.length)])));
  for(const k of u.covers.filter(k=>k.startsWith('file:'))) {
    const file=k.slice(5),peer=special.get(file)||file;
    if(!files.has(peer)) files.set(peer,[[],0]);
    const group=files.get(peer);
    group[0].push(k);
    group[1]+=1+Math.floor((sizes.get(file)||0)/90);
  }
  pack('file',files.values(),12);
  const callers=(u.impacts||[]).map(c=>({c,target:JSON.stringify([c.to.path,c.to.symbol]),file:c.from.path}));
  callers.sort((a,b)=>a.target.localeCompare(b.target)||a.file.localeCompare(b.file)||a.c.from.line-b.c.from.line);
  pack('caller',callers.map(({c,target},i)=>[[c.id],
    c.mismatch||!c.boundary||c.confidence!=='resolved'?4:target===callers[i-1]?.target?1:2]),28);
  add('integration',[...(u.checks||[]),...(u.leads||[]).map(x=>x.id),...(u.obligations||[]).map(x=>x.id),'flow'],0);
  return owners;
}
function recordUnit(u) {
  return Boolean(u.chunks&&!u.vote&&!u.hunt&&!u.quality&&require('./reviewer-study').usesRecords(u.study));
}
function expand(tasks) {
  return tasks.flatMap(task=>{
    const {unit:u}=task;
    // Q3 and Q7 span chunks and revisions. Only the packet contract owns
    // viewpoint:Q* rows. Keep the complete assignment on resume as well.
    if(task.kind!=='w1'||task.role!=='technical'||!recordUnit(u)) return [task];
    const owners=plan(u),final=owners.at(-1);
    const group={final,owners,remaining:owners.length-1,failed:[]};
    if(!group.remaining) return [{...task,group}];
    return owners.slice(0,-1).sort((a,b)=>b.weight-a.weight).map(part=>({...task,group,part}));
  });
}
function settle({part,group,...task},enqueue) {
  if(--group.remaining===0) enqueue({...task,group});
}
function overview(unit,records) {
  return {files:unit.covers,checks:unit.checks,sites:unit.check_sites,leads:unit.leads,hypotheses:unit.obligations,
    findings:records.filter(r=>r.kind==='finding').map(({value:f})=>[f.id,f.title,f.impact,f.authority?.id]),
    unresolved:records.filter(r=>r.value.verdict==='cannot_determine'||r.value.disposition==='unverified').map(api.key),
    boundaries:unit.chunks.map(g=>[g.id,g.paths,g.callers])};
}
function recordRules() {
  return require('./prompts').findingRules()+`
- No anchors. Quote full source lines with indentation. Explain each unverified row.
- No review items. Use items [] and curated_viewpoint or inferred authority.
- Inspect name-only bindings independently. Trace downstream impact. Machine leads require code verification.
- Answer assigned IDs only. Host computes the recommendation.`;
}

// Only the known charter's language-specific notes can be omitted. Any
// charter change, unknown file type or cross-repository call keeps the full text.
function charter(body,context,unit) {
  const numbered=require('./prompts').numbered(body);
  const {reviewable,changed_files:changed,related}=context.source;
  if(require('./util').sha256(body)!=='36b59eedf35f8ecb119c1a0ecfa180eaa978120ec15846433df1e1c751298ad2' ||
     !Array.isArray(reviewable)||!reviewable.length||!Array.isArray(changed)||!changed.length||
     related?.length||unit.impacts?.some(c=>c.repo)) return numbered;
  const paths=[...reviewable,...changed.flatMap(f=>[f.path,...(f.old_path?[f.old_path]:[])]),
    ...unit.covers.filter(k=>k.startsWith('file:')).map(k=>k.slice(5)),
    ...(unit.impacts||[]).flatMap(c=>[c.from?.path,c.to?.path])];
  const js=p=>typeof p==='string'&&/\.[jt]sx?$/.test(p);
  if(!reviewable.some(js)||!paths.every(p=>js(p)||/(^|\/)(package\.json|yarn\.lock|package-lock\.json)$/.test(p))) return numbered;
  // Filter after numbering. Authority references must keep their frozen line numbers.
  return numbered.split('\n').filter((_,i)=>i<26||i>=39).join('\n');
}

function assignedKinds(unit,type,keys) {
  if(type!=='integration') return [type];
  const pending=new Set(keys);
  return [['check',unit.checks],['lead',unit.leads?.map(l=>l.id)],['hypothesis',unit.obligations?.map(h=>h.id)]]
    .filter(([,ids])=>ids?.some(id=>pending.has(id))).map(([kind])=>kind);
}

function repairScope(db,repair) {
  if(!repair&&db.pending().length===db.owner.keys.length) return '';
  const errors=[...db.diagnostics(),...(repair?.errors||[])].map(item=>{
    if(typeof item!=='string') return item.message||'unknown';
    try {return JSON.parse(item)?.message||item;} catch {return item;}
  });
  if(errors.some(e=>/binding|contradiction|finding|evidence|trace|quote|guarantee|caller and declaration|mismatch|delta/i.test(e)))
    return 'R2: Recheck source, binding and counter-evidence for the disputed claims.';
  if(db.pending().length&&errors.length&&errors.every(e=>/^Missing records |^\$[^:]*: (?:missing required field|unknown field|expected |must be one of)/.test(e)))
    return 'R1: Submit only pending records. Recheck any missing evidence.';
  return 'Full context: Recheck the assignment. Do not overwrite accepted records.';
}

function repairData(unit,db,siblings,keys,mode) {
  const subset=mode.startsWith('R1');
  const {type}=db.owner;
  if(type==='caller') return subset||!mode?db.remaining():db.table;
  if(type==='file') return {hotspots:subset&&Array.isArray(unit.hotspots)?
    unit.hotspots.filter(h=>keys.includes('file:'+h.path)):unit.hotspots};
  const data=overview(unit,mode?[...siblings,...db.records()]:siblings);
  if(!subset) return data;
  // Retain the full cross-file map even when only one check needs repair.
  return {...data,checks:data.checks?.filter(id=>keys.includes(id)),
    sites:Object.fromEntries(Object.entries(data.sites||{}).filter(([k])=>keys.includes(k))),
    leads:data.leads?.filter(l=>keys.includes(l.id)),hypotheses:data.hypotheses?.filter(h=>keys.includes(h.id))};
}

function prompt(env,unit,db,siblings,repair) {
  const {runDir,context}=env,{owner}=db;
  const {globalRules,packetRules,wrapUntrusted,numbered}=require('./prompts');
  const {readInput}=require('./freeze');
  const keys=db.pending(),type=owner.type;
  const compact=require('./reviewer-study').compact(unit.study);
  const kinds=compact?assignedKinds(unit,type,keys):type==='integration'?['check','lead','hypothesis']: [type];
  const defs={};
  const order=compact?['finding',...kinds]:[...kinds,'finding'];
  for(const k of order) Object.assign(defs,require('./schema').prunedSchema('review',api.defs[k][0]).$defs);
  const inputs=['policy-agents-technical-reviewer','policy-policies-severity-rubric','policy-policies-checklist','policy-project-checklist','project-profile'];
  const instructions=type==='file'?
    'Review the complete diff of every assigned file, affected behavior, tests and consumers. Cite exact relevant head code in each reviewed row. '+
    require('./reviewer-scope').instructions({...unit,special_files:unit.special_files?.filter(f=>keys.includes('file:'+f.path))}):
    type==='caller'?
    'Read each use in context. Verify symbol binding including imports and namesakes, base/head contract, arguments, result use, exceptions and side effects independently. An import alone or textual match proves nothing. For each decision cite both endpoints (explicit "@call" and "@target" in evidence expand to exact single lines), plus binding evidence for qualified uses. Give a site-specific note naming the symbol. Include trace as six nonempty strings in that order, second exactly targets[target].delta. No assumptions from identical text. Use cannot_determine for gaps. For broken submit a corresponding defect.':
    'Inspect cross-file flows and error paths, interactions between groups and missing tests. Independently verify sibling claims. For pass or not_applicable cite each assigned changed line, plus separate guarantee code for pass. Fail requires a finding with matching curated_viewpoint authority. Complete checks, leads and hypotheses with evidence. Cite corresponding finding IDs for concerns. Submit flow with {summary,evidence} describing the integration review with exact source evidence.';
  const mode=compact?repairScope(db,repair):'';
  const data=repairData(unit,db,siblings,keys,mode);
  const map=Object.fromEntries([...kinds,'finding'].map(k=>[k,api.defs[k][0]]));
  const fallback='Final JSON fallback {"records":[...]} with remaining records only. Value definitions per kind ';
  const schema=compact?fallback+'\n'+require('./reviewer-schema').render(defs)+'\n'+JSON.stringify(map):
    fallback+JSON.stringify(map)+'\n'+JSON.stringify({$defs:defs});
  const rules=compact?globalRules().replace('that matches the JSON Schema at the end','matching the task record instructions'):globalRules();
  return [rules,compact?recordRules():packetRules(),...inputs.map(id=>{
    const body=readInput(runDir,context,id);
    if(!body) return '';
    const text=compact&&id==='policy-agents-technical-reviewer'?charter(body,context,unit):numbered(body);
    return 'INPUT '+id+'\n'+text;
  }), 'B7 technical review. No SPEC. Inspect actual contracts, seek counterexamples, report actionable defects even outside the assigned rows. No approval. Host assembles the packet. Base '+context.source.base_sha+' head '+context.source.head_sha,
  compact?schema:'',
  compact&&unit.evidence_contract?.mode==='required'?
    'Every finding needs evidence_links. sources uses zero-based evidence_index into evidence, including code and counter quotes with their roles. supports and counter_evidence take exact graph IDs only, never prose. If no match use empty ID lists, graph_status UNAVAILABLE and concrete limitations.':
    '',
  'B7 ASSIGNMENT: '+JSON.stringify({unit:unit.id,slot:owner.slot,type,keys}),
  mode,instructions,type==='integration'?require('./consequences').instructions(unit.obligations||[]):'',
  wrapUntrusted('review data',JSON.stringify(data)),
  compact&&env.mcpServer?
    require('./reviewer-study').enabled(unit.study,'B7.3')?
    'Use arw_submit_finding({row}) for a new finding. arw_get_finding({}) lists graph refs. Even if pending is empty inspect diagnostics. For a rejected claim call arw_get_finding({retry}) and arw_repair_finding({retry,base_hash,changes}). Send only corrections, e.g. changes={fix:{tobe:"..."}}. replace_evidence:[{index,value}] only for invalid indexes. append_evidence adds code. Re-read the draft and latest hash after each rejected patch. Valid fields may already be saved. Check possibleDuplicates before creating a new ID. Repair the existing draft for the same claim. Keep genuinely distinct defects and resolve every draft. Preserve verified sources and roles. Full {row,retry} fallback keeps claim and verified evidence. Change id only on conflict.':
    unit.study==='B7.2'?
    'arw_submit_finding takes {row:<finding value>}. arw_get_finding({}) lists graph refs. Check pending diagnostics even when pending is empty. For each rejected draft inspect arw_get_finding({retry}). Prefer arw_repair_finding({retry,base_hash,changes}) e.g. changes={fix:{tobe:"..."}}. Keep verified indexes and their roles. replace_evidence:[{index,value}] only for invalid zero-based indexes. append_evidence adds code. Each patch starts from the original draft. Include all needed edits together. Only change id on conflict. Full {row,retry} fallback must keep claim and verified evidence.':
    'arw_submit_finding takes {row:<finding value>} without kind/value. arw_get_finding({}) lists graph refs. For each rejected draft use arw_get_finding({retry}) then resubmit {row,retry} with the same claim and verified evidence. On conflict use a free ID. Check diagnostics even if pending is empty.':
    compact?wrapUntrusted('finding repair',JSON.stringify({refs:unit.evidence_contract?.refs,
      rejected:db.rejected?.()})):'',
  'Use exact complete source lines, real paths, 1-based line numbers. Submit findings immediately. Finding IDs '+unit.id+'-technical-F'+owner.slot+'001 through F'+owner.slot+'999. Each record has {kind,value} plus trace for decided callers.',
  compact&&env.mcpServer?'Use arw_submit_records with {records:[{kind,value,trace?}]} for one kind per batch: up to 4 files or checks, 6-8 simple or 2-4 complex callers. Allow smaller tails. Send findings immediately via arw_submit_finding, leads and hypotheses via arw_submit_lead and arw_submit_hypothesis, flow via arw_complete_unit (row=value). Relay is not acceptance. Check arw_get_pending after each batch. Repair only rejected or missing records. When accepted return {"done":true}.':
  env.mcpServer?'Use arw_submit_file, arw_submit_check, arw_submit_lead, arw_submit_hypothesis, arw_submit_finding or arw_complete_unit (flow) with row=value. arw_submit_callers takes rows of values each with inline trace. Check arw_get_pending after each small batch. Repair rejected rows only. When all accepted return {"done":true}.':'',
  wrapUntrusted('validation diagnostics',JSON.stringify({errors:[...db.diagnostics(),...(repair?.errors||[])].slice(0,12),
    acceptedFindings:db.records().filter(r=>r.kind==='finding').map(api.key)})),
  compact?'':schema].filter(Boolean).join('\n\n');
}

async function runPart(env,dir,unit,owner,group,spec,runJob) {
  const open=o=>api.open(dir,o,unit,env.sources);
  const db=open(owner);
  const siblings=owner===group.final?
    (group.benchmarkRows??group.owners.slice(0,-1).flatMap(o=>open(o).records())):[];
  let local=env;
  if(env.mcpServer) {
    const [script,base]=env.mcpServer.args,file=path.join(dir,'b7',owner.id+'.manifest.json');
    writeJsonAtomic(file,{...readJson(base),reviewer_records:db.manifest()});
    local={...env,mcpServer:{...env.mcpServer,args:[script,file]}};
  }
  const label=unit.id+'-b7-'+owner.slot;
  const result=await runJob(local,{
    callerChecks:(unit.impacts||[]).filter(c=>owner.keys.includes(c.id)),
    label,key:label,outRel:'b7-responses/'+owner.id+'.json',text:true,recordStore:db,
    model:spec.model,effort:spec.effort,
    buildPrompt:repair=>prompt(local,unit,db,siblings,repair),
    validate:({text})=>db.finish(text,siblings)
  });
  return {result,records:[...siblings,...db.records()]};
}
module.exports={plan,expand,settle,runPart,prompt,charter,recordUnit};
