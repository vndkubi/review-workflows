'use strict';
const {scopedAnchors}=require('./context-split');
const {sha256Value}=require('./util');
const {checkRole}=require('./viewpoint-checks');

function obligations(u,role,data) {
  const rows=[...u.covers,...scopedAnchors(u,data).map(h=>'hunk:'+h.id)];
  if (role===checkRole(u)) {
    for (const id of u.checks||[]) rows.push('check:'+id);
    for (const v of u.impacts||[]) rows.push('caller:'+v.id);
    for (const l of u.leads||[]) rows.push('lead:'+l.id);
  }
  for (const f of u.java_review?.semantic||[]) rows.push('semantic:'+sha256Value(f));
  for (const edge of u.java_review?.links||[]) rows.push('link:'+sha256Value(edge));
  return rows.map(id=>role+'/'+id);
}

// Only accepted packets enter this function. An accepted negative answer is
// useful evidence about the gap but cannot discharge another job's obligation.
function verifier(root,data,packets,units) {
  const anchors=new Map(scopedAnchors(root,data).map(a=>[a.id,a]));
  const locations=new Map();
  for(const f of root.java_review?.semantic||[]) locations.set('semantic:'+sha256Value(f),[f]);
  for(const e of root.java_review?.links||[]) locations.set('link:'+sha256Value(e),[e.from,e.to]);
  const jobs=new Map(units.flatMap(u=>u.roles.map(r=>[u.id+'/'+r,u])));
  const byJob=new Map(packets.map(p=>[p.unit_id+'/'+p.role,p.packet]));
  return (key,id)=>{
    const packet=byJob.get(key),unit=jobs.get(key);
    if (!packet || !unit) return false;
    const rows=packet.coverage||[];
    const reviewed=x=>rows.some(r=>r.id===x && r.disposition==='reviewed' && r.evidence?.length);
    if (id.startsWith('interaction:')) {
      const pair=unit.context_pairs?.find(x=>id===x.id || id.startsWith(x.id+'/'));
      return unit.covers.every(reviewed) && (!unit.context_pairs || !!pair && reviewed(pair.id));
    }
    const obligation=id.slice(id.indexOf('/')+1);
    if (/^(file|viewpoint):/.test(obligation)) return reviewed(obligation);
    const cites=(file,start,end=start,rev='reviewed')=>!!file && Number.isInteger(start) &&
      rows.some(r=>r.disposition==='reviewed' && r.evidence.some(e=>e.kind==='code' && !e.repo &&
        e.path===file && (e.revision||'reviewed')===rev && e.start_line<=end && e.end_line>=start));
    if (obligation.startsWith('hunk:')) {
      const a=anchors.get(obligation.slice(5));
      return !!a && cites(a.path,a.start,a.end,a.revision);
    }
    if (locations.has(obligation)) return locations.get(obligation).every(loc=>cites(loc?.file,loc?.line));
    const [kind,value]=obligation.split(':');
    const [list,field]=({check:['viewpoint_verdicts','viewpoint'],caller:['impact_verdicts','caller'],
      lead:['lead_verdicts','lead']})[kind]||['item_verdicts','item'];
    const v=packet[list]?.find(x=>x[field]===(value||kind));
    if (!v?.verdict || ['cannot_determine','not_answered'].includes(v.verdict)) return false;
    if (v.verdict==='not_applicable') return !!v.note?.trim();
    return !!v.evidence?.length || (['fail','confirmed_defect','broken'].includes(v.verdict) && !!packet.findings?.length);
  };
}

function ledger(review,packets,mode='off') {
  const valid=new Set(packets.map(p=>p.unit_id+'/'+p.role));
  return (review.context_roots||[]).map(root=>{
    const units=review.units.filter(u=>u.context_parent===root.id);
    const rows=new Map();
    for(const r of root.roles) for(const id of obligations(root,r,review.context_data)) rows.set(id,new Set());
    const children=[];
    for (const u of units) {
      const seam=u.kind==='seam';
      const jobs=u.roles.map(r=>u.id+'/'+r);
      children.push({id:u.id,seam,jobs,validated:jobs.every(k=>valid.has(k))});
      if (seam) {
        const pairs=u.context_pairs||[{id:'interaction:'+u.depends_on.join('+'),edges:u.context_edges}];
        for (const pair of pairs) {
          rows.set(pair.id,new Set(jobs));
          for (const edge of pair.edges) rows.set(pair.id+'/'+sha256Value(edge),new Set(jobs));
        }
        continue;
      }
      for(const r of u.roles) {
        for(const id of obligations(u,r,review.context_data)) rows.get(id)?.add(u.id+'/'+r);
      }
    }
    const obligationsList=[...rows].map(([id,owners])=>({id,assigned:[...owners],
      validated:owners.size>0 && [...owners].every(k=>valid.has(k))}));
    const extra={};
    if (['shadow','enforce'].includes(mode)) {
      const verify=verifier(root,review.context_data,packets,units);
      for (const row of obligationsList) row.verified=row.validated && row.assigned.every(k=>verify(k,row.id));
      extra.mode=mode;
      extra.verified=obligationsList.filter(o=>o.verified).length;
      extra.unresolved=rows.size-extra.verified;
      for (const c of children) c.verified=c.validated && obligationsList.every(o=>
        !o.assigned.some(k=>c.jobs.includes(k)) || o.verified);
    }
    const missing=obligationsList.filter(o=>!o.validated).length;
    return {id:root.id,required:rows.size,validated:rows.size-missing,missing:mode==='enforce'?extra.unresolved:missing,...extra,children,obligations:obligationsList};
  });
}
function check(review) {
  for(const row of ledger(review,[])) {
    const leaves=row.children.filter(c=>!c.seam).length;
    require('./context-seams').assertPairs(review.units.filter(u=>u.context_parent===row.id));
    if (leaves<2 || row.obligations.some(o=>!o.assigned.length))
      throw Error('Incomplete split assignment for '+row.id);
  }
}
function apply(outcome,rows) {
  for (const row of rows) if (row.missing)
    outcome.gaps.push(row.id+': '+row.missing+' of '+row.required+' split obligations missing');
  outcome.complete=outcome.gaps.length===0;
  if (!outcome.complete && outcome.recommendation==='no_blocking_findings') outcome.recommendation='needs_investigation';
  return outcome;
}
module.exports={ledger,check,apply};
