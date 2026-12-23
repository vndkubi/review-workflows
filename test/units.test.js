'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateAgainst, prunedSchema } = require('../src/lib/schema');
const { quoteMatchesAt, locateQuote, splitLines, looksLikeCode } = require('../src/lib/validate');
const { findingClusters } = require('../src/lib/cluster');
const { buildUnits } = require('../src/lib/plan');
const { parsePatch, commentableLines } = require('../src/lib/patch');
const { parseDeterministicAC, splitGWT, classifyRisk, normalizeItems } = require('../src/lib/requirements');
const { wikiToMarkdown, extractTicketKey } = require('../src/lib/jira');
const { summarizeEvents, classifyError } = require('../src/lib/codex');
const { parseModelJson, canonicalJson } = require('../src/lib/util');
const { computeOutcome } = require('../src/lib/outcome');

test('schema: reports precise paths and prunes to reachable $defs', () => {
  const errors = validateAgainst('review', { schema_version: '1.0', hypotheses: [], units: [{ id: 'X1', kind: 'business', desc: 'd', files: [], acs: [] }], gaps: [], notes: '', extra: 1 }, 'plan');
  assert.ok(errors.some((e) => e.includes('$.units[0].id')));
  assert.ok(errors.some((e) => e.includes('$.units[0].files: needs at least 1')));
  assert.ok(errors.some((e) => e.includes('unknown field "extra"')));
  const pruned = prunedSchema('review', 'rebuttal');
  assert.ok(pruned.$defs.rebuttal && pruned.$defs.evidence && pruned.$defs.digest);
  assert.equal(pruned.$defs.packet, undefined);
});

test('a missing blank line in a code quote does not hide its true end or a repeated span', () => {
  const { canonicalizeCandidate, validateEvidence } = require('../src/lib/validate');
  const quote = 'first();\nsecond();';
  const ev = () => ({ kind: 'code', path: 'A.java', start_line: 1, end_line: 2, quote });
  const lines = ['first();', '', 'second();'];
  const sources = { code: () => lines };
  const single = ev();
  canonicalizeCandidate({ evidence: [single] }, sources);
  assert.deepEqual(single, { ...ev(), end_line: 3 });
  assert.deepEqual(validateEvidence(single, sources, '$'), []);
  const long = ['first();', ...Array(200).fill(''), 'second();'];
  const over = { ...ev(), end_line: 201 };
  canonicalizeCandidate({ evidence: [over] }, { code: () => long });
  assert.equal(over.end_line, 201);
  assert.match(validateEvidence(over, { code: () => long }, '$').join(' '), /narrower range/);
  lines.push(...lines);
  const repeated = ev();
  canonicalizeCandidate({ evidence: [repeated] }, sources);
  assert.deepEqual(repeated, ev());
  assert.match(validateEvidence(repeated, sources, '$').join(' '), /ambiguous/);
  lines.splice(4, 1);
  canonicalizeCandidate({ evidence: [repeated] }, sources);
  assert.deepEqual(repeated, ev());
  assert.match(validateEvidence(repeated, sources, '$').join(' '), /ambiguous/);
});

test('quoteMatchesAt: exact, whitespace, ellipsis, end slack, and rejections', () => {
  const lines = splitLines('a\n    if (orderTotal > 100) {\n        applyDiscount(orderTotal);\n    }\nfoo(bar,\n    baz);\n');
  assert.equal(quoteMatchesAt(lines, 2, 2, 'if (orderTotal > 100) {').how, 'exact');
  assert.equal(quoteMatchesAt(lines, 2, 3, 'if (orderTotal > 100) {\n applyDiscount(orderTotal);').how, 'whitespace');
  assert.equal(quoteMatchesAt(lines, 2, 4, 'if (orderTotal > 100) ... applyDiscount(orderTotal)').how, 'ellipsis');
  assert.equal(quoteMatchesAt(lines, 2, 4, 'if (orderTotal > 100) { ... }').ok, false, 'ellipsis fragment with <8 alnum chars is rejected');
  assert.match(quoteMatchesAt(lines, 5, 5, 'foo(bar, baz);').how, /end_slack/);
  assert.equal(quoteMatchesAt(lines, 3, 3, 'if (orderTotal > 100)').ok, false);
  assert.match(quoteMatchesAt(lines, 9, 9, 'x').error, /past the end/);
  assert.match(quoteMatchesAt(lines, 2, 2, '{').error, /no letters/);
  assert.deepEqual(locateQuote(lines, 'applyDiscount(orderTotal);').hits, [3]);
});

// A sign-flipped copy of a Luna translation quote passed folded matching.
// Even an unrelated non-ASCII line in the end slack enabled the fallback.
test('quote folding preserves ASCII operators in source and localization strings', () => {
  const lines = ['yield.value = Yield: +{0}%', 'label = Tiếng Việt'];
  assert.equal(quoteMatchesAt(lines, 1, 1, 'yield.value = Yield: -{0}%').ok, false);
  assert.equal(quoteMatchesAt(lines, 1, 2, 'yield.value = Yield: +{0}%\nlabel = Tieng Viet').how, 'folded');
  for (const [original, changed] of [['>', '<'], ['>=', '>'], ['==', '!='], ['&&', '||'],
    ['+', '-'], ['-', '+'], ['-', ''], ['/', '*'], ['%', '+'], ['|', '&'], ['^', '~']]) {
    const code = [`if (currentValue ${original} maxValue) return; // límite`];
    const bad = `if (currentValue ${changed} maxValue) return;`;
    assert.equal(quoteMatchesAt(code, 1, 1, bad).ok, false, bad);
    assert.deepEqual(locateQuote(code, bad).hits, [], bad);
    assert.equal(quoteMatchesAt(code, 1, 1, code[0].replace('límite', 'limite')).how, 'folded');
  }
});

test('token grounding does not silently replace an operator conflict with the source', (t) => {
  const saved = process.env.ARW_RUNTIME_GROUNDER;
  t.after(() => {
    if (saved === undefined) delete process.env.ARW_RUNTIME_GROUNDER;
    else process.env.ARW_RUNTIME_GROUNDER = saved;
  });
  process.env.ARW_RUNTIME_GROUNDER = 'on';
  const { canonicalizeCandidate, validateEvidence } = require('../src/lib/validate');
  for (const [src, changed] of [
    ['yield.value = Giá: +{0}%', 'yield.value = Gia: -{0}%'],
    ['if (totalValue > maxValue) return;', 'if (totalValue < maxValue) return;'],
    // Token selection can favor a shorter prefix of a multi-line quote.
    ['longProperty.keyName = longValue.tokenName\nabc = é', 'longProperty.keyName != longValue.tokenName\nabc = é'],
  ]) {
    const lines = src.split('\n');
    const sources = { code: () => [...lines, '// límite'] };
    const ev = { kind: 'code', path: 'example', start_line: 1, end_line: lines.length, quote: changed };
    const packet = { findings: [{ evidence: [ev] }] };
    canonicalizeCandidate(packet, sources);
    assert.equal(ev.quote, changed);
    assert.ok(validateEvidence(ev, sources, 'citation').length);
  }
});

// Incident (vndkubi/trading#1, code-graph#1/#2): Windows PowerShell 5.1
// Get-Content reads BOM-less UTF-8 as ANSI, so the model saw "—" as "�?\"" and
// every quote of a line with non-ASCII text failed, leaving reviews incomplete.
test('quoteMatchesAt: non-ASCII text the model read garbled still matches; ASCII must be verbatim', () => {
  const lines = splitLines('# Mainnet (REAL MONEY) — https://www.binance.com\n# Giá trị → total\nx = 1\n');
  assert.equal(quoteMatchesAt(lines, 1, 1, '# Mainnet (REAL MONEY) �?" https://www.binance.com').how, 'mojibake');
  assert.equal(quoteMatchesAt(lines, 1, 1, '# Mainnet (REAL MONEY) â€” https://www.binance.com').how, 'mojibake', 'cp1252 decoding');
  assert.equal(quoteMatchesAt(lines, 2, 2, '# Gi�? tr��< �?\' total').how, 'mojibake');
  assert.equal(quoteMatchesAt(lines, 1, 1, '# Mainnet (TEST MONEY) �?" https://www.binance.com').ok, false, 'ASCII around the garbled run is checked');
  assert.equal(quoteMatchesAt(lines, 3, 3, 'x = 1 �?"').ok, false, 'garbage where the file has no non-ASCII text');
  assert.equal(quoteMatchesAt(lines, 1, 1, '# Mainnet (REAL MONEY) https://www.binance.com').how, 'folded', 'dropped punctuation: letters and digits all there');
  assert.equal(quoteMatchesAt(lines, 1, 1, '# Mainet (REAL MONEY) https://www.binance.com').ok, false, 'a dropped letter is not');
  // Seen after the fix (trading#1 re-run): told to copy verbatim, the model
  // replaced the garbage it saw with an ASCII look-alike.
  assert.equal(quoteMatchesAt(lines, 1, 1, '# Mainnet (REAL MONEY) - https://www.binance.com').how, 'folded');
  assert.equal(quoteMatchesAt(lines, 2, 2, '# Gia tri -> total').how, 'folded');
  assert.equal(quoteMatchesAt(lines, 1, 1, '# Mainnet (REAL MONEY) - https://www.binance.org').ok, false, 'letters and digits stay verbatim');
  assert.equal(quoteMatchesAt(lines, 3, 3, 'x - 1').ok, false, 'only lines that hold non-ASCII text are folded');
  // code-graph#2: letters cp1252 lacks came through as "?".
  const vi = splitLines('1. **contextgate_get_context** - Cổng chính để lấy context repository\n');
  assert.equal(quoteMatchesAt(vi, 1, 1, '1. **contextgate_get_context** - C?ng ch?nh d? l?y context repository').how, 'folded');
  assert.equal(quoteMatchesAt(vi, 1, 1, '1. **contextgate_get_context** - C?ng ch?nh d? l?y context repo').how, 'folded', 'a shorter quote inside the line');
  assert.equal(quoteMatchesAt(vi, 1, 1, '1. **contextgate_get_context** - C?ng ch?nh d? l?y content repository').ok, false);
});

test('looksLikeCode rejects prose fixes', () => {
  assert.equal(looksLikeCode('Use >= instead of >'), false);
  assert.equal(looksLikeCode('if (total.compareTo(T) >= 0) {'), true);
  assert.equal(looksLikeCode('def late_fee(days, rate=Decimal("0.5")):'), true);
});

test('clusters: same defect from different voters merges; same voter never does', () => {
  const ev = (start) => [{ kind: 'code', path: 'A.java', start_line: start, end_line: start, quote: 'x' }];
  const fix = { kind: 'code_change', asis: 'if (total > LIMIT) {', tobe: 'if (total >= LIMIT) {', reason: 'r' };
  const f = (id, title, start, severity = 'P2') => ({ id, title, severity, evidence: ev(start), fix });
  const clusters = findingClusters([
    { finding: f('B1-business-F1', 'Discount boundary excludes exact threshold', 10), voter: 'B1/business' },
    { finding: f('B1-technical-F1', 'Boundary check excludes the exact threshold amount', 11, 'P3'), voter: 'B1/technical' },
    { finding: f('B1-business-F2', 'Discount boundary excludes exact threshold', 10), voter: 'B1/business' },
    { finding: f('T1-technical-F1', 'Missing timeout on HTTP client', 90, 'P3'), voter: 'T1/technical' },
  ]);
  const big = clusters.find((c) => c.members.includes('B1-technical-F1'));
  assert.equal(big.votes, 2);
  assert.ok(big.members.length === 3 && big.canonical_id.startsWith('B1-business'));
  assert.ok(clusters.find((c) => c.members.includes('T1-technical-F1')).votes === 1);
});

// Incident (smoke PR vndkubi/review-workflows#1): in a 10-line file every
// span overlaps, single-linkage chained two different defects into one
// cluster and the second (a P2) was left out of the published draft.
test('clusters: two different defects a voter reported separately never share a cluster', () => {
  const f = (id, title, start, end) => ({ id, title, severity: 'P2', evidence: [{ kind: 'code', path: 'late_fee.py', start_line: start, end_line: end, quote: 'x' }], fix: { kind: 'code_change', asis: `line ${id}`, tobe: 'y', reason: 'r' } });
  const crash = 'Late fee calculation crashes at or before the grace period boundary';
  const money = 'Decimal monetary amounts are multiplied by binary floats in the late fee';
  const entries = [];
  for (const voter of ['B1/business', 'B1/technical', 'B2/business', 'B2/technical', 'V0/technical']) {
    const [unit, role] = voter.split('/');
    entries.push({ finding: f(`${unit}-${role}-F1`, crash, 8, 10), voter });
    entries.push({ finding: f(`${unit}-${role}-F2`, money, 9, 10), voter });
  }
  entries.push({ finding: f('V1-business-F1', 'Late fee raises errors at the grace boundary and with Decimal amounts', 8, 10), voter: 'V1/business' });
  const clusters = findingClusters(entries);
  const of = (id) => clusters.find((c) => c.members.includes(id));
  assert.notEqual(of('B1-business-F1').id, of('B1-business-F2').id);
  // Five voters each; V1's finding that names both defects joins one of them.
  assert.ok(of('B1-business-F1').votes >= 5 && of('B1-business-F2').votes >= 5);
  assert.equal(of('B1-business-F1').votes + of('B1-business-F2').votes, 11);
  for (const c of clusters) {
    const voters = c.members.map((m) => entries.find((e) => e.finding.id === m).voter);
    assert.equal(new Set(voters).size, voters.length, `${c.id} holds two findings of one voter: ${c.members.join(', ')}`);
  }
});

test('plan: orphans, seams and viewpoints are added by code; review item coverage enforced', () => {
  const files = ['a/A.java', 'a/B.java', 'b/c.py', 'b/d.py'];
  const items = [{ id: 'I1', kind: 'rule' }, { id: 'I2', kind: 'boundary' }, { id: 'I3', kind: 'gap' }];
  const plan = {
    schema_version: '1.0',
    hypotheses: [],
    units: [
      { id: 'B1', kind: 'business', desc: 'd', files: ['a/A.java', 'b/c.py'], items: ['I1', 'I2'] },
      { id: 'T1', kind: 'technical', desc: 'd', files: ['a/A.java'], items: [] },
    ],
    gaps: [],
    notes: '',
  };
  const res = buildUnits(plan, files, items);
  assert.deepEqual(res.errors, ['I3 (gap) is not covered by any business (B*) unit']);
  const ids = res.units.map((u) => u.id);
  assert.deepEqual(ids, ['B1', 'T1', 'O1', 'S1', 'V0']);
  const seam = res.units.find((u) => u.id === 'S1');
  assert.deepEqual(seam.depends_on, ['B1', 'T1']);
  assert.deepEqual(seam.covers, ['file:a/A.java']);
  assert.deepEqual(res.units.find((u) => u.id === 'O1').covers, ['file:a/B.java', 'file:b/d.py']);
  assert.ok(res.units.find((u) => u.id === 'V0').covers.includes('file:b/d.py'));
  assert.deepEqual(res.units.find((u) => u.id === 'B1').roles, ['business', 'technical']);
  const bad = buildUnits({ ...plan, units: [{ id: 'T2', kind: 'technical', desc: 'd', files: ['nope.java'], items: ['I1'] }] }, files, null);
  assert.ok(bad.errors.some((e) => e.includes('only business')));
  assert.ok(bad.errors.some((e) => e.includes('not a reviewable changed file')));
});

test('patch parsing and commentable lines', () => {
  const patch = 'diff --git a/x.py b/x.py\n--- a/x.py\n+++ b/x.py\n@@ -1,2 +1,3 @@\n-def f():\n+def f(a):\n+    a += 1\n     return 0\n';
  const [file] = parsePatch(patch);
  assert.equal(file.path, 'x.py');
  assert.equal(file.added, 2);
  assert.deepEqual([...commentableLines(file)].sort(), [1, 2, 3]);
});

test('requirements: deterministic AC parse, GWT split, risk, quote verification', () => {
  const text = wikiToMarkdown('h2. Description\nSome text\nh2. Acceptance Criteria\n# Members get 10% off orders of 1,000,000 or more.\n# Given a late invoice When 30 days pass Then a fee applies\nh2. Notes\n* not an AC');
  const items = parseDeterministicAC(text);
  assert.deepEqual(items, ['Members get 10% off orders of 1,000,000 or more.', 'Given a late invoice When 30 days pass Then a fee applies']);
  assert.deepEqual(splitGWT(items[1]), { given: 'a late invoice', when: '30 days pass', then: 'a fee applies' });
  assert.equal(classifyRisk(items[0]), 'money');
  assert.equal(classifyRisk('show the order history page'), 'normal');
  assert.equal(classifyRisk('delete old rows'), 'data');
  const notes = [];
  const out = normalizeItems(
    [
      { id: 'AC9', kind: 'acceptance', given: 'g', when: 'w', then: 't', evidence: { source: 'ticket', quote: 'Members get 10% off' }, risk: 'money' },
      { id: 'AC3', kind: 'acceptance', given: 'g', when: 'w', then: 't', evidence: { source: 'ticket', quote: 'invented sentence' }, risk: 'normal' },
    ],
    [{ name: 'ticket', text }],
    notes,
  );
  assert.deepEqual(out.map((i) => [i.id, i.kind]), [['AC1', 'acceptance'], ['AC2', 'inferred']]);
  assert.equal(out[1].evidence.quote, '');
  assert.equal(extractTicketKey('feat: x', 'feature/ACME-12-discount'), 'ACME-12');
});

test('codex events: usage summed from turn.completed, errors classified', () => {
  const jsonl = [
    '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":7,"reasoning_output_tokens":2}}',
    '{"type":"turn.completed","usage":{"input_tokens":50,"cached_input_tokens":0,"output_tokens":3,"reasoning_output_tokens":0}}',
    '{"type":"error","message":"unexpected status 429 Too Many Requests"}',
  ].join('\n');
  const s = summarizeEvents(jsonl);
  assert.equal(s.usage.input_tokens, 150);
  assert.equal(s.usage.cached_input_tokens, 40);
  assert.equal(s.turns, 2);
  assert.equal(classifyError(s.errors[0]), 'rate_limit');
  assert.equal(classifyError('402 Payment Required: Insufficient Balance'), 'billing');
  assert.equal(classifyError("The 'x' model is not supported when using Codex with a ChatGPT account."), 'auth');
});

test('parseModelJson tolerates one fence, rejects garbage; canonicalJson sorts keys', () => {
  assert.deepEqual(parseModelJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseModelJson('Here: {"a":2}'), { a: 2 });
  assert.throws(() => parseModelJson('no json'), /no JSON object/);
  assert.equal(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] }), '{"a":[{"c":2,"d":1}],"b":1}');
});

test('outcome: withdrawal never propagates; STANDS is inherited; risky items must be decided', () => {
  const finding = (id, severity) => ({ id, severity, confidence: 'LIKELY', title: id });
  const packets = [
    { unit_id: 'B1', role: 'business', packet: { findings: [finding('B1-business-F1', 'P1')], item_verdicts: [{ item: 'I1', verdict: 'cannot_determine', note: 'n' }, { item: 'I2', verdict: 'cannot_determine', note: 'returns 0' }] } },
    { unit_id: 'B1', role: 'technical', packet: { findings: [finding('B1-technical-F1', 'P2')], item_verdicts: [{ item: 'I1', verdict: 'fail', note: 'x' }] } },
  ];
  const clusters = [{ id: 'C1', canonical_id: 'B1-business-F1', members: ['B1-business-F1', 'B1-technical-F1'], voters: ['a', 'b'], votes: 2, severity: 'P1' }];
  const jobs = [{ unit_id: 'B1', role: 'business', required: true, status: 'EXECUTED_PASS' }];
  const items = [{ id: 'I1', kind: 'rule', risk: 'money' }, { id: 'I2', kind: 'gap', risk: 'money' }];
  const withdrawn = computeOutcome({ packets, jobs, clusters, rebuttals: new Map([['B1-business-F1', { verdict: 'FINDING_WITHDRAWN' }]]), items });
  assert.equal(withdrawn.findings.find((f) => f.id === 'B1-business-F1').state, 'withdrawn');
  assert.equal(withdrawn.findings.find((f) => f.id === 'B1-technical-F1').state, 'unverified');
  assert.equal(withdrawn.recommendation, 'changes_requested');
  assert.ok(withdrawn.gaps.some((g) => g.includes('I1 (money risk rule)')), 'a technical verdict does not decide a business item');
  assert.ok(!withdrawn.gaps.some((g) => g.includes('I2')), 'gap items are reported, not decided');
  assert.deepEqual(withdrawn.items.map((r) => [r.id, r.result]), [['I1', 'fail'], ['I2', 'cannot_determine']]);
  const stands = computeOutcome({ packets, jobs, clusters, rebuttals: new Map([['B1-business-F1', { verdict: 'FINDING_STANDS' }]]), items });
  assert.equal(stands.findings.find((f) => f.id === 'B1-technical-F1').rebuttal_from, 'B1-business-F1');
});

// Incident: every packet marked its coverage "unverified" and the review was
// still complete with no_blocking_findings.
test('outcome: a changed file that no valid packet reviewed is a gap', () => {
  const row = (id, disposition) => ({ id, disposition, evidence: [], note: 'n' });
  const packet = (unit_id, coverage) => ({ unit_id, role: 'technical', packet: { findings: [], item_verdicts: [], coverage } });
  const jobs = [{ unit_id: 'T1', role: 'technical', required: true, status: 'EXECUTED_PASS' }, { unit_id: 'V1', role: 'technical', required: true, status: 'EXECUTED_PASS' }];
  const reviewable = ['src/a.py', 'src/b.py'];
  const none = computeOutcome({ packets: [packet('T1', [row('file:src/a.py', 'unverified'), row('file:src/b.py', 'unverified')])], jobs, clusters: [], rebuttals: new Map(), items: [], reviewable });
  assert.deepEqual(none.gaps, ['file:src/a.py has no "reviewed" coverage in any valid packet', 'file:src/b.py has no "reviewed" coverage in any valid packet']);
  assert.deepEqual([none.complete, none.recommendation], [false, 'needs_investigation']);
  // One reviewer leaving a file open is fine when another reviewed it.
  const one = computeOutcome({ packets: [packet('T1', [row('file:src/a.py', 'unverified'), row('file:src/b.py', 'reviewed')]), packet('V1', [row('file:src/a.py', 'reviewed')])], jobs, clusters: [], rebuttals: new Map(), items: [], reviewable });
  assert.deepEqual([one.gaps, one.complete], [[], true]);
});

// Incident: the coordinator aliased a P1 to an unrelated P3 and the P1
// disappeared from the report and the published review.
test('outcome: a synthesis alias hides a P1/P2 only inside its runtime duplicate cluster', () => {
  const { effectiveAliases } = require('../src/lib/outcome');
  const metas = [
    { id: 'A-technical-F1', severity: 'P1', cluster_id: 'C1' },
    { id: 'B-business-F1', severity: 'P1', cluster_id: 'C1' },
    { id: 'C-technical-F1', severity: 'P3', cluster_id: null },
    { id: 'D-technical-F1', severity: 'P4', cluster_id: null },
  ];
  const synthesis = {
    aliases: [
      { id: 'A-technical-F1', duplicate_of: 'C-technical-F1', reason: 'model says same' },
      { id: 'B-business-F1', duplicate_of: 'A-technical-F1', reason: 'same cluster' },
      { id: 'D-technical-F1', duplicate_of: 'C-technical-F1', reason: 'minor dup' },
    ],
  };
  assert.deepEqual(effectiveAliases(synthesis, metas).map((a) => a.id), ['B-business-F1', 'D-technical-F1']);
  assert.deepEqual(effectiveAliases(null, metas), []);
});

// Incident: 20261129-102845Z-p3-quality-luna-multi (appsmith-817d146c D1 ReDoS
// and martian-keycloak-36880 M4 NPE). Both were found as P3 defects in their
// own runtime clusters, then hidden by synthesis aliases pointing to unrelated
// P2 findings in other clusters.
test('outcome: a synthesis alias hides a P3 defect only inside its runtime duplicate cluster', () => {
  const { effectiveAliases } = require('../src/lib/outcome');
  const metas = [
    { id: 'B1-business-F1', severity: 'P2', cluster_id: 'C1', suggestion: false },
    { id: 'B1-technical-F2', severity: 'P3', cluster_id: 'C2', suggestion: false, tool_corroborated: true },
    { id: 'B1-technical-F3', severity: 'P3', cluster_id: 'C1', suggestion: false },
    { id: 'B1-technical-F4', severity: 'P3', cluster_id: 'C3', suggestion: true },
    { id: 'B1-technical-F5', severity: 'P4', cluster_id: 'C4', suggestion: false },
  ];
  const synthesis = {
    aliases: [
      { id: 'B1-technical-F2', duplicate_of: 'B1-business-F1', reason: 'different defect on same line' },
      { id: 'B1-technical-F3', duplicate_of: 'B1-business-F1', reason: 'same runtime cluster' },
      { id: 'B1-technical-F4', duplicate_of: 'B1-business-F1', reason: 'suggestion may alias' },
      { id: 'B1-technical-F5', duplicate_of: 'B1-business-F1', reason: 'P4 may alias' },
    ],
  };
  assert.deepEqual(
    effectiveAliases(synthesis, metas).map((a) => a.id),
    ['B1-technical-F3', 'B1-technical-F4', 'B1-technical-F5'],
  );
});

test('outcome: a withdrawn blocking finding stays withdrawn', () => {
  const f = { id: 'T1-technical-F1', severity: 'P1', confidence: 'LIKELY', title: 'overflow' };
  const packets = [{ unit_id: 'T1', role: 'technical', packet: { findings: [f], item_verdicts: [] } }];
  const jobs = [{ unit_id: 'T1', role: 'technical', required: true, status: 'EXECUTED_PASS' }];
  const rebuttals = new Map([[f.id, { verdict: 'FINDING_WITHDRAWN' }]]);
  const outcome = computeOutcome({ packets, jobs, clusters: [], rebuttals, items: [] });
  assert.equal(outcome.findings[0].state, 'withdrawn');
  assert.equal(outcome.recommendation, 'no_blocking_findings');
});
