'use strict';
// Read-only diagnostics on captured diff-only drafts. No model, no gate,
// no acceptance or writes to a run. Keep the original runtime's receipts.
const fs = require('node:fs');
const path = require('node:path');
const { loadContext, revisionDir, verifyContext } = require('../src/lib/freeze');
const { validatePacket, makeSources } = require('../src/lib/validate');
const { readJson, sha256Value, sha256File } = require('../src/lib/util');
const { normalizeReviewerLinks } = require('../src/lib/evidence-format');

// Diagnostic only. Check the scope proposed by the pilot on the original
// failed call and try the recorded follow-up, without asking for a rewrite.
function followup(rev, call, receipts, packet, errors, ctx, unit, sources, validate) {
  if (!errors.length || call.attempt !== 1) return null;
  const completion = require('../src/lib/packet-completion');
  const pilot = {...ctx, execution:{...ctx.execution, evidence_repair:'targeted',
    context_compaction:'compact', evidence_contract_clarity:'2a0'}};
  const spec = {unit, packetRole:packet.role};
  const t = completion.target(packet,errors,pilot,spec,sources);
  if (!t) return {mode:'no_scoped_patch'};
  const result = {paths:t.paths, graph:t.evidence?.map(e=>({
    candidates:e.candidates.length, protectedSources:e.preserve.sources?.length || 0
  }))};
  const retry = receipts.find(r=>r.label===call.label && r.attempt===2);
  if (!retry || !/^attempts\/[\w-]+$/.test(retry.attempt_dir)) return result;
  const raw = path.join(rev,retry.attempt_dir,'raw-candidate.txt');
  if (!retry.candidate_sha256 || sha256File(raw)!==retry.candidate_sha256) throw Error('Unbound retry');
  let next;
  try { next = completion.merge(t, readJson(raw), pilot, spec); }
  catch (err) { return {...result, rejected:err.message.slice(0,80)}; }
  require('../src/lib/validate').canonicalizeCandidate(next,sources,unit,{
    preserveEvidence:Boolean(t.scoped),allowedPaths:t.scoped?t.paths:null});
  if (t.evidence || t.scoped) completion.scopeDelta(t,next);
  if (!t.evidence) normalizeReviewerLinks(next,unit);
  return {...result, remaining:validate(next).length};
}

// A session deadline or a worker stall can leave a receipt without a
// completed turn. Existing output still requires its original hash.
function checkedDraft(at,call) {
  const raw=path.join(at,'raw-candidate.txt'), draft=path.join(at,'draft.json');
  if (['timeout','stall'].includes(call.error_class) && call.turns===0 && call.exit_code===1 &&
      call.candidate_sha256===null && call.output_bytes===null && !Object.hasOwn(call,'output_sha256') &&
      ![raw,draft,path.join(at,'last-message.txt')].some(file=>fs.existsSync(file)) &&
      fs.existsSync(at)) return 'NO_RESPONSE';
  if (!call.candidate_sha256 || !fs.existsSync(raw) || sha256File(raw)!==call.candidate_sha256)
    throw Error('Changed raw response');
  return fs.existsSync(draft) ? null : 'NO_DRAFT';
}

function replay(dir) {
  const ctx = loadContext(dir);
  const run = readJson(path.join(dir, 'run.json'));
  if (run.reviewer?.scope.mode !== 'diff-only') throw Error('Expected reviewer diff-only session');
  // Historical tool and policy hashes differ after a runtime update. Never
  // promote these results. Still check SHA, cleanliness, snapshots and plan.
  const drift = verifyContext(dir,ctx,{checkTool:false});
  if (drift.length) throw Error('Cannot replay changed source: '+drift.join(', '));
  const rev = revisionDir(dir, ctx.context_id);
  const sources = makeSources(dir,ctx);
  const receipts = Object.values(readJson(path.join(rev,'receipts.json'))).flat();
  const rows = [];
  for (const call of receipts) {
    if (!/^attempts\/[\w-]+$/.test(call.attempt_dir)) throw Error('Unexpected attempt path');
    const at = path.join(rev,call.attempt_dir);
    const status=checkedDraft(at,call);
    const draft = path.join(at,'draft.json');
    const id = path.basename(at);
    if (status) { rows.push({id,status}); continue; }
    const before = readJson(draft);
    const unit = run.review.units.find(u=>u.id===before.unit_id);
    if (!unit && run.review.units.some(u=>u.id+'_vote'===before.unit_id)) {
      rows.push({id,status:'AUXILIARY_VOTE'}); continue;
    }
    if (!unit || unit.depends_on?.length || before.context_digest!==ctx.context_digest) throw Error('Unsupported or inconsistent draft');
    const validate = pkt => validatePacket(pkt,{sources,unit,role:pkt.role,requirements:null,items:[],expectedDependencyRefs:[]});
    const errors = validate(before);
    const after = structuredClone(before);
    const edits = errors.some(e=>e.includes('missing required field')) ? [] : normalizeReviewerLinks(after,unit);
    const remaining = validate(after);
    const restored = structuredClone(after);
    for (const [i,f] of restored.findings.entries()) {
      const original = before.findings[i].evidence_links;
      const links = f.evidence_links;
      if (!links || !original) continue;
      for (const key of ['supports','counter_evidence']) {
        if (sha256Value(links[key]) === sha256Value(original[key])) continue;
        if (links[key].length || !original[key].every(v=>links.limitations.includes('Unlinked '+key+': '+v)))
          throw Error('Missing or reclassified reference');
        links[key] = original[key];
      }
      links.limitations = links.limitations.slice(0,original.limitations.length);
    }
    if (sha256Value(restored)!==sha256Value(before) || !errors.length && (remaining.length || edits.length))
      throw Error('Claim, quote, source role or previously valid packet changed');
    const repair = require('../src/lib/packet-completion').repairReviewerDispatch(after,remaining,ctx,
      {unit,packetRole:before.role},sources);
    const fixed = repair && validate(repair.packet).length===0;
    if (fixed) {
      // Reconstruct the complete previous object. Only exact quote copies
      // from an existing row and one-to-one graph ID substitutions may differ.
      const original = structuredClone(repair.packet);
      for (const {from,to} of repair.origins) {
        const rows = original.impact_verdicts;
        const copied = rows.find(v=>v.caller===to).evidence.pop();
        if (!rows.find(v=>v.caller===from).evidence.some(ev=>sha256Value(ev)===sha256Value(copied)))
          throw Error('Added caller quote was not in the original packet');
      }
      for (const [i,f] of original.findings.entries()) {
        if (!f.evidence_links) continue;
        for (const key of ['supports','counter_evidence']) {
          const ids = f.evidence_links[key];
          const prior = after.findings[i].evidence_links[key];
          for (const [j,id] of ids.entries()) {
            if (id===prior[j]) continue;
            const hit = unit.evidence_contract.refs.filter(r=>r.program_id===prior[j]);
            if (hit.length!==1 || hit[0].id!==id) throw Error('Ambiguous graph ID');
            ids[j]=prior[j];
          }
        }
      }
      if (sha256Value(original)!==sha256Value(after)) throw Error('Unexpected dispatch change');
    }
    const closing = require('../src/lib/evidence-format').extendClosingQuote(after,remaining,sources);
    const joined = closing && validate(closing.packet).length === 0;
    if (joined) {
      const {finding,from,to,lines} = closing.origin;
      const copy = structuredClone(closing.packet);
      const evidence = copy.findings[finding].evidence;
      const frag = evidence[to].quote.split('\n');
      if (frag.slice(0,lines).join('\n') !== evidence[from].quote.split('\n').slice(-lines).join('\n'))
        throw Error('Added context outside the earlier citation');
      evidence[to].start_line += lines;
      evidence[to].quote = frag.slice(lines).join('\n');
      if (sha256Value(copy)!==sha256Value(after)) throw Error('Unexpected closing quote change');
    }
    const accepted = fixed ? repair.packet : joined ? closing.packet : !remaining.length ? after : null;
    rows.push({id,hash:sha256File(draft),findings:before.findings.length,before:errors.length,
      after:accepted?0:remaining.length,edits:edits.length,
      ...(joined ? {closingQuote:closing.origin} : {}),
      ...(fixed ? {callerCopies:repair.origins,graphAliases:repair.aliases} : {}),
      ...(accepted ? {unit:unit.id,role:before.role,reviewed:accepted.coverage.filter(c=>c.disposition==='reviewed' && c.id.startsWith('file:')).map(c=>c.id.slice(5))} : {}),
      followup:accepted?null:followup(rev,call,receipts,after,remaining,ctx,unit,sources,validate)});
  }
  return {pr:run.identity.pr, context:ctx.context_id, rows};
}
if (require.main===module) {
  const args=process.argv.slice(2);
  if(!args.length) throw Error('Pass one or more reviewer session directories');
  console.log(JSON.stringify(args.map(replay),null,2));
}
module.exports={replay,checkedDraft};
