'use strict';
// Model-free verdict over a whole run: per-finding state, completeness and the
// recommendation. A recommendation is never an approval; the human gate is
// separate and recorded only by `arw gate`.

const { parsePatch } = require('./patch');
const { collapse } = require('./validate');

const BLOCKING = new Set(['P1', 'P2']);
const SUGGESTION = new Set(['test_gap', 'process']);
const EVIDENCE_RANK = { L3: 1, L2: 2, L1: 3 };

function addedLinesByPath(patch) {
  if (!patch) return null;
  const map = new Map();
  for (const f of parsePatch(patch)) {
    const set = new Set();
    for (const h of f.hunks || []) {
      for (const l of h.lines || []) {
        if (l.type === '+') set.add(l.new_line);
      }
    }
    map.set(f.path, set);
  }
  return map;
}

// Deterministic pre-existing check: a finding whose reviewed-side code evidence
// touches no added line in the PR diff AND whose quoted code already existed
// verbatim at base_sha is classified as pre_existing (non-blocking).
function isPreExisting(f, { addedMap, sources }) {
  if (!addedMap || !sources) return false;
  const code = (f.evidence || []).filter((e) => e && e.kind === 'code' && e.revision !== 'base' && !e.repo);
  if (!code.length) return false;
  for (const ev of code) {
    const added = addedMap.get(ev.path);
    if (added) {
      for (let line = ev.start_line - 1; line <= ev.end_line + 1; line += 1) {
        if (added.has(line)) return false;
      }
    }
    let baseText = null;
    if (typeof sources.code === 'function') {
      const lines = sources.code(ev.path, 'base');
      baseText = Array.isArray(lines) ? lines.join('\n') : null;
    } else if (typeof sources.show === 'function') {
      baseText = sources.show('base', ev.path);
    }
    const q = collapse(ev.quote || '');
    if (!baseText || !q || !collapse(baseText).includes(q)) return false;
  }
  return true;
}

function staticCorroborates(f, staticLinters) {
  if (!Array.isArray(staticLinters) || !staticLinters.length) return false;
  const code = (f.evidence || []).filter((e) => e && e.kind === 'code' && e.revision !== 'base' && !e.repo);
  if (!code.length) return false;
  for (const r of staticLinters) {
    for (const h of (r && r.hits) || []) {
      if (!h.path || !h.line) continue;
      if (code.some((ev) => ev.path === h.path && h.line >= ev.start_line - 3 && h.line <= ev.end_line + 3)) return true;
    }
  }
  return false;
}

function bucketOf(f, { preExisting = false } = {}) {
  if (preExisting) return 'pre_existing';
  if (SUGGESTION.has(f.category)) return 'suggestion';
  if (f.fix && f.fix.kind === 'not_code' && (!BLOCKING.has(f.severity) || f.confidence === 'HYPOTHESIS')) return 'question';
  return 'defect';
}

function redteamAction(env = process.env) {
  return String(env.ARW_REDTEAM_ACTION || 'flag').trim().toLowerCase() === 'withdraw' ? 'withdraw' : 'flag';
}

// packets: [{ unit_id, role, packet }] (valid packets only)
// jobs:    [{ unit_id, role, required, status }]
// clusters: findingClusters output; rebuttals: Map finding_id -> rebuttal
// repro: Map finding_id -> validated repro record (repro.loadReproRecords).
// reviewable: the frozen reviewable files; each needs a "reviewed" row somewhere.
// units: the review units; their assigned viewpoints form the matrix.
function computeOutcome({ packets, jobs, clusters, rebuttals, items, repro = new Map(), reviewable = null, units = [], patch = null, sources = null, staticLinters = null, env = process.env }) {
  const findings = [];
  const clusterOf = new Map();
  for (const c of clusters) for (const id of c.members) clusterOf.set(id, c);
  const addedMap = addedLinesByPath(patch);
  const rtAction = redteamAction(env);

  for (const { unit_id, role, packet } of packets) {
    for (const f of packet.findings) {
      const cluster = clusterOf.get(f.id);
      const own = rebuttals.get(f.id);
      const preExisting = isPreExisting(f, { addedMap, sources });
      const bucket = bucketOf(f, { preExisting });
      let state;
      let rebuttalFrom = null;
      if (own) {
        const withdrawState = rtAction === 'withdraw' ? 'withdrawn' : 'disputed';
        state = { FINDING_STANDS: 'stands', FINDING_WITHDRAWN: withdrawState, UNRESOLVED: 'unresolved' }[own.verdict];
        rebuttalFrom = f.id;
      } else if (!BLOCKING.has(f.severity)) {
        const donor = cluster && cluster.members.find((id) => id !== f.id && rebuttals.get(id) && rebuttals.get(id).verdict === 'FINDING_STANDS');
        if (donor) {
          state = 'stands';
          rebuttalFrom = donor;
        } else {
          state = 'not_challenged';
        }
      } else {
        // A STANDS verdict covers the other blocking members of the cluster;
        // a withdrawal never propagates.
        const donor = cluster && cluster.members.find((id) => id !== f.id && rebuttals.get(id) && rebuttals.get(id).verdict === 'FINDING_STANDS');
        if (donor) {
          state = 'stands';
          rebuttalFrom = donor;
        } else {
          state = 'unverified';
        }
      }
      const votes = cluster ? cluster.votes : 1;
      const toolLead = staticCorroborates(f, staticLinters);
      // Execution beats a model's withdrawal/dispute: a test that failed twice
      // on the reviewed head keeps the finding open as stands/CONFIRMED.
      let repro_ = reproFields(f.id, cluster, repro, state, { votes, toolLead });
      let overruled = false;
      if (state === 'withdrawn' || state === 'disputed') {
        const proven = reproFields(f.id, cluster, repro, 'stands', { votes: 1, toolLead: false });
        if (proven.evidence_level !== 'L1') {
          state = 'stands';
          repro_ = proven;
          overruled = true;
        }
      }
      findings.push({
        id: f.id,
        unit_id,
        role,
        severity: f.severity,
        // Test and process remarks: shown as suggestions, never in the verdict.
        suggestion: SUGGESTION.has(f.category),
        pre_existing: preExisting,
        bucket,
        tool_corroborated: toolLead,
        confidence: f.confidence,
        title: f.title,
        state,
        rebuttal_from: rebuttalFrom,
        cluster_id: cluster ? cluster.id : null,
        canonical: cluster ? cluster.canonical_id === f.id : true,
        votes,
        withdrawal_overruled: overruled,
        ...repro_,
      });
    }
  }

  const gaps = [];
  for (const job of jobs) {
    if (job.required && job.status !== 'EXECUTED_PASS') gaps.push(`${job.unit_id}/${job.role} is ${job.status}`);
  }
  // "unverified" is an honest answer from one reviewer, but a changed file
  // that no valid packet reviewed was not reviewed at all. A free review
  // (hunt unit) covers every file in its scope by definition: it reads the
  // whole change and answers one viewpoint row, so its file rows cannot be
  // asked of the model (coverageIds) but the unit still reviewed them.
  if (reviewable) {
    const reviewed = new Set();
    const unitById = new Map((units || []).map((u) => [u.id, u]));
    for (const { unit_id, packet } of packets) {
      for (const row of packet.coverage || []) if (row.disposition === 'reviewed') reviewed.add(row.id);
      const unit = unitById.get(unit_id);
      if (unit && unit.hunt) for (const cover of unit.covers || []) if (cover.startsWith('file:')) reviewed.add(cover);
    }
    for (const file of reviewable) if (!reviewed.has(`file:${file}`)) gaps.push(`file:${file} has no "reviewed" coverage in any valid packet`);
  }
  const verdicts = new Map();
  for (const { unit_id, role, packet } of packets) {
    for (const v of packet.item_verdicts) {
      if (!verdicts.has(v.item)) verdicts.set(v.item, []);
      verdicts.get(v.item).push({ unit_id, role, verdict: v.verdict, note: v.note, ...(v.before ? { before: v.before } : {}) });
    }
  }
  // Risky items with an expected result must be decided; gaps and
  // contradictions are reported, not decided.
  for (const item of items || []) {
    if (item.risk === 'normal' || !['rule', 'boundary', 'ac'].includes(item.kind)) continue;
    // A technical item (a contract of the code) may be decided by either
    // reviewer; a business item needs the business reviewer.
    const technical = item.nature === 'technical';
    const vs = (verdicts.get(item.id) || []).filter((v) => v.role === 'business' || (technical && v.role === 'technical'));
    if (!vs.some((v) => v.verdict !== 'cannot_determine')) gaps.push(`${item.id} (${item.risk} risk ${item.kind}) has no determinate ${technical ? '' : 'business '}verdict`);
  }
  // Per-item grading for the report: fail beats pass; any pass beats "unknown".
  const itemResults = (items || []).map((item) => {
    const vs = verdicts.get(item.id) || [];
    const has = (x) => vs.some((v) => v.verdict === x);
    const result = has('fail') ? 'fail' : has('pass') ? 'pass' : has('not_applicable') ? 'not_applicable' : vs.length ? 'cannot_determine' : 'not_graded';
    return { id: item.id, kind: item.kind, risk: item.risk, result, verdicts: vs };
  });

  const leadRows = leadMatrix(units, packets);
  for (const u of units || []) {
    if (u.leads_dropped) gaps.push(`${u.id}: ${u.leads_dropped} static lead(s) beyond ARW_MAX_LEADS_PER_UNIT were not assigned for triage`);
  }
  for (const l of leadRows) {
    if (l.verdict === 'not_answered' && (l.tool === 'secrets' || l.tool === 'semgrep')) {
      gaps.push(`${l.lead} (${l.tool} at ${l.path}:${l.line}) has no triage verdict`);
    }
  }

  const blockingOpen = findings.filter((f) => BLOCKING.has(f.severity) && f.state !== 'withdrawn' && !f.pre_existing && f.bucket !== 'question' && !f.suggestion);
  let recommendation = 'no_blocking_findings';
  if (blockingOpen.length) recommendation = 'changes_requested';
  else if (gaps.length) recommendation = 'needs_investigation';

  return { findings, gaps, complete: gaps.length === 0, recommendation, items: itemResults, checks: viewpointMatrix(units, packets), impacts: impactMatrix(units, packets), leads: leadRows };
}

// One cell per assigned static lead of each unit (confirmed_defect,
// triaged_out, cannot_determine, or not_answered).
function leadMatrix(units, packets) {
  const cells = [];
  for (const u of units || []) {
    for (const l of u.leads || []) {
      const v = packets.filter((p) => p.unit_id === u.id).flatMap((p) => (p.packet.lead_verdicts || []).filter((x) => x.lead === l.id).map((x) => ({ role: p.role, ...x })))[0];
      cells.push({
        unit_id: u.id,
        lead: l.id,
        tool: l.tool,
        rule: l.rule || '',
        path: l.path,
        line: l.line,
        message: l.message || '',
        verdict: v ? v.verdict : 'not_answered',
        note: v ? v.note : '',
        role: v ? v.role : null,
      });
    }
  }
  return cells;
}

// One cell per assigned viewpoint of each unit. A cell no valid packet
// answered stays in the matrix as "not_answered": a blind spot is shown, not
// dropped.
function viewpointMatrix(units, packets) {
  const cells = [];
  for (const u of units || []) {
    for (const viewpoint of u.checks || []) {
      const answers = packets.filter((p) => p.unit_id === u.id).flatMap((p) => (p.packet.viewpoint_verdicts || []).filter((v) => v.viewpoint === viewpoint).map((v) => ({ role: p.role, ...v })));
      const v = answers[0];
      cells.push({ unit_id: u.id, viewpoint, verdict: v ? v.verdict : 'not_answered', note: v ? v.note : '', role: v ? v.role : null });
    }
  }
  return cells;
}

// One cell per assigned caller of each unit, like the viewpoint matrix.
function impactMatrix(units, packets) {
  const cells = [];
  for (const u of units || []) {
    for (const c of u.impacts || []) {
      const v = packets.filter((p) => p.unit_id === u.id).flatMap((p) => (p.packet.impact_verdicts || []).filter((x) => x.caller === c.id).map((x) => ({ role: p.role, ...x })))[0];
      cells.push({ unit_id: u.id, caller: c.id, ...(c.repo ? { repo: c.repo } : {}), from: c.from, to: c.to, confidence: c.confidence, verdict: v ? v.verdict : 'not_answered', note: v ? v.note : '', role: v ? v.role : null });
    }
  }
  return cells;
}

// Static, quote-validated evidence stays L1 (SUSPECTED); agreement between
// models or static leads is recorded as `corroborated: true` (for ranking)
// without claiming execution proof. Single-sided RED_PROVEN is L2
// (REPRODUCED); CONFIRMED (L3) requires a harness-executed test with a control
// (fix makes it pass, or base passes it). A record is shared by its cluster.
function reproFields(id, cluster, repro, state, { votes = 1, toolLead = false } = {}) {
  const from = repro.has(id) ? id : cluster ? cluster.members.find((m) => repro.has(m)) : null;
  const rec = from ? repro.get(from) : null;
  const corroborated = state === 'stands' && (votes >= 2 || toolLead);
  const out = {
    evidence_level: 'L1',
    label: state === 'withdrawn' ? 'NOT_A_BUG' : 'SUSPECTED',
    corroborated,
    repro: null,
  };
  if (!rec) return out;
  // Recomputed from the runs when the record is loaded; a record without the
  // field (built by hand, or before controls existed) has none.
  const control = rec.control !== undefined ? rec.control : rec.fix && rec.fix.verified === true ? 'fix' : (rec.runs || []).some((r) => r.phase === 'base' && r.status === 'green') ? 'base' : null;
  out.repro = {
    status: rec.status,
    from,
    test: rec.test ? rec.test.selector : null,
    fix_verified: rec.fix ? rec.fix.verified : null,
    control,
    reason: rec.reason || null,
  };
  // A test that fails twice shows a stable failure, not its cause. CONFIRMED
  // needs a control: the finding's fix makes it pass, or the base passes it.
  if (rec.status === 'RED_PROVEN' && state !== 'withdrawn') {
    if (control) {
      out.label = 'CONFIRMED';
      out.evidence_level = 'L3';
    } else {
      out.label = 'REPRODUCED';
      out.evidence_level = 'L2';
    }
  }
  return out;
}

// The synthesis aliases that may hide a finding from the report and the
// published review. The coordinator's word is enough only for P4/suggestions;
// a P1/P2/P3 defect is hidden only when the runtime put both findings in the
// same duplicate cluster (prevents synthesis from silently hiding distinct P3
// defects such as ReDoS or NPEs on nearby lines).
const GUARDED_ALIAS = new Set(['P1', 'P2', 'P3']);
function effectiveAliases(synthesis, metas) {
  const byId = new Map(metas.map((m) => [m.id, m]));
  return (synthesis ? synthesis.aliases : []).filter((a) => {
    const m = byId.get(a.id);
    const to = byId.get(a.duplicate_of);
    if (!m || m.suggestion || !GUARDED_ALIAS.has(m.severity)) return true;
    return Boolean(m.cluster_id && to && to.cluster_id === m.cluster_id);
  });
}

module.exports = { computeOutcome, redteamAction, reproFields, effectiveAliases, addedLinesByPath, isPreExisting, bucketOf, BLOCKING, SUGGESTION, EVIDENCE_RANK };
