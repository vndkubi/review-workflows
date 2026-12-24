'use strict';
// Model-free verdict over a whole run: per-finding state, completeness and the
// recommendation. A recommendation is never an approval; the human gate is
// separate and recorded only by `arw gate`.

const { parsePatch } = require('./patch');
const { collapse, parseRebuttalGates } = require('./validate');

const BLOCKING = new Set(['P1', 'P2']);
const SUGGESTION = new Set(['test_gap', 'process']);
const TEST_ONLY_PATH_RE = /(?:^|\/)(?:__tests__|tests?|test-framework|spec|fixtures?)\/|(?:^|\/)test_[^/]+\.[^/]+$|(?:Test|Tests|Spec)\.(?:java|kt|scala|cs|go|php|rb)$|\.(?:test|spec)\.[jt]sx?$/i;
const SECRET_TEXT_RE = /\b(secret|password|passwd|api[_-]?key|private[_-]?key|credential|bearer|token)\b/i;

function testPathNonBlocking(env = process.env) {
  return String((env && env.ARW_TEST_PATH_NONBLOCKING) || 'on').trim().toLowerCase() !== 'off';
}

function isTestOnlyFinding(f) {
  if (!f || !Array.isArray(f.evidence)) return false;
  const code = f.evidence.filter((e) => e && e.kind === 'code' && e.revision !== 'base' && !e.repo && typeof e.path === 'string');
  if (!code.length) return false;
  if (!code.every((e) => TEST_ONLY_PATH_RE.test(e.path.replace(/\\/g, '/')))) return false;
  // Never demote genuine secret or credential leaks even inside test paths.
  const text = `${f.title || ''} ${f.asis || ''}`;
  if (SECRET_TEXT_RE.test(text) && /\b(leak|hardcod|expos|commit|log|plaintext)\b/i.test(text)) return false;
  return true;
}

function changedLinesByPath(patch, files = null) {
  if (!patch) return null;
  const map = new Map();
  for (const f of files || parsePatch(patch)) {
    const added = new Set();
    const removedAnchors = new Set();
    for (const h of f.hunks || []) {
      let curNew = h.new_start || 1;
      for (const l of h.lines || []) {
        if (l.type === '+') {
          added.add(l.new_line);
          curNew = l.new_line + 1;
        } else if (l.type === '-') {
          removedAnchors.add(curNew);
          if (curNew > 1) removedAnchors.add(curNew - 1);
        } else {
          curNew += 1;
        }
      }
    }
    map.set(f.path, { added, removedAnchors });
  }
  return map;
}

function addedLinesByPath(patch) {
  const full = changedLinesByPath(patch);
  if (!full) return null;
  const out = new Map();
  for (const [p, v] of full) out.set(p, v.added);
  return out;
}

// Deterministic pre-existing check: a finding whose reviewed-side code evidence
// touches no added line or deletion anchor in the PR diff AND whose quoted code
// already existed verbatim at base_sha is classified as pre_existing (non-blocking).
// Findings that cite base-revision deletions alongside head code are PR-caused.
function isPreExisting(f, { changedMap = null, addedMap = null, sources }) {
  const cmap = changedMap || (addedMap
    ? new Map([...addedMap.entries()].map(([p, s]) => [p, s && s.added ? s : { added: s, removedAnchors: new Set() }]))
    : null);
  if (!cmap || !sources) return false;
  const allCode = (f.evidence || []).filter((e) => e && e.kind === 'code' && !e.repo);
  const code = allCode.filter((e) => e.revision !== 'base');
  if (!code.length) return false;
  if (allCode.some((e) => e.revision === 'base') && code.some((e) => cmap.has(e.path))) return false;
  for (const ev of code) {
    const entry = cmap.get(ev.path);
    if (entry) {
      for (let line = ev.start_line - 1; line <= ev.end_line + 1; line += 1) {
        if ((entry.added && entry.added.has(line)) || (entry.removedAnchors && entry.removedAnchors.has(line))) return false;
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
  return String(env.ARW_REDTEAM_ACTION || 'withdraw').trim().toLowerCase() === 'flag' ? 'flag' : 'withdraw';
}

function unresolvedBlocks(env = process.env) {
  return String(env.ARW_UNRESOLVED_BLOCKS || 'off').trim().toLowerCase() === 'on';
}

function smartW3Enabled(env = process.env) {
  return String(env.ARW_SMART_W3 || 'on').trim().toLowerCase() !== 'off';
}

function singlePassBlocks(env = process.env) {
  return String((env && env.ARW_SINGLE_PASS_BLOCKS) || 'off').trim().toLowerCase() === 'on';
}

const CLASS_I_DETERMINISTIC_RE = /\b(regex|regexp|regular expression|backtrack\w*|redos|truncat\w*|nullpointer|npe|null deref\w*|null pointer|undefined deref\w*|cannot read propert\w*|attributeerror|nonetype|nullreference|syntax error|compil\w*|missing import|wrong argument|argument count|signature mismatch|type mismatch|@override|sql injection|sqli|xss|cross-site script\w*|command injection|path traversal|hardcoded secret|credential leak|plaintext secret|race condition|lost update|deadlock|double[- ]spend|stale read|dirty read|non-atomic|read-modify-write|toctou|rollback|infinite loop|o\(n\^2\)|quadratic|resource leak|connection leak|memory leak|unclosed|never closed)\b/i;

function isClassIDeterministic(finding) {
  if (!finding || typeof finding !== 'object') return false;
  if (/^F\d+-/.test(String(finding.id || ''))) return true;
  if (finding.authority && finding.authority.kind === 'requirement') return true;
  const codeEvs = (finding.evidence || []).filter((e) => e && e.kind === 'code' && !e.repo && e.path);
  if (new Set(codeEvs.map((e) => e.path)).size >= 2) return true;
  const hay = `${finding.title || ''} ${finding.asis || ''} ${finding.impact || ''}`;
  return CLASS_I_DETERMINISTIC_RE.test(hay);
}

function effectiveRebuttalVerdict(reb) {
  if (!reb) return { verdict: null, gates: null };
  const gates = reb.defense_attempted ? parseRebuttalGates(reb.defense_attempted) : null;
  if (gates && !gates.incomplete) {
    const vals = [gates.reachable, gates.pr_introduced, gates.in_repo_contract, gates.concrete_harm];
    const verdict = vals.includes('no') ? 'FINDING_WITHDRAWN' : vals.includes('unknown') ? 'UNRESOLVED' : 'FINDING_STANDS';
    return { verdict, gates };
  }
  return { verdict: reb.verdict || null, gates: null };
}

function trustTierOf(stateOrMeta, corroborated) {
  if (stateOrMeta && typeof stateOrMeta === 'object') {
    const m = stateOrMeta;
    const cor = m.corroborated !== undefined
      ? Boolean(m.corroborated)
      : m.state === 'stands' && ((m.votes || 1) >= 2 || Boolean(m.tool_corroborated));
    return trustTierOf(m.state, cor);
  }
  const state = stateOrMeta;
  if (state === 'withdrawn') return 'WITHDRAWN';
  if (state === 'disputed') return 'DISPUTED';
  if (state === 'unresolved' || state === 'unverified') return 'UNPROVEN';
  return corroborated ? 'CORROBORATED' : 'SINGLE_PASS';
}

// packets: [{ unit_id, role, packet }] (valid packets only)
// jobs:    [{ unit_id, role, required, status }]
// clusters: findingClusters output; rebuttals: Map finding_id -> rebuttal
// reviewable: the frozen reviewable files; each needs a "reviewed" row somewhere.
// units: the review units; their assigned viewpoints form the matrix.
function computeOutcome({ packets, jobs, clusters, rebuttals, items, reviewable = null, units = [], patch = null, sources = null, staticLinters = null, env = process.env }) {
  let findings = [];
  const nonDefects = new Set();
  const clusterOf = new Map();
  for (const c of clusters) for (const id of c.members) clusterOf.set(id, c);
  const patchFiles = patch ? parsePatch(patch) : [];
  const changedMap = changedLinesByPath(patch, patchFiles);
  const rtAction = redteamAction(env);
  const unresBlocks = unresolvedBlocks(env);
  const testNonBlock = testPathNonBlocking(env);
  const spBlocks = singlePassBlocks(env);
  const unitById = new Map((units || []).map((u) => [u.id, u]));
  const votersByFile = new Map();
  for (const { unit_id, role, packet } of packets) {
    const voter = `${unit_id}/${role}`;
    const addFile = (p) => {
      if (!p) return;
      if (!votersByFile.has(p)) votersByFile.set(p, new Set());
      votersByFile.get(p).add(voter);
    };
    const u = unitById.get(unit_id);
    if (u && Array.isArray(u.covers)) {
      for (const c of u.covers) if (typeof c === 'string' && c.startsWith('file:')) addFile(c.slice(5));
    }
    if (packet && Array.isArray(packet.coverage)) {
      for (const row of packet.coverage) if (row && typeof row.id === 'string' && row.id.startsWith('file:')) addFile(row.id.slice(5));
    }
    if (packet && Array.isArray(packet.findings)) {
      for (const pf of packet.findings) {
        for (const ev of (pf && pf.evidence) || []) if (ev && ev.kind === 'code' && !ev.repo && ev.path) addFile(ev.path);
      }
    }
  }

  for (const { unit_id, role, packet } of packets) {
    for (const f of packet.findings) {
      const cluster = clusterOf.get(f.id);
      const own = rebuttals.get(f.id);
      const preExisting = isPreExisting(f, { changedMap, sources });
      const testOnly = isTestOnlyFinding(f);
      let bucket = bucketOf(f, { preExisting });
      if (bucket !== 'defect') nonDefects.add(f.id);
      let state;
      let rebuttalFrom = null;
      let rebuttalSkipped = null;
      let rebuttalGates = null;
      const votes = cluster ? cluster.votes : 1;
      const primaryEv = (f.evidence || []).find((e) => e && e.kind === 'code' && !e.repo && e.revision !== 'base' && e.path);
      const fileVoters = primaryEv && votersByFile.has(primaryEv.path) ? Math.max(votes, votersByFile.get(primaryEv.path).size) : votes;
      const toolLead = staticCorroborates(f, staticLinters);
      if (own) {
        const withdrawState = rtAction === 'withdraw' ? 'withdrawn' : 'disputed';
        const eff = effectiveRebuttalVerdict(own);
        rebuttalGates = eff.gates;
        state = { FINDING_STANDS: 'stands', FINDING_WITHDRAWN: withdrawState, UNRESOLVED: 'unresolved' }[eff.verdict];
        rebuttalFrom = f.id;
      } else if (!BLOCKING.has(f.severity)) {
        const donor = cluster && cluster.members.find((id) => id !== f.id && effectiveRebuttalVerdict(rebuttals.get(id)).verdict === 'FINDING_STANDS');
        if (donor) {
          state = 'stands';
          rebuttalFrom = donor;
          rebuttalGates = effectiveRebuttalVerdict(rebuttals.get(donor)).gates;
        } else if (smartW3Enabled(env) && votes >= 2 && toolLead && !preExisting && !SUGGESTION.has(f.category)) {
          state = 'stands';
          rebuttalSkipped = 'corroborated:multi+tool';
        } else {
          state = 'not_challenged';
        }
      } else {
        // A STANDS verdict covers the other blocking members of the cluster;
        // a withdrawal never propagates.
        const donor = cluster && cluster.members.find((id) => id !== f.id && effectiveRebuttalVerdict(rebuttals.get(id)).verdict === 'FINDING_STANDS');
        if (donor) {
          state = 'stands';
          rebuttalFrom = donor;
          rebuttalGates = effectiveRebuttalVerdict(rebuttals.get(donor)).gates;
        } else if (smartW3Enabled(env) && votes >= 2 && toolLead && !preExisting && !SUGGESTION.has(f.category)) {
          state = 'stands';
          rebuttalSkipped = 'corroborated:multi+tool';
        } else {
          state = 'unverified';
        }
      }
      if (!unresBlocks && state === 'unresolved' && bucket === 'defect') {
        bucket = 'question';
      }
      if (testNonBlock && testOnly && bucket === 'defect') {
        bucket = 'question';
        if (!own && state === 'unverified') {
          state = 'not_challenged';
          rebuttalSkipped = 'non_blocking:test_only';
        }
      }
      if (!own && bucket === 'question' && (state === 'unverified' || state === 'not_challenged') && !rebuttalSkipped) {
        state = 'not_challenged';
        rebuttalSkipped = 'non_blocking:question';
      }
      const corroborated = state === 'stands' && (votes >= 2 || toolLead);
      const trust_tier = trustTierOf(state, corroborated);
      if (
        bucket === 'defect'
        && BLOCKING.has(f.severity)
        && !spBlocks
        && (state === 'stands' || state === 'unverified')
        && trust_tier === 'SINGLE_PASS'
        && fileVoters >= 2
        && !isClassIDeterministic(f)
      ) {
        bucket = 'needs_verification';
      }
      findings.push({
        id: f.id,
        unit_id,
        role,
        severity: f.severity,
        // Test and process remarks: shown as suggestions, never in the verdict.
        suggestion: SUGGESTION.has(f.category),
        pre_existing: preExisting,
        ...(testOnly ? { test_only: true } : {}),
        bucket,
        tool_corroborated: toolLead,
        corroborated,
        trust_tier,
        confidence: f.confidence,
        title: f.title,
        state,
        rebuttal_from: rebuttalFrom,
        ...(rebuttalGates ? { rebuttal_gates: rebuttalGates } : {}),
        ...(rebuttalSkipped ? { rebuttal_skipped: rebuttalSkipped } : {}),
        cluster_id: cluster ? cluster.id : null,
        canonical: cluster ? cluster.canonical_id === f.id : true,
        votes,
        file_voters: fileVoters,
      });
    }
  }

  // Recompute from frozen input even during offline validation. Packet success
  // cannot restore content withheld by the payment policy. Keep paths and
  // source values out of the notice. File and hunk ordinals follow review.patch.
  const gaps = [], paymentReview = [];
  for (const [i,file] of patchFiles.entries()) {
    for (const [j,hunk] of file.hunks.entries()) {
      const ranges = require('./payment-data').paymentRanges(hunk);
      if (ranges) {
        paymentReview.push({file:i+1,hunk:j+1,...ranges});
        gaps.push(`Payment masking limits coverage in review.patch file ${i+1}, hunk ${j+1}. Check this hunk locally.`);
      }
    }
  }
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

  for (const u of units||[]) if (u.context_pairs) {
    const packet=packets.find(p=>p.unit_id===u.id && p.role==='technical')?.packet;
    for (const pair of u.context_pairs) if (!packet?.coverage.some(c=>c.id===pair.id && c.disposition==='reviewed'))
      gaps.push(u.id+'/'+pair.id+' interaction unverified');
  }
  const leadRows = leadMatrix(units, packets);
  for (const u of units || []) {
    if (u.leads_dropped) gaps.push(`${u.id}: ${u.leads_dropped} static lead(s) beyond ARW_MAX_LEADS_PER_UNIT were not assigned for triage`);
  }
  for (const l of leadRows) {
    if (l.verdict === 'not_answered' && (l.tool === 'secrets' || l.tool === 'semgrep')) {
      gaps.push(`${l.lead} (${l.tool} at ${l.path}:${l.line}) has no triage verdict`);
    }
  }

  const hypotheses = require('./hypotheses').matrix(units,packets);
  const checks = viewpointMatrix(units,packets);
  const productRules=[];
  for(const u of units||[])for(const rule of u.required_policy||[]){
    const answer=checks.find(c=>c.unit_id===u.id&&c.viewpoint===rule.id);
    productRules.push({...rule,unit_id:u.id,verdict:answer?.verdict||'not_assigned'});
    if(!answer||!['pass','fail','not_applicable'].includes(answer.verdict))
      gaps.push(u.id+'/'+rule.id+' required product rule '+(answer?.verdict||'not_assigned'));
  }
  for (const row of hypotheses) if (['not_answered','cannot_determine'].includes(row.verdict))
    gaps.push(row.unit_id+'/'+row.id+' '+row.verdict);
  const {calibrate, calibrationMode} = require('./rebuttal-calibration');
  const result = calibrate(findings, calibrationMode(env), nonDefects);
  findings = result.findings;
  const blockingOpen = findings.filter((f) => BLOCKING.has(f.severity) && f.state !== 'withdrawn' && (!f.bucket || f.bucket === 'defect') && !f.suggestion);
  const quality=units.some(u=>u.quality)
    ?require('./quality').audit(units,packets,findings,rebuttals,gaps,sources):null;
  let recommendation = 'no_blocking_findings';
  if (blockingOpen.length) recommendation = 'changes_requested';
  else if (gaps.length) recommendation = 'needs_investigation';

  return { ...(quality?{quality}:{}), ...(result.diagnostics ? {rebuttal_calibration:result.diagnostics} : {}),
    ...(paymentReview.length ? {payment_review:paymentReview} : {}),
    ...(productRules.length?{product_rules:productRules}:{}),findings, hypotheses, gaps, complete: gaps.length === 0,
    recommendation, items: itemResults, checks, impacts: impactMatrix(units, packets), leads: leadRows };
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
    if (m?.rebuttal_alert || m?.rebuttal_calibration) return false;
    if (!m || m.suggestion || !GUARDED_ALIAS.has(m.severity)) return true;
    return Boolean(m.cluster_id && to && to.cluster_id === m.cluster_id);
  });
}

module.exports = { computeOutcome, redteamAction, unresolvedBlocks, smartW3Enabled, singlePassBlocks, testPathNonBlocking, isClassIDeterministic, effectiveRebuttalVerdict, trustTierOf, staticCorroborates, effectiveAliases, changedLinesByPath, addedLinesByPath, isPreExisting, isTestOnlyFinding, bucketOf, BLOCKING, SUGGESTION };
// Replay uses the same allocation and verdict rules as live reconciliation.
module.exports.reviewMatrices=(units,packets)=>({
  checks:viewpointMatrix(units,packets),impacts:impactMatrix(units,packets),leads:leadMatrix(units,packets)
});
