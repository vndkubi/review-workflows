'use strict';
// Zero-token deterministic run knowledge distillation (no model calls).
// Extracts recurring defect hotspots, standing domain rules, result/error codes,
// and resolved architecture call chains from validated PR review runs into
// runs/knowledge/<owner>__<name>.json. Strictly excludes withdrawn findings and
// findings matching rejected memory so false positives never poison future runs.
const fs = require('node:fs');
const path = require('node:path');
const { readJsonIfExists, writeJsonAtomic, ensureDir, nowIso } = require('./util');
const { revisionDir } = require('./freeze');
const { packetRel } = require('./driver');
const memory = require('./memory');

const RESULT_CODE_RE = /\b(?:ERR|ERROR|CODE|STATUS|HTTP|PAY|AUTH|TXN|LEDGER|BILL|ORD|API)_[A-Z0-9_]{2,32}\b/g;

function repoSlug(repo) {
  return String(repo || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '__');
}

function defaultKnowledgeDir() {
  return path.join(require('./runs').RUNS, 'knowledge');
}

function knowledgeFile(repo, knowledgeDir = defaultKnowledgeDir()) {
  const slug = repoSlug(repo);
  return slug ? path.join(knowledgeDir, `${slug}.json`) : null;
}

function loadKnowledge(repo, { knowledgeDir = defaultKnowledgeDir() } = {}) {
  const file = knowledgeFile(repo, knowledgeDir);
  return file ? readJsonIfExists(file, null) : null;
}

function loadStandingFindings(runDir, validation, identity) {
  if (!validation || validation.status === 'INVALIDATED') return [];
  const dir = revisionDir(runDir, validation.context_id);
  const ctx = readJsonIfExists(path.join(dir, 'context.json'), null);
  const findingsById = new Map();
  for (const job of validation.jobs || []) {
    if (job.status !== 'EXECUTED_PASS') continue;
    const packet = readJsonIfExists(path.join(dir, packetRel(job.unit_id, job.role)), null);
    for (const f of (packet && packet.findings) || []) findingsById.set(f.id, f);
  }
  const scope = memory.memoryScope(identity || {});
  const rejectedEntries = memory.loadMemory().entries || [];
  const kept = [];
  for (const meta of validation.findings || []) {
    // Exclude withdrawn findings (unless overruled by executed reproduction).
    if (meta.state === 'withdrawn' && !meta.withdrawal_overruled) continue;
    // Exclude non-defect buckets (suggestions, pre_existing, questions).
    const bucket = meta.bucket || (meta.suggestion ? 'suggestion' : 'defect');
    if (bucket !== 'defect') continue;
    const f = findingsById.get(meta.id);
    if (!f) continue;
    // Exclude any finding matching rejected.json memory.
    const rej = memory.matchRejected(f, { scope, run: path.basename(runDir), source: ctx && ctx.source }, rejectedEntries);
    if (rej) continue;
    kept.push({ meta, finding: f });
  }
  return kept;
}

function distillRun({ runDir, validation, identity, knowledgeDir = defaultKnowledgeDir(), env = process.env } = {}) {
  if (env.ARW_KNOWLEDGE_BANK === 'off') return null;
  if (!identity || !identity.repo || !validation || validation.status === 'INVALIDATED') return null;

  ensureDir(knowledgeDir);
  const file = knowledgeFile(identity.repo, knowledgeDir);
  const existing = readJsonIfExists(file, null) || {
    schema_version: '1.0',
    repo: identity.repo,
    runs_distilled: 0,
    seen_runs: [],
    defect_hotspots: {},
    domain_rules: [],
    call_chains: [],
    result_codes: [],
  };

  const runKey = `${identity.repo}#${identity.pr || 'local'}@${String(identity.head_sha || '').slice(0, 12)}`;
  const isNewRun = !existing.seen_runs.includes(runKey);
  if (isNewRun) {
    existing.seen_runs.push(runKey);
    if (existing.seen_runs.length > 200) existing.seen_runs = existing.seen_runs.slice(-200);
    existing.runs_distilled = (existing.runs_distilled || 0) + 1;
  }

  const standing = loadStandingFindings(runDir, validation, identity);
  const codeSet = new Set(existing.result_codes || []);
  const ruleKeys = new Set((existing.domain_rules || []).map((r) => `${r.path || ''}\0${r.title}`));

  for (const { meta, finding } of standing) {
    const codeEv = (finding.evidence || []).find((e) => e && e.kind === 'code');
    const filePath = codeEv && codeEv.path ? codeEv.path : null;
    if (filePath) {
      const hs = existing.defect_hotspots[filePath] || { count: 0, runs: 0, severities: [], seen_ids: [] };
      const fidKey = `${runKey}:${finding.id}`;
      if (!hs.seen_ids.includes(fidKey)) {
        hs.seen_ids.push(fidKey);
        if (hs.seen_ids.length > 50) hs.seen_ids = hs.seen_ids.slice(-50);
        hs.count += 1;
        if (!hs.severities.includes(meta.severity)) hs.severities.push(meta.severity);
      }
      hs.runs = new Set(hs.seen_ids.map((s) => s.split(':')[0])).size;
      existing.defect_hotspots[filePath] = hs;
    }
    const rKey = `${filePath || ''}\0${finding.title}`;
    if (!ruleKeys.has(rKey)) {
      ruleKeys.add(rKey);
      existing.domain_rules.push({
        severity: meta.severity,
        path: filePath,
        title: String(finding.title || '').slice(0, 160),
        authority: finding.authority ? `${finding.authority.kind}:${finding.authority.id}` : null,
        at: nowIso(),
      });
    }
    const textBlob = `${finding.title || ''} ${finding.asis || ''} ${finding.tobe || ''}`;
    for (const m of textBlob.matchAll(RESULT_CODE_RE)) codeSet.add(m[0]);
  }

  // Distill resolved call chains from static.json (0 tokens).
  const statics = readJsonIfExists(path.join(runDir, 'static.json'), null);
  const edges = (statics && statics.impact && Array.isArray(statics.impact.edges) ? statics.impact.edges : []).filter(
    (e) => e && e.from && e.to && e.confidence !== 'name-only',
  );
  const chainMap = new Map((existing.call_chains || []).map((c) => [`${c.from_path}:${c.from_symbol}->${c.to_path}:${c.to_symbol}`, c]));
  for (const e of edges.slice(0, 40)) {
    const ck = `${e.from.path}:${e.from.symbol}->${e.to.path}:${e.to.symbol}`;
    const prev = chainMap.get(ck);
    if (prev) prev.seen = (prev.seen || 1) + 1;
    else chainMap.set(ck, { from_path: e.from.path, from_symbol: e.from.symbol, to_path: e.to.path, to_symbol: e.to.symbol, seen: 1 });
  }

  existing.domain_rules = existing.domain_rules.slice(-50);
  existing.call_chains = [...chainMap.values()].sort((a, b) => (b.seen || 1) - (a.seen || 1)).slice(0, 60);
  existing.result_codes = [...codeSet].sort().slice(0, 40);
  existing.updated_at = nowIso();

  writeJsonAtomic(file, existing);
  return existing;
}

module.exports = {
  repoSlug,
  knowledgeFile,
  loadKnowledge,
  distillRun,
};
