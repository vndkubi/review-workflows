'use strict';

const path = require('node:path');
const { writeFileAtomic, writeJsonAtomic } = require('../src/lib/util');
const { aggregate } = require('../src/lib/eval');
const { calibrate } = require('../src/lib/eval-calibration');
const { wilsonCI } = require('../src/lib/eval-stats');

function metrics(rows, planned) {
  const cases = rows.map(r => r.score);
  const totals = aggregate(cases);
  const calibration = calibrate({ cases, totals });
  const checks = rows.flatMap(r => r.evidence.checks);
  const positive = cases.filter(c => !c.clean);
  const clean = cases.filter(c => c.clean);
  const pairs = [...new Set(rows.map(r => r.pair_id))].map(id => rows.filter(r => r.pair_id === id))
    .filter(group => group.length === 2);
  const passed = pairs.filter(group => group.every(r => r.clean ? !r.score.clean_alarm && !r.score.fp : r.score.found === 1));
  const tp = positive.filter(s => s.found === 1).length;
  const fp = clean.filter(s => s.fp > 0).length;
  const pending = clean.filter(s => !s.fp && (s.clean_alarm || s.unlabelled)).length;
  const questionHits = cases.flatMap(s => s.details.findings).filter(f => f.kind === 'question' && f.verdict === 'tp');
  const gaps = cases.flatMap(s => s.details.findings).filter(f => f.kind === 'test_gap');
  const ratio = (k, n) => ({ k, n, interval: wilsonCI(k, n) });
  return {
    cases: { tp, fn: positive.length - tp, fp, tn: clean.length - fp - pending, pending },
    findings: { tp: totals.tp, fp: totals.fp, effective_fp: totals.effective_fp, unlabelled: totals.unlabelled,
      question_hits: questionHits.length, test_gap_tp: gaps.filter(f => f.verdict === 'tp').length,
      test_gap_fp: gaps.filter(f => f.verdict === 'fp').length },
    recall: ratio(totals.found, totals.scored_expected),
    precision: totals.precision == null ? ratio(0, 0) : ratio(totals.tp, totals.tp + totals.fp),
    clean_alarm: ratio(totals.clean_alarm_cases, clean.length),
    pair_accuracy: ratio(passed.length, pairs.length),
    assigned: ratio(rows.filter(r => r.evidence.checks.length).length, cases.length),
    conclusive: ratio(checks.filter(c => ['pass','fail','not_applicable'].includes(c.verdict)).length, checks.length),
    complete: ratio(cases.length, planned), calibration,
  };
}

function diagnose(r) {
  if (!r.valid) return 'Invalid or unfinished review';
  const s = r.score, label = s.details.expected[0];
  if (!r.evidence.checks.length) return 'Assignment gap';
  if (s.details.findings.some(f => f.kind === 'question' && f.verdict === 'tp')) {
    return 'Label matched a question. Confirm the contract and inspect the rebuttal before treating it as a defect';
  }
  if (r.clean && (s.clean_alarm || s.fp)) return 'Control alert. Inspect the finding and contract';
  if (!r.clean && !s.found) {
    if (label?.withdrawn_by?.length) return 'Withdrawn during rebuttal';
    if (label?.aliased_by?.length) return 'Hidden by synthesis';
    if (label?.rejected_by?.length) return 'Rejected candidate';
    if (label?.near?.length) return 'Near match. Inspect scoring';
    return 'Miss. Inspect reviewer context and packet before attribution';
  }
  return s.unlabelled ? 'Unlabelled finding requires inspection' : 'No scoring discrepancy';
}

function report(dir, state) {
  const valid = state.rows.filter(r => r.valid);
  const all = metrics(valid, state.plan.order.length);
  const groups = Object.fromEntries([...new Set(state.plan.order.map(r => r.check))].map(check =>
    [check, metrics(valid.filter(r => r.check === check), state.plan.order.filter(r => r.check === check).length)]));
  const costs = state.rows.map(r => r.score?.cost).filter(Boolean);
  const sum = key => costs.reduce((n, c) => n + c[key], 0);
  const accounted = state.rows.length > 0 && state.rows.every(r => r.score?.usage_complete && r.score.cost);
  const cost = {
    accounted, calls: sum('calls'), input: sum('input_tokens'), cached: sum('cached_input_tokens'),
    output: sum('output_tokens'), wall_ms: state.rows.reduce((n, r) => n + (r.score?.wall_ms || 0), 0),
    usd: accounted && costs.every(c => Number.isFinite(c.usd)) ? sum('usd') : null,
    tokens_per_labelled_tp: accounted && all.findings.tp ? (sum('input_tokens') + sum('output_tokens')) / all.findings.tp : null,
  };
  const summary = { status: state.status, reason: state.reason || null, all, groups, cost };
  writeJsonAtomic(path.join(dir, 'metrics.json'), summary);
  const write = (name, lines) => writeFileAtomic(path.join(dir, name + '.md'), lines.join('\n') + '\n');
  write('pilot-protocol', ['# Security pilot', '', 'Commit ' + state.plan.commit, 'Tool ' + state.plan.tool,
    'Corpus ' + state.plan.fingerprint, 'Model ' + state.plan.model + ', effort ' + state.plan.effort,
    state.continuation ? 'Continuation with advisory token thresholds. Call ceiling and evidence checks remain mandatory. ' +
      JSON.stringify(state.continuation) : 'One pass per case. Stop on quota, invalid evidence or exhausted budget. Continue on misses and alerts.',
    'Limits per case in calls and per pair in tokens ' + JSON.stringify(state.plan.limits),
    '', ...state.plan.order.map(r => '- ' + r.pair_id + ' / ' + r.check + ' / ' + r.id)]);
  const fmt = x => x.interval ? x.k + '/' + x.n + ' [' + x.interval.lo + ', ' + x.interval.hi + ']' : 'N/A';
  write('security-scorecard', ['# ' + state.status, '', state.reason || '', 'Automated matches only. Wilson 95% intervals are descriptive for this synthetic sample.',
    'Control alarms count detector signals. Unlabelled findings await adjudication.',
    'Question and test gap matches require separate adjudication. Precision requires negative labels.',
    'Clean alarm counts new defect alerts. Pair accuracy also rejects negative label matches from other finding types.', '',
    '| Metric | Overall | ' + Object.keys(groups).join(' | ') + ' |', '|---|---|---|---|---|',
    ...['recall','precision','clean_alarm','pair_accuracy','assigned','conclusive','complete'].map(k =>
      '| ' + k + ' | ' + [all,...Object.values(groups)].map(g => fmt(g[k])).join(' | ') + ' |'),
    '', 'Case counts ' + JSON.stringify(all.cases), 'Finding counts ' + JSON.stringify(all.findings)]);
  write('cost-runtime-report', ['# Recorded costs', '', accounted ? 'All attempts accounted for.' : 'Partial usage only. Missing costs are unknown.',
    'Cached input is included in input. Tokens per confirmed TP require independent adjudication.',
    '', ...Object.entries(cost).map(([key,v]) => '- ' + key + ' = ' + (v ?? 'unknown')),
    '', ...state.rows.map(r => '- ' + r.id + ' / ' + (r.score?.wall_ms ?? 'unknown') + ' ms / ' +
      JSON.stringify(r.score?.cost || null) + (r.token_warning ? ' / ' + r.token_warning : ''))]);
  write('miss-and-false-positive-analysis', ['# Diagnostic leads', '', 'Verify context, raw output, validation, rebuttal, synthesis and matching before attributing a cause.',
    '', ...state.rows.map(r => '- ' + [r.id, r.run || 'no scorecard', r.check, r.evidence?.checks.map(c => c.verdict).join(', ') || 'unavailable',
      diagnose(r), r.score?.details?.findings.map(f => f.id + ' ' + f.kind + ' ' + f.verdict).join(', ') || 'no scored findings'].join(' / '))]);
  const { fn, fp, pending } = all.cases;
  const next = valid.length !== state.plan.order.length ? 'Investigate incomplete data and budget first.'
    : fn >= 2 || fp >= 2 ? 'Prioritize confirmed failure modes before expanding.'
    : fn || fp || pending || all.findings.question_hits || all.findings.unlabelled
      ? 'Investigate isolated misses, alerts and pending labels.' : 'Evaluate a broader labelled corpus.';
  write('m5-recommendation', ['# Provisional next step', '', next,
    'Confirm labels and outstanding findings first. Six synthetic pairs cannot establish production security or stability.']);
  return { dir, status: state.status, reason: summary.reason, completed: valid.length, cases: all.cases, cost };
}

module.exports = { report, metrics, diagnose };
