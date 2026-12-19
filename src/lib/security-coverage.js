'use strict';

// Counts describe the assigned plan only. A verdict is a review answer,
// never proof of execution or an independent security assessment.
const VERDICTS = new Set(['pass', 'fail', 'not_applicable', 'cannot_determine', 'not_answered']);
const ACTION = {
  pass: 'See review verdict', fail: 'Review failure', not_applicable: 'Check exemption',
  cannot_determine: 'Verify evidence', not_answered: 'Review required',
  unavailable: 'Check missing data', inconsistent: 'Reconcile answers',
};

function classifier(rules = []) {
  const policy = new Map(rules.map(rule => [rule.id, rule.security]));
  return id => {
    if (id.startsWith('CK-SC-')) return 'SECURITY';
    if (!id.startsWith('PRJ-')) return 'NON_SECURITY';
    const flag = policy.get(id);
    return flag === true ? 'SECURITY' : flag === false ? 'NON_SECURITY' : 'UNCLASSIFIED';
  };
}

function coverage({ units, checks, rules, complete = true, assessment, unavailable }) {
  const independent = ['NOT_RUN', 'INCONCLUSIVE', 'ENVIRONMENT_BLOCKED'].includes(assessment) ? assessment : 'UNAVAILABLE';
  if (unavailable || !Array.isArray(units) || units.some(u => typeof u?.id !== 'string' ||
      !Array.isArray(u.checks) || u.checks.some(id => typeof id !== 'string'))) {
    return { status: unavailable || 'UNAVAILABLE', independent: 'UNAVAILABLE' };
  }
  const classify = classifier(rules);
  const counts = Object.fromEntries(Object.keys(ACTION).map(key => [key, 0]));
  const rows = [], unclassified = [];
  const answers = new Map(), assigned = new Set();
  const hasChecks = Array.isArray(checks);
  let conflict = false;
  if (hasChecks) for (const check of checks) {
    if (typeof check?.viewpoint !== 'string' || typeof check.unit_id !== 'string') {
      conflict = true;
      continue;
    }
    if (classify(check.viewpoint) !== 'SECURITY') continue;
    const key = check.unit_id + '/' + check.viewpoint;
    const value = VERDICTS.has(check.verdict) ? check.verdict : 'inconsistent';
    answers.set(key, answers.has(key) && answers.get(key) !== value ? 'inconsistent' : value);
  }
  for (const unit of units) {
    for (const id of unit.checks || []) {
      const key = unit.id + '/' + id;
      if (assigned.has(key)) continue;
      assigned.add(key);
      const kind = classify(id);
      if (kind === 'UNCLASSIFIED') unclassified.push({ unit: unit.id, id });
      if (kind !== 'SECURITY') continue;
      const verdict = hasChecks ? answers.get(key) || 'not_answered' : 'unavailable';
      rows.push({ unit: unit.id, id, verdict });
      counts[verdict]++;
      answers.delete(key);
    }
  }
  conflict ||= answers.size > 0 || counts.inconsistent > 0;
  const conclusive = counts.pass + counts.fail + counts.not_applicable;
  const open = rows.length - conclusive;
  // Required scope is a separate, owner-supplied denominator. Historical
  // assignments alone cannot reconstruct it.
  let required;
  if(units.some(u=>Array.isArray(u.required_policy))){
    const index=new Map(rows.map(r=>[r.unit+'/'+r.id,r]));
    const entries=units.flatMap(u=>(u.required_policy||[]).filter(r=>r.security===true).map(r=>{
      const answer=index.get(u.id+'/'+r.id);
      return {unit:u.id,id:r.id,source:r.source,verdict:answer?.verdict||'not_assigned'};
    }));
    const missing=entries.filter(r=>r.verdict==='not_assigned').length;
    const done=entries.filter(r=>['pass','fail','not_applicable'].includes(r.verdict)).length;
    required={expected:entries.length,assigned:entries.length-missing,conclusive:done,open:entries.length-done,
      status:!entries.length?'NOT_ASSESSED':done===entries.length?'COMPLETE':'INCOMPLETE',entries};
  }
  let status = 'COMPLETE';
  if (conflict) status = 'INCONSISTENT';
  else if (!hasChecks) status = 'UNAVAILABLE';
  else if(required?.open)status='INCOMPLETE';
  else if (!rows.length) status = 'NOT_ASSESSED';
  else if (!complete || open) status = 'INCOMPLETE';
  return { status, independent, counts, rows, unclassified, conclusive, open, unmatched: answers.size, ...(required?{required}:{}) };
}

function summary(result) {
  const failures = result.rows?.length && !['UNAVAILABLE', 'INCONSISTENT'].includes(result.status)
    ? result.counts.fail : 'UNKNOWN';
  const exemptions = result.rows?.length && result.counts.not_applicable === result.rows.length;
  return [
    '- [Assigned security checks](#arw-security) · **' + result.status + '**' +
      (result.rows?.length ? ' · Conclusive: ' + result.conclusive + '/' + result.rows.length : '') +
      ' · Security failures: ' + failures +
      (result.rows ? ' · Open gaps: ' + result.open + ' · Unclassified: ' + result.unclassified.length : '') +
      (exemptions ? ' · All not applicable' : ''),
    '- Independent assessment: **' + result.independent + '** · Required coverage: '+
      (result.required?.expected?result.required.conclusive+'/'+result.required.expected+' mandatory product checks':result.required?.status||'UNKNOWN'),
    ...(result.open?['- Resolve '+result.open+' open security checks before relying on this review.']:[]),
  ];
}

// Only runtime identifiers enter the table, never packet prose or policy text.
const ref = value => '`' + String(value).replace(/[^a-zA-Z0-9_.-]/g, '?') + '`';

function details(result, evidence = new Map()) {
  const out = ['', '<a id="arw-security"></a>', '', '## Security coverage', ''];
  if (!result.rows) return [...out, 'Assigned plan ' + result.status + '. Check the frozen inputs and revision.', ''];
  const { rows, counts, unclassified } = result;
  out.push('Assigned: ' + rows.length + ' · Conclusive: ' + result.conclusive + ' · Open gaps: ' + result.open,
    '', 'Completion describes review answers only. It does not establish execution, approval or full coverage.', '');
  if (!rows.length) out.push('No classified security checks assigned.', '');
  if(result.required){
    const r=result.required;
    out.push('Mandatory product checks · '+r.status+' · Expected '+r.expected+' · Assigned '+r.assigned+' · Conclusive '+r.conclusive+' · Open '+r.open,'');
    for(const entry of r.entries)out.push('- '+ref(entry.unit+'.'+entry.id)+' '+(entry.verdict==='not_assigned'?'Missing assignment. Restore required coverage.':entry.verdict));
    out.push('');
  }
  if (rows.length && counts.not_applicable === rows.length) out.push('No applicable security checks. Review the exemptions.', '');
  if (result.unmatched) out.push('Unmatched security answers: ' + result.unmatched + '. Check the frozen plan.', '');
  if (rows.length) {
    out.push(Object.entries(counts).map(([key,n]) => key.toUpperCase() + ' ' + n).join(' · '), '',
      '| Unit | Check | Verdict | Action | Finding references |', '|---|---|---|---|---|');
    for (const row of rows) {
      const refs = evidence.get(row.unit + '/' + row.id) || [];
      out.push('| ' + ref(row.unit) + ' | ' + ref(row.id) + ' | ' + row.verdict.toUpperCase() +
        ' | ' + ACTION[row.verdict] + ' | ' + (refs.map(ref).join(', ') || '—') + ' |');
    }
  }
  if (unclassified.length) out.push('', 'Project rules without classification: ' +
    unclassified.map(r => ref(r.unit + '.' + r.id)).join(', ') + '. Ask the policy owner.');
  return [...out, ''];
}

module.exports = { classifier, coverage, summary, details };
