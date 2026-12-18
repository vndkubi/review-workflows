'use strict';
const {validatePacket,validateEvidence}=require('./validate');
const {key}=require('./reviewer-records');
const semantics=require('./reviewer-semantics');
function check(unit,sources,packet) {
  return validatePacket(packet,{unit,sources,role:'technical',items:[],requirements:null,expectedDependencyRefs:[]});
}

// Only valid input rows reach the assembler. Unanswered work is explicitly
// represented in the packet and blocks the reviewer coverage gate.
function assemble(unit,sources,records) {
  const byId=new Map(),missing=[],errors=[],findings=[];
  for(const r of records) {
    const id=key(r);
    if(byId.has(id)) throw Error('Duplicate record '+id);
    byId.set(id,r);
    if(r.kind==='finding') findings.push(r.value);
  }
  const read=(kind,id,field)=>{
    const r=byId.get(id);
    if(r?.kind===kind) {byId.delete(id);return r.value;}
    missing.push(id);
    const fallback={[field]:id,evidence:[],note:'Missing B7 record. Review required.'};
    return kind==='file'?{...fallback,disposition:'unverified'}:{...fallback,verdict:'cannot_determine'};
  };
  const flow=byId.get('flow');
  if(flow?.kind!=='flow'||!flow.value.evidence?.length) errors.push('Missing integration review');
  else {
    byId.delete('flow');
    for(const ev of flow.value.evidence) errors.push(...validateEvidence(ev,sources,'integration'));
  }
  const packet={schema_version:'1.0',context_digest:sources.context.context_digest,unit_id:unit.id,role:'technical',
    dependency_refs:[],summary:flow?.value.summary||'Incomplete integration review',
    coverage:unit.covers.filter(k=>k.startsWith('file:')).map(k=>read('file',k,'id')),
    impact_verdicts:(unit.impacts||[]).map(c=>read('caller',c.id,'caller')),
    viewpoint_verdicts:(unit.checks||[]).map(k=>read('check',k,'viewpoint')),
    lead_verdicts:(unit.leads||[]).map(l=>read('lead',l.id,'lead')),
    item_verdicts:[],findings:findings.sort((a,b)=>a.id.localeCompare(b.id))};
  if(unit.obligations?.length) packet.hypothesis_verdicts=unit.obligations.map(h=>read('hypothesis',h.id,'id'));
  for(const f of findings) byId.delete(f.id);
  if(byId.size) errors.push('Unassigned records: '+[...byId.keys()].join(','));
  packet.recommendation=findings.length?'findings':missing.length?'needs_investigation':'no_findings';
  errors.push(...check(unit,sources,packet));
  return {packet,missing,errors};
}

// Conservative offline projection for old packets with no B7 assessment.
// This never enters the live acceptance path or supplies missing observations.
function reassess(unit,sources,original) {
  const packet=structuredClone(original);
  const flagged=semantics.audit(unit,packet,sources);
  for(const {index,errors} of flagged) {
    const row=packet.impact_verdicts[index];
    if(row.verdict==='broken') continue;
    row.verdict='cannot_determine';
    row.note='Needs reassessment: '+errors.join(', ');
  }
  return {packet,flagged,errors:check(unit,sources,packet)};
}
module.exports={assemble,reassess};
