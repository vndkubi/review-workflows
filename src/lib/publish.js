'use strict';
// Two-step publish: the runtime creates a PENDING GitHub review (visible only
// to the person running it); that person edits, then submits it on GitHub
// with their own verdict. Each comment carries a stable finding marker so
// acceptance can be measured later.
const fs = require('node:fs');
const path = require('node:path');
const { readJson, readJsonIfExists, writeJsonAtomic, nowIso, envInt } = require('./util');
const { loadContext, revisionDir } = require('./freeze');
const { parsePatch, commentableLines } = require('./patch');
const { packetRel } = require('./driver');
const { diffBlock } = require('./report');
const { SEVERITY_RANK } = require('./cluster');
const { effectiveAliases, trustTierOf } = require('./outcome');
const { verifyArtifacts } = require('./artifacts');
const memory = require('./memory');
const { bodyHash } = require('./feedback');
const { loadRefactor } = require('./refactor');

function marker(findingId, contextId) {
  return `<!-- arw:finding=${findingId} context=${contextId} -->`;
}

function commentBody(f, meta, contextId, rejected, rebuttal = null) {
  const tier = meta.trust_tier || trustTierOf(meta);
  const rtBadge = meta.state === 'stands' && tier !== 'SINGLE_PASS'
    ? ' · red-team defense failed'
    : meta.state === 'disputed'
      ? ' · disputed by red-team'
      : '';
  const corBadge = tier === 'CORROBORATED'
    ? ' · `CORROBORATED`'
    : tier === 'SINGLE_PASS' && meta.state === 'stands'
      ? ' · `SINGLE_PASS · W3 verified`'
      : tier === 'SINGLE_PASS'
        ? ' · `SINGLE_PASS`'
        : meta.corroborated
          ? ' · corroborated'
          : '';
  const lines = [
    `**[${f.severity}] ${f.title}** · votes ${meta.votes}${corBadge}${rtBadge}`,
    '',
    `**Current:** ${f.asis}`,
    `**Expected:** ${f.tobe}`,
    '',
    `**Scenario:** Given ${f.trigger.given}; when ${f.trigger.when}; then ${f.trigger.then}.`,
    `**Impact:** ${f.impact}`,
    `**Authority:** ${f.authority.kind} \`${f.authority.id}\``,
  ];
  if (meta.state === 'disputed' && rebuttal && rebuttal.reason) {
    lines.push('', `_Disputed by red-team: ${rebuttal.reason} (kept open for human review)._`);
  }
  if (rejected) lines.push('', `_A similar finding was rejected earlier (${rejected.reason}); it is kept because of its severity._`);
  if (f.fix.kind === 'code_change') lines.push('', `**Suggested fix** — ${f.fix.reason}`, '', diffBlock(f.fix.asis, f.fix.tobe));
  else lines.push('', `**Decision needed:** ${f.fix.reason}`);
  lines.push('', marker(f.id, contextId));
  return lines.join('\n');
}

// GitHub takes a multi-line comment only when every line of it is in one hunk
// of the diff (added or context lines on the right side).
function inOneHunk(parsedFile, span) {
  if (!parsedFile) return false;
  return parsedFile.hunks.some((hunk) => {
    const right = new Set(hunk.lines.filter((l) => l.type !== '-').map((l) => l.new_line));
    for (let n = span.start; n <= span.end; n += 1) if (!right.has(n)) return false;
    return true;
  });
}

// A VERIFIED refactor suggestion as a GitHub suggestion: the block replaces
// exactly the commented lines, so the author can commit it from the page.
function refactorBody(s, contextId) {
  const m = s.metrics;
  const ticks = s.replacement.includes('```') ? '````' : '```';
  return [
    `**Refactor suggestion** (not in the verdict) · ${s.kind} · ${s.title}`,
    '',
    s.reason,
    '',
    `Verified: ${s.verification.reason} · code lines ${m.before.lines} → ${m.after.lines} · nesting ${m.before.nesting} → ${m.after.nesting} · branches ${m.before.branches} → ${m.after.branches}. Passing tests show that these tests still pass, not that nothing else changed.`,
    '',
    // An empty block removes the commented lines (dead code).
    `${ticks}suggestion\n${s.replacement ? `${s.replacement}\n` : ''}${ticks}`,
    '',
    marker(s.id, contextId),
  ].join('\n');
}

// Returns { comments, summaryOnly, body } without calling GitHub.
function buildReview(runDir, { minSeverity = 'P3' } = {}) {
  const context = loadContext(runDir);
  const validation = readJson(path.join(revisionDir(runDir, context.context_id), 'validation.json'));
  const run = readJson(path.join(runDir, 'run.json'));
  return assembleReview(runDir, context, validation, run, minSeverity);
}

// Read-only dashboard calculation. Actual publication always reloads from disk.
function dashboardPreview(runDir, validation, run) {
  return assembleReview(runDir, loadContext(runDir), validation, run, 'P3');
}

function assembleReview(runDir, context, validation, run, minSeverity) {
  const dir = revisionDir(runDir, context.context_id);
  if (validation.context_id !== context.context_id || validation.context_digest !== context.context_digest)
    throw new Error('validation.json is for another context; re-run validate');
  // The draft quotes packet text: refuse a packet or validation edited after
  // the runtime checked it (the header says the quotes were machine-verified).
  const verified = new Map();
  verifyArtifacts(runDir, validation, run, verified);
  const parsed = parsePatch(fs.readFileSync(path.join(dir, 'review.patch'), 'utf8'));
  const files = new Map(parsed.map((f) => [f.path, commentableLines(f)]));
  const synthesis = validation.synthesis.valid ? readJson(path.join(dir, 'synthesis.json')) : null;
  const aliased = new Set(effectiveAliases(synthesis, validation.findings).map((a) => a.id));
  const byId = new Map();
  for (const job of validation.jobs) {
    if (job.status !== 'EXECUTED_PASS') continue;
    const rel = packetRel(job.unit_id, job.role);
    const bytes = verified.get(rel);
    if (!bytes) throw new Error(`Missing verified packet ${rel}`);
    for (const f of JSON.parse(bytes.toString('utf8')).findings) byId.set(f.id, f);
    verified.delete(rel);
  }
  const all = validation.findings.filter((m) => !aliased.has(m.id) && (m.canonical !== false || m.review_visible));
  const bucketOfMeta = (m) => m.bucket || (m.suggestion ? 'suggestion' : 'defect');
  const withdrawn = all.filter((m) => m.state === 'withdrawn');
  const open = all.filter((m) => m.state !== 'withdrawn');
  const suggestions = open.filter((m) => bucketOfMeta(m) === 'suggestion');
  const preExisting = open.filter((m) => bucketOfMeta(m) === 'pre_existing');
  const questions = open.filter((m) => bucketOfMeta(m) === 'question' && SEVERITY_RANK[m.severity] <= SEVERITY_RANK[minSeverity]);
  const rankMeta = (a, b) =>
    (b.corroborated ? 1 : 0) - (a.corroborated ? 1 : 0) ||
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    (b.votes || 1) - (a.votes || 1) ||
    a.id.localeCompare(b.id);
  const metas = open
    .filter((m) => (bucketOfMeta(m) === 'defect' || bucketOfMeta(m) === 'needs_verification') && SEVERITY_RANK[m.severity] <= SEVERITY_RANK[minSeverity])
    .sort(rankMeta);
  const maxInline = envInt('ARW_MAX_INLINE_COMMENTS', 7);
  const trustTierInline = String(process.env.ARW_TRUST_TIER_INLINE || 'on').trim().toLowerCase() !== 'off';
  const comments = [];
  const overflow = [];
  const summaryOnly = [];
  const needsVerification = [];
  const omitted = [];
  const scope = memory.memoryScope(run.identity);
  const entries = memory.loadMemory().entries;
  for (const meta of metas) {
    const f = byId.get(meta.id);
    if (!f) continue;
    const match = memory.matchRejected(f, { scope, run: path.basename(runDir), source: context.source }, entries);
    const action = memory.publishAction(f, match);
    if (action === 'omit') {
      omitted.push({ finding_id: f.id, severity: f.severity, title: f.title, rejected: match });
      continue;
    }
    const tier = meta.trust_tier || trustTierOf(meta);
    const ev = f.evidence.find((e) => e.kind === 'code' && e.revision !== 'base' && files.has(e.path));
    const lines = ev ? files.get(ev.path) : null;
    const line = lines ? [ev.end_line, ev.start_line].find((l) => lines.has(l)) : null;
    // A3 Trust-Tier Gating + Wave 5A needs_verification bucket:
    // - bucket === 'needs_verification' always moves to Needs verification
    // - CORROBORATED posts inline regardless of W3 state
    // - SINGLE_PASS P1/P2 that survived W3 (state === 'stands') posts inline
    // - Unverified SINGLE_PASS / UNPROVEN moves to "Needs verification" body section
    const holdForVerification = meta.bucket === 'needs_verification' || (trustTierInline && ((tier === 'SINGLE_PASS' && meta.state !== 'stands') || tier === 'UNPROVEN'));
    if (holdForVerification) {
      needsVerification.push({
        finding_id: f.id,
        severity: meta.severity,
        trust_tier: tier,
        state: meta.state,
        title: f.title,
        path: ev ? ev.path : null,
        line: line || (ev ? ev.start_line : null),
        asis: f.asis,
        tobe: f.tobe,
        marker: marker(f.id, context.context_id),
      });
      continue;
    }
    const rb = meta.state === 'disputed' ? readJsonIfExists(path.join(dir, 'rebuttals', `${meta.rebuttal_from || meta.id}.json`)) : null;
    const body = commentBody(f, meta, context.context_id, action === 'publish_with_note' ? match : null, rb);
    if (ev && line) {
      if (maxInline > 0 && comments.length >= maxInline) overflow.push({ path: ev.path, line, body, finding_id: f.id, severity: f.severity, title: f.title });
      else comments.push({ path: ev.path, line, side: 'RIGHT', body, finding_id: f.id });
    } else {
      summaryOnly.push({ body, finding_id: f.id });
    }
  }
  // Every finding outside the inline comments is counted, including defects
  // below minSeverity, overflow beyond ARW_MAX_INLINE_COMMENTS, needsVerification,
  // questions, pre-existing findings, and findings with no packet body.
  const posted = new Set([...comments, ...summaryOnly, ...overflow, ...needsVerification].map((c) => c.finding_id));
  const omittedIds = new Set(omitted.map((o) => o.finding_id));
  const accounted = new Set([...posted, ...withdrawn.map((m) => m.id), ...suggestions.map((m) => m.id), ...preExisting.map((m) => m.id), ...questions.map((m) => m.id), ...omittedIds]);
  const belowMin = all.filter((m) => !accounted.has(m.id)).length;
  const inlineIds = new Set(comments.map((c) => c.finding_id));
  const notInline = all.filter((m) => !inlineIds.has(m.id)).length;
  const header = [
    `Automated review draft for \`${run.identity.head_sha.slice(0, 12)}\` — ${comments.length} finding(s) inline; ${notInline} not posted inline; runtime recommendation **${validation.recommendation}**${validation.complete ? '' : ' (review incomplete)'}.`,
    'Findings are based on static code analysis with machine-verified quotes. A person reviewed and submitted this draft.',
  ];
  if (validation.warnings && validation.warnings.length) {
    header.push('', `**Instruction-like text aimed at automated reviewers** was found in this PR (${validation.warnings.length}); it was treated as data:`, ...validation.warnings.map((w) => `- \`${w.where}\` ${w.text}`));
  }
  header.push(...require('./rebuttal-calibration').qualitySummary(validation));
  const notInlineParts = [
    `${summaryOnly.length} in the body because no changed line`,
    ...(needsVerification.length ? [`${needsVerification.length} single-pass / unverified in Needs verification`] : []),
    ...(overflow.length ? [`${overflow.length} capped from inline (limit ${maxInline})`] : []),
    `${withdrawn.length} withdrawn / not proven`,
    `${suggestions.length} suggestions (not in the verdict)`,
    ...(questions.length ? [`${questions.length} questions (not in the verdict)`] : []),
    ...(preExisting.length ? [`${preExisting.length} pre-existing (not introduced by this PR)`] : []),
    `${belowMin} below the minimum severity`,
    `${omitted.length} omitted after a person rejected them or similar`,
  ];
  header.push('', `Not posted inline: ${notInlineParts.join('; ')}.`);
  if (needsVerification.length) {
    header.push('', '## Needs verification (single-pass / unverified)', '');
    for (const nv of needsVerification) {
      const where = nv.path ? ` \`${nv.path}${nv.line ? `:${nv.line}` : ''}\`` : '';
      header.push(`- \`${nv.finding_id}\` [${nv.severity}]${where} **${nv.title}** (${nv.trust_tier} · ${nv.state}) — ${nv.asis} ${nv.marker}`);
    }
  }
  if (withdrawn.length) {
    header.push('', '## Withdrawn / not proven', '');
    for (const meta of withdrawn) {
      const f = byId.get(meta.id);
      if (!f) continue;
      const r = readJsonIfExists(path.join(dir, 'rebuttals', `${meta.rebuttal_from || meta.id}.json`));
      header.push(`- \`${f.id}\` [${meta.severity}] ${f.title} — withdrawn by the red team${r && r.reason ? `: ${r.reason}` : '.'}`);
    }
  }
  if (questions.length) {
    header.push('', '## Questions / decisions needed (not in the verdict)', '');
    for (const meta of questions) {
      const f = byId.get(meta.id);
      if (!f) continue;
      header.push(`- \`${f.id}\` [${meta.severity}] ${f.title} — ${f.fix && f.fix.reason ? f.fix.reason : f.asis} ${marker(f.id, context.context_id)}`);
    }
  }
  if (preExisting.length) {
    const preMin = SEVERITY_RANK[process.env.ARW_PREEXISTING_MIN_SEVERITY] ? process.env.ARW_PREEXISTING_MIN_SEVERITY : 'P2';
    const maxPre = envInt('ARW_PREEXISTING_MAX', 3);
    const touchedFlowFiles = new Set((readJsonIfExists(path.join(runDir, 'static.json'), {}) || {}).touched_flow_files || []);
    const touchesFlow = (meta) => {
      const f = byId.get(meta.id);
      if (!f || !touchedFlowFiles.size) return false;
      return (f.evidence || []).some((ev) => ev && ev.kind === 'code' && touchedFlowFiles.has(ev.path));
    };
    const sevEligible = preExisting
      .filter((m) => SEVERITY_RANK[m.severity] <= SEVERITY_RANK[preMin])
      .sort((a, b) => (touchesFlow(b) ? 1 : 0) - (touchesFlow(a) ? 1 : 0) || SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.id.localeCompare(b.id));
    const shownPre = maxPre > 0 ? sevEligible.slice(0, maxPre) : [];
    const cappedByMax = sevEligible.length - shownPre.length;
    const hiddenPre = preExisting.length - shownPre.length;
    const anyTouched = shownPre.some(touchesFlow);
    if (shownPre.length || hiddenPre) {
      const heading = anyTouched
        ? '## Advisory: Pre-existing in touched flow (not introduced by this PR — non-blocking)'
        : '## Pre-existing (not introduced by this PR)';
      header.push('', heading, '');
      for (const meta of shownPre) {
        const f = byId.get(meta.id);
        if (!f) continue;
        header.push(`- \`${f.id}\` [${meta.severity}] ${f.title} — ${f.asis} ${marker(f.id, context.context_id)}`);
      }
      if (hiddenPre > 0) {
        const reason = cappedByMax > 0 ? 'additional' : 'lower-severity';
        header.push(`_(+${hiddenPre} ${reason} pre-existing item(s) omitted; see report.md)_`);
      }
    }
  }
  if (suggestions.length) {
    header.push('', '## Suggestions (not in the verdict)', '');
    const byDir = new Map();
    for (const meta of suggestions) {
      const f = byId.get(meta.id);
      if (!f) continue;
      const ev = (f.evidence || []).find((e) => e.kind === 'code');
      const dirKey = ev && ev.path && ev.path.includes('/') ? ev.path.slice(0, ev.path.lastIndexOf('/')) : '.';
      if (!byDir.has(dirKey)) byDir.set(dirKey, []);
      byDir.get(dirKey).push(`- \`${f.id}\` [${meta.severity}] (${f.category}) ${f.title}`);
    }
    if (byDir.size > 1) {
      for (const [dirKey, list] of [...byDir.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        header.push(`**\`${dirKey}\`** (${list.length})`, ...list, '');
      }
    } else {
      for (const list of byDir.values()) header.push(...list);
    }
  }
  if (overflow.length) {
    header.push('', `<details><summary>Additional defects not posted inline (${overflow.length}, inline limit ${maxInline})</summary>`, '');
    for (const o of overflow) header.push(o.body, '', '---', '');
    header.push('</details>');
  }
  // Refactor suggestions (ARW_REFACTOR): non-broken suggestions are listed in
  // the review body with complexity metrics and static lint-gate status; broken
  // ones stay home.
  const refactor = loadRefactor(runDir, context);
  const refactorComments = [];
  const refactorListed = [];
  for (const s of refactor ? refactor.suggestions : []) {
    if (s.status === 'BROKEN') continue;
    refactorListed.push(s);
  }
  if (refactorListed.length) {
    header.push('', '## Refactor suggestions (not in the verdict)', '', `${refactorListed.length} listed here (static complexity and lint check only; no tests executed).`);
    for (const s of refactorListed) {
      const m = s.metrics;
      const metricsText = m ? `code lines ${m.before.lines} → ${m.after.lines}, nesting ${m.before.nesting} → ${m.after.nesting}, branches ${m.before.branches} → ${m.after.branches}` : '';
      const why = (s.verification && s.verification.reason) || 'static review only';
      header.push(`- \`${s.id}\` [${s.kind}] ${s.title} — \`${s.span.path}:${s.span.start}-${s.span.end}\`${metricsText ? ` · ${metricsText}` : ''} (${why}) ${marker(s.id, context.context_id)}`);
    }
  }
  if (omitted.length) header.push('', `${omitted.length} finding(s) were left out because a person rejected them or similar ones before.`);
  if (validation.gaps.length) header.push('', '**Not verified:**', ...validation.gaps.map((g) => `- ${g}`));
  if (summaryOnly.length) header.push('', '---', '', ...summaryOnly.map((s) => s.body).join('\n\n---\n\n').split('\n'));
  return { context, run, comments, overflow, summaryOnly, needsVerification, omitted, withdrawn, suggestions, questions, preExisting, refactorComments, refactorListed, body: header.join('\n') };
}

function publish(runDir, options) {
  const owner = require('./review-owner');
  if (owner.isAttempt(runDir)) throw Error('Reviewer mode is local only. Publishing is disabled.');
  return owner.withOwner(runDir, 'publish', () => publishLocked(runDir, options));
}

function publishLocked(runDir, { minSeverity, dryRun, createPendingReview }) {
  const identity = readJson(path.join(runDir, 'run.json')).identity || {};
  if (identity.local && !dryRun) throw new Error('this is a local review: there is no pull request to publish to yet (use --dry-run, or open a PR and review it)');
  const review = buildReview(runDir, { minSeverity });
  const record = {
    at: nowIso(),
    context_id: review.context.context_id,
    head_sha: review.run.identity.head_sha,
    inline: review.comments.map((c) => ({ finding_id: c.finding_id, path: c.path, line: c.line })),
    summary_only: review.summaryOnly.map((s) => s.finding_id),
    needs_verification: review.needsVerification.map((n) => n.finding_id),
    omitted: review.omitted.map((o) => ({ finding_id: o.finding_id, entry_id: o.rejected.entry_id })),
    // Kept apart from the findings: not defects, and counted on their own.
    refactor: [
      ...review.refactorComments.map((c) => ({ id: c.finding_id, inline: true, path: c.path, line: c.line, title: c.title })),
      ...review.refactorListed.map((s) => ({ id: s.id, inline: false, path: s.span.path, line: s.span.end, title: s.title })),
    ],
    bodies: Object.fromEntries([...review.comments, ...review.summaryOnly, ...review.refactorComments].map((c) => [c.finding_id, bodyHash(c.body)])),
    dry_run: Boolean(dryRun),
  };
  if (!dryRun) {
    const res = createPendingReview({
      repo: review.run.identity.repo,
      pr: review.run.identity.pr,
      commitId: review.run.identity.head_sha,
      body: review.body,
      comments: [...review.comments, ...review.refactorComments].map(({ finding_id, title, ...c }) => c),
    });
    record.review_id = res.id;
    record.html_url = res.html_url;
  }
  writeJsonAtomic(path.join(runDir, 'published.json'), record);
  return { record, review };
}

module.exports = { buildReview, dashboardPreview, publish, marker, inOneHunk, commentBody };
