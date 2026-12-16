'use strict';
// export --run DIR ... [--pair LEFT RIGHT] [--controls N | --all] [--seed S] --out DIR
// report --input DIR --run DIR ... [--reviewer NAME] [--out FILE] [--json FILE]
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { parseArgs, isDeepStrictEqual } = require('node:util');
const { sha256Value } = require('../../src/lib/util');
const { hash, inside } = require('../lean/artifacts');
const { artifacts, labelsFor, buildReport } = require('./calibrate-run');
const { loadAudit, writeJsonAtomic, acquireWriterLock } = require('../adjudicate');
const json = x => JSON.stringify(x, null, 2) + '\n';
const check = (ok, msg) => { if (!ok) throw Error(msg); };
const unique = ids => new Set(ids).size === ids.length;
const identity = x => JSON.stringify([x.run_id, x.case_id, x.repeat, x.finding_id]);

function readRun(dir) {
  const root = fs.realpathSync(dir);
  const bytes = fs.readFileSync(inside(root, 'scorecard.json'));
  const { id: run_id, cases } = JSON.parse(bytes);
  const scorecard_sha256 = hash(bytes);
  const executions = cases.map(s => {
    const repeat = s.repeat ?? 1;
    check(Number.isSafeInteger(repeat) && repeat > 0 && s.id, 'Invalid execution');
    const labels = labelsFor(root, s, true);
    const entries = s.status === 'NO_RESULT' && !s.details.findings.length ? [] : artifacts(root, s);
    const ids = entries.map(a => a.f.id);
    check(unique(ids) && labels.every(l => Array.isArray(l.by) && unique(l.by) && l.by.every(id => ids.includes(id))),
      'Duplicate finding or invalid historical edge');
    const execution = { run_id, scorecard_sha256, case_id: s.id, repeat, labels_sha256: s.inputs.labels_sha256 };
    const rows = entries.map(({ f, context_digest, packet_sha256 }) => ({
      ...execution, finding_id: f.id, finding_sha256: sha256Value(f), context_digest,
      packet_sha256, loss: labels.filter(l => l.by.length === 1 && l.by[0] === f.id).length,
      priority: false, f, labels,
    }));
    return { ...execution, labels, rows };
  });
  check(run_id && unique(executions.map(identity)), 'Missing run ID or duplicate execution');
  const raw = executions.reduce((n, e) => n + e.labels.filter(l => l.by.length).length, 0);
  return { root, run_id, scorecard_sha256, executions, raw };
}

function sample(rows, n, shuffle) {
  if (n === null) return rows;
  check(Number.isSafeInteger(n) && n >= 0, 'Invalid controls');
  const selected = rows.filter(r => r.priority);
  const groups = new Map();
  for (const r of shuffle(rows.filter(r => !r.priority))) {
    const group = JSON.stringify([r.run_id, r.case_id]);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(r);
  }
  check(n <= rows.length - selected.length, 'Insufficient controls');
  while (n > 0) {
    for (const group of shuffle([...groups.values()].filter(g => g.length))) {
      selected.push(group.pop());
      if (--n === 0) break;
    }
  }
  return selected;
}

function publicFinding(f) {
  const { severity, title, asis, tobe, impact } = f;
  const text = value => value == null || typeof value === 'string';
  check([severity, title, asis, tobe, impact].every(text), 'Invalid public finding text');
  const evidence = f.evidence.map(({ kind, path, start_line, end_line, quote }) => {
    check([kind, path, quote].every(text) && [start_line, end_line].every(n => n == null || Number.isInteger(n)),
      'Invalid public evidence');
    return { kind, path, start_line, end_line, quote };
  });
  return { severity, title, asis, tobe, impact, evidence };
}

// Replay the entire export on import, including omitted controls and shuffled candidate bindings.
function packet(dirs, { seed = randomBytes(32).toString('hex'), controls = null, pair, order } = {}) {
  const runs = dirs.map(readRun);
  if (order) runs.sort((a, b) => order.indexOf(a.run_id) - order.indexOf(b.run_id));
  const ids = runs.map(r => r.run_id);
  check(ids.length && unique(ids) && typeof seed === 'string', 'Missing or duplicate run');
  if (pair === undefined) pair = runs.length === 2 ? ids : null;
  const rows = runs.flatMap(r => r.executions.flatMap(e => e.rows));
  let comparison = null;
  if (pair !== null) {
    check(Array.isArray(pair) && pair.length === 2 && unique(pair) && pair.every(id => ids.includes(id)), 'Invalid pair');
    const [left, right] = pair.map(id => runs[ids.indexOf(id)]);
    const inventory = r => r.executions.filter(e => e.labels.length)
      .map(e => JSON.stringify([e.case_id, e.repeat, e.labels_sha256])).sort();
    check(isDeepStrictEqual(inventory(left), inventory(right)), 'Incomparable expected labels');
    const delta = right.raw - left.raw;
    comparison = { left: pair[0], right: pair[1], delta };
    for (const r of rows) {
      const sign = r.run_id === pair[0] ? 1 : r.run_id === pair[1] ? -1 : 0;
      r.priority = Math.sign(delta + sign * r.loss) !== Math.sign(delta);
    }
  }
  const manifest = runs.map(({ run_id, scorecard_sha256 }) => ({ run_id, scorecard_sha256 }));
  const packet_id = hash(JSON.stringify([seed, controls, comparison, manifest,
    rows.map(r => [r.finding_sha256, r.packet_sha256, r.context_digest])]));
  let counter = 0;
  const token = () => hash(packet_id + '/' + counter++).slice(0, 32);
  function shuffle(list) {
    const a = list.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(parseInt(token().slice(0, 12), 16) / 2 ** 48 * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  const items = [], bindings = [];
  for (const { f, labels, ...binding } of shuffle(sample(rows, controls, shuffle))) {
    const blind_id = token();
    const candidates = [], links = [];
    for (const { id, paths, lines, prose, by } of shuffle(labels)) {
      const candidate_id = token();
      check(Array.isArray(paths) && paths.every(p => typeof p === 'string') &&
        (lines === null || (Array.isArray(lines) && lines.every(Number.isInteger))) &&
        (prose === null || typeof prose === 'string'), 'Invalid public candidate');
      candidates.push({ candidate_id, paths, lines, prose });
      links.push({ candidate_id, label_id: id, relation: by.includes(f.id) ? 'matched' : 'near' });
    }
    items.push({ blind_id, case: hash(packet_id + '/' + binding.case_id).slice(0, 32), ...publicFinding(f), candidates });
    bindings.push({ blind_id, ...binding, candidates: links });
  }
  const key = { schema_version: 1, packet_id, items_sha256: hash(json(items)), comparison, seed, controls,
    runs: manifest, items: bindings };
  return { runs, items, key };
}

function checkDirectory(dir, dirs) {
  const parent = fs.realpathSync(dir);
  for (const root of [path.resolve(__dirname, '../..'), ...dirs]) {
    const rel = path.relative(fs.realpathSync(root), parent);
    check(path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep), 'Output inside repo or run');
  }
}

function outside(file, dirs) {
  checkDirectory(path.dirname(path.resolve(file)), dirs);
  check(!fs.existsSync(file), 'Output already exists');
}

function exportPacket(dirs, out, options) {
  outside(out, dirs);
  const { items, key } = packet(dirs, options);
  fs.mkdirSync(out, { mode: 0o700 });
  for (const sub of ['blind', 'private']) fs.mkdirSync(path.join(out, sub), { mode: 0o700 });
  const write = (file, value) => fs.writeFileSync(path.join(out, file), json(value), { flag: 'wx', mode: 0o600 });
  write('blind/items.json', items);
  write('private/key.json', key);
  for (const file of ['labels', 'link-decisions'])
    write('blind/' + file + '.json', { schema_version: 1, items_sha256: key.items_sha256, rows: [] });
  return key;
}

function summarize(run, decisions, reviewer) {
  const projection = { run_id: run.run_id, scorecard_sha256: run.scorecard_sha256, rows: [] };
  let historical = 0, near = 0, unresolved = 0;
  for (const e of run.executions) {
    const confirmed = new Set(), additional = new Set(), possible = new Set();
    for (const row of e.rows) {
      const d = decisions.get(identity(row));
      const verdict = d?.finding_verdict ?? 'UNKNOWN';
      const label_ids = [];
      for (const l of e.labels) {
        const link = d?.links.find(x => x.label_id === l.id)?.label_link_verdict ?? 'UNKNOWN';
        if (verdict === 'FP' || link === 'WRONG_LABEL') continue;
        if (verdict === 'TP' && link === 'CONFIRMED_LINK') {
          if (l.by.includes(row.finding_id)) {
            confirmed.add(l.id);
            label_ids.push(l.id);
          } else additional.add(l.id);
        } else possible.add(l.id);
      }
      if (verdict !== 'UNKNOWN') projection.rows.push({ case_id: e.case_id, repeat: e.repeat,
        finding_id: row.finding_id, reviewer, verdict, label_ids });
    }
    // A label with both kinds of proof counts once, with historical proof first.
    historical += confirmed.size;
    for (const id of additional) if (!confirmed.has(id)) near++;
    for (const id of possible) if (!confirmed.has(id) && !additional.has(id)) unresolved++;
  }
  const lower = historical + near;
  const { cleanSummary, pending } = buildReport(run.root, projection);
  return { run_id: run.run_id, raw_matcher_hits: run.raw, human_confirmed_hits: lower,
    confirmed_historical_hits: historical, confirmed_near_miss_hits: near,
    unresolved_possible_hits: unresolved, lower, upper: lower + unresolved, pending, cleanSummary, projection };
}

function bounds(left, right) {
  const delta_min = right.lower - left.upper, delta_max = right.upper - left.lower;
  const conclusion = delta_min > 0 ? 'RIGHT_WINS' : delta_max < 0 ? 'LEFT_WINS' :
    delta_min === 0 && delta_max === 0 ? 'TIE' : 'INCONCLUSIVE';
  return { delta_min, delta_max, conclusion };
}

function report(dirs, input, reviewer = 'anonymous') {
  check(reviewer.trim(), 'Missing reviewer');
  const root = fs.realpathSync(input);
  const blind = inside(root, 'blind'), priv = inside(root, 'private');
  checkDirectory(root, dirs);
  checkDirectory(priv, dirs);
  checkDirectory(blind, dirs);
  check(fs.realpathSync(blind) !== fs.realpathSync(priv), 'Mixed blind and private folders');
  const key = JSON.parse(fs.readFileSync(inside(priv, 'key.json')));
  check(Array.isArray(key.runs) && typeof key.seed === 'string', 'Invalid packet manifest');
  const pair = key.comparison ? [key.comparison.left, key.comparison.right] : null;
  const order = key.runs.map(r => r.run_id);
  const { runs, key: expected } = packet(dirs, { seed: key.seed, controls: key.controls, pair, order });
  check(isDeepStrictEqual(key, expected), 'Stale or invalid key, tuple or candidate binding');
  const lock = acquireWriterLock(blind);
  try {
    for (const file of ['items.json', 'labels.json', 'link-decisions.json']) inside(blind, file);
    const audit = loadAudit(blind);
    check(audit.digest === key.items_sha256, 'Stale items digest');
    const rows = key.items.map(({ candidates, priority, loss, ...binding }) => {
      const d = audit.finding.decisions.get(binding.blind_id);
      const links = candidates.map(({ candidate_id, label_id }) => {
        const l = audit.link.decisions.get(candidate_id);
        return { label_id, label_link_verdict: l?.label_link_verdict ?? 'UNKNOWN', reason: l?.reason ?? '' };
      });
      return { ...binding, finding_verdict: d?.finding_verdict ?? 'UNKNOWN', reason: d?.reason ?? '', links };
    });
    const decisions = new Map(rows.map(r => [identity(r), r]));
    const summaries = runs.map(r => summarize(r, decisions, reviewer));
    const comparison = pair && { ...key.comparison, ...bounds(...pair.map(id => summaries.find(s => s.run_id === id))) };
    const meta = { schema_version: 1, packet_id: key.packet_id, items_sha256: audit.digest, reviewer };
    writeJsonAtomic(path.join(priv, 'decisions.json'), { ...meta, rows });
    return { ...meta, runs: summaries, comparison };
  } finally {
    lock.release();
  }
}

function markdown(r) {
  const c = r.comparison;
  return ['# Blind audit', '', 'Packet ' + r.packet_id, '',
    '| Run | Raw | Human | Historical | Near miss | Unresolved | Bounds | Pending findings |',
    '|---|---:|---:|---:|---:|---:|---|---:|',
    ...r.runs.map(s => '| ' + [s.run_id, s.raw_matcher_hits, s.human_confirmed_hits,
      s.confirmed_historical_hits, s.confirmed_near_miss_hits, s.unresolved_possible_hits,
      '[' + s.lower + ', ' + s.upper + ']', s.pending].join(' | ') + ' |'), '',
    ...(c ? [c.right + ' minus ' + c.left + ' (raw ' + c.delta + ')',
      'Δmin = ' + c.delta_min + ', Δmax = ' + c.delta_max + ' **' + c.conclusion + '**', ''] : []),
    'Bounds count unique expected labels per execution, including possible links outside the sample.', ''].join('\n');
}

function main([command, ...args]) {
  check(['export', 'report'].includes(command), 'Expected export or report');
  const exporting = command === 'export';
  const str = { type: 'string' };
  const { values: a, positionals } = parseArgs({ args, allowPositionals: true, options: {
    run: { ...str, multiple: true }, out: str,
    ...(exporting ? { pair: str, controls: str, seed: str, all: { type: 'boolean' } } :
      { input: str, reviewer: str, json: str }),
  } });
  check(a.run?.length && positionals.length === Number(a.pair !== undefined), 'Expected --run DIR and optional --pair LEFT RIGHT');
  if (exporting) {
    check(a.out && !(a.all && a.controls !== undefined) && (a.controls === undefined || /^\d+$/.test(a.controls)), 'Invalid output or controls');
    const pair = a.pair === undefined ? undefined : [a.pair, positionals[0]].map(id => {
      const dir = a.run.find(d => path.resolve(d) === path.resolve(id));
      return dir ? JSON.parse(fs.readFileSync(inside(path.resolve(dir), 'scorecard.json'))).id : id;
    });
    const key = exportPacket(a.run, a.out, { seed: a.seed, pair, controls: a.controls === undefined ? null : Number(a.controls) });
    console.log(json({ packet_id: key.packet_id, selected: key.items.length, priority: key.items.filter(x => x.priority).length }));
  } else {
    check(a.input, 'Expected --input DIR');
    check(!a.out || !a.json || path.resolve(a.out) !== path.resolve(a.json), 'Duplicate output');
    for (const file of [a.out, a.json].filter(Boolean)) outside(file, [...a.run, path.join(a.input, 'blind')]);
    const r = report(a.run, a.input, a.reviewer);
    if (a.out) fs.writeFileSync(a.out, markdown(r), { flag: 'wx' });
    else process.stdout.write(markdown(r));
    if (a.json) fs.writeFileSync(a.json, json(r), { flag: 'wx' });
  }
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { packet, exportPacket, report, bounds, main };
