'use strict';
// Diagnostic only. Input contains independently labelled, accepted findings,
// never draft text or a model's judgement about its own answer.
const assert = require('node:assert/strict');
const arms = ['best', 'candidate'];
const statuses = ['EXECUTED_PASS', 'EXECUTED_FAIL', 'INCONCLUSIVE', 'ENVIRONMENT_BLOCKED'];
const key = ({repo, revision}) => JSON.stringify([repo, revision]);
const count = n => Number.isSafeInteger(n) && n >= 0;
const ratio = (n, d) => d ? n / d : null;
function ids(list) {
  assert(Array.isArray(list) && list.every(x => typeof x === 'string' && x.trim() === x && x.length));
  assert.equal(new Set(list).size, list.length, 'Duplicate ID');
}
function empty() {
  return {clean:0, negatives:0, negativeFP:0, missed:0, incomplete:0, missing:0,
    tp:0, fp:0, expected:0, covered:0, required:0, calls:0, repairs:0, tokens:0, unknownUsage:0};
}
function observe(total, spec, row) {
  total.required += spec.required.length;
  total.expected += spec.expected.length;
  if (!spec.expected.length) total.negatives++;
  if (!row) {
    total.missing++;
    return 'MISSING';
  }
  const {matches, fp, covered, status, calls, repairs, tokens} = row;
  assert(statuses.includes(status), 'Unknown status');
  ids(matches);
  ids(covered);
  assert(matches.every(x => spec.expected.includes(x)), 'Unlabelled match');
  assert(covered.every(x => spec.required.includes(x)), 'Unknown obligation');
  assert([fp,calls,repairs].every(count) && repairs <= calls && (tokens === null || count(tokens)), 'Invalid counts');
  assert(status !== 'EXECUTED_PASS' || (calls > 0 && repairs < calls), 'Missing first attempt');
  total.calls += calls;
  total.repairs += repairs;
  if (tokens === null) total.unknownUsage++;
  else total.tokens += tokens;
  total.tp += matches.length;
  total.fp += fp;
  total.covered += covered.length;
  if (!spec.expected.length) total.negativeFP += fp;
  if (status !== 'EXECUTED_PASS' || covered.length !== spec.required.length) {
    total.incomplete++;
    return 'INCOMPLETE';
  }
  if (!spec.expected.length) {
    if (fp) return 'FALSE_POSITIVE';
    total.clean++;
    return 'CLEAN';
  }
  total.missed += spec.expected.length - matches.length;
  if (!matches.length) return 'TOTAL_MISS';
  if (matches.length < spec.expected.length) return 'PARTIAL_MISS';
  return fp ? 'FALSE_POSITIVE' : 'MATCH';
}
function finish(total) {
  assert(Object.values(total).every(count) && count(total.tp + total.fp), 'Counter overflow');
  const {tp,fp,expected,covered,required,incomplete,missing} = total;
  const unknown = {precision:null, recall:null, coverage:null};
  const observed = missing ? unknown : {
    precision:ratio(tp,tp+fp), recall:ratio(tp,expected), coverage:ratio(covered,required)
  };
  // An unfinished run still contributes accepted claims and spent tokens.
  // Missing rows have no usage receipt and cannot be charged as zero.
  if (missing || total.unknownUsage) {
    total.recorded = {calls:total.calls, repairs:total.repairs, tokens:total.tokens};
    if (missing) total.calls = total.repairs = null;
    total.tokens = null;
  }
  return {...total, observed, ...(missing || incomplete ? unknown : observed)};
}
function diagnose({workload, repetitions, cases, rows}) {
  assert(['repository','diff-only','approved-spec'].includes(workload));
  assert(count(repetitions) && repetitions > 0);
  assert(Array.isArray(cases) && cases.length && Array.isArray(rows));
  const groups = new Map();
  for (const spec of cases) {
    assert(typeof spec.repo === 'string' && spec.repo.trim() && typeof spec.revision === 'string'
      && /^[0-9a-f]{40}$/.test(spec.revision));
    ids(spec.required);
    ids(spec.expected);
    assert(spec.required.length && !groups.has(key(spec)), 'Missing obligations or duplicate revision');
    groups.set(key(spec), {runs:new Map(), reps:new Set()});
  }
  for (const row of rows) {
    const group = groups.get(key(row));
    assert(group && arms.includes(row.arm) && count(row.rep) && row.rep > 0 && row.rep <= repetitions);
    const id = row.arm + row.rep;
    assert(!group.runs.has(id), 'Duplicate observation');
    group.runs.set(id, row);
    group.reps.add(row.rep);
  }
  const best = empty(), candidate = empty(), pairs = [];
  let regressions = 0;
  for (const spec of cases) {
    const {runs:group, reps} = groups.get(key(spec));
    // Never expand an unobserved repetition range into fabricated rows.
    const absent = repetitions - reps.size;
    for (const total of [best,candidate]) {
      total.missing += absent;
      total.expected += absent * spec.expected.length;
      total.required += absent * spec.required.length;
      if (!spec.expected.length) total.negatives += absent;
    }
    for (const rep of [...reps].sort((a,b) => a-b)) {
      const b = group.get('best'+rep), c = group.get('candidate'+rep);
      const pair = {repo:spec.repo, revision:spec.revision, rep,
        best:observe(best,spec,b), candidate:observe(candidate,spec,c)};
      if (b && c) {
        pair.lost = b.matches.filter(x => !c.matches.includes(x));
        pair.lostCoverage = b.covered.filter(x => !c.covered.includes(x));
        pair.extraFP = Math.max(0,c.fp-b.fp);
        pair.lostCompletion = pair.best !== 'INCOMPLETE' && pair.candidate === 'INCOMPLETE';
        if (pair.lost.length || pair.lostCoverage.length || pair.extraFP || pair.lostCompletion) regressions++;
      }
      pairs.push(pair);
    }
  }
  return {workload, revisions:cases.length, repetitions, pairs, regressions,
    best:finish(best), candidate:finish(candidate), release:false,
    complete:![best,candidate].some(t => t.missing || t.incomplete || t.unknownUsage)};
}
if (require.main === module) {
  const input = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
  const result = diagnose(input);
  console.log(JSON.stringify(result,null,2));
  if (!result.complete || result.regressions) process.exitCode = 2;
}
module.exports = { diagnose };
