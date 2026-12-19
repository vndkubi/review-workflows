'use strict';
// Pure projection over a frozen plan, its evidence graph and validated outcomes.
// Co-membership of a unit is a candidate mapping, never an execution proof.
const { domainsOf } = require('./risk');
const { packForPath } = require('./adapters');
const { extract } = require('./invariant-observations');

function project({context, units, graph, requirements=[], items=[], validation, findings, rules=[]}) {
  const classify = require('./security-coverage').classifier(rules);
  if (graph.revision!==context.source.head_sha || graph.base!==context.source.base_sha)
    throw Error('Assurance graph revision mismatch');
  const authority = context.inputs.find(x=>x.id==='review-items')?.kind;
  const checks = new Map((validation.checks || []).map(c=>[c.unit_id+'/'+c.viewpoint,c]));
  const linked = new Map();
  for (const [id,f] of findings) for (const ref of f.items || []) {
    if (!linked.has(ref)) linked.set(ref,[]);
    linked.get(ref).push(id);
  }
  const byItem = new Map((validation.items || []).map(x=>[x.id,x.result]));
  const acs = new Map(requirements.map(x=>[x.id,x]));
  const files = new Map(context.source.changed_files.map(({path})=>[path,{
    path, adapter:packForPath(path)?.id || 'generic', units:[], candidate_items:[], semantic_changes:[], complexity:null
  }]));
  const obligations = [];
  const byUnit = new Map();
  const byId = new Map(items.map(i=>[i.id,[]]));
  for (const u of units) {
    const covers = u.covers || [];
    const refs = covers.filter(x=>byId.has(x));
    const paths = covers.filter(x=>x.startsWith('file:')).map(x=>x.slice(5));
    byUnit.set(u.id,paths);
    for (const id of refs) byId.get(id).push(u.id);
    for (const path of paths) {
      const file = files.get(path);
      if (!file) continue;
      file.units.push(u.id);
      file.candidate_items.push(...refs);
      const hotspot = u.complexity?.find(x=>x.path===path);
      if (hotspot) file.complexity = {branches:hotspot.branches,max_indent:hotspot.max_indent,added:hotspot.added};
    }
    for (const id of u.checks || []) {
      const check = checks.get(u.id+'/'+id);
      const verdict = check?.verdict || 'not_answered';
      obligations.push({unit:u.id,id,verdict,security:classify(id)==='SECURITY',
        gap:['not_answered','cannot_determine'].includes(verdict)});
    }
  }
  for (const node of graph.nodes) {
    if (node.kind==='SEMANTIC_CHANGE') files.get(node.path || node.head?.file || node.base?.file)?.semantic_changes.push(node.id);
  }
  const rows = items.map(i=>{
    const assigned = byId.get(i.id);
    const risks = new Set((i.acs || []).flatMap(id=>acs.has(id) ? domainsOf(acs.get(id)) : []));
    if (i.risk && i.risk!=='normal') risks.add(i.risk);
    return {
      item:i.id, acs:i.acs || [], scenarios:i.scenarios || [], risks:[...risks],
      authority:authority==='requirement' && i.label==='CONFIRMED' ? 'APPROVED' : 'UNCONFIRMED',
      units:assigned, candidate_paths:[...new Set(assigned.flatMap(id=>byUnit.get(id)))],
      findings:linked.get(i.id) || [],
      result:byItem.get(i.id) || 'UNKNOWN'
    };
  });
  const changes = [...files.values()];
  for (const c of changes) {
    c.candidate_items=[...new Set(c.candidate_items)];
    c.scope=c.candidate_items.length ? 'CANDIDATE_MAPPING' : items.length ? 'UNEXPLAINED' : 'INTENT_UNKNOWN';
  }
  const coverage = requirements.map(ac=>({ac:ac.id,items:rows.filter(r=>r.acs.includes(ac.id)).map(r=>r.item)}));
  const kinds = new Set(graph.nodes.map(n=>n.kind));
  return {
    version:1, context_digest:context.context_digest,
    workload:authority==='requirement'?'approved-spec':items.length?'unapproved-intent':'diff-only',
    // Projection only. A language match and an assigned verdict establish
    // neither a behavior delta nor permission to inspect another repository.
    capabilities:{
      revision:{base:graph.base,head:graph.revision},
      unsupported:changes.filter(c=>c.adapter==='generic').map(c=>c.path),
      missing:['SYMBOL','CALL_PATH','SEMANTIC_CHANGE','EFFECT'].filter(k=>!kinds.has(k)),
      behavior:'UNKNOWN',access:'UNKNOWN',execution:'NOT_ASSESSED'
    },
    evidence_available:{symbols:kinds.has('SYMBOL'),call_paths:kinds.has('CALL_PATH'),
      state_changes:kinds.has('SEMANTIC_CHANGE'),effects:kinds.has('EFFECT')},
    requirements:coverage, invariants:requirements.flatMap(extract), items:rows, changes, obligations,
    security:{profile:'generic',assessment:'NOT_RUN', checks:obligations.filter(o=>o.security).length},
    gaps:graph.nodes.filter(n=>n.kind==='GAP').map(n=>n.id),
    escalation:obligations.filter(o=>o.gap).map(o=>({unit:o.unit,reason:o.id}))
  };
}

function summary(a) {
  const missing = a.requirements.filter(r=>!r.items.length).length;
  const unmapped = a.changes.filter(c=>!c.candidate_items.length).length;
  return [
    '## Traceability ('+a.workload+')','',
    '- '+a.requirements.length+' requirements, '+missing+' without a review item. '+unmapped+'/'+a.changes.length+' changed paths without a candidate item.',
    '- '+a.obligations.length+' assigned checks, '+a.escalation.length+' unresolved. '+a.gaps.length+' static graph gaps.',
    '- '+a.changes.filter(c=>c.complexity).length+' structural hotspots. Unit membership and branch counts do not establish a defect.',
    ...(a.capabilities?['- Traceability alone leaves behavior and access UNKNOWN. Execution is not assessed here.',
      '- Missing graph signals: '+(a.capabilities.missing.join(', ')||'none')+'. Paths without a language adapter: '+a.capabilities.unsupported.length+'.']:[]),
    ''
  ];
}
// Keep the original gap even if an optional second reviewer finds nothing.
// Choose at most one uncovered unit per frozen review, with a stable tie-break.
function independentTarget(units, packets, jobs, sources) {
  if (jobs.some(j=>j.assurance_reason)) return null;
  const eligible = [];
  for (const u of units) {
    if (!['business','technical','orphan'].includes(u.kind) || !u.covers?.some(c=>c.startsWith('file:'))) continue;
    if (jobs.some(j=>j.unit_id===u.id+'_vote')) continue;
    const mapped=(u.obligations||[]).filter(o=>o.rule==='CONSEQUENCE');
    if(mapped.length){
      const answers=packets.filter(p=>p.unit_id===u.id).flatMap(p=>p.packet.hypothesis_verdicts||[]);
      for(const o of mapped)if(answers.some(v=>v.id===o.id&&v.verdict==='cannot_determine')&&
          require('./consequences').ready(o,sources))eligible.push({unit:u,reason:o.id,priority:o.priority});
    }
    const reasons = packets.filter(p=>p.unit_id===u.id)
      .flatMap(p=>p.packet.viewpoint_verdicts || [])
      .filter(v=>v.verdict==='cannot_determine' && u.checks?.includes(v.viewpoint) && /^CK-(SC|BZ|TX|CC)-\d+$/.test(v.viewpoint))
      .map(v=>v.viewpoint);
    if (reasons.length) eligible.push({unit:u,reason:reasons.sort()[0]});
  }
  return eligible.sort((a,b)=>(a.priority||'P3').localeCompare(b.priority||'P3')||
    (b.unit.risk || 0)-(a.unit.risk || 0) || a.unit.id.localeCompare(b.unit.id))[0] || null;
}

module.exports={project,summary,independentTarget};
