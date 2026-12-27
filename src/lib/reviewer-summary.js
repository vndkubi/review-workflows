'use strict';

// Presentation only. The caller supplies the sorted metadata, effective aliases
// and the same verified behavior snapshot used for the detailed report.
const { BLOCKING } = require('./outcome');

function literal(value) {
  const text = String(value ?? '?').replace(/[\s\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/gu, ' ')
    .replace(/[`|]/g, '?').trim().slice(0, 160);
  return '`' + (text || '?') + '`';
}

function uniqueIndex(rows, key) {
  const index = new Map();
  for (const row of rows || []) {
    const id = row?.[key];
    if (typeof id === 'string' && id) index.set(id, index.has(id) ? null : row);
  }
  return index;
}

function sideText(state, side) {
  const part = state[side];
  const value = state[side === 'base' ? 'before' : 'after'];
  const notes = [];
  if (Array.isArray(part?.events)) notes.push(part.events.length + ' event(s)');
  if (value !== undefined && ['string', 'number', 'boolean'].includes(typeof value)) notes.push('value ' + literal(value));
  if (notes.length && Array.isArray(part?.assumptions) && part.assumptions.length) {
    notes.push('assuming ' + part.assumptions.map(literal).join(', '));
  }
  return notes.join(', ');
}

function behaviorSummary(b, imports = []) {
  if (!b?.coverage) return ['- Static behavior unavailable · execution UNKNOWN.'];
  if (b.version !== 2) return ['- Legacy snapshot without revision binding · execution UNKNOWN.'];
  const changes = uniqueIndex(b.changes, 'id');
  const states = uniqueIndex(b.effective_states, 'change_id');
  const assessments = uniqueIndex(b.assessments, 'change_id');
  const rows = [];
  let skipped = 0;
  for (const id of new Set([...changes.keys(), ...states.keys(), ...assessments.keys()])) {
    const change = changes.get(id);
    const state = states.get(id);
    const assessment = assessments.get(id);
    if (!change || !state || assessment === null) {
      skipped++;
      continue;
    }
    const base = sideText(state, 'base');
    const head = sideText(state, 'head');
    if (!base && !head) {
      skipped++;
      continue;
    }
    const where = change.path ? ' ' + literal(change.path + ':' + (change.line ?? '?')) : '';
    const status = assessment ? ' · ' + literal(assessment.status) + ' ' + literal(assessment.scope) : '';
    rows.push('- ' + literal(id) + where + ' · base ' + (base || 'unknown') + ' → head ' + (head || 'unknown') +
      ' · ' + literal(state.status) + status);
  }
  const out = ['', '**Before / after · static analysis**', '',
    '- [Observable behavior](#arw-observations) · ' + b.causal_paths.length + ' candidate paths · ' +
    b.observables.length + ' observables · coverage gaps: ' + b.gaps.length +
    (b.counter_evidence ? ' · counter-evidence: ' + b.counter_evidence.length : '')];
  out.push(...rows.slice(0, 3));
  if (rows.length > 3) out.push('- ' + (rows.length - 3) + ' more state records. See the behavior snapshot for this context.');
  if (!rows.length) out.push('- No paired state evidence available.');
  if (skipped) out.push('- No reliable comparison for ' + skipped + ' unmatched or ambiguous change(s).');
  const observations = imports.filter(r => r.status === 'OBSERVED_EQUAL' || r.status === 'OBSERVED_DIFFERENCE');
  if (!observations.length) out.push('- Execution UNKNOWN. Static event counts are not runtime observations.');
  else {
    out.push('- Signed observations apply only to the listed scenarios.');
    for (const r of observations.slice(0, 3)) out.push('- ' + literal(r.scenario_id) + ' · ' + literal(r.observable_id) + ' · ' + literal(r.status));
  }
  if (imports.length > observations.length) out.push('- Check the remaining import statuses in Observable behavior.');
  return out;
}

function matchesRevision(context, v, identity) {
  return Boolean(context?.context_digest && context.context_digest === v.context_digest && context.context_id === v.context_id &&
    context.source?.head_sha && context.source.head_sha === identity.head_sha && (!identity.base_sha || context.source.base_sha === identity.base_sha) && !v.drift?.length && v.status !== 'INVALIDATED');
}

function buildSummary({ validation: v, identity, context, metas, findings, aliased, behavior, imports = [], indexGap, security }) {
  const anchors = new Map();
  const lines = ['## Reviewer summary', ''];
  if (security) lines.push(...require('./security-coverage').summary(security), '');
  if (!matchesRevision(context, v, identity)) {
    lines.push('Revision unavailable or inconsistent. Check the frozen context before using this report.', '');
    return { lines, anchors };
  }
  const incomplete = !v.complete || v.status !== 'EXECUTED_PASS';
  const linkGaps = incomplete && Boolean(v.gaps?.length);
  const jobErrors = incomplete && v.jobs?.some(j => j.errors?.length);
  const linkUnits = jobErrors || (incomplete && v.jobs?.some(j => j.status !== 'EXECUTED_PASS'));
  if (incomplete) {
    const targets = [];
    if (linkUnits) targets.push(jobErrors ? '[job errors](#arw-units)' : '[unit statuses](#arw-units)');
    if (linkGaps) targets.push(`[${v.gaps.length} gap${v.gaps.length === 1 ? '' : 's'}](#arw-gaps)`);
    lines.push('**INCOMPLETE** · ' + (targets.length
      ? 'Check ' + targets.join(' and ') + ' before relying on the partial results.'
      : 'Review the run status before relying on the partial results.'), '');
  }
  const sources = (context.inputs || []).filter(i => ['review-items', 'requirements', 'spec'].includes(i.id));
  const intent = sources.some(i => i.kind === 'requirement-unapproved') ? 'UNCONFIRMED'
    : sources.length && sources.every(i => i.kind === 'requirement') ? 'APPROVED SPEC'
    : identity.ticket || identity.intent || sources.length ? 'INTENT UNKNOWN (authority unavailable)' : 'INTENT UNKNOWN (diff only)';
  lines.push('- ' + literal(v.context_id) + ' · ' + literal(v.status) + ' · ' + intent + ' · PR title ' + literal(identity.title));

  const blockers = [], other = [], callers = [], decisions = [];
  for (const m of metas) {
    if (aliased.has(m.id) || m.state === 'withdrawn' || !findings.has(m.id)) continue;
    if (m.bucket === 'needs_verification' || m.bucket === 'question') {
      decisions.push(literal(m.id) + ' ' + literal(m.bucket));
      continue;
    }
    if (m.suggestion || (m.bucket && m.bucket !== 'defect')) continue;
    const f = findings.get(m.id);
    const code = f.evidence?.find(e => e.kind === 'code');
    const location = code ? ' · ' + literal((code.repo ? code.repo + ' ' : '') + code.path + ':' + code.start_line) +
      (code.revision === 'base' ? ' (base)' : '') : '';
    const label = /^P[1-4]$/.test(m.severity) ? m.severity : 'Finding';
    const item = { key: m, label, text: literal(m.id) + ' ' + literal(m.state) + ' · ' + literal(f.title) + location };
    (BLOCKING.has(m.severity) ? blockers : other).push(item);
  }
  lines.push('- Open blockers (' + blockers.length + ')' + (blockers.length ? ' · ' + blockers.map(x => literal(x.key.id) + ' ' + literal(x.key.state)).join(', ') : ''));
  const counts = new Map();
  for (const c of v.impacts || []) {
    counts.set(c.verdict, (counts.get(c.verdict) || 0) + 1);
    if (['broken', 'cannot_determine'].includes(c.verdict)) {
      callers.push({ key: c, label: c.verdict === 'broken' ? 'Broken caller' : 'Check caller',
        text: literal(c.caller) + ' · ' + literal((c.repo ? c.repo + ' ' : '') + c.from.path + ':' + c.from.line) });
    }
  }
  lines.push(counts.size ? '- Caller verdicts (' + v.impacts.length + ') · ' +
    [...counts].map(([k, n]) => literal(k + ' ' + n)).join(' · ') : '- No caller verdicts recorded. Reachability unknown.');
  if (indexGap) lines.push('- Partial caller index · ' + literal(indexGap));
  const order = [...blockers, ...callers, ...other];
  if (order.length) {
    lines.push('', '**Read first**', '');
    for (const item of order.slice(0, 3)) {
      const anchor = 'arw-priority-' + (anchors.size + 1);
      anchors.set(item.key, anchor);
      lines.push('- [' + item.label + '](#' + anchor + ') ' + item.text);
    }
    if (order.length > 3) lines.push('- ' + (order.length - 3) + ' more in the detailed report.');
  }
  const observations = behaviorSummary(behavior, imports);
  lines.push(...observations);
  if (intent !== 'APPROVED SPEC') decisions.push('Confirm the intended behavior with the owner.');
  if (v.gaps?.length && !linkGaps) decisions.push('Check ' + v.gaps.length + ' gap(s) under Not verified.');
  if (callers.length) decisions.push('Inspect ' + callers.length + ' broken or unresolved caller(s) in Impact.');
  for (const c of v.checks || []) {
    if (['cannot_determine', 'not_answered', 'fail'].includes(c.verdict)) {
      decisions.push('Check ' + literal(c.unit_id) + ' / ' + literal(c.viewpoint) + ' · ' + literal(c.verdict));
    }
  }
  if (behavior?.gaps?.length) decisions.push('Check static coverage limits before relying on the comparison.');
  if (decisions.length) lines.push('', '**Human review required**', '', ...decisions.map(d => '- ' + d));
  return { lines: [...lines, ''], anchors, linkGaps, linkUnits, linkBehavior: behavior?.version === 2 && !!behavior.coverage };
}

module.exports = { buildSummary, behaviorSummary, matchesRevision };
