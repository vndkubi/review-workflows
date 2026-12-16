'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { labelsDigest } = require('../src/lib/eval');
const { buildReport } = require('../scripts/quality/calibrate-run');
const { packet, exportPacket, report, bounds } = require('../scripts/quality/blind-audit');
const { acquireWriterLock } = require('../scripts/adjudicate');

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-n1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const read = file => JSON.parse(fs.readFileSync(file));
function write(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj));
}

// File descriptors also work on Windows hosts that deny child-process pipes.
function cli(root, script, args = [], input = '', status = 0) {
  const stdin = path.join(root, 'stdin'), stdout = path.join(root, 'stdout');
  fs.writeFileSync(stdin, input);
  const fds = [fs.openSync(stdin, 'r'), fs.openSync(stdout, 'w')];
  try {
    const res = spawnSync(process.execPath, [path.resolve(__dirname, script), ...args],
      { stdio: [...fds, fds[1]], windowsHide: true, timeout: 10000 });
    const output = fs.readFileSync(stdout, 'utf8');
    assert.equal(res.status, status, String(res.error || output));
    return output;
  } finally {
    fds.forEach(fd => fs.closeSync(fd));
  }
}

test('A1–A4 Java stdout boundary and worker cleanup', async t => {
  const root = tmp(t);
  const start = performance.now();
  const r = JSON.parse(cli(root, 'fixtures/p5-n1-java-stdout.js'));
  const ms = performance.now() - start;
  t.diagnostic('Worker ms ' + ms.toFixed(1));
  // Guard against a real JDK run while allowing for parallel CI load on Windows.
  assert(ms < 10000);
  assert(!fs.existsSync(r.root));
  assert.match(r.A2.error, /Cannot create a string/);
  assert.equal(r.A3.engine, 'structural');
  assert.equal(r.A3.scanned, 1);
  assert.match(r.A3.ast_error, /Cannot create a string/);
  assert.equal(r.A3.error, undefined);
  for (const observed of [r.A2, r.A3]) {
    assert.equal(observed.escaped, false);
    assert.equal(observed.runtime_cleaned_temp, true);
  }
  assert.deepEqual(r.A4, { escaped: false, runtime_cleaned_temp: true, error: 'ENOBUFS' });
  await t.test('A1 real spawnSync overflows maxBuffer', { skip: r.A1 === 'EPERM' && 'Host denied spawnSync pipe' },
    () => assert.equal(r.A1, 'ENOBUFS'));
});

const pair = ['left-arm', 'right-arm'];
function fixture(t) {
  const root = tmp(t), out = path.join(root, 'audit');
  function run(id, graph, clean = false) {
    const dir = path.join(root, 'runs', id);
    const cases = [];
    function execution(caseId, edges, names, repeat) {
      const definition = { id: caseId, clean: !edges.length, expected: edges.map((_, i) =>
        ({ id: 'secret-label-' + i, path: 'Tiny.java', lines: [1, 2], prose: 'Oracle text ' + i })) };
      write(path.join(root, 'cases', caseId + '.json'), definition);
      const findings = names.map(name => ({ id: name, severity: 'P2', title: 'Null dereference',
        asis: 'Null allowed', tobe: 'Check input', impact: 'Crash', votes: 17, model: 'secret-model',
        evidence: [{ kind: 'code', path: 'Tiny.java', start_line: 1, end_line: 1, quote: 'a.b();',
          config: 'secret-config', extra: { votes: 1 } }] }));
      const run_dir = caseId + '-' + repeat;
      const review = path.join(dir, run_dir, 'review'), rev = path.join(review, 'revisions', 'ctx');
      const pointer = { context_id: 'ctx', context_digest: 'secret-' + id };
      const job = { unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS' };
      write(path.join(review, 'context.json'), pointer);
      write(path.join(rev, 'validation.json'), { ...pointer, jobs: [job], findings });
      write(path.join(rev, 'packets/technical/T1.json'), { ...job, ...pointer, findings });
      cases.push({ id: caseId, run_dir, repeat, clean: definition.clean, clean_false_alarms: definition.clean ? 1 : 0,
        inputs: { labels_sha256: labelsDigest(definition) }, status: 'EXECUTED_PASS',
        details: { findings, expected: edges.map((by, i) => ({ id: definition.expected[i].id, by })) } });
    }
    execution('secret-case', graph, ['alpha', 'beta', 'gamma', 'extra'], 1);
    if (clean) execution('secret-clean', [], ['alpha'], 2);
    write(path.join(dir, 'scorecard.json'), { id, cases });
    return dir;
  }
  const both = ['alpha', 'beta'];
  const dirs = [run('base-arm', [both, [], [], []], true), run(pair[0], [both, both, [], []]),
    run(pair[1], [['alpha'], ['beta'], ['beta'], []])];
  const file = name => path.join(out, name);
  const create = (options = {}) => exportPacket(dirs, out, { pair, seed: 'fixed', ...options });
  return { root, dirs, out, file, create };
}

test('unique historical hits, tie, reversal, seeded stratified controls, clean case and recursive blindness', t => {
  const { dirs, out, file, create } = fixture(t);
  const key = create();
  assert.equal(key.items.length, 13);
  assert.equal(key.comparison.delta, 1);
  assert.deepEqual(key.items.filter(r => r.priority).map(r => [r.run_id, r.finding_id, r.loss]).sort(),
    [[pair[1], 'alpha', 1], [pair[1], 'beta', 2]]);
  assert.equal(packet(dirs.slice(1)).key.comparison.delta, 1);
  assert.equal(packet([dirs[0]]).key.comparison, null);
  const options = { pair, seed: 'fixed', controls: 3 };
  const sample = packet(dirs, options);
  assert.deepEqual(sample, packet(dirs, options));
  assert.equal(sample.items.length, 5);
  assert.equal(sample.key.items.filter(r => r.priority).length, 2);
  assert.equal(new Set(sample.key.items.filter(r => !r.priority).map(r => r.run_id + r.case_id)).size, 3);
  assert.equal(new Set(sample.items.map(r => r.blind_id)).size, 5);
  const items = read(file('blind/items.json'));
  const forbidden = /\b(run|run_id|config|model|finding_id|by|near|matched|confidence|priority|loss|votes|alpha|beta|gamma|extra|secret|arm)\b/i;
  function scan(obj) {
    if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) {
      assert.doesNotMatch(k, forbidden);
      scan(v);
    } else assert.doesNotMatch(String(obj), forbidden);
  }
  scan(items);
  assert.equal(items.filter(i => i.candidates.length === 4).length, 12);
  assert.equal(items.filter(i => !i.candidates.length).length, 1);
  assert.throws(() => create(), /exists/);
  for (const dir of [dirs[0], __dirname]) assert.throws(() => exportPacket(dirs, path.join(dir, 'invalid-audit')), /inside/);
  assert.throws(() => packet([dirs[0], dirs[0]]), /duplicate/);
  assert.equal(report(dirs, out).runs[0].cleanSummary.clean_cases, 1);
});

test('replay rejects every tuple mutation, swapped identities and links, duplicate, stale bytes and missing digest', t => {
  const { dirs, out, file, create } = fixture(t);
  const key = create();
  const verify = () => report(dirs, out);
  for (const field of ['run_id', 'scorecard_sha256', 'labels_sha256', 'case_id', 'repeat', 'finding_id',
    'finding_sha256', 'packet_sha256', 'context_digest', 'blind_id']) {
    const copy = structuredClone(key);
    copy.items[0][field] = field === 'repeat' ? 99 : 'wrong';
    write(file('private/key.json'), copy);
    assert.throws(verify, /Stale/, field);
  }
  for (const change of [a => a.push(a[0]), a => { [a[0], a[1]] = [a[1], a[0]]; },
    a => a.find(x => x.candidates.length).candidates.reverse()]) {
    const copy = structuredClone(key);
    change(copy.items);
    write(file('private/key.json'), copy);
    assert.throws(verify, /Stale/);
  }
  write(file('private/key.json'), key);
  const bytes = fs.readFileSync(file('blind/items.json'));
  fs.appendFileSync(file('blind/items.json'), ' ');
  assert.throws(verify, /Stale/);
  fs.writeFileSync(file('blind/items.json'), bytes);
  const row = key.items.find(r => r.candidates.length);
  const d = { blind_id: row.blind_id, finding_verdict: 'FP', reason: 'test' };
  const labels = read(file('blind/labels.json'));
  for (const rows of [[d, d], [{ ...d, finding_verdict: 'MAYBE' }]]) {
    write(file('blind/labels.json'), { ...labels, rows });
    assert.throws(verify, /Invalid/);
  }
  write(file('blind/labels.json'), { ...labels, rows: [d] });
  const link = { blind_id: row.blind_id, candidate_id: row.candidates[0].candidate_id, label_link_verdict: 'CONFIRMED_LINK', reason: '' };
  for (const rows of [[link], [link, link], [{ ...link, label_link_verdict: 'YES' }], [{ ...link, blind_id: 'other' }]]) {
    write(file('blind/link-decisions.json'), { ...labels, rows });
    assert.throws(verify, /Invalid|Contradiction/);
  }
  write(file('blind/link-decisions.json'), labels);
  verify();
  const card = path.join(dirs[0], 'scorecard.json');
  const c = read(card);
  delete c.cases[1].inputs.labels_sha256;
  write(card, c);
  assert.throws(verify, /digest/);
});

test('separate truth and linkage, deduplicate labels, project historical links only', t => {
  const { dirs, out, file, create } = fixture(t);
  const key = create();
  const labels = read(file('blind/labels.json')), links = read(file('blind/link-decisions.json'));
  for (const r of key.items) {
    const { blind_id, finding_id } = r;
    const finding_verdict = r.repeat === 2 || finding_id === 'gamma' ? 'FP' : finding_id === 'extra' ? 'UNKNOWN' : 'TP';
    labels.rows.push({ blind_id, finding_verdict, reason: 'review' });
    for (const c of r.candidates) {
      const verdict = ['CONFIRMED_LINK', 'WRONG_LABEL', 'INSUFFICIENT_ORACLE', 'CONFIRMED_LINK'][Number(c.label_id.at(-1))];
      links.rows.push({ blind_id, candidate_id: c.candidate_id, reason: 'oracle',
        label_link_verdict: finding_verdict === 'TP' ? verdict : 'UNKNOWN' });
    }
  }
  write(file('blind/labels.json'), labels);
  write(file('blind/link-decisions.json'), links);
  const r = report(dirs, out, 'judge');
  assert.equal(r.runs[0].cleanSummary.clean_confirmed_fp_alarms, 1);
  assert.equal(read(file('private/decisions.json')).rows.length, 13);
  for (const [i, run] of r.runs.entries()) {
    assert.equal(run.human_confirmed_hits, 2);
    assert.equal(run.confirmed_historical_hits, 1);
    assert.equal(run.confirmed_near_miss_hits, 1);
    assert.equal(run.unresolved_possible_hits, 2);
    assert.equal(run.pending, 1);
    const projected = buildReport(dirs[i], run.projection);
    assert.equal(projected.pending, 1);
    for (const d of run.projection.rows) {
      assert.deepEqual(d.label_ids, d.verdict === 'TP' && (i !== 2 || d.finding_id === 'alpha') ? ['secret-label-0'] : []);
    }
  }
  assert.equal(r.comparison.conclusion, 'INCONCLUSIVE');
});

test('bounds include unsampled findings even after all sampled findings are rejected', t => {
  const { dirs, out, file, create } = fixture(t);
  const key = create({ controls: 0 });
  const data = read(file('blind/labels.json'));
  data.rows = key.items.map(({ blind_id }) => ({ blind_id, finding_verdict: 'FP', reason: 'invalid' }));
  write(file('blind/labels.json'), data);
  const r = report(dirs, out);
  assert.deepEqual(r.comparison, { ...key.comparison, delta_min: -4, delta_max: 4, conclusion: 'INCONCLUSIVE' });
  const low = { lower: 0, upper: 1 }, high = { lower: 2, upper: 3 }, exact = { lower: 1, upper: 1 };
  assert.equal(bounds(low, high).conclusion, 'RIGHT_WINS');
  assert.equal(bounds(high, low).conclusion, 'LEFT_WINS');
  assert.equal(bounds(exact, exact).conclusion, 'TIE');
  assert.equal(bounds(low, exact).conclusion, 'INCONCLUSIVE');
});

test('CLI export --all, status without key, phase isolation, locking, skip, resume and report', t => {
  const { root, dirs, out, file } = fixture(t);
  const script = '../scripts/quality/blind-audit.js';
  const runs = dirs.flatMap(d => ['--run', d]);
  cli(root, script, ['export', ...runs, '--pair', ...pair, '--all', '--out', out]);
  const key = read(file('private/key.json'));
  write(file('private/key.json'), null);
  const judge = (args, input, status) => cli(root, '../scripts/adjudicate.js', ['--input', file('blind'), ...args], input, status);
  const lock = acquireWriterLock(file('blind'));
  try { assert.match(judge(['--phase', 'finding'], '', 1), /lock/); } finally { lock.release(); }
  const first = judge(['--phase', 'finding'], 's\nt reason\nq\n');
  assert.doesNotMatch(first, /candidate|Oracle text/);
  assert.equal(read(file('blind/labels.json')).rows[0].blind_id, key.items[1].blind_id);
  judge([], 'u\nq\n');
  const shown = judge(['--phase', 'link'], 'c proof\nq\n');
  assert.match(shown, /candidate_id/);
  assert.doesNotMatch(shown, /matched|near|secret-label/);
  judge(['--phase', 'link'], 'i\nw\nu\nq\n');
  const progress = JSON.parse(judge(['--status']));
  assert.equal(progress.finding.decided, 2);
  assert.equal(progress.link.decided, 4);
  write(file('private/key.json'), key);
  cli(root, script, ['report', ...runs, '--input', out, '--json', file('summary.json'), '--out', file('summary.md')]);
  assert.equal(read(file('summary.json')).runs.length, 3);
  assert.match(fs.readFileSync(file('summary.md'), 'utf8'), /INCONCLUSIVE/);
});

test('complete decisions resolve both directions and tie, insufficient oracle leaves one possible hit', t => {
  const { dirs, out, file, create } = fixture(t);
  const key = create();
  const labels = read(file('blind/labels.json'));
  const links = read(file('blind/link-decisions.json'));
  for (const r of key.items) {
    labels.rows.push({ blind_id: r.blind_id, finding_verdict: 'TP', reason: 'valid' });
    for (const c of r.candidates) links.rows.push({ blind_id: r.blind_id, candidate_id: c.candidate_id,
      label_link_verdict: 'WRONG_LABEL', reason: 'different cause' });
  }
  write(file('blind/labels.json'), labels);
  function decide(arm, verdict) {
    const row = key.items.find(x => x.run_id === arm && x.finding_id === 'alpha');
    links.rows.find(x => x.blind_id === row.blind_id).label_link_verdict = verdict;
    write(file('blind/link-decisions.json'), links);
    return report([...dirs].reverse(), out).comparison;
  }
  assert.equal(decide(pair[0], 'WRONG_LABEL').conclusion, 'TIE');
  assert.deepEqual(decide(pair[0], 'INSUFFICIENT_ORACLE'), { ...key.comparison, delta_min: -1, delta_max: 0, conclusion: 'INCONCLUSIVE' });
  assert.equal(decide(pair[0], 'CONFIRMED_LINK').conclusion, 'LEFT_WINS');
  assert.equal(decide(pair[1], 'CONFIRMED_LINK').conclusion, 'TIE');
  assert.equal(decide(pair[0], 'WRONG_LABEL').conclusion, 'RIGHT_WINS');
});

test('CLI controls keep both priorities and detect drift in an unsampled source packet or case', t => {
  const { root, dirs, file, out } = fixture(t);
  cli(root, '../scripts/quality/blind-audit.js', ['export', ...dirs.flatMap(d => ['--run', d]),
    '--pair', ...pair, '--controls', '0', '--seed', 'audit', '--out', out]);
  const key = read(file('private/key.json'));
  assert.equal(key.items.length, 2);
  assert(key.items.every(r => r.priority));
  const source = path.join(dirs[0], 'secret-case-1/review/revisions/ctx/packets/technical/T1.json');
  const bytes = fs.readFileSync(source);
  fs.appendFileSync(source, ' ');
  assert.throws(() => report(dirs, out), /Stale/);
  fs.writeFileSync(source, bytes);
  const oracle = path.join(root, 'cases/secret-case.json');
  const c = read(oracle);
  c.expected[0].prose = 'new definition';
  write(oracle, c);
  assert.throws(() => report(dirs, out), /digest/);
});

test('legacy items without candidates retain batch status and never read the private key', t => {
  const root = tmp(t);
  write(path.join(root, 'items.json'), [{ blind_id: 'old' }]);
  write(path.join(root, 'key.json'), null);
  const status = JSON.parse(cli(root, '../scripts/adjudicate.js', ['--input', root, '--batch', 'all', '--status']));
  assert.equal(status.total, 1);
  assert.equal(status.pending, 1);
  assert.equal(status.batch, 'all');
});
