'use strict';
// Negative controls only. Neither a name match nor an unchanged text proves compatibility.
const escape=s=>s.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g,'\\$&');
function declaration(edge,sources) {
  const ranges=edge.boundary?.ranges;
  if(ranges?.length!==1) return null;
  const [lo,hi]=ranges[0];
  const head=sources.code(edge.to.path,'reviewed');
  if(!Number.isSafeInteger(lo)||!Number.isSafeInteger(hi)||lo<1||hi<lo||hi>head?.length||!head) return null;
  const lines=head.slice(lo-1,hi);
  const base=sources.code(edge.to.path,'base');
  const name=edge.to.symbol?.split('.').at(-1);
  const declared=name&&new RegExp('\\b(?:const|let|var|function\\s*\\*?|class|enum|interface|def|type)\\s+'+escape(name)+'(?![\\w$])');
  const added=!!(declared && lines.some(s=>declared.test(s)) && base && !base.some(s=>declared.test(s)));
  return {lo,hi,lines,added,base};
}
function qualifier(edge,sources) {
  if(edge.repo||edge.to.symbol?.includes('.')) return;
  const line=sources.code(edge.from.path,'reviewed')?.[edge.from.line-1]||'';
  return new RegExp('([\\w$]+)\\s*\\.\\s*'+escape(edge.to.symbol)+'(?![\\w$])').exec(line)?.[1];
}
function errors(edge,row,sources) {
  if(row.verdict==='cannot_determine') return [];
  const issues=[],note=row.note?.trim()||'';
  if(note.length<12 || /^(?:tbd|todo|placeholder|\.\.\.)\b/i.test(note)||note==='...')
    issues.push('placeholder or missing explanation');
  const target=declaration(edge,sources);
  if(target?.added && /\b(?:unchanged|unmodified|pre[- ]?existing|not changed|did not change|remains? the same)\b/i.test(note))
    issues.push('contract contradiction: declaration absent at base');
  const q=qualifier(edge,sources);
  if(q) {
    const bind=new RegExp('\\b(?:import|const|let|var|enum|class)\\b[^;]*\\b'+escape(q)+'\\b');
    const hasOwner=row.evidence.some(e=>e.kind==='code'&&!e.repo&&e.revision!=='base'&&
      e.path===edge.from.path&&bind.test(e.quote));
    if(!hasOwner||!note.includes(q)) issues.push('binding: trace '+q+' to its import or definition and explain the qualified reference');
  }
  if(row.verdict==='broken'&&!row.evidence.some(e=>e.kind==='code')) issues.push('broken requires code');
  return issues;
}
function audit(unit,packet,sources) {
  const cs=new Map(unit.impacts.map(c=>[c.id,c])),notes=new Map(),result=[];
  const norm=r=>r.note.toLowerCase().trim().replace(/\s+/g,' ');
  for(const r of packet.impact_verdicts||[]) notes.set(norm(r),(notes.get(norm(r))||0)+1);
  for(const [index,r] of (packet.impact_verdicts||[]).entries()) {
    const edge=cs.get(r.caller);
    if(!edge||r.verdict==='cannot_determine') continue;
    const issues=errors(edge,r,sources);
    if(notes.get(norm(r))>1 && ![edge.from.symbol,edge.to.symbol].some(s=>s&&s!=='(top level)'&&r.note.includes(s)))
      issues.push('repeated generic reasoning: explain this call site');
    if(r.verdict!=='broken' && packet.findings.some(f=>f.category==='defect' &&
        new RegExp('\\b'+edge.id+'\\b').test([f.title,f.impact,f.asis].join(' ')) &&
        f.evidence.some(e=>e.kind==='code' && e.path===edge.from.path && e.start_line<=edge.from.line && e.end_line>=edge.from.line)))
      issues.push('finding conflict: reconcile the explicit caller defect');
    if(issues.length) result.push({index,caller:r.caller,errors:issues});
  }
  return result;
}
module.exports={declaration,qualifier,errors,audit};
