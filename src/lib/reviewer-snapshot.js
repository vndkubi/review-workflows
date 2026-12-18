'use strict';
// All three commits have different meanings. A new target tip invalidates
// the observation even if Git still reports the same merge-base.
const fs = require('node:fs');
const path = require('node:path');
const git = require('./git');
const github = require('./github');
const { sha256Value, sha256File, readJson, nowIso } = require('./util');

function observe(repo, pr, info) {
  const url = 'https://github.com/' + repo + '/pull/' + pr;
  if (!Number.isSafeInteger(pr) || pr < 1 || info.number !== pr || info.url?.toLowerCase() !== url.toLowerCase())
    throw Error('GitHub returned a different repository or PR');
  if (info.state !== 'OPEN' || info.isDraft !== false) throw Error('Reviewer mode requires an open, non-draft PR');
  const target = info.baseRef?.target?.oid;
  if (info.baseRef?.name !== info.baseRefName || ![info.headRefOid, target].every(x => /^[a-f0-9]{40}$/.test(x)) ||
      !info.baseRefName || !info.headRefName) throw Error('Incomplete GitHub revision');
  return { repo, pr, head: info.headRefOid, target, branch: info.baseRefName, headRef: info.headRefName,
    description: sha256Value([info.title, info.body || '']) };
}

function freshness(snapshot, read = github.reviewerPrView) {
  const { repo, pr } = snapshot.remote;
  let info;
  try { info = read(repo, pr, 10000); }
  catch { return { status: 'unknown', checked_at: nowIso(), reason: 'Cannot verify GitHub. Check connectivity and reload.' }; }
  const checked_at = nowIso();
  try {
    const remote = observe(repo, pr, info);
    const changed = Object.keys(remote).filter(k => remote[k] !== snapshot.remote[k]);
    if (changed.length) throw Error('PR changed: ' + changed.join(', '));
    return { status: 'current_at_check', checked_at };
  } catch (err) { return { status: 'stale', checked_at, reason: err.message }; }
}

function checkRemote(url, repo) {
  const slug = url.trim().replace(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)/i, '').replace(/\/?$/, '').replace(/\.git$/i, '');
  if (slug === url.trim() || slug.toLowerCase() !== repo.toLowerCase()) throw Error('Mapped Git remote does not match GitHub repository');
}

function checkout({ repo, pr, info, worktree, attempt }) {
  const remote = observe(repo, pr, info);
  const { checkout: source, remote: name } = github.sourceCheckoutFor(repo);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) || !/^[a-f0-9]{32}$/.test(attempt)) throw Error('Invalid remote or attempt');
  checkRemote(git.git(source, ['remote', 'get-url', name]), repo);
  if (fs.existsSync(worktree)) throw Error('Reviewer worktree already exists');
  const ref = 'refs/arw/reviewer/' + attempt;
  git.git(source, ['check-ref-format', 'refs/heads/' + remote.branch]);
  git.git(source, ['fetch', '--no-write-fetch-head', '--no-tags', name, 'refs/pull/' + pr + '/head:' + ref + '/head',
    'refs/heads/' + remote.branch + ':' + ref + '/target']);
  const head = git.revParse(source, ref + '/head');
  const target = git.revParse(source, ref + '/target');
  if (head !== remote.head || target !== remote.target) throw Error('Fetched PR head or target changed');
  if (git.git(source, ['rev-parse', '--is-shallow-repository']).trim() !== 'false') throw Error('Full Git history required');
  const bases = git.mergeBases(source, target, head);
  if (bases.length !== 1) throw Error('Need exactly one merge-base');
  git.git(source, ['worktree', 'add', '--detach', worktree, head]);
  if (!git.isClean(worktree) || git.revParse(worktree, 'HEAD') !== head) throw Error('Checkout does not match PR head');
  return { source, checkout: worktree, head, base: bases[0], remote };
}

function manifest(cwd, base, head) {
  const raw = git.git(cwd, ['diff', '--raw', '--no-abbrev', '-M', '-z', base, head]).split('\0');
  const binary = new Set();
  const stats = git.git(cwd, ['diff', '--numstat', '-M', '-z', base, head]).split('\0');
  for (let i = 0; i < stats.length - 1;) {
    const [a, b, ...rest] = stats[i++].split('\t');
    let file = rest.join('\t');
    if (!file) { i++; file = stats[i++]; }
    if (a === '-' || b === '-') binary.add(file);
  }
  const rows = [];
  const paths = new Set();
  for (let i = 0; i < raw.length - 1;) {
    const [oldMode, mode, before, after, kind] = raw[i++].slice(1).split(' ');
    const status = kind[0];
    const old_path = /^[RC]/.test(kind) ? raw[i++] : null;
    const file = raw[i++];
    if (!file || file.includes('\uFFFD') || paths.has(file.toLowerCase())) throw Error('Ambiguous path in PR manifest');
    paths.add(file.toLowerCase());
    const unsupported = status === 'D' ? 'deleted' : binary.has(file) ? 'binary'
      : ![oldMode, mode].every(x => ['000000','100644','100755'].includes(x)) ? 'unsupported mode'
      : !['A','M','R'].includes(status) ? 'unsupported change' : null;
    rows.push({ path: file, old_path, status, oldMode, mode, before, after, unsupported,
      ...(status === 'D' && binary.has(file) ? {binary:true} : {}) });
  }
  return rows;
}

// Named SPEC requires a human binding for this PR. Never infer authority
// from the title, branch, issue text or a lossy PR-derived ticket key.
function authority({ repo, pr, ticket }) {
  if (!ticket) return { tickets: { key: null }, scope: { mode: 'diff-only' } };
  if (!/^[A-Z][A-Z0-9]+-\d+$/.test(ticket)) throw Error('Invalid SPEC key');
  const { ticketDir, gateState } = require('./runs');
  const dir = ticketDir(ticket);
  const gate = gateState(dir, 'SPEC');
  const run = readJson(path.join(dir, 'run.json'));
  const source = run.stages?.intake?.source;
  const link = gate.record?.for_pr;
  const exact = 'github-pr:' + repo + '#' + pr;
  const derived = run.stages?.intake?.intent === 'pr' || source?.startsWith('github-pr:');
  if (run.ticket !== ticket || run.stages?.intake?.status !== 'EXECUTED_PASS' ||
      !gate.valid || gate.decision !== 'approved' || !gate.record?.by || gate.record.by.startsWith('policy:') ||
      (derived ? source !== exact : link !== repo + '#' + pr) || (link && link !== repo + '#' + pr))
    throw Error('SPEC needs current human approval linked to this repository and PR');
  const spec = readJson(path.join(dir, 'spec.json'));
  const req = readJson(path.join(dir, 'requirements.json'));
  const inputs = require('./ticket-pipeline').approvedTicketInputs(ticket);
  if (!inputs?.approved || !inputs.items?.length || spec.requirements_sha256 !== sha256Value(req) ||
      inputs.specMarkdown !== require('./spec').renderSpecMarkdown(spec) ||
      sha256Value(inputs.items) !== sha256Value(spec.review_items) ||
      gate.record.bound.sha256 !== sha256File(path.join(dir, 'spec.json')) ||
      sha256Value(gateState(dir, 'SPEC')) !== sha256Value(gate)) throw Error('Stale or incomplete SPEC');
  const digest = sha256Value({ ticket, source, gate: gate.record, spec, req, inputs });
  return { tickets: { key: ticket, ...inputs }, scope: { mode: 'approved-spec', ticket, digest } };
}

function coverage(files, review, packets, outcome) {
  const covered = new Set();
  const gaps = [];
  const jobs = new Set();
  for (const { unit_id, role, packet } of packets) {
    jobs.add(unit_id + '/' + role);
    const unit = review.units.find(u=>u.id===unit_id);
    for (const c of packet.coverage || []) {
      if (!c.id.startsWith('file:') || c.disposition !== 'reviewed' || unit?.hunt) continue;
      const file = c.id.slice(5);
      const paired = review.units.some(u=>u.special_files?.some(x=>x.path===file));
      if (paired && !require('./reviewer-scope').proven(unit,c)) continue;
      if (files.some(f=>f.path===file && f.unsupported==='deleted') && !paired) continue;
      covered.add(file);
    }
  }
  const audit=review.units.some(u=>u.chunks && (u.study==='B6'||require('./reviewer-study').usesRecords(u.study))) ? {
    blockers:new Map(), counts:{fileRows:covered.size,held:0,assigned:0,decided:0,abstained:0,missing:0}
  } : null;
  const boundaries=review.units.some(u=>u.chunks) ?
    require('./reviewer-boundaries').reconcile(review,outcome,covered,jobs,gaps,audit) : null;
  if(audit) audit.counts.held=audit.counts.fileRows-covered.size;
  const rows = files.map(file => {
    const gap = covered.has(file.path) && file.unsupported==='deleted' ? null :
      file.unsupported || (!covered.has(file.path) ? 'missing explicit reviewed coverage' : null);
    if (gap) gaps.push(file.path + ': ' + gap);
    const blockers=audit?.blockers.get(file.path);
    return {path:file.path,gap,...(blockers?{blocked_by:[...blockers]}:{})};
  });
  for (const u of review.units) for (const role of u.roles) {
    if (!jobs.has(u.id + '/' + role)) gaps.push('Missing job ' + u.id + '/' + role);
  }
  for (const c of [...outcome.checks, ...outcome.impacts, ...outcome.leads, ...outcome.items]) {
    if (['not_answered', 'cannot_determine', 'unresolved', 'not_reviewed', 'not_graded'].includes(c.verdict || c.result))
      gaps.push('Unresolved obligation: ' + [c.unit_id, c.caller || c.viewpoint || c.id || c.item, c.verdict || c.result].filter(Boolean).join('/'));
  }
  const reviewed = rows.filter(x => !x.gap).length;
  return { eligible: rows.length, reviewed, skipped: rows.length - reviewed, rows, gaps,
    ...(boundaries?{boundaries}:{}),...(audit?{accounting:audit.counts}:{}) };
}

module.exports = { observe, freshness, checkRemote, checkout, manifest, authority, coverage };
