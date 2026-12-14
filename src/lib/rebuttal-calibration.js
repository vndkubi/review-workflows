'use strict';
// Work on validated metadata only. Raw verdicts, quotes, aliases and votes
// remain independent of this presentation and triage policy.
const gates = ['reachable','pr_introduced','in_repo_contract','concrete_harm'];
function calibrationMode(env = process.env) {
  const mode = env.ARW_REBUTTAL_CALIBRATION;
  return mode === 'on' || mode === 'shadow' ? mode : 'off';
}
function direct(m) {
  return (m.severity === 'P1' || m.severity === 'P2') && m.id && m.rebuttal_from === m.id;
}
function complete(g) {
  return g && !g.incomplete && gates.every(k=>['yes','no','unknown'].includes(g[k]));
}
function eligible(m) {
  return !m.pre_existing && !m.suggestion && !m.test_only &&
    (m.bucket === 'defect' || (m.bucket === 'needs_verification' && m.state === 'stands') || (m.bucket === 'question' && m.state === 'unresolved'));
}
function calibrate(findings, mode, excluded = new Set()) {
  if (mode !== 'on' && mode !== 'shadow') return {findings};
  const proposals=[], alerts=[], missing_gates=[], groups=new Map();
  const next = findings.map(m=>{
    if (!direct(m)) return m;
    const g=m.rebuttal_gates;
    if (!complete(g)) { missing_gates.push(m.id); return m; }
    if (excluded.has(m.id) || !eligible(m)) return m;
    if (g.reachable !== 'yes' || g.pr_introduced !== 'yes' || g.concrete_harm !== 'yes') return m;
    // Existing flag and unresolved-blocking policies keep their stronger action.
    const withdrawn = g.in_repo_contract === 'no' && m.state === 'withdrawn';
    const unknown = g.in_repo_contract === 'unknown' && m.state === 'unresolved' && m.bucket === 'question';
    if (!withdrawn && !unknown) return m;
    const decision = {original_state:m.state, effective_state:withdrawn?'disputed':'unresolved',
      effective_bucket:'needs_verification', reason:'CONTRACT_NOT_ESTABLISHED', blocking:false};
    proposals.push({id:m.id,...decision});
    return {...m,state:decision.effective_state,bucket:decision.effective_bucket,corroborated:false,
      trust_tier:withdrawn?'DISPUTED':'UNPROVEN',rebuttal_calibration:decision};
  });
  // Compare independent original decisions before synthesis can hide duplicates.
  for (const m of findings) {
    if (!m.cluster_id || !['P1','P2'].includes(m.severity) ||
        !eligible(m) || excluded.has(m.id)) continue;
    if (!groups.has(m.cluster_id)) groups.set(m.cluster_id,[]);
    groups.get(m.cluster_id).push(m);
  }
  const marked = new Map(), visible = new Set();
  for (const [cluster_id,members] of groups) {
    const own = members.filter(m=>direct(m) && complete(m.rebuttal_gates) && m.unit_id && m.role);
    const voter = m=>m.unit_id+'/'+m.role;
    const decided=own.filter(m=>['withdrawn','disputed','stands'].includes(m.state));
    if (new Set(decided.map(voter)).size<2 || new Set(decided.map(m=>m.id)).size<2) continue;
    const stands=decided.filter(m=>m.state==='stands');
    const negative=decided.filter(m=>m.state!=='stands');
    let type;
    if (stands.length && negative.length) type='CONFLICTING_REBUTTALS';
    else if (negative.length===members.length && negative.every(m=>m.state==='withdrawn' &&
      m.rebuttal_gates.reachable==='yes' && m.rebuttal_gates.pr_introduced==='yes'))
      type='MULTIPLE_WITHDRAWN_REGRESSION_CANDIDATES';
    if (!type) continue;
    const differences=gates.filter(k=>decided.some(m=>m.rebuttal_gates[k]!==decided[0].rebuttal_gates[k]));
    alerts.push({type,cluster_id,ids:decided.map(m=>m.id),differences});
    // Only one standing duplicate needs to be visible when the canonical
    // representative was withdrawn or is now awaiting verification.
    if (stands.length && !stands.some(m=>m.canonical!==false)) visible.add(stands[0].id);
    for (const m of decided) marked.set(m.id,type);
  }
  const diagnostics={mode,proposals,alerts,missing_gates};
  if (mode==='shadow') return {findings,diagnostics};
  return {diagnostics,findings:next.map(m=>({
    ...m,...(marked.has(m.id)?{rebuttal_alert:marked.get(m.id)}:{}),
    ...(visible.has(m.id) || m.rebuttal_calibration ? {review_visible:true}:{}),
  }))};
}

function qualitySummary(validation) {
  const d=validation.rebuttal_calibration;
  if (d?.mode!=='on' || !(d.alerts.length || d.proposals.length)) return [];
  const byId=new Map(validation.findings.map(m=>[m.id,m]));
  const lines=['','## Review quality','',
    'Human verification recommended. These signals do not establish a defect or change approval.'];
  for (const p of d.proposals) lines.push('- '+p.id+' — '+p.original_state+' → needs verification (non-blocking). Repository contract not established.');
  for (const a of d.alerts) {
    const conflict=a.type==='CONFLICTING_REBUTTALS';
    lines.push('', '**'+a.cluster_id+' — '+(conflict?'Conflicting rebuttals':'Multiple withdrawn regression candidates')+'**',
      conflict?'Disagreement on '+a.differences.join(', ')+'.':'Independent reviews agree the change is reachable and PR-introduced. Check its intended behavior.');
    for (const id of a.ids) {
      const m=byId.get(id);
      if (m) lines.push('- '+id+' ('+m.unit_id+'/'+m.role+') — '+(m.rebuttal_calibration?.original_state||m.state)+' · '+gates.map(k=>k+'='+m.rebuttal_gates[k]).join(', '));
    }
  }
  return [...lines,''];
}
module.exports={calibrationMode,calibrate,qualitySummary};
