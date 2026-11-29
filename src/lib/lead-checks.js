'use strict';
// Unified Lead -> LLM Triage assignment.
// High-signal machine leads (added-line linter hits, built-in secret scanner
// hits, and CI failure annotations on changed files) are assigned as L1, L2...
// to the substantive unit that owns the file. The answering reviewer must
// verify reachability and return confirmed_defect, triaged_out (with code
// evidence and reason), or cannot_determine — so nothing is silently hidden.
const { envInt } = require('./util');

const ANSWERING_KINDS = new Set(['business', 'technical', 'orphan']);

function maxLeadsPerUnit(env = process.env) {
  if (env.ARW_MAX_LEADS_PER_UNIT === '0') return 0;
  return envInt('ARW_MAX_LEADS_PER_UNIT', 15);
}

function leadSig(l) {
  return [l.tool || '', l.rule || '', l.path || '', String(l.line || 0)].join('\0');
}

function leadLine(l) {
  return `${l.id} [${l.tool}${l.rule ? `/${l.rule}` : ''}] ${l.path}:${l.line} — ${String(l.message || '').replace(/\s+/g, ' ').slice(0, 200)}`;
}

function collectLeads(staticRecord) {
  if (!staticRecord) return [];
  const raw = [];
  for (const r of staticRecord.linters || []) {
    if (r.skipped || r.error) continue;
    for (const h of r.hits || []) {
      if (!h.on_added_line || !h.path || !h.line) continue;
      raw.push({ tool: r.tool, rule: h.rule || '', path: h.path, line: Number(h.line), message: h.message || '' });
    }
  }
  for (const a of (staticRecord.ci && staticRecord.ci.annotations) || []) {
    if (!a.path || !a.line) continue;
    raw.push({ tool: `ci:${a.check || 'check'}`, rule: a.level || '', path: a.path, line: Number(a.line), message: a.message || '' });
  }
  const seen = new Set();
  const out = [];
  for (const l of raw) {
    const k = leadSig(l);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(l);
  }
  return out;
}

function assignLeads(units, staticRecord, env = process.env) {
  for (const u of units || []) {
    u.leads = [];
    delete u.leads_dropped;
  }
  const cap = maxLeadsPerUnit(env);
  if (!cap) return units;
  const leads = collectLeads(staticRecord);
  if (!leads.length) return units;
  let n = 0;
  for (const lead of leads) {
    const owners = (units || []).filter((u) => ANSWERING_KINDS.has(u.kind) && (u.covers || []).includes(`file:${lead.path}`));
    if (!owners.length) continue;
    const eligible = owners.filter((u) => u.leads.length < cap);
    if (!eligible.length) {
      for (const u of owners) u.leads_dropped = (u.leads_dropped || 0) + 1;
      continue;
    }
    n += 1;
    const assigned = { id: `L${n}`, ...lead };
    for (const u of eligible) u.leads.push(assigned);
    for (const u of owners) if (!eligible.includes(u)) u.leads_dropped = (u.leads_dropped || 0) + 1;
  }
  return units;
}

module.exports = { assignLeads, collectLeads, leadLine, leadSig, maxLeadsPerUnit };
