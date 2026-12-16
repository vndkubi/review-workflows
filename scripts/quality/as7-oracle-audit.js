'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { main } = require('./m4-report');

// Fixed purposive sample. Each entry names a call to locate the test, plus a
// separately specified behavioral check. Neither the label nor the count is pinned.
const sample = [
  ['anchors', 'renderAnchors', 'Parse rendered IDs and compare with the hunks in selected files.'],
  ['brief', 'parseScenarios', 'Round-trip escaped pipes and verify feature-local scenario IDs.'],
  ['callees', 'buildCalleeCards', 'Check returned symbols against declarations in a tiny fixture jar.'],
  ['carry-over', 'unitKey', 'Change only volatile fields and compare actual reuse decisions.'],
  ['checklist-mining', 'mineChecklist', 'Count accepted examples by hand in a two-run fixture.'],
  ['cleanup', 'diskUsage', 'Compare with independently enumerated fixture byte lengths.'],
  ['cochange', 'analyzeCochange', 'Enumerate partner counts in a three-commit history.'],
  ['copilot', 'copilotArgs', 'Capture argv at a fake executable and check effective tool permissions.'],
  ['discovery', 'discoverRepo', 'Compare selected JDK with fixture CI and compiler declarations.'],
  ['eval-measure', 'quoteStats', 'Hand-label valid and displaced quotes in two tiny revisions.'],
  ['eval-patch', 'comparableDiff', 'Vary only index width, then mutate a source line as a negative control.'],
  ['eval-stats', 'mcnemar', 'Enumerate all sign assignments for six discordant pairs.'],
  ['eval-yield', 'jobStage', 'Reconcile per-stage totals with hand-labelled receipt groups.'],
  ['evidence-integrity', 'summary', 'Count affected finding IDs independently of diagnostic count.'],
  ['guard', 'redactSecrets', 'Insert known sentinels and verify absence plus preservation of adjacent text.'],
  ['host-env', 'findJdks', 'Permute fixture JDK roots and verify the same compatible selection.'],
  ['hypotheses', 'attach', 'Count unique owners after adding a duplicate callback site.'],
  ['impact-checks', 'assignImpacts', 'Compare assigned callers with manually traced fixture edges.'],
  ['impact', 'analyzeImpact', 'Draw two caller hops from fixture source and exclude comments.'],
  ['index-cache', 'cacheKey', 'Compare cached and uncached reads before and after a key change.'],
];
const read = file => fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8').split(/\r?\n/);
const compact = s => s.replace(/\s+/g, '');

// Separate top-level arguments without treating commas inside calls, literals
// and object expectations as separators. This is a structural sample, not a JS evaluator.
function argumentsOf(line) {
  let depth = 0, quote = '', start = 0;
  const parts = [];
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if ("'\"\x60".includes(c)) quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (!depth && c === ',') {
      parts.push(line.slice(start, i).trim());
      start = i+1;
    }
  }
  return [...parts, line.slice(start).trim()];
}

function inspect([name, api, alternative], production, tests) {
  const prod_file = 'src/lib/' + name + '.js', test_file = 'test/' + name + '.test.js';
  const prod = production ?? read(prod_file), test = tests ?? read(test_file);
  const definition = prod.findIndex(l => new RegExp('^function ' + api + '\\(').test(l));
  const exported = prod.join('\n').match(/module\.exports\s*=\s*\{([^}]+)\}/)?.[1] || '';
  const isPublic = new RegExp('\\b' + api + '\\b').test(exported) && !api.startsWith('_');
  const imported = test.findIndex(l => l.includes("require('../src/lib/" + name + "')"));
  const call = test.findIndex(l => !/^\s*\/\//.test(l) && new RegExp('\\b' + api + '\\s*\\(').test(l));
  const start = test.findLastIndex((l,i) => i <= call && /^test\(/.test(l));
  const end = test.findIndex((l,i) => i > start && /^}\);/.test(l));
  if ([definition, imported, call, start, end].includes(-1) || call >= end) throw new Error('Sample drift: ' + name);
  const checks = [];
  for (let i = start+1; i < end; i++) {
    const m = test[i].match(/\bassert\.(\w+)\((.*)\);\s*(?:\/\/.*)?$/);
    if (!m) continue;
    const [actual, operand = ''] = argumentsOf(m[2]);
    const expected = m[1] === 'ok' ? '' : operand;
    const pattern = /^(?:match|doesNotMatch)$/.test(m[1]);
    const literal = /^(['"\x60]).*\1$/.test(expected);
    const expression = !literal && /[+*/%]|\.map\(|\.filter\(/.test(expected);
    const source = expected.length >= 6 && (literal || expression || pattern)
      ? prod.findIndex(l => !/^\s*\/\//.test(l) && compact(l).includes(compact(expected))) : -1;
    const identical = expected && compact(actual) === compact(expected) && /^(?:equal|deepEqual|strictEqual)$/.test(m[1]);
    const kind = identical || (source >= 0 && expression && !pattern) ? 'self_reference'
      : source >= 0 ? 'shared_literal_or_regex'
        : pattern || literal || /snapshot/i.test(m[1]) ? 'text' : 'behavior';
    checks.push({ line: i+1, kind, shared_line: source >= 0 ? source+1 : null });
  }
  if (!checks.length) throw new Error('No single-line assertions: ' + name);
  const allText = checks.every(c => c.kind === 'text' || c.kind === 'shared_literal_or_regex');
  const self = checks.some(c => c.kind === 'self_reference');
  const shared = checks.some(c => c.shared_line);
  const classification = self || (allText && (!isPublic || checks.every(c => c.shared_line)))
    ? 'coupled_oracle' : !isPublic || allText || shared ? 'partially_coupled' : 'independent';
  const evidence = new Set([prod_file + ':' + (definition+1), test_file + ':' + (call+1)]);
  for (const c of checks) {
    evidence.add(test_file + ':' + c.line);
    if (c.shared_line) evidence.add(prod_file + ':' + c.shared_line);
  }
  return { prod_file, test_file, api, test_line: start+1, evidence: [...evidence], classification,
    exported_api: isPublic, text_only: allText, checks, alternative };
}
function buildReport() {
  const pairs = sample.map(entry => inspect(entry));
  const coupled = pairs.filter(p => p.classification === 'coupled_oracle' && p.alternative).length;
  return { pairs, coupled, verdict: coupled >= 3 ? 'GO' : 'STOP' };
}
function render(r) {
  return ['# A-S7 — ' + r.verdict, '', 'Coupled with an alternative: ' + r.coupled + '/20.',
    'One selected test block per pair. Single-line assertion heuristics only. Exports proxy API visibility.',
    'Shared literals may encode a valid contract. Independent means no selected coupling signal, not proof.',
    '', 'API | Classification | Signals | Evidence | Alternative', '---|---|---|---|---',
    ...r.pairs.map(p => [p.api, p.classification, [p.exported_api ? 'exported' : 'internal',
      ...new Set(p.checks.map(c => c.kind))].join(', '), p.evidence.join(', '), p.alternative].join(' | '))].join('\n');
}
if (require.main === module) main(buildReport, render);
module.exports = { buildReport, inspect };
