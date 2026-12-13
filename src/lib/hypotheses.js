'use strict';
const {sha256} = require('./util');
const {checkRole} = require('./viewpoint-checks');

// A check names a necessary condition for the suspected failure, not an assertion.
const rules = {
  H01: ['shared_state','feasible_overlap','missing_protection','observable_failure'],
  H02: ['exception_path','missing_recovery','observable_failure'],
  H03: ['async_launch','premature_read','missing_ordering','observable_failure'],
};

function settings(env) {
  const result = {};
  for (const k of ['ARW_HYPOTHESIS_REVIEW','ARW_FEEDBACK_HINTS']) {
    result[k] = env[k] || 'off';
    if (!['off','on'].includes(result[k])) throw Error('Invalid '+k);
  }
  if (result.ARW_HYPOTHESIS_REVIEW === 'on') {
    const ids = (env.ARW_HYPOTHESIS_RULES || 'H01').split(',');
    if (ids.some(id => !Object.hasOwn(rules,id))) throw Error('Expected H01,H02,H03 rule IDs');
    result.ARW_HYPOTHESIS_RULES = [...new Set(ids)].sort().join(',');
  }
  if (result.ARW_FEEDBACK_HINTS === 'on') result.hints_sha256 = require('./judgements').snapshot(env).digest;
  return result;
}

function candidates(unit) {
  const data = unit.java_review;
  const sites = [];
  for (const f of data?.semantic || []) {
    if (!f.file || !Number.isInteger(f.line)) continue;
    if (f.kind === 'MUTATION' && f.callback && f.origins?.length)
      sites.push(['H01',f.file,f.line,f.origins]);
    if (f.kind === 'THROW' && data.ids.includes('JV06')) sites.push(['H02',f.file,f.line,[]]);
    if (f.kind === 'MUTATION' && f.callback && f.laterSourceReads?.length)
      sites.push(['H03',f.file,f.line,f.laterSourceReads]);
  }
  return sites;
}

function selectedUnsupported(unit,sites,active,hints) {
  return unit.plain && sites.some(([rule])=>active.includes(rule) || hints.some(h=>h.rule===rule));
}

function attach(units,identity,env=process.env) {
  const config = settings(env);
  const active = config.ARW_HYPOTHESIS_RULES?.split(',') || [];
  const hints = config.hints_sha256 ? require('./judgements').eligible(identity,env,config.hints_sha256) : [];
  if (!active.length && !hints.length) return;
  const seen = new Set();
  const priority = u => (u.required === false ? 2 : 0) + (u.roles.includes('technical') ? 0 : 1);
  for (const unit of [...units].sort((a,b)=>priority(a)-priority(b))) {
    const sites = candidates(unit);
    if (selectedUnsupported(unit,sites,active,hints)) throw Error('Experimental checks require structured review units');
    const selected = hints.filter(h=>sites.some(([rule])=>h.rule===rule)).slice(0,3);
    if (selected.length) unit.approved_hints = selected.map(({id,text})=>({id,text}));
    for (const [rule,path,line,related] of sites) {
      const id = rule+'-'+sha256(JSON.stringify([identity.head_sha,path,line,related])).slice(0,16);
      if (!active.includes(rule) || seen.has(id)) continue;
      seen.add(id);
      (unit.obligations ||= []).push({id,rule,path,line,related,required_checks:rules[rule]});
    }
  }
}

function assigned(unit,role) {
  return unit.obligations?.length && checkRole(unit)===role ? unit.obligations : [];
}

function prompt(unit,role) {
  const rows = assigned(unit,role);
  const lines = [];
  if (unit.approved_hints && checkRole(unit)===role)
    lines.push('Optional human-approved reminders. Verify against code. Never evidence or authority.',JSON.stringify(unit.approved_hints));
  if (rows.length) lines.push(
    'REQUIRED HYPOTHESES: '+JSON.stringify(rows),
    'Give exactly one hypothesis_verdicts entry per id. Each required_checks id is a necessary failure condition. For each provide result supported/refuted/unknown, reason, and zero-based evidence_indices into this verdict’s evidence array. Cite frozen code (anchors allowed) including the indicated site. Include trigger, counter_evidence and impact.',
    'For callback writes test whether the write itself can throw even with an unused result. Show actual overlap, propagation and any protection. Static paths alone do not prove execution.',
    'supported needs all conditions supported and matching finding_ids in this packet. refuted or not_applicable needs a refuted necessary condition with concrete counter-evidence. Otherwise use cannot_determine and identify the missing link. Only supported may link findings. Never invent evidence.');
  return lines.join('\n');
}

function validate(packet,unit,role,verify) {
  const pending = new Map(assigned(unit,role).map(o=>[o.id,o]));
  const errors = [];
  for (const v of packet.hypothesis_verdicts || []) {
    const o = pending.get(v.id);
    if (!o) { errors.push('Unexpected or duplicate hypothesis '+v.id); continue; }
    pending.delete(v.id);
    const fail = msg => errors.push(v.id+': '+msg);
    v.evidence.forEach((e,i)=>errors.push(...verify(e,v.id+'.evidence['+i+']')));
    const atSite = e => e.kind==='code' && !e.repo && e.revision!=='base' && e.path===o.path && e.start_line<=o.line && e.end_line>=o.line;
    if (v.verdict!=='cannot_determine' && !v.evidence.some(atSite)) fail('cite the assigned site');
    const remaining = new Set(o.required_checks);
    for (const c of v.checks) {
      if (!remaining.delete(c.id)) fail('unexpected check '+c.id);
      if (!c.reason.trim() || c.evidence_indices.some(i=>v.evidence[i]?.kind!=='code') ||
          (c.result!=='unknown' && !c.evidence_indices.length)) fail('explain '+c.id+' with valid code evidence indices');
    }
    if (remaining.size) fail('missing checks '+[...remaining]);
    if (![v.trigger,v.counter_evidence,v.impact].every(s=>s.trim())) fail('explain trigger, counter-evidence and impact');
    const has = result => v.checks.some(c=>c.result===result);
    if (v.verdict==='supported') {
      if (has('unknown') || has('refuted') || !v.finding_ids.length ||
          v.finding_ids.some(id=>!packet.findings.some(f=>f.id===id && f.evidence.some(atSite))))
        fail('support all checks and link a finding quoting this site');
    } else {
      if (v.finding_ids.length) fail('only supported may link findings');
      if (v.verdict!=='cannot_determine' && !v.checks.some(c=>c.result==='refuted' && c.reason.trim().length>=12))
        fail('explain the concrete counter-evidence for a necessary condition');
      if (v.verdict==='cannot_determine' ? !has('unknown') : !has('refuted')) fail('missing unknown condition or concrete refutation');
    }
  }
  for (const id of pending.keys()) errors.push('Missing hypothesis '+id);
  return errors;
}

function matrix(units,packets) {
  return units.flatMap(u=>(u.obligations||[]).map(o=>{
    const role=checkRole(u);
    const answer=packets.find(p=>p.unit_id===u.id && p.role===role)?.packet.hypothesis_verdicts?.find(v=>v.id===o.id);
    return {...o,unit_id:u.id,role,verdict:'not_answered',...answer};
  }));
}
module.exports={settings,attach,assigned,prompt,validate,matrix,candidates};
