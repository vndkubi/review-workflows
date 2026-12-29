'use strict';
// The intent of a PR that has no ticket, read from what its author wrote:
// title, description, the issues and PRs it links to, and commit messages.
// Never the diff: a spec read from the code only restates the code, and every
// defect would match it. The result is the author's claim, so it goes through
// the usual requirements -> spec -> SPEC gate and a person confirms it.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { envInt, sha256Value, readJsonIfExists } = require('./util');

// Stable digest of the PR's stated intent (title, body, linked issue refs),
// ignoring volatile commit churn and diff comments so an approved SPEC gate
// is not invalidated on every follow-up push.
function stableIntentDigest({ repo, pr, info }) {
  return sha256Value({
    repo: String(repo || ''),
    pr: Number(pr) || 0,
    title: String((info && info.title) || '').trim(),
    body: String((info && info.body) || '').trim(),
    linked: linkedRefs(info && info.body, repo, pr),
  });
}

// Legacy keys dropped the owner and punctuation and truncated long names.
function legacyPrTicketKey(repo, pr) {
  const name = String(repo).split('/').pop().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 15);
  return `PR${name}-${Number(pr)}`;
}

// The suffix is a routing hint. Only the intake record establishes ownership.
function prTicketKey(repo, pr) {
  const slug = String(repo).toLowerCase();
  const label = slug.split('/').pop().replace(/[^a-z0-9]/g, '').slice(0, 8);
  return ('PR' + label + sha256Value(slug).slice(0, 16)).toUpperCase() + '-' + Number(pr);
}

function ticketOrigin(key, repo, pr) {
  const dir = require('./runs').ticketDir(key);
  const intake = readJsonIfExists(path.join(dir, 'run.json'))?.stages?.intake;
  if (!intake?.source) return 'unknown';
  const source = String(intake.source).toLowerCase();
  if (intake?.intent !== 'pr' && !source.startsWith('github-pr:')) return 'external';
  return repo && pr && source === 'github-pr:' + repo.toLowerCase() + '#' + Number(pr) ? 'same' : 'other';
}

function resolvePrTicketKey(repo, pr) {
  const scoped = prTicketKey(repo, pr);
  const legacy = legacyPrTicketKey(repo, pr);
  if (ticketOrigin(scoped, repo, pr) === 'same') return scoped;
  return ticketOrigin(legacy, repo, pr) === 'same' ? legacy : scoped;
}

// Issues and PRs the description refers to, in order, without the PR itself.
// relation: "fixes" for fixes/closes/resolves, else "mentions".
function linkedRefs(body, repo, self) {
  const out = [];
  const seen = new Set([`${repo}#${self}`.toLowerCase()]);
  const add = (r, n, before) => {
    const key = `${r}#${n}`.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ repo: r, number: Number(n), relation: /\b(fix(e[sd])?|close[sd]?|resolve[sd]?)\s*:?\s*$/i.test(before) ? 'fixes' : 'mentions' });
  };
  const text = String(body || '');
  const re = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)|(?<![\w/])([\w.-]+\/[\w.-]+)#(\d+)|(?<![\w/&])#(\d+)\b/g;
  for (const m of text.matchAll(re)) {
    const before = text.slice(Math.max(0, m.index - 12), m.index);
    if (m[1]) add(m[1], m[2], before);
    else if (m[3]) add(m[3], m[4], before);
    else add(repo, m[5], before);
  }
  return out;
}

// { title, body, state, url } of an issue or PR through gh, or null.
async function ghIssue(repo, number) {
  const out = execFileSync('gh', ['api', `repos/${repo}/issues/${number}`, '--jq', '{title, body, state, url: .html_url}'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(out);
}

// Commit subjects and bodies between base and head, oldest first.
function commitMessages(checkout, base, head) {
  const git = require('./git');
  const out = git.git(checkout, ['log', '--reverse', '--no-merges', '--format=%B%x00', `${base}..${head}`]);
  return out.split('\0').map((s) => s.trim()).filter(Boolean);
}

// Prose the author added inside the change: comments, doc comments and test
// names. They state what the code should do; the code itself is not intent.
// Added lines only, "path: text", capped.
const COMMENT = /^\s*(\/\/+|\/\*+|\*+(?!\/)|#|"""|''')\s*(.*)$/;
const TEST_NAME = [
  /^\s*(?:public\s+|private\s+|protected\s+)?(?:static\s+)?void\s+(test\w*|\w+)\s*\(/, // only after @Test
  /^\s*def\s+test_(\w+)\s*\(/,
  /^\s*(?:it|test|describe)\(\s*['"`](.+?)['"`]/,
  /@DisplayName\(\s*"(.+?)"\s*\)/,
];
function authorNotes(patch, { maxLines = 200 } = {}) {
  const out = [];
  let file = null;
  let afterTest = false;
  for (const line of String(patch || '').split(/\r?\n/)) {
    if (line.startsWith('+++ ')) {
      file = line.replace(/^\+\+\+ (b\/)?/, '').trim();
      continue;
    }
    if (!file || !line.startsWith('+') || line.startsWith('+++')) continue;
    const text = line.slice(1);
    let note = null;
    const display = text.match(TEST_NAME[3]);
    const js = text.match(TEST_NAME[2]);
    const py = text.match(TEST_NAME[1]);
    const java = afterTest && text.match(TEST_NAME[0]);
    if (display) note = `test: ${display[1]}`;
    else if (js) note = `test: ${js[1]}`;
    else if (py) note = `test ${py[1]}`;
    else if (java) note = `test ${java[1]}`;
    else {
      const c = text.match(COMMENT);
      if (c && c[2].replace(/\*+\/\s*$/, '').trim()) note = text.trim();
    }
    afterTest = /^\s*@Test\b/.test(text) || (afterTest && /^\s*@/.test(text));
    if (note) out.push(`${file}: ${note}`);
    if (out.length >= maxLines) break;
  }
  return out;
}

// { text, linked: [{ key, relation, text }], notes } for the ticket intake.
async function prIntentEvidence({ repo, pr, info, commits = [], patch = null, fetchIssue = ghIssue, limit = envInt('ARW_LINKED_ISSUES', 5) }) {
  const lines = [
    `# ${repo}#${pr}: ${info.title}`,
    '',
    `Source: the pull request description written by the author of the change${info.url ? ` (${info.url})` : ''}. It states what the author intends the change to do; it is not an independent requirement.`,
    '',
    '## Description',
    '',
    String(info.body || '').trim() || '(empty)',
  ];
  commits = commits.filter((c) => !/^Merge (remote-tracking )?branch |^Merge pull request /.test(String(c)));
  if (commits.length) lines.push('', '## Commit messages', '', ...commits.map((c) => `- ${String(c).split(/\r?\n/).filter(Boolean).join(' / ')}`));
  const prose = authorNotes(patch);
  if (prose.length) lines.push('', '## What the author wrote in the change', '', 'Comments, doc comments and test names the author added (stated intent; the code itself is not intent):', '', ...prose.map((p) => `- ${p}`));
  const linked = [];
  const notes = [];
  for (const ref of linkedRefs(info.body, repo, pr).slice(0, limit)) {
    let issue = null;
    try {
      issue = await fetchIssue(ref.repo, ref.number);
    } catch (err) {
      notes.push(`${ref.repo}#${ref.number} could not be read: ${String(err.message || err).split('\n')[0]}`);
      continue;
    }
    if (!issue) continue;
    linked.push({
      key: `${ref.repo.replace(/[^A-Za-z0-9]+/g, '-')}-${ref.number}`,
      relation: ref.relation,
      text: [`# ${ref.repo}#${ref.number}: ${issue.title}`, '', `${ref.relation === 'fixes' ? 'Fixed' : 'Mentioned'} by ${repo}#${pr}${issue.state ? ` · ${issue.state}` : ''}${issue.url ? ` · ${issue.url}` : ''}`, '', String(issue.body || '').trim() || '(empty)'].join('\n'),
    });
  }
  return { text: `${lines.join('\n')}\n`, linked, notes };
}

// Commit messages of a PR through gh (when there is no local checkout).
function ghCommits(repo, pr) {
  const out = execFileSync('gh', ['pr', 'view', String(pr), '--repo', repo, '--json', 'commits', '--jq', '[.commits[] | (.messageHeadline + "\\n" + .messageBody)]'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(out).map((s) => s.trim()).filter(Boolean);
}

// ARW_PR_INTENT: review (default; reviews right away against the derived
// spec, labelled unconfirmed until a person approves it), confirm (the
// review waits for the SPEC gate) or off. "unconfirmed" is an old name for review.
function mode() {
  const v = process.env.ARW_PR_INTENT;
  return v === 'off' || v === 'confirm' ? v : 'review';
}

function enabled() {
  return mode() !== 'off';
}

module.exports = { prTicketKey, legacyPrTicketKey, resolvePrTicketKey, ticketOrigin, linkedRefs, authorNotes, stableIntentDigest, prIntentEvidence, commitMessages, ghIssue, ghCommits, mode, enabled };
