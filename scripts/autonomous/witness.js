'use strict';

// Read-only comparison against separately collected observations. This module
// never loads a checkout, runs an example, or changes the original verdict.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {sha256, sha256Value} = require('../../src/lib/util');
const {uniqueKeys} = require('../../src/lib/json-recovery');

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const unknown = {impact:'UNKNOWN', assessment:'UNKNOWN', behavior:'UNKNOWN'};
const key = values => JSON.stringify(values);

function observations(data) {
  assert(data.version === 1 && [data.sourceHash,data.oracleHash,data.runnerHash,data.quoteHash].every(digest));
  assert(typeof data.path === 'string' && data.path && Number.isSafeInteger(data.line) && data.line > 0);
  assert(typeof data.symbol === 'string' && /^[A-Za-z_][A-Za-z_0-9]*$/.test(data.symbol));
  assert(Number.isSafeInteger(data.arity) && data.arity > 0);
  assert(data.notation === 'call' || (data.notation === 'half-open-pairs' && data.arity === 4));
  assert(Array.isArray(data.runs));
  const ids = new Set();
  return data.runs.map(run => {
    assert(typeof run.id === 'string' && run.id.trim() && !ids.has(run.id));
    ids.add(run.id);
    const rows = new Map();
    assert(Array.isArray(run.rows));
    for (const row of run.rows) {
      assert(Array.isArray(row.args) && row.args.length === data.arity && row.args.every(Number.isSafeInteger));
      assert(typeof row.actual === 'boolean' && typeof row.expected === 'boolean');
      const id = key(row.args);
      assert(!rows.has(id));
      rows.set(id,row);
    }
    return rows;
  });
}

function inputs(text, data) {
  if (typeof text !== 'string') return [];
  const clean = text.replaceAll('\x60','').replace(/\(for example (?=\[)/gi,' ');
  const names = [...clean.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)];
  const calls = [...clean.matchAll(/\b([A-Za-z_]\w*)\s*\(([^()]*)\)/g)];
  // In prose an opening parenthesis can also introduce an example.
  if (names.filter(m => m[1] === data.symbol).length !== calls.filter(m => m[1] === data.symbol).length) return [];
  const args = [];
  for (const match of calls) {
    if (match[1] !== data.symbol || /[.$]/.test(clean[match.index-1] || '')) return [];
    const parts = match[2].split(',').map(s => s.trim());
    if (parts.length !== data.arity || !parts.every(s => /^-?(?:0|[1-9]\d*)$/.test(s))) return [];
    args.push(parts.map(Number));
  }
  if (data.notation === 'half-open-pairs') {
    const pairs = [...clean.matchAll(/\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\)\s+and\s+\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\)/gi)];
    if (pairs.length) {
      if (pairs.length !== 1 || !new RegExp('\\b'+data.symbol+'\\b').test(clean)) return [];
      const tuple = pairs[0].slice(1).map(Number);
      if (args.length && key(args) !== key([tuple])) return [];
      if (!args.length) args.push(tuple);
    }
  }
  return args.length <= 2 && args.every(v => v.every(Number.isSafeInteger)) ? args : [];
}

// Match explicit descriptions of actual returns only. Never treat a verdict,
// a requested fix, a conditional, or an expected value as an observation.
function claims(text, args) {
  if (typeof text !== 'string') return [];
  const s = text.replaceAll('\x60','').trim().replace(/^For the stated calls,\s+/i,'');
  if (/\b(?:if|would|could|might|should|unless|or|possibly|sometimes|instead)\b/i.test(s) ||
      (s.match(/\breturns\b/ig) || []).length !== 1) return [];
  if (args.length === 2) {
    const pair = /^The first call returns (true|false) and the second (true|false)(?:[.,]|$)/i.exec(s);
    if (pair) return pair.slice(1).map(x => x.toLowerCase() === 'true');
    const both = /^The (?:implementation|method) returns (true|false) in both orders(?:[.,:]|$)/i.exec(s);
    const half = args[0].length / 2;
    if (both && Number.isInteger(half) && key(args[1]) === key([...args[0].slice(half),...args[0].slice(0,half)])) {
      return Array(2).fill(both[1].toLowerCase() === 'true');
    }
    return [];
  }
  const m = /^(?:[^.,!?]+, but )?(?:the (?:method|implementation) )?returns (true|false)(?=$|[.,]| even though\b)/i.exec(s);
  return m ? [m[1].toLowerCase() === 'true'] : [];
}

function checkExample(args, runs, impact, assessment) {
  const rows = runs.map(r => r.get(key(args)));
  const first = rows[0];
  if (rows.length < 3 || !first || rows.some(r => !r || r.actual !== first.actual || r.expected !== first.expected)) {
    return {args,...unknown};
  }
  const compare = v => v === undefined ? 'UNKNOWN' : v === first.actual ? 'MATCH' : 'CONTRADICTED';
  return {args, actual:first.actual, expected:first.expected, impact:compare(impact), assessment:compare(assessment),
    behavior:first.actual === first.expected ? 'AS_EXPECTED' : 'DIFFERS'};
}

function inspect(report, data, expectedHash) {
  assert(digest(expectedHash) && sha256Value(data) === expectedHash, 'Observation digest mismatch');
  assert(report.kind === 'repository' && Array.isArray(report.findings) &&
    data.reportHash === sha256Value(report), 'Report mismatch');
  assert(typeof report.sha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(report.sha) &&
    report.sha === data.revision, 'Revision mismatch');
  const runs = observations(data);
  const findings = report.findings.map(f => {
    const bound = f.evidence.some(e => e.path === data.path && e.line === data.line &&
      typeof e.quote === 'string' && sha256(e.quote) === data.quoteHash);
    const args = bound ? inputs(f.trigger,data) : [];
    const impact = claims(f.impact,args);
    const assessment = claims(f.assessment?.reason,args);
    const examples = args.map((v,i) => checkExample(v,runs,impact[i],assessment[i]));
    return {id:f.id, verdict:f.assessment?.verdict ?? null, examples,
      status:examples.length && examples.every(e => e.impact !== 'UNKNOWN') ? 'COMPARED' : 'UNKNOWN'};
  });
  return {reportHash:data.reportHash,observationHash:expectedHash,revision:report.sha,reviewStatus:report.status,
    runs:runs.length, symbol:data.symbol,
    status:findings.length && findings.every(f => f.status === 'COMPARED') ? 'COMPARED' : 'UNKNOWN',
    findings,release:false};
}

function markdown(result) {
  const lines = ['# Đối chiếu ví dụ thực thi', '',
    'Revision `'+result.revision+'` · '+result.runs+' lượt quan sát · '+result.status,
    '', 'Chỉ so sánh với bảng quan sát do người chạy cung cấp. Giữ nguyên quyết định review.',
    '', '| Phát hiện | Ví dụ | Thực tế | Oracle | Nhận định | Phản biện | Hành vi |',
    '|---|---|---|---|---|---|---|'];
  for (const [index,f] of result.findings.entries()) {
    const id = typeof f.id === 'string' && /^[A-Za-z0-9-]+$/.test(f.id) ? f.id : String(index+1);
    if (!f.examples.length) lines.push('| '+id+' | — | — | — | UNKNOWN | UNKNOWN | UNKNOWN |');
    for (const e of f.examples) lines.push('| '+[id, '`'+result.symbol+'('+e.args.join(', ')+')`',
      e.actual ?? '—',e.expected ?? '—',e.impact,e.assessment,e.behavior].join(' | ')+' |');
  }
  if (!result.findings.length) lines.push('', 'Không có phát hiện được nhận để đối chiếu.');
  lines.push('', 'MATCH và CONTRADICTED so lời mô tả với kết quả chạy. DIFFERS nghĩa là kết quả chạy khác oracle.',
    '', 'Hash báo cáo `'+result.reportHash+'`', '', 'Hash quan sát `'+result.observationHash+'`');
  return lines.join('\n');
}

function read(file) {
  const body = fs.readFileSync(file,'utf8');
  assert(uniqueKeys(body.trim()),'Invalid or ambiguous JSON');
  return JSON.parse(body);
}

if (require.main === module) {
  const [reportFile, dataFile, hash, format] = process.argv.slice(2);
  assert(!format || format === '--markdown');
  const result = inspect(read(reportFile), read(dataFile), hash);
  console.log(format ? markdown(result) : JSON.stringify(result,null,2));
  if (result.status === 'UNKNOWN' || result.reviewStatus !== 'EXECUTED_PASS' ||
      result.findings.some(f => f.examples.some(e =>
        e.impact !== 'MATCH' || e.assessment !== 'MATCH'))) process.exitCode = 2;
}
module.exports = {inspect,markdown};
