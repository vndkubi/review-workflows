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

function ledger(review,packets) {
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
        const edge='interaction:'+u.depends_on.join('+');
        rows.set(edge,new Set(jobs));
        for (const pair of u.context_edges) rows.set(edge+'/'+sha256Value(pair),new Set(jobs));
        continue;
      }
      for(const r of u.roles) {
        for(const id of obligations(u,r,review.context_data)) rows.get(id)?.add(u.id+'/'+r);
      }
    }
    const obligationsList=[...rows].map(([id,owners])=>({id,assigned:[...owners],
      validated:owners.size>0 && [...owners].every(k=>valid.has(k))}));
    const missing=obligationsList.filter(o=>!o.validated).length;
    return {id:root.id,required:rows.size,validated:rows.size-missing,missing,children,obligations:obligationsList};
  });
}
function check(review) {
  for(const row of ledger(review,[])) {
    const leaves=row.children.filter(c=>!c.seam).length;
    if (leaves<2 || row.children.length-leaves!==leaves*(leaves-1)/2 || row.obligations.some(o=>!o.assigned.length))
      throw Error('Incomplete split assignment for '+row.id);
  }
}
module.exports={ledger,check};
