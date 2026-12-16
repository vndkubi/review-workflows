'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-controls-'));
process.env.ARW_RUNS_DIR = tmp;
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const { scoreCase, aggregate } = require('../src/lib/eval');
const { avoidanceTelemetry } = require('../scripts/quality/analysis');

function write(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj));
}
const finding = (id, title, line = 10) => ({
  id, title, severity: 'P2', asis: '', tobe: '',
  evidence: [{ kind: 'code', path: 'a.js', start_line: line, end_line: line, quote: 'x' }],
});
function score(expected, findings, opts = {}, clean = false) {
  write(path.join(tmp, 'raw-review.json'), { receipts: [], status: 'EXECUTED_PASS', findings });
  return scoreCase({ id: 'demo', clean, expected }, tmp, opts);
}
const exact = { id: 'E', path: 'a.js', lines: [10, 10] };
const prose = { id: 'M1', approx: true, paths: ['a.js'], keywords: ['flag'], prose: 'permission cleanup omitted' };

// B2 lost T1_vote from both denominators because only the parent was planned.
test('vote inherits contract, explicit off and orphan votes stay excluded', () => {
  const units = new Map([['T1', { id: 'T1', covers: ['file:a.js'], evidence_contract: { mode: 'required', refs: [] } }]]);
  const packets = ['T1', 'T1_vote', 'missing_vote'].map(unit_id => ({ unit_id, findings: [finding(unit_id, 'x')] }));
  const stats = () => avoidanceTelemetry({ units, packets, visible: new Set(['T1_vote', 'missing_vote']) });
  assert.equal(stats().accepted.findings_in_contract, 2);
  assert.equal(stats().visible.findings_in_contract, 1);
  units.set('T1_vote', { evidence_contract: { mode: 'off' } });
  assert.equal(stats().visible.findings_in_contract, 0);
});

test('keyword, anchor and wrong semantic links are candidates only', () => {
  for (const [label, title] of [[prose, 'flag flag'], [{ ...prose, anchors: [exact] }, '...'],
    [prose, 'flag prevents unrelated token exchange']]) {
    const s = score([label], [finding('F', title)]);
    assert.equal(s.found, 1);
    assert.equal(s.details.expected[0].match_confidence, 'approx_candidate');
    assert.equal(s.details.findings[0].adjudication, 'PENDING_HUMAN');
    assert.equal(aggregate([s]).confidence_breakdown.approx_candidate, 1);
  }
});

test('human decisions bind only the specified finding and label', () => {
  const s = score([exact, prose], [finding('A', 'flag'), finding('B', 'flag')], {
    adjudications: [{ finding_id: 'A', verdict: 'TP', label_ids: ['M1'], reviewer: 'fixture' }],
  });
  const [e, m] = s.details.expected;
  assert.equal(e.match_confidence, 'exact_line');
  assert.deepEqual(m.match_confidence_by, { A: 'human_confirmed', B: 'approx_candidate' });
  assert.equal(m.match_confidence, 'human_confirmed');
  assert.equal(s.tp, 2);
  assert.deepEqual(aggregate([s]).confidence_breakdown, { human_confirmed: 1, exact_line: 1, approx_candidate: 0 });
  const anchorOnly = { ...exact, lines: [50, 50], anchors: [exact] };
  assert.equal(score([anchorOnly], [finding('F', '...')]).details.expected[0].match_confidence, 'approx_candidate');
  assert.equal(score([exact], [finding('F', 'near', 13)]).details.expected[0].match_confidence, 'approx_candidate');
  assert.equal(score([exact], [finding('F', 'far', 14)]).details.expected[0].match_confidence, null);
});

test('dispute leaves historical FAR intact, only explicit FP counts as confirmed', () => {
  const overlays = { demo: { status: 'disputed_clean', reason: 'uncertain', provenance: 'a.js:10' } };
  const run = opts => aggregate([score([], [finding('F', 'x')], opts, true)]);
  const t = run({ overlays });
  assert.deepEqual([t.clean_cases, t.clean_false_alarms, t.clean_false_alarm_rate], [1, 1, 1]);
  assert.deepEqual([t.clean_disputed_cases, t.clean_disputed_alarms, t.clean_confirmed_fp_alarms], [1, 1, 0]);
  assert.equal(run({ overlays: {} }).clean_confirmed_fp_alarms, 0);
  assert.equal(run({ adjudications: [{ finding_id: 'F', verdict: 'FP', reviewer: 'fixture' }] }).clean_confirmed_fp_alarms, 1);
});

test('calibration joins the historical matrix by case, reads rebuttals, protects inputs', () => {
  const { buildReport, main } = require('../scripts/quality/calibrate-run');
  const root = path.join(tmp, 'run');
  const cases = ['demo', 'control'].map((id, i) => {
    const run_dir = 'cases/' + id;
    const review = path.join(root, run_dir, 'review');
    const rev = path.join(review, 'revisions', 'ctx');
    const f = finding('F', 'flag exchange');
    f.evidence[0].end_line = 21;
    const pointer = { context_id: 'ctx', context_digest: 'd' };
    write(path.join(review, 'context.json'), pointer);
    write(path.join(rev, 'validation.json'), { ...pointer, jobs: [{ status: 'EXECUTED_PASS', role: 'technical', unit_id: 'T1' }],
      findings: [{ id: 'F', votes: 2, trust_tier: 'SINGLE_PASS', rebuttal_from: 'F' }] });
    write(path.join(rev, 'packets/technical/T1.json'), { context_digest: 'd', role: 'technical', unit_id: 'T1', findings: [f] });
    write(path.join(rev, 'rebuttals/F.json'), { context_digest: 'd', finding_id: 'F', verdict: 'stands' });
    return { id, run_dir, clean: !!i, status: 'EXECUTED_PASS', clean_false_alarms: i,
      details: { findings: [f], expected: i ? [] : [{ ...prose, by: ['F'] }] } };
  });
  write(path.join(root, 'scorecard.json'), { id: 'run', cases });
  const r = buildReport(root);
  assert.equal(r.findings.length, 2);
  assert.equal(r.labels.length, 1);
  assert.equal(r.findings[0].links[0].suspicious_link, true);
  assert.equal(r.findings[0].links[0].match_confidence, 'approx_candidate');
  assert.equal(r.findings[1].links[0].matched, false);
  assert.equal(r.findings[0].rebuttal, 'stands');
  assert.equal(r.pending, 2);
  assert.deepEqual(r.findings[0].links[0].reasons, ['approx', 'broad_span', 'low_overlap']);
  const human = { run_id: 'run', scorecard_sha256: r.manifest.scorecard_sha256, rows: [
    { case_id: 'demo', repeat: 1, finding_id: 'F', reviewer: 'fixture', verdict: 'TP', label_ids: ['M1'] },
  ] };
  const judged = buildReport(root, human);
  assert.equal(judged.findings[0].links[0].match_confidence, 'human_confirmed');
  assert.equal(judged.findings[1].adjudication, 'PENDING_HUMAN');
  assert.throws(() => buildReport(root, { ...human, scorecard_sha256: 'stale' }), /Invalid adjudication/);
  assert.throws(() => buildReport(root, { ...human, rows: [...human.rows, ...human.rows] }), /duplicate/);
  assert.equal(r.clean[0].confirmed_clean_fp, 0);
  assert.throws(() => main(['--run', root, '--out', path.join(root, 'new.md')]), /inside/);
  const out = path.join(tmp, 'out.md');
  main(['--run', root, '--out', out, '--json', out + '.json']);
  assert.match(fs.readFileSync(out, 'utf8'), /PENDING_HUMAN/);
  assert.deepEqual(JSON.parse(fs.readFileSync(out + '.json')), r);
});
