'use strict';
// A data-only consumer can reproduce this artifact from the bound inputs.
// There is no action interpreter, write permission or gate here.
const { sha256Value } = require('./util');
const { validateAgainst } = require('./schema');
const { extract } = require('./invariant-observations');
const { domainsOf } = require('./risk');
const { assessDimensions } = require('./spec');
const { redactSecrets } = require('./guard');

function revision(repoDir) {
  if (!repoDir) return null;
  try {
    const git = require('./git');
    return git.isClean(repoDir) ? git.revParse(repoDir, 'HEAD') : null;
  } catch { return null; }
}

function sequenceCandidates(domains) {
  const checks = new Set();
  if (domains.includes('money') || domains.includes('async')) checks.add('retry_after_timeout');
  if (domains.includes('async')) {
    checks.add('duplicate_delivery');
    checks.add('out_of_order');
  }
  if (domains.includes('data')) {
    checks.add('concurrent_update');
    checks.add('partial_failure_and_recovery');
  }
  if (domains.includes('security')) checks.add('permission_change_before_commit');
  return [...checks];
}

function buildHandoff({ticket, requirements, items, spec=null, analysis=null, approved=false, sourceRevision=null}) {
  const byAc = new Map(requirements.items.map(i=>[i.id,i]));
  if (requirements.ticket!==ticket || (analysis && analysis.ticket!==ticket)) throw Error('Invalid ticket binding');
  if (spec && sha256Value(items)!==sha256Value(spec.review_items)) throw Error('Invalid review item binding');
  const ids = new Set(items.map(i=>i.id));
  const analysisItems = new Map((analysis?.items || []).map(i=>[i.item,i]));
  const tests = analysis?.acceptance_tests || [];
  const questions = [...(spec?.questions || []), ...(analysis?.questions || [])];
  if (items.length!==ids.size || byAc.size!==requirements.items.length ||
      items.some(i=>i.acs.some(id=>!byAc.has(id))) ||
      [...analysisItems.keys(), ...tests.map(t=>t.item), ...questions.flatMap(q=>q.blocks || [])].some(id=>!ids.has(id)))
    throw Error('Invalid handoff reference');
  const digest = sha256Value(requirements);
  const stale = !!spec && (spec.requirements_sha256!==digest || spec.ticket!==ticket);
  const dimensions = assessDimensions(requirements);
  const gaps = dimensions.filter(d=>d.status!=='SPECIFIED').map(d=>[d.ac,d.domain,d.dimension,d.status].join('/'));
  const obligations = items.map(i=>{
    const a = analysisItems.get(i.id);
    const risks = [...new Set(i.acs.flatMap(id=>domainsOf(byAc.get(id))))];
    const authority = approved && !!spec && !stale && i.label==='CONFIRMED' && i.acs.length &&
      i.acs.every(id=>byAc.get(id).kind!=='inferred' && byAc.get(id).evidence?.quote) ? 'APPROVED' : 'UNCONFIRMED';
    const requirement = i.acs.length===1 ? byAc.get(i.acs[0]) : null;
    const transition = requirement && extract(requirement).find(x=>x.kind==='transition' && x.args[1].toLowerCase()!=='cannot become');
    return {
      id:i.id, acs:i.acs, authority, risks,
      condition:redactSecrets(i.text).text, expected:redactSecrets(i.expected).text,
      scenarios:i.scenarios || [],
      transition:transition ? {from:transition.args[0],to:transition.args[2],status:'CANDIDATE'} : null,
      sequences:sequenceCandidates(risks).map(kind=>({kind,outcome:'UNKNOWN'})),
      evidence_count:a?.evidence?.length || 0,
      mapping: a?.status==='unknown' ? 'INCONCLUSIVE' : a?.label==='CONFIRMED' && a?.evidence?.length ? 'MAPPED' : 'UNMAPPED',
      observation:a?.status || 'unknown',
      tests:tests.flatMap((t,index)=>t.item===i.id ? [index] : [])
    };
  });
  for (const ac of byAc.keys()) if (!items.some(i=>i.acs.includes(ac))) gaps.push(ac+'/unmapped');
  for (const row of obligations) {
    if (row.sequences.length) gaps.push(row.id+'/sequence_expectations_unknown');
    if (row.authority!=='APPROVED') gaps.push(row.id+'/unconfirmed');
    if (!row.tests.length) gaps.push(row.id+'/missing_test');
    if (row.mapping!=='MAPPED') gaps.push(row.id+'/missing_evidence');
  }
  const oracle = {
    invariants:requirements.items.flatMap(extract),
    obligations, tests:tests.map(t=>({item:t.item, description:redactSecrets(t.test).text})),
    controls:dimensions.filter(d=>d.domain==='security').map(d=>({ac:d.ac,control:d.dimension,requirement:d.status,verification:'UNKNOWN'}))
  };
  const readiness = stale ? 'STALE' : !items.length ? 'BLOCKED' :
    !approved || !spec || !spec.clean || questions.length || obligations.some(x=>x.authority!=='APPROVED') ? 'NEEDS_CLARIFICATION' :
    !sourceRevision || !analysis || gaps.length ? 'NEEDS_EVIDENCE' : 'READY_FOR_PLANNING';
  const handoff = {
    schema_version:'1.0', task_id:ticket, source_revision:sourceRevision,
    requirements_digest:digest, spec_digest:spec && sha256Value(spec),
    analysis_digest:analysis && sha256Value(analysis),
    requirement_ids:[...byAc.keys()], oracle, oracle_digest:sha256Value(oracle),
    open_questions:questions.map(q=>redactSecrets(q.question || q.text).text),
    blocking_gaps:gaps, readiness, implementation_authorized:false
  };
  const errors = validateAgainst('implementation-handoff',handoff);
  if (errors.length) throw Error(errors.join('; '));
  return handoff;
}

function consumeHandoff(artifact, inputs) {
  const errors = validateAgainst('implementation-handoff',artifact);
  if (errors.length) throw Error(errors.join('; '));
  if (sha256Value(artifact)!==sha256Value(buildHandoff(inputs)) || artifact.readiness==='STALE')
    throw Error('Stale or modified implementation handoff');
  return {readiness:artifact.readiness, tests:artifact.oracle.tests, implementation_authorized:false};
}
module.exports = {buildHandoff,consumeHandoff,revision,sequenceCandidates};
