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
// The behavior digest binds a revision. Any opt-in assessment visible
// to a worker is compared as part of that unit's evidence contract.
const VOLATILE = new Set(['behavior-binding','evidence-graph','static', 'flow-graph', 'evidence-pack', 'plan', 'pr-body', 'ticket-evidence', 'knowledge-bank', 'rejection-hints']);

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
  // Compare semantic content here. validatePacket still rejects stale reference IDs.
  if(rest.evidence_contract)rest.evidence_contract={...rest.evidence_contract,
    refs:rest.evidence_contract.refs.map(({id,program_id,...ref})=>ref)};
  const normImpacts = (impacts || []).map(impactSig).sort();
  const normLeads = (leads || []).map(leadSig).sort();
  const normFlows = flows?.some(f=>f.paths?.length)
    ? flows.map(f=>sha256Value((f.paths||[]).map(p=>({nodes:p.nodes,sinks:p.sinks,impact:p.impact})))).sort()
    : unit.kind === 'flow'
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

function buildOneHopNeighbors(staticDoc) {
  const map = new Map();
  const edges = (staticDoc && staticDoc.impact && Array.isArray(staticDoc.impact.edges)) ? staticDoc.impact.edges : [];
  const add = (a, b) => {
    if (!a || !b || a === b) return;
    if (!map.has(a)) map.set(a, new Set());
    map.get(a).add(b);
  };
  for (const e of edges) {
    if (!e || e.repo || !e.from || !e.to) continue;
    add(e.from.path, e.to.path);
    add(e.to.path, e.from.path);
  }
  return map;
}

function unitHasChangedGraphNeighbor(unit, changed, neighborsByFile) {
  if (!neighborsByFile || !neighborsByFile.size) return false;
  for (const f of unitFiles(unit)) {
    const neigh = neighborsByFile.get(f);
    if (!neigh) continue;
    for (const n of neigh) {
      if (changed.head.has(n) || changed.base.has(n)) return true;
    }
  }
  return false;
}

// Returns { packets: [keys], rebuttals: [ids], invalidated_by_graph: [unitId], skipped: reason|null }.
function carryOver({ runDir, from, to, units, grading, log = () => {} }) {
  const result = { from_context_id: from.context_id, at: nowIso(), packets: [], rebuttals: [], invalidated_by_graph: [], skipped: null };
  const done = (reason) => {
    if (reason) result.skipped = reason;
    writeJsonAtomic(path.join(revisionDir(runDir, to.context_id), 'carried.json'), result);
    log(reason ? `no carry-over from ${from.context_id}: ${reason}` : `carried over from ${from.context_id}: ${result.packets.length} packet(s), ${result.rebuttals.length} rebuttal(s)`);
    return result;
  };
  if (from.context_id === to.context_id) return done('same context');
  if (from.tool_sha256 !== to.tool_sha256) return done('the review tool changed');
  if (from.grading_sha256 !== to.grading_sha256) return done('ticket or SPEC inputs changed');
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

  const staticDoc = require('./freeze').staticEvidence(runDir,to) || {};
  const neighborsByFile = buildOneHopNeighbors(staticDoc);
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
    if (unitHasChangedGraphNeighbor(unit, changed, neighborsByFile)) {
      result.invalidated_by_graph.push(unit.id);
      log(`not carried ${unit.id}: 1-hop caller/callee neighbor changed`);
      continue;
    }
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

function titleTokens(s) {
  return new Set(String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(/\s+/).filter((w) => w.length >= 3));
}

function tokenOverlap(a, b) {
  const sa = titleTokens(a);
  const sb = titleTokens(b);
  if (!sa.size || !sb.size) return 0;
  let hit = 0;
  for (const w of sa) if (sb.has(w)) hit += 1;
  return hit / Math.min(sa.size, sb.size);
}

function loadOpenFindingsForContext(runDir, contextId, validation) {
  if (!validation || !Array.isArray(validation.findings)) return [];
  const dir = revisionDir(runDir, contextId);
  const detailMap = new Map();
  for (const job of validation.jobs || []) {
    if (job.status !== 'EXECUTED_PASS') continue;
    const pkt = readJsonIfExists(path.join(dir, 'packets', job.role, `${job.unit_id}.json`));
    for (const f of (pkt && pkt.findings) || []) detailMap.set(f.id, f);
  }
  const out = [];
  for (const m of validation.findings) {
    if (!m || m.state === 'withdrawn' || m.suggestion || m.canonical === false) continue;
    const f = detailMap.get(m.id);
    const code = f && Array.isArray(f.evidence) ? f.evidence.find((e) => e && e.kind === 'code') : null;
    out.push({
      id: m.id,
      severity: m.severity,
      title: (f && f.title) || m.id,
      path: code ? code.path : null,
      start_line: code ? code.start_line : 0,
    });
  }
  return out;
}

function findingsExactMatch(a, b) {
  if (a.id && b.id && a.id === b.id && (!a.path || !b.path || a.path === b.path)) return true;
  if (a.path && b.path && a.path === b.path && tokenOverlap(a.title, b.title) >= 0.65) return true;
  return false;
}

function findingsFuzzyMatch(a, b) {
  if (!a.path || !b.path || a.path !== b.path) return false;
  if (tokenOverlap(a.title, b.title) >= 0.45) return true;
  if (a.start_line && b.start_line && Math.abs(a.start_line - b.start_line) <= 2) return true;
  return false;
}

function computeFindingDelta({ runDir, fromContextId, toValidation }) {
  if (!fromContextId || !toValidation) return null;
  const oldDir = revisionDir(runDir, fromContextId);
  const oldValidation = readJsonIfExists(path.join(oldDir, 'validation.json'));
  if (!oldValidation) return null;
  const oldOpen = loadOpenFindingsForContext(runDir, fromContextId, oldValidation);
  const newOpen = loadOpenFindingsForContext(runDir, toValidation.context_id, toValidation);
  const matchedNew = new Set();
  const matchedOld = new Set();
  const persisting = [];
  // Pass 1: exact (id+path) or strong title overlap first so nearby findings cannot steal matches.
  oldOpen.forEach((ofnd, oi) => {
    const matchIdx = newOpen.findIndex((nf, i) => !matchedNew.has(i) && findingsExactMatch(ofnd, nf));
    if (matchIdx >= 0) {
      matchedOld.add(oi);
      matchedNew.add(matchIdx);
      persisting.push({ old_id: ofnd.id, id: newOpen[matchIdx].id, severity: newOpen[matchIdx].severity, title: newOpen[matchIdx].title, path: newOpen[matchIdx].path });
    }
  });
  // Pass 2: fuzzy anchor/title match for re-numbered findings.
  const resolved = [];
  oldOpen.forEach((ofnd, oi) => {
    if (matchedOld.has(oi)) return;
    const matchIdx = newOpen.findIndex((nf, i) => !matchedNew.has(i) && findingsFuzzyMatch(ofnd, nf));
    if (matchIdx >= 0) {
      matchedNew.add(matchIdx);
      persisting.push({ old_id: ofnd.id, id: newOpen[matchIdx].id, severity: newOpen[matchIdx].severity, title: newOpen[matchIdx].title, path: newOpen[matchIdx].path });
    } else {
      resolved.push(ofnd);
    }
  });
  const newly_introduced = newOpen.filter((_, i) => !matchedNew.has(i));
  return { from_context_id: fromContextId, resolved, persisting, newly_introduced };
}

// Observation only. Keep previous refs for checking historical dependencies.
// Never write candidate packets, modify receipts or bypass a scheduled job.
function reuseContract(c) {
  const derived=new Set(['plan','static','context-plan','flow-graph','evidence-pack','evidence-graph']);
  return sha256Value([c.project||null,c.tool_sha256,c.execution,c.source.related||[],c.grading_sha256||null,
    c.inputs.filter(i=>!derived.has(i.id)).map(i=>[i.id,i.kind,i.sha256])]);
}

function sameAssignment(old,unit,changed,a,b) {
  if (!old || !unitFiles(unit).length) return false;
  const key=({status,...rest})=>sha256Value(rest);
  if(key(old)!==key(unit) || unitHasChangedGraphNeighbor(unit,changed,a)) return false;
  return unitFiles(unit).every(f=>!changed.head.has(f) && !changed.base.has(f) &&
    canonicalJson([...(a.get(f)||[])].sort())===canonicalJson([...(b.get(f)||[])].sort()));
}

function shadowReuse({runDir,from,to,grading,binding}) {
  const reject=reason=>({eligible:[],reason});
  if(!from || from.context_id===to.context_id || !binding) return reject('missing_history');
  if(reuseContract(from)!==reuseContract(to) || [from,to].some(c=>
      c.inputs.some(i=>['system-knowledge','knowledge-bank'].includes(i.id)) ||
      !c.inputs.some(i=>i.id==='context-plan'))) return reject('contract_changed');
  function snapshot(c) {
    const dir=revisionDir(runDir,c.context_id);
    const review=readJson(path.join(dir,'units.json'));
    if(planDigest(review)!==c.plan_sha256) throw Error('stale plan');
    const doc=require('./freeze').staticEvidence(runDir,c);
    if(!Array.isArray(doc?.impact?.edges)) throw Error('missing graph');
    return {units:require('./context-split').load(dir,c,review).units,neighbors:buildOneHopNeighbors(doc)};
  }
  const v=readJson(path.join(revisionDir(runDir,from.context_id),'validation.json'));
  if(v.context_id!==from.context_id || !v.complete) return reject('incomplete');
  const bytes=new Map();
  require('./artifacts').verifyArtifacts(runDir,v,{validation_sha256:binding},bytes);
  const a=snapshot(from),b=snapshot(to);
  const changed={};
  for(const rev of ['head','base']) {
    const key=rev+'_sha';
    changed[rev]=changedBetween(to.source.checkout,from.source[key],to.source[key]);
    if(!changed[rev]) return reject('missing_commit');
  }
  const sources=makeSources(runDir,to),eligible=[];
  const passed=new Set(v.jobs.filter(j=>j.status==='EXECUTED_PASS').map(j=>j.unit_id+'/'+j.role));
  for(const unit of b.units.filter(u=>u.context_parent)) {
    if(!sameAssignment(a.units.find(o=>o.id===unit.id),unit,changed,a.neighbors,b.neighbors)) continue;
    const refs=unit.depends_on.flatMap(id=>b.units.find(u=>u.id===id).roles.map(role=>
      eligible.includes(id+'/'+role) && v.artifacts.packets.find(p=>p.unit_id===id && p.role===role)));
    if(refs.some(p=>!p)) continue;
    for(const role of unit.roles) {
      if(!passed.has(unit.id+'/'+role)) continue;
      const packet=JSON.parse(bytes.get('packets/'+role+'/'+unit.id+'.json'));
      if(packet.context_digest!==from.context_digest || !citedFilesUnchanged(packet,changed)) continue;
      packet.context_digest=to.context_digest;
      if(!validatePacket(packet,{sources,unit,role,...grading,expectedDependencyRefs:refs}).length)
        eligible.push(unit.id+'/'+role);
    }
  }
  return {eligible,reason:null};
}

module.exports = { shadowReuse, reuseContract, sameAssignment, carryOver, changedBetween, unitKey, impactSig, remapImpactVerdicts, buildOneHopNeighbors, computeFindingDelta, VOLATILE };
