'use strict';
// Human-facing views rendered from validated artifacts only.
const fs = require('node:fs');
const path = require('node:path');
const { readJson, readJsonIfExists } = require('./util');
const { revisionDir, loadContext } = require('./freeze');
const { packetRel } = require('./driver');
const { SEVERITY_RANK } = require('./cluster');
const memory = require('./memory');
const { effectiveAliases } = require('./outcome');
const { loadRefactor } = require('./refactor');
const { loadAdvice } = require('./solution-advisor');
const { renderProfileLine } = require('./repo-profile');
const brief = require('./brief');
const { buildSummary, matchesRevision } = require('./reviewer-summary');
const securityCoverage = require('./security-coverage');

const STATE_TEXT = {
  stands: 'red-team defense failed — finding stands',
  disputed: 'disputed by red-team (kept open for human review)',
  withdrawn: 'withdrawn by red-team',
  unresolved: 'red-team could not decide',
  unverified: 'no valid rebuttal',
  not_challenged: 'P3/P4 — not challenged',
};

function fence(lang, text) {
  const ticks = String(text).includes('```') ? '````' : '```';
  return `${ticks}${lang}\n${String(text).replace(/\n$/, '')}\n${ticks}`;
}

function langOf(file) {
  if (/\.py$/.test(file)) return 'python';
  if (/\.(java|kt)$/.test(file)) return 'java';
  if (/\.xml$/.test(file)) return 'xml';
  if (/\.sql$/.test(file)) return 'sql';
  return '';
}

function diffBlock(asis, tobe) {
  const minus = String(asis).replace(/\n$/, '').split('\n').map((l) => `- ${l}`);
  const plus = String(tobe).replace(/\n$/, '').split('\n').map((l) => `+ ${l}`);
  return fence('diff', [...minus, ...plus].join('\n'));
}

function loadArtifacts(runDir, validation) {
  const dir = revisionDir(runDir, validation.context_id);
  const findings = new Map();
  const findingUnits = new Map();
  for (const job of validation.jobs) {
    if (job.status !== 'EXECUTED_PASS') continue;
    const packet = readJson(path.join(dir, packetRel(job.unit_id, job.role)));
    for (const f of packet.findings) {
      findings.set(f.id, f);
      findingUnits.set(f.id, job.unit_id);
    }
  }
  const rebuttal = (id) => readJsonIfExists(path.join(dir, 'rebuttals', `${id}.json`));
  const synthesis = validation.synthesis && validation.synthesis.valid ? readJson(path.join(dir, 'synthesis.json')) : null;
  return { findings, findingUnits, rebuttal, synthesis };
}

const BLOCKING_SEVERITIES = new Set(['P1', 'P2']);

// A quote shows where the code is, not that the defect can be reached. From
// the frozen call graph: who calls the method the finding sits in, and how
// sure that is. A hint for the person, not a verdict.
function reachability(f, impact, source) {
  if (!impact || !impact.edges) return null;
  const anchor = memory.anchorOf(f, source);
  if (!anchor.symbol) return null;
  const edges = impact.edges.filter((e) => e.to.symbol === anchor.symbol && e.to.path === anchor.path);
  const changed = (impact.changed || []).some((c) => c.symbol === anchor.symbol && c.path === anchor.path);
  if (!changed) return `\`${anchor.symbol}\` is not among the changed declarations; its callers were not analysed.`;
  if (!edges.length) return `no caller of \`${anchor.symbol}\` found in this repository${(impact.related || []).length ? ' or the related ones' : ''} — reachability is unknown (entry point, reflection, another service?).`;
  const by = {};
  for (const e of edges) by[e.confidence] = (by[e.confidence] || 0) + 1;
  const sample = edges.filter((e) => e.confidence !== 'name-only').slice(0, 3).map((e) => `${e.repo ? `[${e.repo}] ` : ''}${e.from.symbol} (${e.from.path}:${e.from.line})`);
  return `\`${anchor.symbol}\` is reached from ${Object.entries(by).map(([k, n]) => `${n} ${k}`).join(', ')} site(s)${sample.length ? `, e.g. ${sample.join('; ')}` : ''}.`;
}

// The first citation may describe a caller or the symptom. Resolve the
// replacement from reviewed quotes without reopening a mutable checkout.
function suggestedFixFile(f) {
  const before = f.fix.asis?.replace(/\r\n/g, '\n').trim();
  const files = new Set();
  if (before) {
    for (const e of f.evidence) {
      if (e.kind !== 'code' || e.revision === 'base' || e.repo || !e.path) continue;
      if (e.quote?.replace(/\r\n/g, '\n').includes(before)) files.add(e.path);
    }
  }
  if (files.size === 1) return files.values().next().value;
  return files.size ? 'matches multiple files' : 'file unconfirmed';
}

function renderFinding(f, meta, rebuttal) {
  const code = f.evidence.find((e) => e.kind === 'code');
  const out = [];
  out.push(`### [${f.severity}] ${f.title}`);
  out.push('');
  const tier = meta.trust_tier || require('./outcome').trustTierOf(meta);
  const tierTag = tier ? ` · [${tier}]` : meta.corroborated ? ' · corroborated' : '';
  const state = meta.state === 'stands' && meta.rebuttal_skipped === 'corroborated:multi+tool'
    ? 'rebuttal skipped — corroborated by multiple reviewers and a tool'
    : STATE_TEXT[meta.state] || meta.state;
  out.push(`\`${f.id}\` · confidence ${f.confidence} · votes ${meta.votes}${meta.cluster_id ? ` (${meta.cluster_id})` : ''}${tierTag} · ${state}`);
  out.push('');
  out.push(`**Evidence**: ${f.evidence.filter((e) => e.kind === 'code').map((e) => `\`${e.repo ? e.repo + (e.source_ref_id ? '@'+e.source_ref_id.slice(0,12) : '')+' ' : ''}${e.path}:${e.start_line}-${e.end_line}\`${e.revision === 'base' ? ' (base)' : ''}`).join(', ')}`);
  out.push('', `**ASIS** — ${f.asis}`, '', `**TOBE** — ${f.tobe}`);
  out.push('', `**Authority**: ${f.authority.kind} \`${f.authority.id}\``);
  out.push('', '**Trigger scenario**', `1. Given ${f.trigger.given}`, `2. When ${f.trigger.when}`, `3. Then ${f.trigger.then}`);
  out.push('', `**Impact** — ${f.impact}`);
  if (f.fix.kind === 'code_change') {
    out.push('', `**Suggested fix** (${suggestedFixFile(f)}) — ${f.fix.reason}`, '', diffBlock(f.fix.asis, f.fix.tobe));
  } else {
    out.push('', `**Fix**: not a code change — ${f.fix.reason}`);
  }
  if (meta.state === 'disputed' && rebuttal && rebuttal.reason) {
    out.push('', `**Red-team challenge (disputed)** — ${rebuttal.reason}`);
  }
  if (rebuttal) {
    out.push('', `**Rebuttal** \`${rebuttal.verdict}\`${meta.rebuttal_from && meta.rebuttal_from !== f.id ? ` (inherited from ${meta.rebuttal_from})` : ''} — tried: ${rebuttal.defense_attempted}. ${rebuttal.reason}`);
  }
  if (code) {
    const saved = code.quote.split('\n').length;
    const cited = code.end_line - code.start_line + 1;
    const size = saved < cited ? ' · ' + saved + (saved === 1 ? ' line' : ' lines') + ' of saved text for ' + cited + ' cited lines' : '';
    out.push('', '<details><summary>Quoted code' + size + '</summary>', '', fence(langOf(code.path), code.quote), '', '</details>');
  }
  return out.join('\n');
}

// Why the runtime dropped a suggestion, in the order the report counts them.
const DROPPED_TEXT = [
  ['not_simpler', 'not measurably simpler'],
  ['overlaps_finding', 'on lines an open defect finding quotes'],
  ['out_of_scope', 'on lines this PR did not add'],
  ['overlaps_suggestion', 'overlapping an earlier suggestion'],
  ['invalid', 'no longer locatable'],
];

// The refactor lane (ARW_REFACTOR): absent when it did not run. Suggestions
// are validated and triaged again on every render (refactor.loadRefactor).
function renderRefactor(runDir, validation) {
  const dir = revisionDir(runDir, validation.context_id);
  const context = readJsonIfExists(path.join(dir, 'context.json'));
  const r = context ? loadRefactor(runDir, context) : null;
  if (!r) return [];
  const out = ['## Refactor suggestions (not in the verdict)', ''];
  out.push('Simpler code for lines this PR added. The runtime keeps a suggestion only when its replacement measures simpler (code lines, nesting, branches) and passes the static lint gate (`ARW_REFACTOR_LINT_GATE`: 0 new linter/secret hits; no tests are executed). None of this changes the recommendation.', '');
  const calls = (readJsonIfExists(path.join(dir, 'receipts.json'), {}) || {})['refactor/suggestions.json'] || [];
  const sum = (k) => calls.reduce((n, c) => n + ((c.usage && c.usage[k]) || 0), 0);
  if (calls.length) out.push(`- simplifier: ${calls.length} call(s), tokens in ${sum('input_tokens')} / out ${sum('output_tokens')} (not counted in the review calls above)`);
  if (r.status === 'SKIPPED') out.push(`- skipped: ${r.reason}`);
  else if (r.status !== 'EXECUTED_PASS') out.push(`- The simplifier gave no valid answer (${r.status}${r.reason ? `: ${String(r.reason).slice(0, 200)}` : ''}).`);
  else if (r.errors.length) out.push(`- The stored suggestions no longer pass validation (${r.errors.length} error(s); first: ${r.errors[0].slice(0, 200)}): none is shown.`);
  else if (!r.suggestions.some((x) => x.status !== 'BROKEN')) out.push('- no suggestion to show.');
  const dropped = DROPPED_TEXT.filter(([k]) => r.dropped[k]).map(([k, text]) => `${r.dropped[k]} ${text}`);
  const total = Object.values(r.dropped).reduce((a, b) => a + b, 0);
  if (total) out.push(`- ${total} dropped by the runtime: ${dropped.join(', ')}`);
  if (r.invalid) out.push(`- ${r.invalid} invalid suggestion(s) dropped after the last repair attempt`);
  // Named, not offered: applying it introduced a new linter or secret hit.
  for (const s of r.suggestions.filter((x) => x.status === 'BROKEN')) out.push(`- \`${s.id}\` [${s.kind}] ${s.title} — rejected: ${s.verification.reason}`);
  out.push('');
  for (const s of r.suggestions.filter((x) => x.status !== 'BROKEN')) {
    const m = s.metrics;
    out.push(`### \`${s.id}\` [${s.kind}] ${s.title}`, '');
    out.push(`\`${s.span.path}:${s.span.start}-${s.span.end}\` · code lines ${m.before.lines} → ${m.after.lines} · nesting ${m.before.nesting} → ${m.after.nesting} · branches ${m.before.branches} → ${m.after.branches} · **${s.status}**${s.verification && s.verification.reason ? ` (${s.verification.reason})` : ''}`, '');
    out.push(s.reason, '');
    if (s.reuse) out.push(`Reuses \`${s.reuse.path}:${s.reuse.start_line}\`: \`${String(s.reuse.quote).split('\n')[0].trim()}\``, '');
    out.push(diffBlock(s.fix.asis, s.fix.tobe), '');
  }
  return out;
}

// The solution advisor lane (ARW_SOLUTION_ADVISOR=on): absent when it did not run.
function renderAdvisor(runDir, validation) {
  const dir = revisionDir(runDir, validation.context_id);
  const context = readJsonIfExists(path.join(dir, 'context.json'));
  const a = context ? loadAdvice(runDir, context) : null;
  if (!a) return [];
  const out = ['## Solution advisor (remediation options — not in the verdict)', ''];
  if (a.status === 'SKIPPED') {
    out.push(`- skipped: ${a.reason || 'no standing defect clusters'}`, '');
    return out;
  }
  if (a.status !== 'EXECUTED_PASS') {
    out.push(`- The solution advisor gave no valid answer (${a.status}${a.reason ? `: ${String(a.reason).slice(0, 200)}` : ''}).`, '');
    return out;
  }
  const cell = (s) => String(s || '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
  for (const c of a.clusters || []) {
    out.push(`### Cluster \`${c.cluster_id}\` (${c.finding_ids.join(', ')})`, '');
    out.push('| Option | Kind | Effort | Risk | Summary | Trade-offs |', '|---|---|---|---|---|---|');
    for (const o of c.options || []) {
      const rec = o.id === c.recommended_option_id ? `**${o.id} (recommended)**` : o.id;
      out.push(`| ${rec} | \`${o.kind}\` | ${o.effort} | ${o.risk} | ${cell(o.summary)} | ${cell(o.tradeoffs)} |`);
    }
    out.push('', `**Recommended (\`${c.recommended_option_id}\`)** — ${c.rationale}`, '');
    if (c.plan_steps && c.plan_steps.length) {
      out.push('**Plan steps**');
      c.plan_steps.forEach((step, idx) => out.push(`${idx + 1}. ${step}`));
      out.push('');
    }
    if (c.follow_up_pr) out.push(`**Follow-up PR**: ${c.follow_up_pr}`, '');
  }
  return out;
}

function readBehavior(runDir, contextId) {
  if (!contextId || !fs.existsSync(path.join(revisionDir(runDir, contextId), 'behavior.json'))) return { lines: [] };
  try {
    const view = require('./behavior/view');
    const snapshot = view.load(runDir, contextId);
    const imports = require('./behavior/execution').records(snapshot.dir, snapshot.b, undefined, snapshot.checkout);
    return { behavior: snapshot.b, imports, lines: view.lines(snapshot.b, imports) };
  } catch {
    return { lines: ['', 'Observable behavior unavailable. Check the snapshot digest.', ''] };
  }
}

function securityForReport(runDir, frozen, validation, identity) {
  if (frozen?.execution?.assurance === 'off') return null;
  const unavailable = status => securityCoverage.coverage({ unavailable: status });
  if (!frozen) return unavailable('UNAVAILABLE');
  if (validation.drift?.length) return unavailable('STALE');
  if (!matchesRevision(frozen, validation, identity)) return unavailable('STALE');
  let plan, rules;
  try {
    plan = readJsonIfExists(path.join(revisionDir(runDir, frozen.context_id), 'units.json'));
    if (!Array.isArray(plan?.units) || !frozen.plan_sha256) return unavailable('UNAVAILABLE');
    if (require('./freeze').planDigest(plan) !== frozen.plan_sha256) return unavailable('STALE');
    rules = require('./project-policy').frozenRules(runDir, frozen);
  } catch {
    return unavailable('STALE');
  }
  return securityCoverage.coverage({
    units: plan.units, rules, checks: validation.checks, assessment: validation.assurance?.security?.assessment,
    complete: validation.status === 'EXECUTED_PASS' && validation.complete === true,
  });
}

function renderReport(runDir, validation, identity) {
  const { findings, findingUnits, rebuttal, synthesis } = loadArtifacts(runDir, validation);
  const metas = [...validation.findings].sort(
    (a, b) => (a.state === 'withdrawn') - (b.state === 'withdrawn') || SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.votes - a.votes || a.id.localeCompare(b.id),
  );
  const aliases = effectiveAliases(synthesis, validation.findings);
  const aliased = new Set(aliases.map((a) => a.id));
  const out = [];
  out.push(`# Code review — ${identity.repo}#${identity.pr}`, '');
  out.push(`${identity.title}`, '');
  out.push(`- head \`${identity.head_sha}\` · context \`${validation.context_id}\``);
  const profile = readJsonIfExists(path.join(runDir, 'profile.json'));
  const frozen = fs.existsSync(path.join(runDir, 'review', 'context.json')) ? loadContext(runDir) : null;
  const staticSummary = require('./freeze').staticEvidence(runDir, frozen) || {};
  for(const [name,coverage] of [['Flow',staticSummary.flow_coverage],['Impact',staticSummary.impact?.coverage]]) {
    if(coverage?.gaps?.length) out.push('- '+name+' coverage **PARTIAL** · '+[...new Set(coverage.gaps.map(g=>g.reason))].join(', '));
  }
  const tierLine = staticSummary.impact && staticSummary.impact.tiers ? require('./impact').renderTiers(staticSummary.impact.tiers) : '';
  if (profile || tierLine) {
    const bits = [profile ? renderProfileLine(profile) : null, tierLine ? `impact tiers: ${tierLine}` : null].filter(Boolean);
    out.push(`- repo profile: ${bits.join(' · ')}`);
  }
  out.push(`- runtime recommendation: **${validation.recommendation}** (${validation.complete ? 'complete' : 'INCOMPLETE'}) — not an approval`);
  if (validation.payment_review?.length && !validation.drift?.length) {
    const lines = spans => spans.map(([a,b]) => a === b ? String(a) : a+'–'+b).join(', ');
    out.push('- **Local inspection required.** Payment masking limited coverage. Locate each file and hunk in `review.patch` and check the indicated source lines locally.');
    for (const row of validation.payment_review) {
      const sides = [];
      if (row.base.length) sides.push('base lines '+lines(row.base));
      if (row.head.length) sides.push('head lines '+lines(row.head));
      out.push('  - File '+row.file+', hunk '+row.hunk+' · '+sides.join(' · '));
    }
  }
  out.push(`- human gate REVIEW: **${validation.human_gate.recorded}**${validation.human_gate.bound_to_current_context ? '' : ' (not bound to this context)'}`);
  const counts = ['P1', 'P2', 'P3', 'P4'].map((s) => `${s}: ${metas.filter((m) => m.severity === s && m.state !== 'withdrawn' && !aliased.has(m.id) && !m.suggestion && m.bucket !== 'needs_verification').length}`);
  const nvCount = metas.filter((m) => m.bucket === 'needs_verification' && m.state !== 'withdrawn' && !aliased.has(m.id) && !m.suggestion).length;
  if (nvCount) counts.push(`needs_verification: ${nvCount}`);
  counts.push(`suggestions: ${metas.filter((m) => m.suggestion && !aliased.has(m.id)).length}`);
  const disputedCount = metas.filter((m) => m.state === 'disputed' && !aliased.has(m.id)).length;
  const { trustTierOf } = require('./outcome');
  const corCount = metas.filter((m) => !aliased.has(m.id) && !m.suggestion && m.state !== 'withdrawn' && (m.trust_tier || trustTierOf(m)) === 'CORROBORATED').length;
  const spCount = metas.filter((m) => !aliased.has(m.id) && !m.suggestion && m.state !== 'withdrawn' && (m.trust_tier || trustTierOf(m)) === 'SINGLE_PASS').length;
  out.push(`- open findings — ${counts.join(' · ')}${corCount || spCount ? ` (CORROBORATED: ${corCount}, SINGLE_PASS: ${spCount})` : ''}${disputedCount ? ` · disputed: ${disputedCount}` : ''} · withdrawn: ${metas.filter((m) => m.state === 'withdrawn').length}`);
  out.push(...require('./rebuttal-calibration').qualitySummary(validation));
  out.push(...require('./evidence-integrity').markdown(validation.evidence_integrity));
  const u = validation.usage;
  const p = u.plan || { calls: 0, input_tokens: 0, output_tokens: 0 };
  const co = validation.carried_over;
  if (co && !co.skipped) {
    const graphNote = co.invalidated_by_graph && co.invalidated_by_graph.length ? ` · 1-hop graph invalidated: ${co.invalidated_by_graph.join(', ')}` : '';
    out.push(`- incremental: ${co.packets.length} packet(s) and ${co.rebuttals} rebuttal(s) carried over unchanged from context \`${co.from_context_id}\` (re-validated here${graphNote})`);
  } else if (co) {
    out.push(`- full re-review: ${co.skipped}`);
  }
  out.push(`- review calls ${u.calls} (${u.repair_calls} repairs) · tokens in ${u.input_tokens} (cached ${u.cached_input_tokens}) / out ${u.output_tokens} · planning calls ${p.calls}, tokens in ${p.input_tokens} / out ${p.output_tokens}`);
  const requirements = brief.readRequirements(runDir, validation, {context:frozen});
  const details = brief.loadBrief(runDir, validation, identity, {requirements, findings, synthesis});
  const observed = readBehavior(runDir, validation.context_id);
  const security = securityForReport(runDir, frozen, validation, identity);
  const summary = buildSummary({ validation, identity, context: frozen, metas, findings, aliased, security,
    behavior: observed.behavior, imports: observed.imports, indexGap: details.affected.index_gap });
  out.push('', ...summary.lines, brief.renderBrief(details), '', '---', '', '# Details');
  const df = validation.delta_findings;
  if (df) {
    out.push('', `## Delta since previous push (\`${df.from_context_id}\`)`, '');
    out.push(`- Resolved (${df.resolved.length}) · Still open (${df.persisting.length}) · New (${df.newly_introduced.length})`);
    for (const r of df.resolved.slice(0, 8)) out.push(`- **Resolved** \`${r.id}\` [${r.severity}] ${r.title}${r.path ? ` (\`${r.path}\`)` : ''}`);
    for (const n of df.newly_introduced.slice(0, 8)) out.push(`- **New** \`${n.id}\` [${n.severity}] ${n.title}${n.path ? ` (\`${n.path}\`)` : ''}`);
  }
  if (validation.warnings && validation.warnings.length) {
    out.push('', `## ⚠ Instruction-like text aimed at AI reviewers (${validation.warnings.length})`, '', 'The PR content contains text that tries to steer an automated reviewer. It was treated as data; check whether it is intentional.', '');
    out.push(...validation.warnings.map((w) => `- \`${w.where}\` [${w.kind}] ${w.text}`));
  }
  const size = validation.size;
  if (size && size.large) {
    out.push('', `## Large PR: ${size.files} files, ${size.lines} changed lines`, '', `Above the review limits (${size.limits.files} files / ${size.limits.lines} lines): the review is spread thin and a person cannot check it well. Units ran riskiest first. Consider splitting along the planned units (riskiest first; units that share files stay together):`, '');
    for (const p of validation.split || []) out.push(`- **${p.units.join(' + ')}** (${p.files.length} file(s), ${p.lines} lines, risk ${p.risk}) — ${p.desc}`);
  }
  const rc=validation.reviewer_coverage;
  if (rc?.boundaries) out.push('', '## Reviewer coverage', '',
    rc.reviewed+'/'+rc.eligible+' paths with completed file obligations. '+rc.skipped+' still open.',
    rc.boundaries.cross+' cross-group callers and '+rc.boundaries.external+' external callers assigned. '+
    rc.boundaries.expanded+' additional direct calls retained beyond the graph limit.');
  if(rc?.accounting) {
    const a=rc.accounting;
    out.push('',a.fileRows+' reviewed file rows in validated packets, '+a.held+' still held by dependencies.',
      a.decided+'/'+a.assigned+' caller verdicts decided, '+a.abstained+' cannot determine, '+a.missing+' missing.',
      ...rc.rows.filter(r=>r.blocked_by).map(r=>'- '+r.path+' remains open due to '+r.blocked_by.join(', ')));
  }
  if (validation.context_coverage?.length) out.push('', '## Split review coverage', '',
    ...validation.context_coverage.map(r=>'- '+r.id+': '+r.validated+'/'+r.required+' obligations validated, '+(r.mode?r.verified+' evidence verified, '+r.unresolved+' unresolved, ':'')+r.missing+' missing. '+
      r.children.map(c=>c.id+' ('+(c.validated?'validated':'incomplete')+')').join(', ')));
  out.push('', '## Analysis capabilities', '', ...require('./capabilities').markdown(validation));
  if (summary.linkGaps) out.push('', '<a id="arw-gaps"></a>');
  if (validation.gaps.length) out.push('', '## Not verified', '', ...validation.gaps.map((g) => `- ${g}`));
  if (validation.repair_history?.length) out.push('', '## Draft repair history', '',
    'These entries describe attempts, including rejected answers. Retention tracks claim identity only. See receipts.json for full hashes.',
    '', ...validation.repair_history.map(row=>'- '+row));
  const withdrawn = metas.filter((m) => m.state === 'withdrawn' && !aliased.has(m.id));
  if (withdrawn.length) {
    out.push('', '## Withdrawn / not proven', '');
    for (const meta of withdrawn) {
      const f = findings.get(meta.id);
      if (!f) continue;
      const r = rebuttal(meta.rebuttal_from || meta.id);
      out.push(`- \`${f.id}\` [${meta.severity}] ${f.title} — withdrawn by the red team${r && r.reason ? `: ${r.reason}` : '.'}`);
    }
  }
  if (validation.items && validation.items.length) {
    const texts = new Map(requirements.items.map(i => [i.id, i]));
    const tally = {};
    for (const r of validation.items) tally[r.result] = (tally[r.result] || 0) + 1;
    out.push('', `## Review items (${Object.entries(tally).map(([k, n]) => `${k} ${n}`).join(' · ')})`, '');
    out.push('| Item | Kind | Risk | Result | Expected | Reviewer notes |', '|---|---|---|---|---|---|');
    const cell = (s) => String(s || '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
    for (const r of validation.items) {
      const item = texts.get(r.id) || {};
      const notes = r.verdicts.map((v) => `${v.unit_id}/${v.role}: ${v.verdict} — ${v.note}`).join('; ');
      out.push(`| ${r.id} | ${r.kind} | ${r.risk} | **${r.result}** | ${cell(item.expected)} | ${cell(notes)} |`);
    }
  }
  if(validation.product_rules?.length){
    out.push('', '## Mandatory product rules','');
    for(const r of validation.product_rules){
      const verdict=validation.drift?.length?'STALE':r.verdict;
      out.push('- '+r.unit_id+' / '+r.id+' · '+verdict+' · '+(r.security?'security':'product')+
        ' · '+String(r.source).replace(/[\r\n]/g,' '));
    }
  }
  if (validation.hypotheses?.length) {
    out.push('', '## Hypothesis coverage', '');
    for (const row of validation.hypotheses) {
      out.push('- '+row.id+' '+row.path+':'+row.line+' **'+row.verdict+'**');
      if(row.rule==='CONSEQUENCE'){
        const open=row.required_checks.filter(id=>!row.checks?.some(c=>c.id===id&&c.result!=='unknown'));
        out.push('  - '+row.priority+' / '+row.family+' · Static review only');
        if(open.length)out.push('  - Request evidence for '+open.join(', '));
        if(row.finding_ids?.length)out.push('  - Inspect findings '+row.finding_ids.join(', '));
        if(row.counter_evidence)out.push('  - Counter-evidence · '+row.counter_evidence);
        for(const c of row.checks||[]){
          const refs=c.evidence_indices.map(i=>row.evidence[i]).filter(Boolean);
          if(refs.length)out.push('  - '+c.id+' → '+refs.map(e=>(e.revision||e.kind)+' '+e.path+':'+e.start_line).join(', '));
        }
      }
      for (const c of row.checks || []) out.push('  - '+c.id+' '+c.result+' '+c.reason);
    }
  }
  if (validation.checks && validation.checks.length) {
    const tally = {};
    for (const c of validation.checks) tally[c.verdict] = (tally[c.verdict] || 0) + 1;
    const unitIds = [...new Set(validation.checks.map((c) => c.unit_id))];
    const viewpoints = [...new Set(validation.checks.map((c) => c.viewpoint))].sort();
    const MARK = { pass: 'pass', fail: '**FAIL**', not_applicable: 'n/a', cannot_determine: '?', not_answered: '—' };
    out.push('', `## Viewpoint checks (${Object.entries(tally).map(([k, n]) => `${k} ${n}`).join(' · ')})`, '');
    out.push('Viewpoints the runtime assigned from what each unit\'s changed lines touch. "?" could not be determined; "—" no valid packet answered.', '');
    out.push(`| Viewpoint | ${unitIds.join(' | ')} |`, `|---|${unitIds.map(() => '---').join('|')}|`);
    for (const vp of viewpoints) {
      const row = unitIds.map((u) => {
        const c = validation.checks.find((x) => x.unit_id === u && x.viewpoint === vp);
        return c ? MARK[c.verdict] || c.verdict : '';
      });
      out.push(`| ${vp} | ${row.join(' | ')} |`);
    }
  }
  if (security) {
    const evidence = new Map();
    for (const m of metas) {
      const authority = findings.get(m.id)?.authority;
      if (aliased.has(m.id) || m.state === 'withdrawn' || authority?.kind !== 'curated_viewpoint') continue;
      const key = findingUnits.get(m.id) + '/' + authority.id;
      if (!evidence.has(key)) evidence.set(key, []);
      evidence.get(key).push(m.id);
    }
    out.push(...securityCoverage.details(security, evidence));
  }
  if (validation.impacts && validation.impacts.length) {
    const tally = {};
    for (const c of validation.impacts) tally[c.verdict] = (tally[c.verdict] || 0) + 1;
    const cell = (s) => String(s || '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
    out.push('', `## Impact: callers of changed code (${Object.entries(tally).map(([k, n]) => `${k} ${n}`).join(' · ')})`, '');
    out.push('Each row records one unit’s assignment. `not_answered` means no answer was recorded. ' +
      '`cannot_determine` means the reviewer could not decide.', '');
    // assignImpacts gives one ID to all owners of an edge within this review.
    const groups = new Map();
    validation.impacts.forEach((row, i) => {
      if (!groups.has(row.caller)) groups.set(row.caller, []);
      groups.get(row.caller).push(i);
    });
    const differing = [...groups].filter(([, indices]) => {
      const decisions = indices.map(i => validation.impacts[i].verdict)
        .filter(v => ['broken', 'compatible', 'not_affected'].includes(v));
      return new Set(decisions).size > 1;
    });
    const linked = new Set();
    if (differing.length) {
      out.push(`**Differing caller verdicts (${differing.length})** — compare assumptions before deciding.`, '');
      for (const [caller, indices] of differing) {
        const links = indices.map(i => {
          linked.add(i);
          const row = validation.impacts[i];
          return `[${row.unit_id} · ${row.verdict}](#arw-impact-${i + 1})`;
        });
        out.push(`- ${caller} — ${links.join(' · ')}`);
      }
      out.push('');
    }
    out.push('| Caller | Calls | Unit | Verdict | Note |', '|---|---|---|---|---|');
    for (const [i, c] of validation.impacts.entries()) {
      const anchor = summary.anchors.get(c);
      const marker = (linked.has(i) ? `<a id="arw-impact-${i + 1}"></a>` : '') + (anchor ? `<a id="${anchor}"></a>` : '');
      out.push(`| ${marker}${c.caller} \`${c.from.path}:${c.from.line}\` ${cell(c.from.symbol)} | ${cell(c.to.symbol)} [${c.confidence}] | ${c.unit_id} | ${c.verdict === 'broken' ? '**broken**' : c.verdict} | ${cell(c.note).slice(0, 300)} |`);
    }
  }
  if (validation.leads && validation.leads.length) {
    const tally = {};
    for (const l of validation.leads) tally[l.verdict] = (tally[l.verdict] || 0) + 1;
    const cell = (s) => String(s || '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
    out.push('', `## Static leads triage (${Object.entries(tally).map(([k, n]) => `${k} ${n}`).join(' · ')})`, '');
    out.push('Added-line linter, secret-scanner, and CI leads triaged against code reachability. Triaged-out leads stay visible with their reason.', '');
    out.push('| Lead | Tool / Rule | Location | Unit | Verdict | Note |', '|---|---|---|---|---|---|');
    for (const l of validation.leads) {
      out.push(`| ${l.lead} | ${cell(l.tool)}${l.rule ? ` / \`${cell(l.rule)}\`` : ''} | \`${l.path}:${l.line}\` | ${l.unit_id} | ${l.verdict === 'confirmed_defect' ? '**confirmed_defect**' : l.verdict} | ${cell(l.note).slice(0, 300)} |`);
    }
  }
  if (synthesis) {
    out.push('', '## Overview', '');
    for (const flow of synthesis.overview) out.push(`- **${flow.flow}** — ${flow.change}${flow.finding_ids.length ? ` (${flow.finding_ids.join(', ')})` : ''}`);
    if (synthesis.unverified.length) out.push('', ...synthesis.unverified.map((u) => `- unverified: ${u}`));
  }
  out.push('', '## Findings', '');
  if (!metas.length) out.push('No findings were reported by any valid packet.');
  const staticRec = staticSummary;
  const staticImpact = staticRec.impact || null;
  const touchedFlowFiles = new Set(staticRec.touched_flow_files || []);
  const revDir = revisionDir(runDir, validation.context_id);
  const ctx = readJsonIfExists(path.join(revDir, 'context.json'));
  const ctxSource = ctx?.source || null;
  const plan = staticSummary.java_evidence && readJsonIfExists(path.join(revDir, 'units.json'));
  const javaUnits = ctx?.context_digest && ctx.context_digest === validation.context_digest && plan?.units &&
    require('./freeze').planDigest(plan) === ctx.plan_sha256 ? plan.units : [];
  const scope = memory.memoryScope(identity);
  const entries = memory.loadMemory().entries;
  const renderedFindings = new Set();
  const suggestions = [];
  const questions = [];
  const needsVerification = [];
  const preExisting = [];
  const preExistingInFlow = [];
  for (const meta of metas) {
    if (aliased.has(meta.id)) continue;
    const f = findings.get(meta.id);
    if (!f) continue;
    if (meta.state === 'withdrawn') continue;
    const bucket = meta.bucket || (meta.suggestion ? 'suggestion' : 'defect');
    if (bucket === 'needs_verification') {
      const gatesText = meta.rebuttal_gates
        ? ` [gates R:${meta.rebuttal_gates.reachable} P:${meta.rebuttal_gates.pr_introduced} C:${meta.rebuttal_gates.in_repo_contract} H:${meta.rebuttal_gates.concrete_harm}]`
        : '';
      needsVerification.push(`- \`${meta.id}\` [${meta.severity}] (votes ${meta.votes}/${meta.file_voters || meta.votes}${gatesText}) ${f.title} — ${f.asis}`);
      continue;
    }
    if (bucket === 'suggestion') {
      const codeEv = (f.evidence || []).find((e) => e.kind === 'code');
      const dirKey = codeEv && codeEv.path && codeEv.path.includes('/') ? codeEv.path.slice(0, codeEv.path.lastIndexOf('/')) : '.';
      suggestions.push({ dir: dirKey, line: `- \`${meta.id}\` [${meta.severity}] (${f.category}) ${f.title}` });
      continue;
    }
    if (bucket === 'pre_existing') {
      const inFlow = touchedFlowFiles.size > 0 && (f.evidence || []).some((e) => e && e.kind === 'code' && touchedFlowFiles.has(e.path));
      const line = `- \`${meta.id}\` [${meta.severity}] ${f.title} — ${f.asis}`;
      if (inFlow) preExistingInFlow.push(line);
      else preExisting.push(line);
      continue;
    }
    if (bucket === 'question') {
      questions.push(`- \`${meta.id}\` [${meta.severity}] ${f.title} — ${f.fix && f.fix.reason ? f.fix.reason : f.asis}`);
      continue;
    }
    const anchor = summary.anchors.get(meta);
    if (anchor) out.push(`<a id="${anchor}"></a>`);
    renderedFindings.add(meta.id);
    out.push(renderFinding(f, meta, rebuttal(meta.rebuttal_from || meta.id)), '');
    if(f.evidence_links){
      const l=f.evidence_links;
      out.push('Evidence graph: '+l.graph_status+' · source indices '+l.sources.map(x=>x.evidence_index).join(', '),
        'Supports: '+(l.supports.join(', ')||'none')+' · Counter-evidence: '+(l.counter_evidence.join(', ')||'none'),
        ...l.limitations.map(x=>'Verification gap: '+x),'');
    }
    if (javaUnits.length) {
      const hints = require('./java-business').findingTrace(javaUnits, f.evidence);
      if (hints) out.push(hints, '');
    }
    const reach = reachability(f, staticImpact, ctxSource);
    if (reach && BLOCKING_SEVERITIES.has(f.severity)) out.push(`**Reachability** — ${reach}`, '');
    const match = memory.matchRejected(f, { scope, run: path.basename(runDir), source: (readJsonIfExists(path.join(revisionDir(runDir, validation.context_id), 'context.json')) || {}).source }, entries);
    if (match) out.push(`> ${match.same ? 'Rejected' : `Looks like a finding rejected earlier (${match.entry_id}, ${match.how || 'similar'}, ${match.score})`}: ${match.reason}. ${memory.publishAction(f, match) === 'omit' ? 'Left out of the published draft.' : 'Still published because of its severity.'}`, '');
    const dups = aliases.filter((a) => a.duplicate_of === meta.id).map((a) => a.id);
    if (dups.length) out.push(`_Duplicates: ${dups.join(', ')}_`, '');
  }
  if (needsVerification.length) out.push(validation.rebuttal_calibration?.mode==='on' ? '## Needs verification (non-blocking)' : '## Needs verification (single-pass, non-blocking)', '', ...needsVerification, '');
  if (questions.length) out.push('## Questions / decisions needed (not in the verdict)', '', ...questions, '');
  if (preExistingInFlow.length) out.push('## Advisory: Pre-existing in touched flow (not introduced by this PR — non-blocking)', '', ...preExistingInFlow, '');
  if (preExisting.length) out.push('## Pre-existing (not introduced by this PR)', '', ...preExisting, '');
  if (suggestions.length) {
    out.push('## Suggestions (tests and process, not in the verdict)', '');
    const byDir = new Map();
    for (const s of suggestions) {
      if (!byDir.has(s.dir)) byDir.set(s.dir, []);
      byDir.get(s.dir).push(s.line);
    }
    if (byDir.size > 1) {
      for (const [dirName, list] of [...byDir.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        out.push(`### \`${dirName}\` (${list.length})`, '', ...list, '');
      }
    } else {
      out.push(...suggestions.map((s) => s.line), '');
    }
  }
  if (summary.linkBehavior) out.push('<a id="arw-observations"></a>');
  out.push(...observed.lines);
  out.push(...renderRefactor(runDir, validation));
  if (validation.assurance && frozen?.execution?.assurance === 'review' && security?.status !== 'STALE')
    out.push(...require('./assurance').summary(validation.assurance));
  out.push(...renderAdvisor(runDir, validation));
  if(validation.claim_history?.length) {
    out.push('## Claim history','','Drafts awaiting verification do not count as accepted findings.','');
    for(const r of validation.claim_history) out.push('- '+(r.task||r.unit)+' / '+(r.claim?.slice(0,12)||'ledger')+
      ' '+r.events.join(' → ')+(r.reason?' ('+r.reason+')':'')+(r.finding?' '+r.finding:'')+(r.target?' → '+r.target:''));
    out.push('');
  }
  if(validation.quality){
    out.push('## Quality review ('+validation.quality.mode+')','');
    for(const r of validation.quality.rows){
      if(r.proposed) out.push('- '+r.unit+' would check '+r.origin+' '+r.proposed.join(', '));
      else out.push('- '+r.unit+' / '+r.id+' ['+(r.quote?
        'quote '+r.quote+', scope '+r.scope+', reasoning '+r.reasoning+', execution '+r.execution:
        r.verified?'static evidence':'verification gap')+'] '+
        (r.note||'No accepted answer')+' '+(r.evidence||[]).map(e=>e.join(':')).join(', '));
    }
    if(validation.quality.mode==='deep'){
      out.push('', '### Finding audit', '', 'Static checks do not establish runtime execution.');
      const links=new Map(aliases.map(a=>[a.id,a.duplicate_of]));
      if(findings.size!==metas.length) throw Error('Quality audit found inconsistent packet and finding counts');
      for(const m of metas){
        const f=findings.get(m.id);
        if(!f) throw Error('Missing validated finding '+m.id);
        const reason=m.state==='withdrawn'?'withdrawn by rebuttal':links.has(m.id)?'duplicate of '+links.get(m.id):m.bucket||m.state;
        out.push('- '+m.id+' ('+m.unit_id+') '+reason+' ['+m.state+']');
        if(!links.has(m.id)&&m.state!=='withdrawn'&&!renderedFindings.has(m.id))
          out.push(renderFinding(f,m,rebuttal(m.rebuttal_from||m.id)));
      }
    }
    out.push('');
  }
  if (summary.linkUnits) out.push('', '<a id="arw-units"></a>', '');
  out.push('## Units', '', '| Unit/role | Status | Errors |', '|---|---|---|');
  for (const j of validation.jobs) out.push(`| ${j.unit_id}/${j.role} | ${j.status} | ${(j.errors[0] || '').replace(/\|/g, '\\|').slice(0, 160)} |`);
  out.push('', '---', 'Generated by the review runtime from validated packets. Only a person approves.');
  return `${out.join('\n')}\n`;
}

function writeReport(runDir, validation, identity) {
  // The report quotes packet text and claims it was generated from validated
  // packets: verify the binding before writing that claim.
  require('./artifacts').verifyArtifacts(runDir, validation);
  const text = renderReport(runDir, validation, identity);
  const file = path.join(revisionDir(runDir, validation.context_id), 'report.md');
  fs.writeFileSync(file, text);
  fs.writeFileSync(path.join(runDir, 'report.md'), text);
  return file;
}

module.exports = { renderReport, writeReport, diffBlock };
