'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { readJsonIfExists } = require('./util');
const { revisionDir, planDigest, loadContext } = require('./freeze');

// Case definitions can change after a run. Only compare today's label paths
// against a verified plan for the same pair of commits.
function traceScope(dir, rev, id, def, misses) {
  const plan = readJsonIfExists(path.join(rev, 'units.json'));
  if (!plan || !fs.existsSync(path.join(rev, 'context.json'))) return { plan: 'MISSING' };
  const ctx = loadContext(dir);
  if (ctx.context_id !== id || planDigest(plan) !== ctx.plan_sha256) return { plan: 'MISMATCH' };
  if (!def || !def.base || !def.head || !ctx.source) return { plan: 'MATCH', case_revision: 'UNKNOWN' };
  const { base_sha, head_sha, reviewable } = ctx.source;
  const revision = { base_sha, head_sha, current_base: def.base, current_head: def.head };
  if (def.base !== base_sha || def.head !== head_sha) return { plan: 'MATCH', case_revision: 'MISMATCH', revision };
  for (const m of misses) {
    const label = def.expected?.find(e => e.id === m.label_id);
    if (!label) continue;
    const paths = label.path ? [label.path] : label.paths || [];
    m.current_scope = paths.map(file => ({
      path: file, reviewable: reviewable?.includes(file) ?? null,
      units: plan.units.filter(u => u.covers?.includes('file:' + file)).map(u => u.id),
    }));
    // Scope signals are not proof that a reviewer never inspected a file.
    if (m.current_scope.length && m.current_scope.every(s => s.reviewable === false)) m.signals.push('CONTEXT_MISSING');
    if (m.current_scope.length && m.current_scope.every(s => s.reviewable && !s.units.length)) m.signals.push('PLAN_MISSING');
    const units = new Set(m.current_scope.flatMap(s => s.units));
    m.hypotheses = (readJsonIfExists(path.join(rev,'validation.json'))?.hypotheses || [])
      .filter(h=>units.has(h.unit_id) && paths.includes(h.path)).map(({id,line,verdict})=>({id,line,verdict}));
    m.hint_ids = [...new Set(plan.units.filter(u=>units.has(u.id)).flatMap(u=>(u.approved_hints||[]).map(h=>h.id)))];
    if (ctx.execution?.java_features?.ARW_HYPOTHESIS_REVIEW==='on' && !m.hypotheses.length) m.signals.push('HYPOTHESIS_NOT_TRIGGERED');
    if (m.hypotheses.some(h=>h.verdict==='cannot_determine')) m.signals.push('HYPOTHESIS_UNRESOLVED');
    if (m.hypotheses.some(h=>h.verdict==='not_answered')) m.signals.push('HYPOTHESIS_UNANSWERED');
    m.java_checks = [...new Set(plan.units.filter(u => units.has(u.id)).flatMap(u => u.java_review?.ids || []))];
    if (label.anchors?.some(a => m.candidates.some(f => f.path === a.path && f.lines && a.lines &&
        a.lines[0] <= f.lines[1] && f.lines[0] <= a.lines[1]))) m.signals.push('SCORING_MISS');
  }
  return { plan: 'MATCH', case_revision: 'MATCH', revision };
}

// Job failures describe the case. They cannot prove why a specific label was missed.
function traceCase(root, c, def, misses) {
  if (!c.run_dir) return { status: 'MISSING' };
  const dir = path.resolve(root, c.run_dir);
  const rel = path.relative(root, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return { status: 'OUTSIDE_RUN' };
  try {
    const raw = readJsonIfExists(path.join(dir, 'raw-review.json'));
    if (raw) return { status: 'RAW', source: 'raw-review.json', review_status: raw.status,
      revision: { base_sha:raw.base, head_sha:raw.head },
      case_revision: !def || !raw.base || !raw.head ? 'UNKNOWN' : raw.base === def.base && raw.head === def.head ? 'MATCH' : 'MISMATCH' };
    const pointer = readJsonIfExists(path.join(dir, 'review', 'context.json'));
    if (!pointer) return { status: 'MISSING' };
    const id = pointer.context_id;
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id) || !pointer.context_digest) return { status: 'INVALID' };
    const rev = revisionDir(dir, id);
    const validation = readJsonIfExists(path.join(rev, 'validation.json'));
    if (!validation) return { status: 'MISSING', context_id: id };
    if (validation.context_id !== id || validation.context_digest !== pointer.context_digest || validation.drift?.length) {
      return { status: 'MISMATCH', context_id: id };
    }
    const jobs = (validation.jobs || []).map(j => ({
      unit: j.unit_id, role: j.role, status: j.status, errors: j.errors || [],
      signal: j.status === 'BUDGET_EXCEEDED' || j.errors?.some(e => /^budget exceeded:/.test(e)) ? 'BUDGET_GAP' : null,
    }));
    return {
      status: 'RECORDED', context_id: id, source: path.relative(dir, path.join(rev, 'validation.json')),
      review_status: validation.status, jobs, gaps: validation.gaps || [],
      ...traceScope(dir, rev, id, def, misses),
      noncanonical: (validation.findings || []).filter(f => f.canonical === false).map(f => f.id),
    };
  } catch (error) {
    return { status: 'UNREADABLE', error: error.code || error.name };
  }
}

function diagnose(card, root, caseId, defs) {
  const cases = [];
  for (const c of card.cases || []) {
    if (caseId && c.id !== caseId) continue;
    const gap = c.status === 'NO_RESULT' || Boolean(c.gap);
    const expected = c.details?.expected || [];
    const findings = new Map((c.details?.findings || []).map(f => [f.id, f]));
    const misses = [];
    for (const e of expected) {
      if (gap || e.found !== false) continue;
      const withdrawn = e.withdrawn_by || [];
      const near = e.near || [];
      const hidden = e.aliased_by || [];
      const rejected = e.rejected_by || [];
      const signals = [];
      if (withdrawn.length) signals.push('REDTEAM_LOSS');
      if (hidden.length) signals.push('SYNTHESIS_LOSS');
      if (rejected.length) signals.push('VALIDATION_LOSS');
      const field = withdrawn.length ? 'withdrawn_by' : hidden.length ? 'aliased_by' : 'rejected_by';
      misses.push({
        label_id: e.id, approx: Boolean(e.approx), prose: e.prose || null,
        attribution: signals.length === 1 ? signals[0] : 'UNKNOWN', signals,
        evidence: signals.length === 1 ? 'scorecard.details.expected.' + field : null,
        aliased_by: hidden, rejected_by: rejected,
        withdrawn_by: withdrawn, near,
        candidates: near.map(id => findings.get(id) || { id }),
      });
    }
    const known = expected.filter(e => typeof e.found === 'boolean').length;
    cases.push({
      case_id: c.id, repeat: c.repeat || 1, status: c.status, gap, gap_reason: c.gap || null,
      missing_labels: gap ? 0 : Math.max(0, (c.scored_expected ?? c.expected ?? expected.length) - known),
      run_dir: c.run_dir || null, trace: traceCase(root, c, defs.get(c.id), misses), misses,
    });
  }
  if (caseId && !cases.length) throw new Error('no case ' + caseId + ' in this run');
  return { run_id: path.basename(root), stored_run_id: card.id, cases };
}

function renderDiagnosis(report) {
  const lines = [`Eval diagnosis: ${report.run_id} (stored matches, not semantic verification)`];
  if (report.stored_run_id && report.stored_run_id !== report.run_id) lines.push('Stored run ID: ' + report.stored_run_id);
  for (const c of report.cases) {
    const t = c.trace;
    lines.push(`${c.case_id} (r${c.repeat}) ${c.status || 'UNKNOWN'} | trace: ${t.status} ${t.source || ''}`);
    if (c.gap) lines.push('  GAP: ' + (c.gap_reason || 'no result'));
    if (c.missing_labels) lines.push('  Missing label details: ' + c.missing_labels);
    if (t.plan) lines.push('  Plan digest: ' + t.plan);
    if (t.case_revision) lines.push('  Current case revisions: ' + t.case_revision);
    for (const g of t.gaps || []) lines.push('  Case gap: ' + g);
    for (const j of t.jobs || []) lines.push(`  ${j.unit}/${j.role} ${j.status} ${j.signal || ''} ${j.errors.join(', ')}`.trimEnd());
    for (const m of c.misses) {
      lines.push(`  ${m.label_id}: ${m.attribution}${m.approx ? ' (approximate label)' : ''}`);
      if (m.prose) lines.push('    ' + m.prose);
      for (const s of m.current_scope || []) lines.push(`    ${s.path} reviewable=${s.reviewable ?? '?'} file units=${s.units.join(', ') || '-'}`);
      if (m.withdrawn_by.length) lines.push('    withdrawn_by: ' + m.withdrawn_by.join(', '));
      if (m.signals.length) lines.push('    signals: ' + m.signals.join(', '));
      if (m.java_checks?.length) lines.push('    Java checks: ' + m.java_checks.join(', '));
      if (m.aliased_by.length) lines.push('    aliased_by: ' + m.aliased_by.join(', '));
      for (const r of m.rejected_by) lines.push('    rejected candidate: ' + r.id + ' ' + r.attempt);
      for (const f of m.candidates) lines.push(`    near: ${f.id} ${f.title || ''}`);
    }
  }
  return lines.join('\n');
}

module.exports = { diagnose, renderDiagnosis };
