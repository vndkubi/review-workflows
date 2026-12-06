'use strict';
// Incremental review after a new push. A packet from the previous context is
// reused for the new one when nothing it looked at changed:
//   - the tool, the grading inputs and the policies are byte-identical;
//   - the unit is the same (id, kind, files, items, roles);
//   - none of the unit's files changed on either side of the diff (so its
//     hunks are identical), and no file a finding cites changed.
// The carried packet then goes through the same validator as model output,
// against the new frozen sources; anything that fails is simply re-run.
// Rebuttals of carried findings are carried the same way. Synthesis always
// runs again.
const fs = require('node:fs');
const path = require('node:path');
const { readJson, readJsonIfExists, writeJsonAtomic, sha256, sha256Value, canonicalJson, nowIso } = require('./util');
const { revisionDir, planDigest } = require('./freeze');
const { makeSources, validatePacket, validateRebuttal } = require('./validate');
const git = require('./git');

// Inputs that change with every push and are re-checked through quotes.
const VOLATILE = new Set(['evidence-pack', 'plan', 'pr-body', 'ticket-evidence', 'knowledge-bank']);

function stableInputs(context) {
  return Object.fromEntries(context.inputs.filter((i) => !VOLATILE.has(i.id)).map((i) => [i.id, i.sha256]));
}

function impactSig(c) {
  return [
    c.repo || '',
    (c.from && c.from.path) || '',
    (c.from && c.from.symbol) || '',
    (c.to && c.to.path) || '',
    (c.to && c.to.symbol) || '',
    c.confidence || '',
    c.via || '',
    c.mismatch || '',
  ].join('\0');
}

const { leadSig } = require('./lead-checks');

function unitKey(unit) {
  const { status, desc, risk, effort_boost, boost, hotspots, complexity, impacts, leads, flows, ...rest } = unit;
  const normImpacts = (impacts || []).map(impactSig).sort();
  const normLeads = (leads || []).map(leadSig).sort();
  const normFlows = unit.kind === 'flow'
    ? (flows || []).map((f) => `${f.id || ''}:${(f.entrypoint && f.entrypoint.path) || ''}:${(f.entrypoint && f.entrypoint.symbol) || ''}`).sort()
    : [];
  return canonicalJson({ ...rest, ...(normImpacts.length ? { impacts: normImpacts } : {}), ...(normLeads.length ? { leads: normLeads } : {}), ...(normFlows.length ? { flows: normFlows } : {}) });
}

// Remap C<n> impact verdict ids when an unrelated file added/removed callers
// and shifted global C<n> numbering, while keeping the review.schema.json contract.
function remapImpactVerdicts(packet, oldUnit, newUnit) {
  const oldImpacts = (oldUnit && oldUnit.impacts) || [];
  const newImpacts = (newUnit && newUnit.impacts) || [];
  if (oldImpacts.length && Array.isArray(packet.impact_verdicts) && packet.impact_verdicts.length) {
    const newBySig = new Map();
    for (const c of newImpacts) {
      const sig = impactSig(c);
      if (!newBySig.has(sig)) newBySig.set(sig, []);
      newBySig.get(sig).push(c.id);
    }
    const idMap = new Map();
    for (const c of oldImpacts) {
      const list = newBySig.get(impactSig(c));
      if (list && list.length) idMap.set(c.id, list.shift());
    }
    packet.impact_verdicts = packet.impact_verdicts.map((v) => (idMap.has(v.caller) ? { ...v, caller: idMap.get(v.caller) } : v));
  }
  const oldLeads = (oldUnit && oldUnit.leads) || [];
  const newLeads = (newUnit && newUnit.leads) || [];
  if (oldLeads.length && Array.isArray(packet.lead_verdicts) && packet.lead_verdicts.length) {
    const newBySig = new Map();
    for (const l of newLeads) {
      const sig = leadSig(l);
      if (!newBySig.has(sig)) newBySig.set(sig, []);
      newBySig.get(sig).push(l.id);
    }
    const idMap = new Map();
    for (const l of oldLeads) {
      const list = newBySig.get(leadSig(l));
      if (list && list.length) idMap.set(l.id, list.shift());
    }
    packet.lead_verdicts = packet.lead_verdicts.map((v) => (idMap.has(v.lead) ? { ...v, lead: idMap.get(v.lead) } : v));
  }
  return packet;
}

function changedBetween(cwd, a, b) {
  if (a === b) return new Set();
  const out = git.git(cwd, ['diff', '--name-only', '--no-renames', a, b], { allowFail: true });
  if (out == null || out === false) return null;
  return new Set(String(out).split('\n').map((l) => l.trim()).filter(Boolean));
}

function unitFiles(unit) {
  return unit.covers.filter((c) => c.startsWith('file:')).map((c) => c.slice(5));
}

// Every evidence entry anywhere in an artifact (findings, coverage, item
// verdicts, verification steps).
function allEvidence(value, out = []) {
  if (Array.isArray(value)) value.forEach((v) => allEvidence(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'evidence' && Array.isArray(v)) out.push(...v);
      else allEvidence(v, out);
    }
  }
  return out;
}

function citedFilesUnchanged(artifact, changed) {
  return allEvidence(artifact).every((e) => !e || e.kind !== 'code' || !(e.revision === 'base' ? changed.base : changed.head).has(e.path));
}

// Returns { packets: [keys], rebuttals: [ids], skipped: reason|null }.
function carryOver({ runDir, from, to, units, grading, log = () => {} }) {
  const result = { from_context_id: from.context_id, at: nowIso(), packets: [], rebuttals: [], skipped: null };
  const done = (reason) => {
    if (reason) result.skipped = reason;
    writeJsonAtomic(path.join(revisionDir(runDir, to.context_id), 'carried.json'), result);
    log(reason ? `no carry-over from ${from.context_id}: ${reason}` : `carried over from ${from.context_id}: ${result.packets.length} packet(s), ${result.rebuttals.length} rebuttal(s)`);
    return result;
  };
  if (from.context_id === to.context_id) return done('same context');
  if (from.tool_sha256 !== to.tool_sha256) return done('the review tool changed');
  if (JSON.stringify(from.execution || null) !== JSON.stringify(to.execution || null)) return done('the executor or its settings (model, effort, Node) changed');
  if (JSON.stringify(stableInputs(from)) !== JSON.stringify(stableInputs(to))) return done('review items, spec or policies changed');
  const oldDir = revisionDir(runDir, from.context_id);
  const oldReview = readJsonIfExists(path.join(oldDir, 'units.json'));
  if (!oldReview || planDigest(oldReview) !== from.plan_sha256) return done('the previous plan is not available');
  const oldValidation = readJsonIfExists(path.join(oldDir, 'validation.json'));
  if (!oldValidation) return done('the previous context was never validated');
  const cwd = to.source.checkout;
  const changed = { head: changedBetween(cwd, from.source.head_sha, to.source.head_sha), base: changedBetween(cwd, from.source.base_sha, to.source.base_sha) };
  if (!changed.head || !changed.base) return done('the previous commits are not in the repository');

  const oldUnits = new Map(oldReview.units.map((u) => [u.id, u]));
  const passed = new Set(oldValidation.jobs.filter((j) => j.status === 'EXECUTED_PASS').map((j) => `${j.unit_id}/${j.role}`));
  const newDir = revisionDir(runDir, to.context_id);
  const sources = makeSources(runDir, to);
  const findings = new Map();
  // First passes before seams and full-flow units: dependent dependency refs
  // are hashes of the (new) dependency packets.
  const ordered = [...units.filter((u) => u.kind !== 'seam' && u.kind !== 'flow'), ...units.filter((u) => u.kind === 'seam' || u.kind === 'flow')];
  for (const unit of ordered) {
    const old = oldUnits.get(unit.id);
    if (!old || unitKey(old) !== unitKey(unit)) continue;
    if (unitFiles(unit).some((f) => changed.head.has(f) || changed.base.has(f))) continue;
    for (const role of unit.roles) {
      const rel = `packets/${role}/${unit.id}.json`;
      if (!passed.has(`${unit.id}/${role}`) || !fs.existsSync(path.join(oldDir, rel))) continue;
      const packet = readJson(path.join(oldDir, rel));
      if (!citedFilesUnchanged(packet, changed)) continue;
      packet.context_digest = to.context_digest;
      remapImpactVerdicts(packet, old, unit);
      let refs = [];
      if (unit.kind === 'seam' || unit.kind === 'flow') {
        refs = unit.depends_on.flatMap((dep) => units.find((u) => u.id === dep).roles.map((r) => {
          const file = path.join(newDir, `packets/${r}/${dep}.json`);
          return fs.existsSync(file) ? { unit_id: dep, role: r, path: `packets/${r}/${dep}.json`, sha256: sha256(fs.readFileSync(file)) } : null;
        }));
        if (refs.includes(null)) continue;
        packet.dependency_refs = refs;
      }
      const errors = validatePacket(packet, { sources, unit, role, requirements: grading.requirements, items: grading.items, expectedDependencyRefs: refs });
      if (errors.length) {
        log(`not carried ${unit.id}/${role}: ${errors[0]}`);
        continue;
      }
      writeJsonAtomic(path.join(newDir, rel), packet);
      result.packets.push(`${unit.id}/${role}`);
      for (const f of packet.findings) findings.set(f.id, f);
    }
  }
  for (const [id, finding] of findings) {
    const file = path.join(oldDir, 'rebuttals', `${id}.json`);
    if (!fs.existsSync(file)) continue;
    const rebuttal = readJson(file);
    if (rebuttal.finding_sha256 !== sha256Value(finding) || !citedFilesUnchanged(rebuttal, changed)) continue;
    rebuttal.context_digest = to.context_digest;
    if (validateRebuttal(rebuttal, { sources, finding }).length) continue;
    writeJsonAtomic(path.join(newDir, 'rebuttals', `${id}.json`), rebuttal);
    result.rebuttals.push(id);
  }
  return done(null);
}

module.exports = { carryOver, changedBetween, unitKey, impactSig, remapImpactVerdicts, VOLATILE };
