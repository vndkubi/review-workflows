'use strict';
// Offline only. A reviewer independent of the model supplies adjudicated
// matched defect IDs. Never launch a review or use the model as the judge.
const fs = require('node:fs');
const path = require('node:path');
const { sha256Value } = require('../src/lib/util');

const ratio = (a,b) => b ? a / b : null;
const sum = xs => xs.every(n => Number.isFinite(n) && n >= 0) ? xs.reduce((a,b) => a + b, 0) : null;
function inventory(folder) {
  const files = fs.readdirSync(folder).filter(n => n.endsWith('.json'));
  const cases = files.map(name => JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')));
  return {
    cases: cases.length, repos: new Set(cases.map(x => x.repo)).size,
    marked_clean: cases.filter(x => x.clean === true).length,
    with_ticket_or_spec: cases.filter(x => x.ticket || x.spec).length,
    cases_with_root_cause_ids: cases.filter(x => x.expected?.some(e => e.root_cause_id)).length,
    paired_pilot: 'NOT_RUN',
  };
}

function metrics(rows, arm) {
  let tp=0, fp=0, fn=0, unknown=0, duplicates=0, raw=0;
  for (const row of rows) {
    const r = row[arm];
    const known = new Set(row.defects);
    const got = new Set(r.matched);
    if ([...got].some(id => !known.has(id))) throw Error('Matched ID outside the reference set');
    tp += got.size;
    fn += known.size - got.size;
    fp += r.falsePositives;
    unknown += r.unknown;
    duplicates += r.matched.length - got.size;
    raw += r.matched.length + r.falsePositives + r.unknown;
  }
  const certain = rows.length && !unknown && rows.every(r => r.independent === true && r.heldOut === true && r.labelsComplete === true);
  return {
    tp, fp, fn, unknown, precision_on_labelled: ratio(tp,tp+fp),
    recall: certain ? ratio(tp,tp+fn) : null, f1: certain ? ratio(2*tp,2*tp+fp+fn) : null,
    duplicate_rate: ratio(duplicates,raw),
    tokens: sum(rows.map(r=>r[arm].tokens)), cost: sum(rows.map(r=>r[arm].cost)),
    read_seconds: sum(rows.map(r=>r[arm].seconds)),
    correct_decisions: rows.filter(r=>r[arm].understood === true).length,
  };
}

function evaluate(rows) {
  if (!Array.isArray(rows)) throw Error('Expected an array of independent pairs');
  const seen = new Set();
  const arms = ['baseline','reviewer'];
  for (const row of rows) {
    if (!['diff-only','approved-spec'].includes(row.mode) || !row.repo || !row.id || !Array.isArray(row.defects) ||
        new Set(row.defects).size !== row.defects.length || !Array.isArray(row.critical) || row.critical.some(id => !row.defects.includes(id)))
      throw Error('Invalid reference case');
    for (const arm of arms) {
      const x = row[arm];
      if (!x || !x.input || x.input.model !== 'gpt-6-luna' || !x.input.effort || !x.input.policy ||
          !x.input.head || !x.input.target || !x.input.base || !x.input.budget || !x.input.manifest ||
          (row.mode === 'approved-spec' ? !x.input.spec : x.input.spec != null) ||
          !Array.isArray(x.matched) || ![x.falsePositives,x.unknown].every(n=>Number.isSafeInteger(n) && n>=0))
        throw Error('Missing paired review data for ' + row.id);
    }
    const hash = sha256Value(row.baseline.input);
    const key = row.repo + '/' + hash;
    if (seen.has(key) || hash !== sha256Value(row.reviewer.input)) throw Error('Duplicate or unmatched snapshot');
    seen.add(key);
  }
  return ['diff-only','approved-spec'].map(mode => {
    const set = rows.filter(r => r.mode === mode);
    const clean = set.filter(r => !r.defects.length).length;
    const reasons = [];
    if (clean < 2 || set.length-clean < 4 || new Set(set.map(x=>x.repo)).size < 2) reasons.push('INSUFFICIENT_CASES');
    if (set.some(x => x.independent !== true || x.heldOut !== true || x.labelsComplete !== true || arms.some(a => x[a].unknown))) reasons.push('UNVERIFIED_LABELS');
    if (set.some(x => x.critical.some(id=>x.baseline.matched.includes(id) && !x.reviewer.matched.includes(id)))) reasons.push('NEW_CRITICAL_MISS');
    if (set.some(x => arms.some(a => !Number.isFinite(x[a].seconds) || x[a].seconds < 0 || typeof x[a].understood !== 'boolean'))) reasons.push('INCOMPLETE_READBACK');
    if (set.some(x => x.reviewer.falseApproval !== false || x.reviewer.understood !== true)) reasons.push('DECISION_CHECK');
    return { mode, cases: set.length, clean, reasons, status: reasons.length ? 'HOLD' : 'HUMAN_REVIEW_REQUIRED',
      ...Object.fromEntries(arms.map(arm => [arm, set.length ? metrics(set,arm) : null])) };
  });
}

if (require.main === module) {
  const input = process.argv[2];
  const data = input ? evaluate(JSON.parse(fs.readFileSync(input,'utf8'))) : inventory(path.resolve(__dirname,'../evals/cases'));
  console.log(JSON.stringify(data,null,2));
}
module.exports = { inventory, evaluate };
