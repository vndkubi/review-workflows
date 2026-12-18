'use strict';
// Only for the bounded-scope B6 experiment. Never turn an omitted assessment
// into an answer. A partial result still has to pass the ordinary validator.
function partition(packet,unit,sources,validate,invalid=[]) {
  if(unit.study!=='B6'||!unit.chunks||unit.hunt||!Array.isArray(packet?.findings)) return null;
  const fields={coverage:'id',impact_verdicts:'caller'};
  for(const [key,field] of Object.entries(fields)) {
    const expected=new Set(key==='coverage'?unit.covers.filter(id=>id.startsWith('file:')):(unit.impacts||[]).map(c=>c.id));
    if(!Array.isArray(packet[key])||packet[key].some(row=>!expected.delete(row?.[field]))||expected.size) return null;
  }
  const pending=new Map();
  function mark(key,index,reason) {
    const path='/'+key+'/'+index;
    const row=packet[key]?.[index];
    if(!row) return false;
    if(!pending.has(path)) pending.set(path,{path,key,index,id:row[fields[key]],reasons:[]});
    pending.get(path).reasons.push(reason);
    return true;
  }
  for(const {key,index,position} of invalid)
    if(!mark(key,index,'Invalid excerpt reference at evidence index '+position)) return null;
  // Only host-generated diagnostics can select an index. Never parse a
  // writable path from model text, including checkpoint notes.
  const concerns=(sources.checkpoints?.(unit)||[]).flatMap(c=>c.concerns);
  for(const error of validate(packet)) {
    const m=/^\$\.(coverage|impact_verdicts)\[(\d+)\](?:\.|:)/.exec(error);
    if(m && mark(m[1],Number(m[2]),error)) continue;
    const concern=concerns.find(c=>error==='Checkpoint concern needs a finding or unverified row: '+JSON.stringify(c));
    if(!concern||!mark('coverage',packet.coverage.findIndex(r=>r.id==='file:'+concern.path),error)) return null;
  }
  if(!pending.size) return null;
  const partial=structuredClone(packet);
  for(const issue of pending.values()) {
    const {key,index,reasons}=issue;
    const row=partial[key][index];
    // A broken caller must retain its finding and cannot be cleared by the host.
    if(row.verdict==='broken') return null;
    issue.preserve=row.evidence.filter(ev=>!require('./validate').validateEvidence(ev,sources,'row').length);
    if(key==='coverage') row.disposition='unverified';
    else row.verdict='cannot_determine';
    row.note='Unresolved during validation. '+reasons.join(' ');
    row.evidence=[];
  }
  if(validate(partial).length) return null;
  return {pending:[...pending.values()],partial};
}
// Only compact a repair whose caller and declaration are both unambiguous.
// The reviewer can read more context, but cannot rewrite a protected claim.
function repairContext(target,{unit,sources}) {
  const fallback={kind:'reviewer_rows',complete:false,reason:'insufficient_context'};
  const affected=[];
  function excerpt(path,line) {
    const lines=sources.code(path,'reviewed');
    if(!Number.isSafeInteger(line)||line<1||!lines?.[line-1]?.trim()) return null;
    const start=Math.max(1,line-2);
    return {path,start,line,lines:lines.slice(start-1,line+2)};
  }
  for(const {key,index,path,id,reasons} of target.scoped.rows) {
    const row=target.packet[key][index];
    if(key==='coverage') {
      if(unit.special_files?.some(f=>'file:'+f.path===id) ||
         !reasons.every(r=>r.startsWith('Checkpoint concern needs a finding'))) return fallback;
      // No finding may be introduced in a row-only repair.
      affected.push({path,row,reasons,required:'unverified'});
    } else {
      const c=unit.impacts.find(x=>x.id===id);
      if(!c?.boundary?.strict || c.boundary.ranges.length!==1 || c.repo || c.mismatch || !sources?.code)
        return fallback;
      const caller=excerpt(c.from.path,c.from.line);
      const declaration=excerpt(c.to.path,c.boundary.ranges[0][0]);
      if(!caller||!declaration) return fallback;
      affected.push({path,row,reasons,caller,declaration,symbol:c.to.symbol,ranges:c.boundary.ranges});
    }
  }
  return {complete:true,kind:'reviewer_rows',affected,paths:target.paths,rejected:target.rejected};
}
module.exports={partition,repairContext};
