'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { RUNS } = require('./runs');
const { ensureDir, writeJsonAtomic, readJson, sha256Value } = require('./util');

const newId = () => crypto.randomBytes(16).toString('hex');
const validId = id => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);

function directory(runs, group, id) {
  if (!validId(id)) throw Error('Invalid repository review ID');
  const dir = path.join(runs, group, id);
  if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) throw Error('Invalid repository review directory');
  return dir;
}

const repositoryDir = (id, runs = RUNS) => directory(runs, 'repositories', id);

// Browser previews are separate jobs. Their snapshots contain file metadata
// only. The CLI checks the scope digest again before any worker is started.
function savePreview(id, preview, runs = RUNS) {
  const dir = directory(runs, 'repository-previews', id);
  ensureDir(path.dirname(dir));
  fs.mkdirSync(dir, {mode:0o700});
  writeJsonAtomic(path.join(dir,'preview.json'), { ...preview, id });
}

function readPreview(id, runs = RUNS) {
  const doc = readJson(path.join(directory(runs,'repository-previews',id),'preview.json'));
  if (doc.id !== id || doc.status !== 'PLANNED') throw Error('Invalid repository preview');
  return doc;
}

function describe(report) {
  const { kind, id, project, sha, ref, scope_digest, exclude, status, coverage, usage, context_id, started_at, finished_at } = report;
  return { kind, id, project, sha, ref, scope_digest, exclude, status, coverage, usage, context_id, started_at, finished_at,
    model:report.model, judge:report.judge, effort:report.effort, executor:report.executor,
    evidence_mode:report.evidence_mode || 'literal', evidence_version:report.evidence_version || 0,
    finding_count:report.findings.length, gap_count:report.gaps.length, pending_claims:report.pending_claims,
    report_digest:sha256Value(report) };
}

function saveReport(report, runs = RUNS) {
  const dir = repositoryDir(report.id, runs);
  writeJsonAtomic(path.join(dir,'report.json'),report);
  writeJsonAtomic(path.join(dir,'summary.json'),describe(report));
}

function readReport(id, runs = RUNS) {
  const dir = repositoryDir(id,runs);
  if (fs.existsSync(path.join(dir,'invalidated.json'))) throw Error('Invalidated repository review');
  const report = readJson(path.join(dir,'report.json'));
  const entry = readJson(path.join(dir,'summary.json'));
  if (report.id !== id || sha256Value(report) !== entry.report_digest) throw Error('Repository report changed');
  return report;
}

// Old report digests cover a counter which treated a stalled turn as free.
// Correct only the read projection, using the exact prefix of that report.
// A continuation may already have added other receipts.
function readDisplayReport(id, runs = RUNS) {
  const report = readReport(id,runs);
  if (report.usage.by_status) return report;
  try {
    if (!/^[0-9a-f]{16}$/.test(report.context_id)) throw Error();
    const dir = repositoryDir(id,runs);
    const all = readJson(path.join(dir,'review','revisions',report.context_id,'receipts.json'));
    const prefix = Object.fromEntries(Object.entries(report.receipt_counts).map(([key,n])=>[key,all[key].slice(0,n)]));
    if (sha256Value(prefix)!==report.receipts_sha256) throw Error();
    const jobs = new Set(report.checks.map(c=>'repository/'+c.unit+'.json'));
    for (const f of report.findings) jobs.add('repository/'+f.id.split('-')[0]+'-assessment.json');
    const usage = require('./repository-report').repositoryUsage(prefix,[...jobs]);
    return {...report,usage,usage_source:'verified_receipts'};
  } catch {
    return {...report,usage:{...report.usage,missing:null},usage_source:'unverified'};
  }
}

function history(runs = RUNS) {
  const parent = path.join(runs,'repositories');
  if (!fs.existsSync(parent)) return [];
  const rows = [];
  for (const id of fs.readdirSync(parent).filter(validId)) {
    try {
      const dir = repositoryDir(id,runs);
      const entry = readJson(path.join(dir,'summary.json'));
      if (entry.id !== id) continue;
      if (fs.existsSync(path.join(dir,'invalidated.json'))) entry.status = 'INVALIDATED';
      rows.push(entry);
    } catch { /* A run without a committed summary has no result to open. */ }
  }
  return rows.sort((a,b) => String(b.finished_at).localeCompare(String(a.finished_at)));
}

module.exports = { newId, validId, repositoryDir, savePreview, readPreview, describe, saveReport, readReport, readDisplayReport, history };
