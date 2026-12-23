'use strict';

// Observational only. Rejecting a packet remains the validator's job.
const {isDeepStrictEqual}=require('node:util');
const graph=require('./evidence-graph');
const roles=['supports','counter_evidence'];

function index(findings) {
  const byId=new Map();
  for(const f of findings) {
    const id=typeof f?.id==='string' && /^[a-zA-Z0-9_.-]{1,160}$/.test(f.id) ? f.id : null;
    byId.set(id,!id||byId.has(id)?null:f);
  }
  return byId;
}

function snapshot(f) {
  const links=f?.evidence_links;
  if(!links || !['PARTIAL','LINKED','UNAVAILABLE','NOT_APPLICABLE'].includes(links.graph_status) ||
    !Array.isArray(links.limitations) || !Array.isArray(f.evidence) || !Array.isArray(links.sources)) return null;
  const sources=links.sources.map(s=>Number.isInteger(s?.evidence_index)?f.evidence[s.evidence_index]:null);
  if(!sources.some(s=>s?.kind==='code') || sources.some(s=>!s||typeof s.kind!=='string' ||
    s.kind==='code'&&(!s.path||!Number.isInteger(s.start_line)||!Number.isInteger(s.end_line))))return null;
  const ids=new Map();
  for(const role of roles) {
    if(!Array.isArray(links[role]))return null;
    for(const id of links[role]) {
      if(typeof id!=='string'||ids.has(id))return null;
      ids.set(id,role);
    }
  }
  return {ids,sources};
}

function compare(before,after,unit) {
  const contract=unit?.evidence_contract;
  if(!contract||contract.mode==='off'||!Array.isArray(before)||!Array.isArray(after))return [];
  const refs=new Map((contract.refs||[]).map(n=>[n.id,n]));
  const old=index(before),next=index(after);
  const rows=[];
  for(const id of new Set([...old.keys(),...next.keys()])) {
    const a=old.get(id),b=next.get(id);
    if(!old.has(id)&&b)continue;
    if(contract.mode==='optional' && a && b && !a.evidence_links && !b.evidence_links)continue;
    const row={integrity_version:2,id:id||'unknown',diagnostics:[]};
    rows.push(row);
    function emit(code,level='warning',count=1) {
      if(!count)return;
      row.diagnostics.push({code,level,count});
      if(level!=='info')row.warning??=code;
    }
    if(a&&!next.has(id)) {
      emit('FINDING_REMOVED');
      row.status=row.warning;
      continue;
    }
    const left=snapshot(a),right=snapshot(b);
    if(!left||!right||!Array.isArray(contract.refs)) {
      emit('UNKNOWN');
      row.status=row.warning;
      continue;
    }
    const from=a.evidence_links,to=b.evidence_links;
    Object.assign(row,{before:0,after:0,kept:0,known_removed:0,invalid_removed:0,
      supported_removed:0,counter_removed:0,unsupported_removed:0,role_changed:0,linkage_lost:0,added:0,
      from:from.graph_status,to:to.graph_status,candidates:graph.candidates({...b,evidence:b.evidence.filter(Boolean)},unit).length,
      supports_before:from.supports.length,supports:to.supports.length,
      counter_before:from.counter_evidence.length,counter:to.counter_evidence.length,
      limitations:to.limitations?.length||0,changes:[]});
    for(const [key,role] of left.ids) {
      const ref=refs.get(key);
      if(!ref) {
        if(!right.ids.has(key))row.invalid_removed++;
        continue;
      }
      row.before++;
      const current=right.ids.get(key);
      const {missing,matched}=graph.linkage(contract,ref,left.sources);
      const linked=matched&&!missing;
      if(current===role){
        row.kept++;
        if(linked) {
          const rightLink=graph.linkage(contract,ref,right.sources);
          if(!rightLink.matched||rightLink.missing) {
            row.linkage_lost++;
            row.changes.push({reference:key,from:role,to:current,linked:true,linkage_lost:true});
          }
        }
        continue;
      }
      row.changes.push({reference:key,from:role,to:current||null,linked});
      if(current){row.role_changed++;continue;}
      row.known_removed++;
      if(!linked)row.unsupported_removed++;
      else if(role==='supports')row.supported_removed++;
      else row.counter_removed++;
    }
    for(const key of right.ids.keys())if(refs.has(key)){
      row.after++;
      if(!left.ids.has(key))row.added++;
    }
    emit('COUNTER_EVIDENCE_LOST','warning',row.counter_removed);
    emit('ROLE_CHANGED','warning',row.role_changed);
    emit('SUPPORTED_REF_LOST','warning',row.supported_removed);
    emit('LINKAGE_LOST','warning',row.linkage_lost);
    if(from.graph_status==='LINKED' && to.graph_status==='UNAVAILABLE')emit('GRAPH_STATUS_DOWNGRADED','warning',1);
    if(row.before && ['title','asis','impact'].some(k=>!isDeepStrictEqual(a[k],b[k])))emit('CLAIM_CHANGED');
    if(row.before && (!isDeepStrictEqual(left.sources,right.sources) ||
      !isDeepStrictEqual(from.sources.map(s=>s.role),to.sources.map(s=>s.role))))emit('SOURCES_CHANGED');
    if(!row.supports) {
      if(to.graph_status==='NOT_APPLICABLE')emit('LOCAL_EVIDENCE_ONLY','info');
      else {
        row.warning??='NO_GRAPH_SUPPORT'; // legacy summary
        if(row.candidates)emit('UNLINKED_CANDIDATES');
        else emit('NO_MATCHING_LOCATION','gap');
      }
    }
    emit('UNSUPPORTED_REF_REMOVED','info',row.unsupported_removed);
    emit('INVALID_ID_REMOVED','info',row.invalid_removed);
    row.status=row.warning || (row.added?'LINKS_IMPROVED':row.unsupported_removed?'UNSUPPORTED_REF_REMOVED':
      row.invalid_removed?'INVALID_REFERENCES_REMOVED':'LINKS_PRESERVED');
  }
  return rows;
}

function diagnostics(row) {
  return row.diagnostics || (row.warning?[{code:row.warning,level:'warning',count:1}]:[]);
}
const reasons={
  INVALID_ID_REMOVED:'Removed IDs outside the frozen graph',
  UNSUPPORTED_REF_REMOVED:'Removed references without matching cited sources',
  COUNTER_EVIDENCE_LOST:'Lost linked counter evidence',
  SUPPORTED_REF_LOST:'Lost linked support',
  LINKAGE_LOST:'Reference kept but its source linkage broke',
  GRAPH_STATUS_DOWNGRADED:'Linked graph status downgraded to unavailable',
  ROLE_CHANGED:'References changed sides',
  CLAIM_CHANGED:'Claim text changed. Recheck relevance',
  SOURCES_CHANGED:'Cited sources changed. Recheck relevance',
  FINDING_REMOVED:'Finding absent after repair. Check the attempts',
  UNKNOWN:'Insufficient data to compare the drafts',
  KNOWN_REFERENCE_LOST:'Known references removed. Prior linkage unknown (legacy receipt)',
  NO_GRAPH_SUPPORT:'No graph support',
  UNLINKED_CANDIDATES:'Matching locations exist without graph support',
  NO_MATCHING_LOCATION:'No matching location for graph support',
  LOCAL_EVIDENCE_ONLY:'Local issue without a graph claim'
};

// V2 records the total number of known IDs, but the two role counts include
// unknown strings. Split the total only when there is a unique allocation.
function graphCounts(version,known,support,counter) {
  const count=n=>Number.isSafeInteger(n)&&n>=0;
  let s='?',c='?';
  if(version===2&&[known,support,counter].every(count)&&known<=support+counter){
    if(!known){s=0;c=0;}
    else if(known===support+counter){s=support;c=counter;}
    else if(!support){s=0;c=known;}
    else if(!counter){s=known;c=0;}
  }
  const label=(value,total)=>count(total)?value+' of '+total:'?';
  return {support:label(s,support),counter:label(c,counter)};
}

function summary(rows=[]) {
  const groups=new Map();
  let affected=0,issues=0,removed=0;
  for(const row of rows) {
    const ds=diagnostics(row);
    removed+=row.invalid_removed||0;
    const alerts=ds.filter(d=>d.level!=='info');
    if(!ds.length)continue;
    if(alerts.length)affected++;
    issues+=alerts.length;
    const name=!alerts.length?'Repair details':
      alerts.some(d=>!['UNLINKED_CANDIDATES','NO_MATCHING_LOCATION','NO_GRAPH_SUPPORT'].includes(d.code))?
        'Changes to review':row.candidates?'Unlinked candidates':'No matching locations';
    if(!groups.has(name))groups.set(name,[]);
    const notes=ds.map(d=>(reasons[d.code]||d.code)+(d.count>1?' ('+d.count+')':''));
    if(row.integrity_version===2 && row.limitations)notes.push('Limitations recorded: '+row.limitations);
    if(!row.integrity_version&&row.known_removed!=null)notes.push('Known IDs removed: '+row.known_removed);
    if(row.invalid_removed&&!row.integrity_version)notes.push('Invalid IDs removed: '+row.invalid_removed);
    const entry={...row,notes};
    if(row.supports!=null){
      entry.graphBefore=graphCounts(row.integrity_version,row.before,row.supports_before,row.counter_before);
      entry.graphAfter=graphCounts(row.integrity_version,row.after,row.supports,row.counter);
    }
    groups.get(name).push(entry);
  }
  return {affected,issues,removed,groups:[...groups].map(([name,items])=>({name,items,info:name==='Repair details'}))
    .sort((a,b)=>Number(a.info)-Number(b.info))};
}

function markdown(rows) {
  const s=summary(rows);
  if(!s.groups.length)return [];
  const out=['## Evidence repair','',s.affected+' findings to inspect · '+s.issues+' diagnostics requiring attention · '+s.removed+' invalid IDs removed',
    '', 'Counts show IDs in the graph out of entries submitted for each role. ? means the count is unknown.',
    'Graph membership and candidate locations alone do not prove a claim. Check the cited code separately.', ''];
  for(const group of s.groups) {
    out.push('### '+group.name,'');
    for(const e of group.items) {
      out.push('- '+e.id+' · '+e.notes.join(' · '));
      if(e.graphBefore)out.push('  - Support IDs in graph: '+e.graphBefore.support+' → '+e.graphAfter.support+
        ' · Counter IDs in graph: '+e.graphBefore.counter+' → '+e.graphAfter.counter+' · '+e.candidates+' candidates');
      for(const c of e.changes||[])out.push('  - '+c.reference+' · '+c.from+' → '+(c.to||'removed'));
    }
    out.push('');
  }
  return out;
}
module.exports={compare,diagnostics,summary,markdown};
