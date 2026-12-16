'use strict';
// node scripts/quality/calibrate-run.js --run DIR [--out FILE] [--json FILE]
// Optional --adjudications FILE: {run_id, scorecard_sha256, rows:[{case_id,repeat,finding_id,reviewer,verdict,label_ids}]}.
// Supply only human decisions. TP confirms a link only for listed label_ids.
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { sha256Value } = require('../../src/lib/util');
const { inside, hash } = require('../lean/artifacts');
const { cleanOverlay, humanDecisions, matchConfidence, isCleanAlarm, labelsDigest, isScoreEligible } = require('../../src/lib/eval');

const read = (root, file) => JSON.parse(fs.readFileSync(inside(root, file), 'utf8'));
const key = s => s.id + '#' + (s.repeat || 1);
function check(ok, message) {
  if (!ok) throw Error(message);
}

// Use the archived by[] lists, never reassign historical hits against edited labels.
function labelsFor(root, s, strict = false) {
  const file = path.resolve(root, '../../cases', s.id + '.json');
  let source;
  if (s.inputs?.labels_sha256 && fs.existsSync(file)) {
    const c = read(path.resolve(root, '../../cases'), s.id + '.json');
    if (c.id === s.id && labelsDigest(c) === s.inputs.labels_sha256) source = strict ?
      (c.expected || []).filter(l => l.excluded === undefined) : c.expected;
  }
  if (strict) check(source && source.length === s.details.expected.length &&
    new Set(source.map(l => l.id)).size === source.length &&
    source.every(l => l.id && s.details.expected.some(e => e.id === l.id)), 'Unverified labels digest or inventory ' + s.id);
  return s.details.expected.map(e => {
    const original = source?.find(l => l.id === e.id);
    const { id, approx, lines, prose, path: file, paths } = original || e;
    return { case: key(s), id, approx: !!approx, lines: lines || null, prose: prose || null,
      paths: file ? [file] : paths || [], by: e.by, definition: original ? 'digest_verified' : 'scorecard' };
  });
}

function artifacts(root, s) {
  const base = inside(root, s.run_dir);
  const ptr = read(base, 'review/context.json');
  const rev = inside(base, 'review/revisions/' + ptr.context_id);
  const v = read(rev, 'validation.json');
  check(ptr.context_digest && ptr.context_digest === v.context_digest && ptr.context_id === v.context_id,
    'Validation context mismatch ' + s.id);
  const packets = new Map(), digests = new Map();
  for (const job of v.jobs) {
    if (job.status !== 'EXECUTED_PASS') continue;
    const rel = 'packets/' + job.role + '/' + job.unit_id + '.json';
    const bytes = fs.readFileSync(inside(rev, rel));
    const digest = hash(bytes);
    if (v.artifacts?.packets) {
      const ref = v.artifacts.packets.find(a => a.path === rel);
      check(ref?.sha256 === digest, 'Packet digest mismatch ' + rel);
    }
    const p = JSON.parse(bytes);
    check(p.context_digest === ptr.context_digest && p.unit_id === job.unit_id && p.role === job.role, 'Packet mismatch ' + rel);
    for (const f of p.findings) {
      check(!packets.has(f.id), 'Duplicate finding ' + f.id);
      packets.set(f.id, f);
      digests.set(f.id, digest);
    }
  }
  return s.details.findings.map(row => {
    const f = packets.get(row.id);
    const m = v.findings.find(x => x.id === row.id);
    check(f && m && f.title === row.title && f.severity === row.severity, 'Finding mismatch ' + row.id);
    const from = m.rebuttal_from;
    const rep = from ? read(rev, 'rebuttals/' + from + '.json') : null;
    if (rep) check(rep.context_digest === ptr.context_digest && rep.finding_id === from &&
      (!rep.finding_sha256 || (packets.has(from) && rep.finding_sha256 === sha256Value(packets.get(from)))), 'Rebuttal mismatch ' + from);
    return { f, m, rep, context_digest: ptr.context_digest, packet_sha256: digests.get(f.id) };
  });
}

function overlap(f, prose) {
  const tokens = text => new Set(text.toLowerCase().match(/[a-z0-9_]{4,}/g) || []);
  const a = tokens(f.title + ' ' + (f.asis || ''));
  const b = tokens(prose || '');
  if (!b.size) return null;
  return [...a].filter(t => b.has(t)).length / new Set([...a, ...b]).size;
}

function findingRow(s, { f, m, rep }, labels, decision) {
  const code = f.evidence.filter(e => e.kind === 'code');
  const hits = labels.filter(l => l.case === key(s) && l.by.includes(f.id));
  const links = labels.map(l => {
    const base = { case: l.case, label: l.id, matched: hits.includes(l) };
    if (!base.matched) return { ...base, match_confidence: null, suspicious_link: false, reasons: [] };
    const reasons = [];
    const similarity = overlap(f, l.prose);
    if (l.approx) reasons.push('approx');
    if (hits.length > 1 || l.by.length > 1) reasons.push('multi_hit');
    if (code.some(e => e.end_line - e.start_line + 1 > 10)) reasons.push('broad_span');
    if (similarity !== null && similarity < 0.1) reasons.push('low_overlap');
    if (!l.approx && !l.lines) reasons.push('missing_lines');
    const confidence = matchConfidence(f, l, decision);
    if (confidence === 'approx_candidate' && !reasons.length) reasons.push('indirect_match');
    return { ...base, match_confidence: confidence, suspicious_link: !!reasons.length, reasons, overlap: similarity };
  });
  return { case: key(s), id: f.id, title: f.title, severity: f.severity, tier: m.trust_tier ?? null,
    votes: m.votes ?? null, locations: code.map(e => e.path + ':' + e.start_line + '-' + e.end_line),
    rebuttal: rep?.verdict ?? null, rebuttal_from: m.rebuttal_from ?? null,
    adjudication: decision?.verdict || 'PENDING_HUMAN', reviewer: decision?.reviewer ?? null,
    clean_alarm: !!s.clean && isCleanAlarm({ ...f, bucket: m.bucket || (m.suggestion ? 'suggestion' : 'defect'), pre_existing: m.pre_existing }),
    links };
}

function buildReport(dir, human) {
  const root = path.resolve(dir);
  const bytes = fs.readFileSync(inside(root, 'scorecard.json'));
  const card = JSON.parse(bytes);
  const scorecardHash = hash(bytes);
  if (human) check(human.run_id === card.id && human.scorecard_sha256 === scorecardHash && Array.isArray(human.rows), 'Invalid adjudication run');
  const manifest = Object.fromEntries(['id', 'arw_commit', 'tool_sha256', 'model', 'effort', 'config',
    'config_sha256', 'corpus_sha256', 'executor', 'quality_mode', 'assurance_mode'].map(k => [k, card[k] ?? null]));
  manifest.scorecard_sha256 = scorecardHash;
  check(new Set(card.cases.map(key)).size === card.cases.length, 'Duplicate case execution');
  const labels = card.cases.flatMap(s => labelsFor(root, s));
  const findings = [], clean = [];
  let used = 0;
  for (const s of card.cases) {
    const decisions = humanDecisions((human?.rows || []).filter(d => d.case_id === s.id && d.repeat === (s.repeat || 1)));
    const entries = s.status === 'NO_RESULT' && !s.details.findings.length ? [] : artifacts(root, s);
    const rows = entries.map(a => findingRow(s, a, labels, decisions.get(a.f.id)));
    for (const [id, d] of decisions) {
      const row = rows.find(r => r.id === id);
      check(row && (d.label_ids || []).every(label => d.verdict === 'TP' &&
        row.links.some(l => l.matched && l.label === label)), 'Unbound adjudication ' + id);
    }
    used += rows.filter(r => r.reviewer).length;
    findings.push(...rows);
    if (s.clean) {
      const overlay = cleanOverlay(s.id);
      const alarms = rows.filter(r => r.clean_alarm);
      check(alarms.length === s.clean_false_alarms, 'Clean alarm mismatch ' + s.id);
      clean.push({ case: key(s), eligible: isScoreEligible(s) && s.status === 'EXECUTED_PASS' && s.complete !== false,
        raw_clean_alarms: alarms.length, disputed_clean: !!overlay, overlay,
        confirmed_clean_fp: alarms.filter(r => r.adjudication === 'FP').length });
    }
  }
  check(used === (human?.rows.length || 0), 'Unbound adjudication');
  for (const l of labels) for (const id of l.by)
    check(findings.some(f => f.case === l.case && f.id === id), 'Missing visible finding ' + id);
  const pending = findings.filter(f => f.adjudication === 'PENDING_HUMAN').length;
  const allowed = 'Report historical matcher links, raw alarms and explicit human decisions. ' +
    pending + '/' + findings.length + ' findings PENDING_HUMAN.';
  const disallowed = 'Do not infer semantic TP from overlap, confirmed FP from a clean alarm, or population quality from one run.' +
    (pending ? ' Pending decisions prevent a final human precision estimate.' : '');
  const cleanCases = clean.filter(c => c.eligible);
  const cleanSummary = {
    clean_cases: cleanCases.length,
    clean_false_alarms: cleanCases.reduce((n, c) => n + c.raw_clean_alarms, 0),
    clean_false_alarm_rate: card.totals?.clean_false_alarm_rate ?? null,
    clean_disputed_cases: cleanCases.filter(c => c.disputed_clean).length,
    clean_disputed_alarms: cleanCases.reduce((n, c) => n + (c.disputed_clean ? c.raw_clean_alarms : 0), 0),
    clean_confirmed_fp_alarms: cleanCases.reduce((n, c) => n + c.confirmed_clean_fp, 0),
  };
  return { manifest, labels, findings, clean, cleanSummary, pending, allowed, disallowed };
}

function markdown(r) {
  const lines = ['# Calibration', '', '## Provenance', ''];
  const cell = x => String(x ?? '-').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ').replace(/</g, '&lt;');
  const row = values => lines.push('| ' + values.map(cell).join(' | ') + ' |');
  const header = values => { row(values); row(values.map(() => '---')); };
  for (const [k, v] of Object.entries(r.manifest)) lines.push('- ' + k + ' = ' + cell(JSON.stringify(v)));
  lines.push('', '## Visible findings x expected labels', '',
    'Each label column shows match_confidence. A dash means no recorded link. Flags mark suspicious_link for inspection.',
    'Broad spans exceed 10 lines. Low overlap means token Jaccard below 0.10 for title and asis against prose.', '');
  header(['Case', 'Finding', 'Title', 'Severity', 'Tier', 'Votes', 'File:lines', 'Rebuttal', 'Adjudication',
    ...r.labels.map(l => l.case + '/' + l.id)]);
  for (const f of r.findings) row([f.case, f.id, f.title, f.severity, f.tier, f.votes, f.locations.join(', '),
    f.rebuttal, f.adjudication, ...f.links.map(l => l.matched ? l.match_confidence +
      (l.suspicious_link ? ' [' + l.reasons.join(', ') + ']' : '') : '-')]);
  lines.push('', '## Label definitions', '');
  header(['Case', 'Label', 'Source', 'Paths', 'Lines', 'Prose']);
  for (const l of r.labels) row([l.case, l.id, l.definition, l.paths.join(', '), l.lines?.join('-'), l.prose]);
  lines.push('', '## Clean Controls', '', 'Historical FAR = ' + (r.cleanSummary.clean_false_alarm_rate ?? 'unknown') +
    ' across ' + r.cleanSummary.clean_cases + ' eligible controls. Disputed controls remain in the denominator.', '');
  header(['Case', 'Eligible', 'Raw clean alarms', 'disputed_clean', 'confirmed_clean_fp', 'Provenance', 'Reason']);
  for (const c of r.clean) row([c.case, c.eligible, c.raw_clean_alarms, c.disputed_clean, c.confirmed_clean_fp,
    c.overlay?.provenance, c.overlay?.reason]);
  return [...lines, '', '## Allowed vs Disallowed Conclusions', '', 'Allowed. ' + r.allowed, '',
    'Disallowed. ' + r.disallowed, ''].join('\n');
}

function main(args) {
  const options = Object.fromEntries(['run', 'out', 'json', 'adjudications'].map(k => [k, { type: 'string' }]));
  const { values: a } = parseArgs({ args, options });
  check(a.run, 'Usage: calibrate-run.js --run DIR [--out FILE] [--json FILE] [--adjudications FILE]');
  const root = fs.realpathSync(a.run);
  const r = buildReport(root, a.adjudications ? JSON.parse(fs.readFileSync(a.adjudications, 'utf8')) : null);
  for (const file of [a.out, a.json].filter(Boolean)) {
    const rel = path.relative(root, fs.realpathSync(path.dirname(file)));
    check(path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep), 'Output inside run');
    check(!fs.existsSync(file), 'Output already exists ' + file);
  }
  if (a.out) fs.writeFileSync(a.out, markdown(r), { flag: 'wx' });
  else process.stdout.write(markdown(r));
  if (a.json) fs.writeFileSync(a.json, JSON.stringify(r, null, 2) + '\n', { flag: 'wx' });
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { buildReport, markdown, main, labelsFor, artifacts };
