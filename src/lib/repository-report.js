'use strict';
const { nowIso, sha256Value } = require('./util');

// The denominator is the original Git tree. It never shrinks to the packets
// that happened to survive validation or the files the model mentioned.
function scope(plan) {
  const coverage = { tracked:plan.files.length, eligible:0, reviewed:0, excluded:0, withheld:0,
    test_pairs:plan.pairs.length, paired_in_unit:plan.pairs.filter(p=>p.together).length,
    ranges:0, reviewed_ranges:0, units:plan.units.length, warnings:0, source_bytes:0 };
  for (const f of plan.files) {
    if (f.state === 'included') {
      coverage.eligible++;
      coverage.warnings += f.warnings;
      coverage.source_bytes += f.bytes;
    } else if (f.state === 'excluded') coverage.excluded++;
    else coverage.withheld++;
  }
  for (const u of plan.units) coverage.ranges += u.ranges.length;
  return coverage;
}

function preview(plan, project, evidenceMode = 'literal') {
  return {
    kind:'repository', status:'PLANNED', project, sha:plan.sha, ref:plan.ref,
    evidence_mode:evidenceMode,
    scope_digest:plan.digest, exclude:plan.exclude, coverage:scope(plan),
    minimum_calls:plan.units.length, calls:0,
    files:plan.files.map(f => ({path:f.path, state:f.state, reason:f.reason, bytes:f.bytes, warnings:f.warnings || 0,
      ...(f.withheld ? {withheld:f.withheld} : {})})),
  };
}

// A dispatched call with no completed turn is unknown, even when all the
// parser's counters are zero. Keep valid partial counters as lower bounds.
function repositoryUsage(receipts, expectedJobs = []) {
  const fields = ['input_tokens','cached_input_tokens','output_tokens','reasoning_output_tokens'];
  const valid = n => Number.isSafeInteger(n) && n >= 0;
  const usage = {calls:0, repair_calls:0, input_tokens:0, cached_input_tokens:0, output_tokens:0,
    reasoning_output_tokens:0, elapsed_ms:0, missing:0, completed_turns:0, reported_turns:0,
    relocated:0, accepted_relocated:0,
    by_status:{complete:0,partial:0,no_usage:0,no_turn:0},
    not_dispatched:expectedJobs.filter(key=>!receipts[key]?.length).length};
  for (const list of Object.values(receipts)) for (const r of list) {
    usage.calls++;
    const moved = r.repository_corrections?.length || 0;
    usage.relocated += moved;
    if (r.output_sha256) usage.accepted_relocated += moved;
    if (r.mode === 'repair') usage.repair_calls++;
    if (valid(r.elapsed_ms)) usage.elapsed_ms += r.elapsed_ms;
    // Older receipts only counted completions with usage.
    const events = r.usage_events;
    const completed = events?.completed ?? r.turns;
    const reported = events?.reported ?? (r.usage ? r.turns : 0);
    if (valid(completed)) usage.completed_turns += completed;
    if (valid(reported)) usage.reported_turns += reported;
    let partial = Boolean(r.missing_usage?.length || events?.started > completed || reported !== completed);
    for (const field of fields) {
      const n = r.usage?.[field];
      if (valid(n) && Number.isSafeInteger(usage[field]+n)) usage[field] += n;
      else partial = true;
    }
    const state = !valid(completed) || completed===0 ? 'no_turn' :
      !valid(reported) || reported===0 || !r.usage ? 'no_usage' : partial ? 'partial' : 'complete';
    usage.by_status[state]++;
    if (state !== 'complete') usage.missing++;
  }
  return usage;
}

function summary({ id, dir, context, plan, results, receipts, started, project }) {
  const { STATUS } = require('./driver');
  const coverage = scope(plan), gaps = [], findings = [], checks = [], statuses = new Set();
  let pendingClaims = 0;
  const files = plan.files.map(f => {
    if (f.state === 'gap') gaps.push({path:f.path, reason:f.reason});
    for (const span of f.withheld || []) gaps.push({path:f.path, reason:f.reason, ...span});
    return {path:f.path, state:f.state, reason:f.reason, warnings:f.warnings || 0, ranges:0, reviewed:0};
  });
  for (const unit of plan.units) {
    const entry = results.get(unit.id) || {};
    if (!entry.packet) {
      const prior = receipts['repository/'+unit.id+'.json']?.findLast(r=>r.pending_claims);
      for (const claim of prior?.pending_claims || []) pendingClaims += claim.count;
    }
    const rows = new Map((entry.packet?.rows || []).map(r => [r.id, r]));
    const byId = new Map(unit.ranges.map(r => [r.id, r]));
    const cite = ref => ({...ref, path: files[byId.get(ref.id).file].path});
    const status = entry.status || STATUS.NOT_RUN;
    statuses.add(status);
    for (const part of unit.ranges) {
      const file = files[part.file], row = rows.get(part.id);
      file.ranges++;
      if (row?.verdict === 'reviewed') {
        coverage.reviewed_ranges++;
        file.reviewed++;
      } else gaps.push({unit:unit.id, range:part.id, path:file.path, reason:row?.note || status});
      checks.push({unit:unit.id, id:part.id, path:file.path, start:part.start, end:part.end,
        ...(part.omitted ? {omitted:part.omitted} : {}),
        verdict:row?.verdict || 'not_answered', note:row?.note || null, line:row?.line || null, quote:row?.quote || null});
    }
    for (const [i, claim] of (entry.packet?.findings || []).entries()) {
      const localId = 'F' + (i+1), findingId = unit.id + '-' + localId;
      const decision = entry.assessment?.assessments.find(a => a.id === localId);
      const assessment = decision ? { ...decision, evidence:decision.evidence.map(cite) } : null;
      findings.push({id:findingId, ...claim, evidence:claim.evidence.map(cite), assessment});
      if (!assessment || assessment.verdict === 'cannot_determine') {
        gaps.push({unit:unit.id, finding:findingId, reason:assessment?.reason || 'Assessment ' + status});
      }
    }
  }
  for (const file of files) {
    if (file.state !== 'included') continue;
    file.state = !file.reason && file.reviewed === file.ranges && file.ranges > 0 ? 'reviewed' : 'incomplete';
    if (file.state === 'reviewed') coverage.reviewed++;
  }
  if (!coverage.eligible) gaps.push({reason:'No reviewable text in this scope'});
  const status = [STATUS.BLOCKED, STATUS.BUDGET, STATUS.FAIL, STATUS.INCONCLUSIVE].find(x => statuses.has(x)) ||
    (gaps.length || coverage.reviewed !== coverage.eligible ? STATUS.INCONCLUSIVE : STATUS.PASS);
  const jobs = plan.units.map(u=>'repository/'+u.id+'.json');
  for (const u of plan.units) if (results.get(u.id)?.packet?.findings.length) jobs.push('repository/'+u.id+'-assessment.json');
  const usage = repositoryUsage(receipts,jobs);
  return {
    kind:'repository', id, dir, project, sha:plan.sha, ref:plan.ref, scope_digest:plan.digest,
    model:context.model, judge:context.judge, effort:context.effort, executor:context.execution.executor,
    evidence_mode:context.evidence_mode, evidence_version:context.evidence_version,
    context_id:context.context_id, context_digest:context.context_digest,
    receipt_counts:Object.fromEntries(Object.entries(receipts).map(([k,history])=>[k,history.length])),
    receipts_sha256:sha256Value(receipts), pending_claims:pendingClaims,
    started_at:started, finished_at:nowIso(), status, human_gate:'NOT_RECORDED',
    exclude:plan.exclude, coverage, usage, files, checks, findings, gaps,
  };
}

// Evidence and explanations are untrusted. Use plain Markdown text and never
// let a repository name or a worker-supplied string generate an active link.
function plain(value) {
  return String(value).replace(/[\r\n\t]+/g,' ').replace(/[\\`*_{}\[\]()<>!#|~]/g,'\\$&');
}

function markdown(r) {
  const c = r.coverage;
  const lines = ['# Repository review', '',
    'Commit `' + r.sha + '` · ' + r.status + ' · Human review pending', '',
    'Configured reviewer · ' + plain(r.model) + ' · assessment · ' + plain(r.judge) + ' · effort · ' + plain(r.effort || 'managed') + ' · executor · ' + plain(r.executor), '',
    'Evidence mode · ' + plain(r.evidence_mode || 'literal') +
      (r.evidence_mode==='quote' ? ` · ${r.usage.relocated} line corrections across attempts, ${r.usage.accepted_relocated} in accepted packets` : ''), '',
    'Static review of the committed snapshot. Working edits and untracked files are outside scope.',
    'Completion measures required coverage and validation. No build, runtime test or specialized security assessment was run.', '',
    `- ${c.reviewed}/${c.eligible} eligible files reviewed across ${c.tracked} tracked entries. ${c.excluded} excluded, ${c.withheld} withheld.`,
    `- ${c.reviewed_ranges}/${c.ranges} ranges reviewed. ${c.warnings} instruction-like lines in source.`,
    `- ${c.paired_in_unit}/${c.test_pairs} unique test name matches fit in a single unit. This is a context hint only.`,
    `- ${r.pending_claims} unvalidated claims in incomplete units.`,
    `- ${r.usage.calls} calls, ${r.usage.repair_calls} repairs, ${r.usage.input_tokens} input and ${r.usage.output_tokens} output tokens recorded. ${r.usage.missing} calls with incomplete usage.`,
    ...(r.usage.by_status ? [`- ${r.usage.completed_turns} completed turns, ${r.usage.reported_turns} with usage. ${r.usage.by_status.no_turn} calls without a completed turn. ${r.usage.not_dispatched} jobs not dispatched.`] : []),
    ...(r.usage.missing ? ['- Recorded token totals are a lower bound. Missing usage is unknown.'] : []),
    '', '## Findings and independent assessments', ''];
  if (!r.findings.length) lines.push('No accepted findings in completed work. Check the gaps below.', '');
  for (const f of r.findings) {
    lines.push(`### ${f.id} · ${f.severity} · ${plain(f.title)}`, '', plain(f.trigger), '', plain(f.impact), '',
      'Suggested correction — ' + plain(f.fix), '');
    for (const e of f.evidence) lines.push(`- ${plain(e.path)}:${e.line} — ${plain(e.quote)}`);
    lines.push('', '**Assessment** · ' + (f.assessment ? f.assessment.verdict + ' — ' + plain(f.assessment.reason) : 'not completed'), '');
    for (const e of f.assessment?.evidence || []) lines.push(`- ${plain(e.path)}:${e.line} — ${plain(e.quote)}`);
    lines.push('');
  }
  lines.push('## Coverage gaps', '');
  if (!r.gaps.length) lines.push('No open coverage gaps in the eligible scope.');
  for (const g of r.gaps) lines.push('- ' + [g.unit,g.range,g.finding,g.path,
    g.start && 'lines ' + g.start + '-' + g.end,g.reason].filter(Boolean).map(plain).join(' · '));
  lines.push('', '## Tracked entries', '');
  for (const file of r.files) {
    lines.push('- ' + plain(file.path) + ' · ' + (file.reason || file.state) + (file.ranges ? ` · ${file.reviewed}/${file.ranges} ranges` : '') +
      (file.warnings ? ` · ${file.warnings} instruction-like lines` : ''));
  }
  return lines.join('\n') + '\n';
}

module.exports = { scope, preview, summary, markdown, repositoryUsage };
