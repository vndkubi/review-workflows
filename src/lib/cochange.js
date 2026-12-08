'use strict';
// Pure git-log evolutionary coupling & fix-churn hotspot analysis (zero model).
// Runs one bounded `git log` over recent history to detect:
//   1. Co-change partners: files that historically change together with a
//      changed file in this PR, yet were NOT touched in this PR.
//   2. Fix-churn hotspots: files frequently patched in bugfix/revert commits,
//      used to weight risk ordering and effort boosts in pr-size.js.
const { execFileSync } = require('node:child_process');
const { envInt } = require('./util');

const MARKER = '__ARW_COCHANGE__';
const FIX_RE = /\b(fix|fixes|fixed|bug|bugfix|hotfix|revert|regression|patch|incident|rollback)\b/i;
const REVERT_RE = /\brevert\b/i;
const MIN_HISTORY = 10;
const MAX_COMMIT_FILES = 40;
const MIN_CO_COMMITS = 3;
const MIN_CONFIDENCE = 0.4;
const MAX_PARTNERS_PER_FILE = 3;
const MAX_PARTNERS_TOTAL = 15;

function parseGitLog(raw) {
  const commits = [];
  let cur = null;
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (line.startsWith(MARKER)) {
      if (cur) commits.push(cur);
      const rest = line.slice(MARKER.length);
      const tab = rest.indexOf('\t');
      const sha = tab >= 0 ? rest.slice(0, tab) : rest;
      const subject = tab >= 0 ? rest.slice(tab + 1) : '';
      cur = { sha, subject, files: [] };
    } else if (cur && line.trim()) {
      cur.files.push(line.trim());
    }
  }
  if (cur) commits.push(cur);
  return commits;
}

function analyzeCochange({ cwd, head = 'HEAD', reviewable = [], isSkipped = () => false, commits: limit = null, env = process.env }) {
  const maxCommits = limit != null ? limit : envInt('ARW_COCHANGE_COMMITS', 300);
  if (!maxCommits || maxCommits <= 0) {
    return { skipped: true, reason: 'disabled (ARW_COCHANGE_COMMITS=0)', commits_scanned: 0, partners: [], hotspots: {}, recent_fixes: [] };
  }
  const targetSet = new Set(reviewable);
  if (!targetSet.size) {
    return { skipped: true, reason: 'no reviewable files', commits_scanned: 0, partners: [], hotspots: {}, recent_fixes: [] };
  }
  let raw = '';
  try {
    raw = execFileSync('git', ['log', `-n`, String(maxCommits), '--name-only', `--pretty=format:${MARKER}%H%x09%s`, head], {
      cwd,
      encoding: 'utf8',
      timeout: 10000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return { skipped: true, reason: `git log unavailable: ${String(err.message || err).split('\n')[0].slice(0, 120)}`, commits_scanned: 0, partners: [], hotspots: {}, recent_fixes: [] };
  }

  const history = parseGitLog(raw);
  if (history.length < MIN_HISTORY) {
    return { skipped: true, reason: `shallow or short history (fewer than ${MIN_HISTORY} commits: ${history.length})`, commits_scanned: history.length, partners: [], hotspots: {}, recent_fixes: [] };
  }

  const fileTouches = new Map();
  const fixTouches = new Map();
  const revertTouches = new Map();
  const coCounts = new Map(); // target -> Map(partner -> count)
  const fixCountPerFile = new Map();
  const recentFixes = [];

  for (const c of history) {
    const uniq = [...new Set(c.files.filter((f) => !isSkipped(f)))];
    const isFix = FIX_RE.test(c.subject);
    const isRevert = REVERT_RE.test(c.subject);
    const bulk = uniq.length > MAX_COMMIT_FILES;
    for (const f of uniq) {
      if (targetSet.has(f)) {
        fileTouches.set(f, (fileTouches.get(f) || 0) + 1);
        if (isFix) fixTouches.set(f, (fixTouches.get(f) || 0) + 1);
        if (isRevert) revertTouches.set(f, (revertTouches.get(f) || 0) + 1);
      }
    }
    if (bulk) continue;
    const touchedTargets = uniq.filter((f) => targetSet.has(f));
    if (!touchedTargets.length) continue;
    if (isFix && recentFixes.length < 5) {
      const eligible = touchedTargets.filter((f) => (fixCountPerFile.get(f) || 0) < 3);
      if (eligible.length) {
        for (const f of eligible) fixCountPerFile.set(f, (fixCountPerFile.get(f) || 0) + 1);
        recentFixes.push({
          sha: String(c.sha || '').slice(0, 8),
          subject: String(c.subject || '').trim().slice(0, 120),
          files: eligible.slice(0, 5),
        });
      }
    }
    for (const t of touchedTargets) {
      if (!coCounts.has(t)) coCounts.set(t, new Map());
      const m = coCounts.get(t);
      for (const other of uniq) {
        if (other === t || targetSet.has(other)) continue;
        m.set(other, (m.get(other) || 0) + 1);
      }
    }
  }

  const hotspots = {};
  for (const f of targetSet) {
    const touches = fileTouches.get(f) || 0;
    const fixCommits = fixTouches.get(f) || 0;
    const reverts = revertTouches.get(f) || 0;
    const churnBonus = fixCommits >= 6 || reverts >= 1 ? 2 : fixCommits >= 3 ? 1 : 0;
    if (touches > 0) hotspots[f] = { touches, fix_commits: fixCommits, reverts, churn_bonus: churnBonus };
  }

  const partners = [];
  for (const f of [...targetSet].sort()) {
    const total = fileTouches.get(f) || 0;
    if (total < MIN_CO_COMMITS) continue;
    const m = coCounts.get(f);
    if (!m) continue;
    const mine = [];
    for (const [partner, co] of m.entries()) {
      const confidence = co / total;
      if (co >= MIN_CO_COMMITS && confidence >= MIN_CONFIDENCE) {
        mine.push({ file: f, partner, co_commits: co, file_commits: total, confidence: Math.round(confidence * 100) / 100 });
      }
    }
    mine.sort((a, b) => b.confidence - a.confidence || b.co_commits - a.co_commits || a.partner.localeCompare(b.partner));
    partners.push(...mine.slice(0, MAX_PARTNERS_PER_FILE));
  }
  partners.sort((a, b) => b.confidence - a.confidence || b.co_commits - a.co_commits || a.file.localeCompare(b.file));

  return {
    skipped: false,
    commits_scanned: history.length,
    partners: partners.slice(0, MAX_PARTNERS_TOTAL),
    partners_truncated: partners.length > MAX_PARTNERS_TOTAL,
    hotspots,
    recent_fixes: recentFixes,
  };
}

function renderCochange(r) {
  if (!r) return '';
  if (r.skipped) return `\n## Co-change & churn hotspots\n(skipped: ${r.reason})\n`;
  const hot = Object.entries(r.hotspots || {}).filter(([, h]) => h.churn_bonus > 0).sort((a, b) => b[1].fix_commits - a[1].fix_commits || a[0].localeCompare(b[0]));
  if (!r.partners.length && !hot.length) return '';
  const lines = ['', `## Co-change & churn hotspots (last ${r.commits_scanned} commits; git history signal)`];
  if (r.partners.length) {
    lines.push('Files historically modified together with this PR\'s files, but NOT touched in this PR (check whether a paired update was missed):');
    for (const p of r.partners) {
      lines.push(`- ${p.file} -> ${p.partner} (${p.co_commits}/${p.file_commits} commits, ${Math.round(p.confidence * 100)}%)`);
    }
    if (r.partners_truncated) lines.push(`(co-change partners capped at ${MAX_PARTNERS_TOTAL})`);
  }
  if (hot.length) {
    lines.push('Recent fix-churn hotspots touched by this PR:');
    for (const [f, h] of hot.slice(0, 10)) {
      lines.push(`- ${f}: ${h.fix_commits} fix commit(s) out of ${h.touches} touch(es)${h.reverts ? `, ${h.reverts} revert(s)` : ''}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

module.exports = { analyzeCochange, renderCochange, parseGitLog };
