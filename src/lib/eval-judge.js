'use strict';
const contextBudget = require('./context-budget');
// Opt-in cross-family binary LLM judge for unlabelled eval findings and
// pairwise A/B audits (never mutates ground-truth case labels).
// Mitigates judge biases mechanically:
//   - Cross-family model check (refuses same family as reviewer unless opted in)
//   - 3-question binary rubric (real_defect, valid_trigger, actionable_fix)
//   - Double-swap position calibration on pairwise A/B (audit fails if flip > 5%)
//   - Pinned (judge_model, rubric_version, prompt_sha256)
const path = require('node:path');
const { sha256, writeJsonAtomic, parseModelJson, nowIso } = require('./util');
const evals = require('./eval');

const RUBRIC_VERSION = '1.0';

function modelFamily(name) {
  const s = String(name || '').toLowerCase();
  if (!s) return 'unknown';
  if (/claude|sonnet|opus|haiku/.test(s)) return 'anthropic';
  if (/gemini/.test(s)) return 'google';
  if (/deepseek/.test(s)) return 'deepseek';
  if (/qwen/.test(s)) return 'qwen';
  if (/glm/.test(s)) return 'zhipu';
  if (/llama/.test(s)) return 'meta';
  if (/gpt|o[134]-|codex|luna|sol|astra/.test(s)) return 'openai';
  return s.split(/[-/:]/)[0] || 'unknown';
}

function assertCrossFamily(reviewerModel, judgeModel, { allowSameFamily = false } = {}) {
  if (!judgeModel) throw new Error('judgeModel is required for cross-family evaluation');
  const rf = modelFamily(reviewerModel);
  const jf = modelFamily(judgeModel);
  if (!allowSameFamily && rf !== 'unknown' && jf !== 'unknown' && rf === jf) {
    throw new Error(`same-family judge refused (${reviewerModel} vs ${judgeModel}, both ${rf}); pass a different model family or --allow-same-family`);
  }
  return { reviewer_family: rf, judge_family: jf };
}

function singlePrompt(finding, caseInfo) {
  return [
    'You are an independent senior engineer auditing a single code review finding.',
    'Do not reward verbosity or persuasive tone. Answer strictly three binary questions in JSON:',
    '{"real_defect": true|false, "valid_trigger": true|false, "actionable_fix": true|false, "reason": "one short sentence"}',
    '',
    `Case: ${caseInfo.id} (${caseInfo.base}..${caseInfo.head})`,
    `Severity: ${finding.severity}`,
    `Title: ${finding.title}`,
    `Current (ASIS): ${finding.asis || ''}`,
    `Expected (TOBE): ${finding.tobe || ''}`,
    `Impact: ${finding.impact || ''}`,
    `Location: ${finding.path || '?'}:${(finding.lines || []).join('-')}`,
  ].join('\n');
}

function pairwisePrompt(aText, bText, caseInfo) {
  return [
    'You are an independent senior engineer comparing two anonymized code review outputs (A and B) for the same change.',
    'Ignore length and formatting style; decide solely by concrete bug validity and low noise.',
    'Reply strictly in JSON: {"winner": "A"|"B"|"tie", "reason": "one short sentence"}',
    '',
    `Case: ${caseInfo.id}`,
    '--- OUTPUT A ---',
    aText,
    '--- OUTPUT B ---',
    bText,
  ].join('\n');
}

// Judge all unlabelled findings of a stored eval run and report Augmented Precision.
async function judgeRun(runId, { executor, judgeModel, allowSameFamily = false, log = () => {} }) {
  const card = evals.scoredNow(runId);
  const families = assertCrossFamily(card.model, judgeModel, { allowSameFamily });
  const outDir = path.join(evals.evalDir(), 'runs', runId);
  const templateHash = sha256(singlePrompt({ severity: '', title: '', asis: '', tobe: '', impact: '', path: '', lines: [] }, { id: '', base: '', head: '' }));
  const judged = [], unscored = [];
  for (const s of card.cases) {
    const runDir = s.run_dir ? path.join(outDir, s.run_dir) : null;
    const rev = runDir ? evals.reviewFindings(runDir) : null;
    const byId = new Map(((rev && rev.shown) || []).map((f) => [f.id, f]));
    for (const f of (s.details && s.details.findings) || []) {
      if (f.verdict !== 'unlabelled') continue;
      const full = byId.get(f.id) || f;
      // Deterministic pre-gate: skip findings without concrete code coordinates.
      if (!f.path || !Array.isArray(f.lines)) continue;
      const prompt = singlePrompt({ ...full, path: f.path, lines: f.lines }, { id: s.id, base: '', head: '' });
      const res = await contextBudget.direct(executor,{ prompt, model: judgeModel, label: `judge-${s.id}-${f.id}` });
      if (res.error_class === 'context_overflow') {
        unscored.push({case_id:s.id,finding_id:f.id,reason:res.error_class});
        continue;
      }
      const parsed = parseModelJson(res.output || res.text || '');
      const real = Boolean(parsed.real_defect);
      const trigger = Boolean(parsed.valid_trigger);
      const fix = Boolean(parsed.actionable_fix);
      const augmentedTp = real && trigger && fix;
      judged.push({
        case_id: s.id,
        finding_id: f.id,
        severity: f.severity,
        real_defect: real,
        valid_trigger: trigger,
        actionable_fix: fix,
        augmented_tp: augmentedTp,
        reason: String(parsed.reason || '').slice(0, 240),
      });
      log(`judge ${s.id}/${f.id}: ${augmentedTp ? 'TP' : 'FP'}`);
    }
  }
  const t = card.totals;
  const augTp = judged.filter((j) => j.augmented_tp).length;
  const augFp = judged.length - augTp;
  const totalTp = (t.tp || 0) + augTp;
  const totalFp = (t.fp || 0) + augFp;
  const augmentedPrecision = totalTp + totalFp ? Math.round((totalTp / (totalTp + totalFp)) * 1000) / 1000 : null;
  const report = {
    schema_version: '1.0',
    run_id: runId,
    at: nowIso(),
    judge_model: judgeModel,
    rubric_version: RUBRIC_VERSION,
    prompt_sha256: templateHash,
    ...families,
    grounded: { tp: t.tp || 0, fp: t.fp || 0, unlabelled: t.unlabelled || 0, precision: t.precision, recall: t.recall },
    augmented: { judged: judged.length, added_tp: augTp, added_fp: augFp, precision: augmentedPrecision },
    items: judged, unscored,
  };
  writeJsonAtomic(path.join(outDir, 'judge.json'), report);
  return report;
}

// Double-swap pairwise calibration: every pair is judged in both (A, B) and (B, A).
// Order-inconsistent flips become ties, and audit_passed requires flip_rate <= 0.05.
async function judgePairwise(pairs, { executor, judgeModel, reviewerModel = null, allowSameFamily = false }) {
  const families = assertCrossFamily(reviewerModel, judgeModel, { allowSameFamily });
  const results = [];
  let flips = 0;
  for (const p of pairs) {
    const call = (a,b,order) => contextBudget.direct(executor,{prompt:pairwisePrompt(a,b,p),model:judgeModel,label:'pair-'+p.id+'-'+order});
    const first = await call(p.a,p.b,'ab');
    const second = first.error_class === 'context_overflow' ? first : await call(p.b,p.a,'ba');
    if (second.error_class === 'context_overflow') {
      results.push({id:p.id,winner:null,unscored:'context_overflow'});
      continue;
    }
    const r1 = parseModelJson(first.output || '');
    const r2 = parseModelJson(second.output || '');
    const w1 = r1.winner; // A | B | tie
    const w2Mapped = r2.winner === 'A' ? 'B' : r2.winner === 'B' ? 'A' : 'tie';
    const flipped = w1 !== w2Mapped;
    if (flipped) flips += 1;
    results.push({ id: p.id, forward: w1, reverse_mapped: w2Mapped, flipped, winner: flipped ? 'tie' : w1 });
  }
  const flipRate = pairs.length ? Math.round((flips / pairs.length) * 10000) / 10000 : 0;
  return {
    rubric_version: RUBRIC_VERSION,
    judge_model: judgeModel,
    ...families,
    pairs: pairs.length,
    flips,
    flip_rate: flipRate,
    audit_passed: flipRate <= 0.05 && !results.some(r=>r.unscored),
    wins: {
      A: results.filter((r) => r.winner === 'A').length,
      B: results.filter((r) => r.winner === 'B').length,
      tie: results.filter((r) => r.winner === 'tie').length,
    },
    results,
  };
}

module.exports = { judgeRun, judgePairwise, modelFamily, assertCrossFamily, RUBRIC_VERSION };
