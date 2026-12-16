'use strict';
// Offline N3 replay. Pin inputs once, compare archived runtime and working tree
// on the same objects. The child entry point also measures Node startup.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { parseArgs, isDeepStrictEqual: same } = require('node:util');
const root = path.resolve(__dirname, '../..');
const ids = ['appsmith-4f8e9918', 'appsmith-a942d865', 'appsmith-clean-7086d6a9',
  'appsmith-clean-79c8e72f', 'martian-keycloak-36880', 'keycloak-clean-3e1b06e1'];
const schema = 'server-spi-private/src/main/java/org/keycloak/authorization/AdminPermissionsSchema.java';
const expected = ['PermissionClientTest', 'PermissionRESTTest', 'UserResourceTypeEvaluationTest', 'UserResourceTypePermissionTest']
  .map(n => 'tests/base/src/test/java/org/keycloak/tests/admin/authz/fgap/' + n + '.java');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const json = value => JSON.stringify(value, null, 2) + '\n';
const sorted = values => [...values].sort();
const isHint = l => l.category === 'test-impact' && l.rule === 'arw.test.no-matching-test';

function corpus(ref) {
  const baseline = git(root, 'rev-parse', '--verify', ref + '^{commit}');
  assert.equal(baseline, 'dc427d4c64d4c82f9107cefd220b54689bfd444d');
  const prs = ids.map(id => {
    const { repo, base, head } = read(path.join(root, 'evals/cases', id + '.json'));
    assert(path.isAbsolute(repo));
    for (const sha of [base, head]) assert.match(sha, /^[a-f0-9]{40}$/);
    const effective = git(repo, 'merge-base', base, head);
    assert.match(effective, /^[a-f0-9]{40}$/);
    return { id, dir: repo, base, effective, head, group: 'pr' };
  });
  const history = git(root, 'rev-list', '--parents', '--min-parents=1', '--max-parents=1', '--max-count=20', baseline);
  const commits = history.split(/\r?\n/).map(line => {
    const [head, base] = line.split(' ');
    return { id: head, dir: root, head, base, effective: base, group: 'arw' };
  });
  assert.equal(commits.length, 20);
  return { baseline, cases: [...prs, ...commits] };
}

function runtime(dir) {
  return { ...require(path.join(dir, 'src/lib/offline-check')),
    ...require(path.join(dir, 'scripts/hooks/offline-pre-commit')) };
}

function warningLines(text) {
  return text.replace(/<details>[\s\S]*?<\/details>/g, '').split('\n').slice(1)
    .filter(l => /arw\.test\.no-matching-test|no matching test|coverage hints?|without (a )?(confirmed |matching )?test/i.test(l)).length;
}
function measure(api, c) {
  const start = performance.now();
  const result = api.runOfflineCheck({ dir: c.dir, mode: 'branch', base: c.base, head: c.head });
  const ms = performance.now() - start;
  assert.equal(result.repo.effective_base, c.effective);
  assert.equal(result.repo.head, c.head);
  assert.equal(result.schema_version, 'arw.check.v1');
  const { leads, summary, test_impact: impact } = result;
  const actionable = leads.filter(l => !isHint(l));
  const hints = sorted(leads.filter(isHint).map(l => l.path));
  const plain = api.renderSummary(result), github = api.renderGithubSummary(result);
  const details = github.match(/<details>[\s\S]*?<\/details>/)?.[0] || '';
  const paths = details.split('\n').filter(l => l.startsWith('- ')).map(l =>
    l.slice(2).replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))));
  const references = impact.reference_matches || [];
  return { ms, digest: result.tool_sha256, snapshot: result.snapshot_digest, status: result.execution_status,
    gaps: result.gaps.map(g => [g.check, g.reason]),
    linters: result.checks.filter(c => ['ruff', 'pmd', 'semgrep'].includes(c.id)).map(c => [c.id, c.status, c.version, c.reason]),
    actionable: sorted(actionable.map(l => JSON.stringify([l.category, l.rule, l.path, l.line, l.on_added_line, l.message]))),
    hints, references, coverage: impact.reference_coverage,
    contract: summary.leads_total === leads.length && summary.actionable_leads_total === actionable.length
      && summary.coverage_hints_total === hints.length && leads.every(l => l.tier === (isHint(l) ? 'coverage_hint' : 'actionable')),
    paths_ok: same(hints, sorted(impact.sources_without_matching_tests)) && same(hints, sorted(paths)),
    lines: [warningLines(plain), warningLines(github)],
    advisory: api.hookExit(result, false), strict: api.hookExit(result, true) };
}

function exactFour(refs) {
  return same(sorted(refs.find(r => r.source === schema)?.tests.map(t => t.path) || []), expected);
}

function compare(c, before, after) {
  const issues = [];
  const check = (ok, name) => { if (!ok) issues.push(name); };
  check(before.snapshot === after.snapshot, 'snapshot');
  check(same(before.linters, after.linters), 'linters');
  check(same(before.actionable, after.actionable), 'actionable');
  check(after.contract, 'contract');
  const coverage = after.coverage;
  check(after.paths_ok && (coverage?.skipped || []).every(s => after.hints.includes(s.source))
    && after.references.every(r => r.tests.length && r.tests.every(t => t.how === 'reference'))
    && same(before.hints, sorted([...after.hints, ...after.references.map(r => r.source)])), 'paths');
  check(coverage && !coverage.budget_exceeded && coverage.failures?.length === 0
    && coverage.scanned_sources + (coverage.skipped?.length || 0) === coverage.eligible_sources, 'reference_scan');
  check(after.advisory === 0 && after.strict === Number(after.actionable.length > 0), 'hook');
  if (c.id === ids[4]) check(exactFour(after.references), 'martian_four');
  return issues;
}

function probe(api, c, stress) {
  const s = api.captureSnapshot({ dir: c.dir, base: c.base, head: c.head });
  assert(s.entries.has(schema));
  let files = [schema];
  if (stress) {
    // Select 83 distinct Java basenames that reach the reference stage.
    const { isTest } = require('../../src/lib/static-evidence');
    const tests = s.listFiles().filter(isTest);
    const { testPatterns } = require('../../src/lib/packs/java');
    const { referencePatterns } = require('../../src/lib/test-reference');
    const names = new Set();
    files = [];
    for (const f of s.listFiles()) {
      const name = path.posix.basename(f, '.java');
      if (!f.includes('/src/main/') || !f.endsWith('.java') || isTest(f) || names.has(name)
          || !referencePatterns(f).word
          || testPatterns.matchByName(f, tests).length) continue;
      files.push(f);
      names.add(name);
      if (files.length === 83) break;
    }
    assert.equal(files.length, 83);
  }
  const start = performance.now();
  // The independent stress probe has no other detectors. Reserve 400 ms
  // from its 2 s target. The six PRs and 20 commits use production limits.
  const options = stress ? { reference_budget_ms: 1600 } : {};
  const r = api.computeOfflineTestImpact({ ...s, nonDeletedFiles: files, changedFiles: files }, options);
  const ms = performance.now() - start;
  return { ms, files, options, coverage: r.reference_coverage, ok: r.reference_coverage.scanned_sources === files.length
    && (stress ? ms <= 2000 : exactFour(r.reference_matches)), references: stress ? undefined : r.reference_matches };
}

function summarize(rows) {
  const { stats } = require('./dogfood-offline-check');
  const result = [];
  for (const profile of ['cold', 'warm']) for (const group of ['pr', 'arw']) {
    const samples = rows.filter(r => r.profile === profile && r.group === group);
    const sum = fn => samples.reduce((n, r) => n + fn(r), 0);
    const rounds = [...new Set(samples.map(r => r.round))].map(round => {
      const batch = samples.filter(r => r.round === round);
      return { round, before: stats(batch.map(r => r.before.ms)), after: stats(batch.map(r => r.after.ms)) };
    });
    const lines = [0, 1].map(i => {
      const before = sum(r => r.before.lines[i]), after = sum(r => r.after.lines[i]);
      return { before, after, reduction: before ? 1 - after / before : null };
    });
    const totals = side => ({ actionable: sum(r => r[side].actionable.length), hints: sum(r => r[side].hints.length),
      advisory_blocks: sum(r => r[side].advisory), strict_blocks: sum(r => r[side].strict),
      unintended_strict: sum(r => Number(!r[side].actionable.length && r[side].strict)),
      latency_ms: stats(samples.map(r => r[side].ms)) });
    const before = totals('before'), after = totals('after');
    const ok = samples.every(r => !r.issues.length) && after.latency_ms.p95 <= 2000
      && rounds.every(r => r.after.p95 <= 2000) && lines.every(l => l.reduction >= 0.75);
    result.push({ profile, group, before, after, lines, rounds, ok });
  }
  return result;
}

function replay(manifest, scratch, repeat) {
  const old = path.join(scratch, 'old'), tar = path.join(scratch, 'old.tar');
  fs.mkdirSync(old);
  git(root, 'archive', '--format=tar', '-o', tar, manifest.baseline, 'src', 'agents', 'config', 'package.json',
    'scripts/hooks/offline-pre-commit.js');
  execFileSync('tar', ['-xf', tar, '-C', old]);
  const dirs = { before: old, after: root };
  const apis = { before: runtime(old), after: runtime(root) };
  const rows = [];
  for (const profile of ['cold', 'warm']) {
    if (profile === 'warm') for (const api of Object.values(apis)) measure(api, manifest.cases[0]);
    for (let round = 1; round <= repeat; round++) for (const [i, c] of manifest.cases.entries()) {
      const row = { id: c.id, group: c.group, profile, round };
      for (const side of (i + round) % 2 ? ['before', 'after'] : ['after', 'before']) {
        if (profile === 'warm') row[side] = measure(apis[side], c);
        else {
          const start = performance.now();
          const raw = execFileSync(process.execPath, [__filename, '--child', dirs[side]], {
            input: JSON.stringify(c), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
          row[side] = JSON.parse(raw);
          row[side].ms = performance.now() - start;
        }
      }
      row.issues = compare(c, row.before, row.after);
      rows.push(row);
    }
  }
  const clean = probe(apis.after, manifest.cases[5], false);
  const stress = probe(apis.after, manifest.cases[4], true);
  const groups = summarize(rows);
  const categories = ['secrets', 'structural', 'disabled-tests', 'deleted-assertions', 'linter'].map(category => {
    const count = side => rows.filter(r => r.round === 1 && r.profile === 'cold')
      .flatMap(r => r[side].actionable).filter(l => JSON.parse(l)[0] === category).length;
    const before = count('before'), after = count('after');
    return { category, before, after, status: before || after ? (before === after ? 'SAME_COUNT' : 'CHANGED') : 'NOT_EXERCISED' };
  });
  const stable = ['before', 'after'].every(side => new Set(rows.map(r => r[side].digest)).size === 1);
  const ok = stable && clean.ok && stress.ok && groups.every(g => g.ok);
  return { verdict: ok ? 'GO' : 'STOP', node: process.version, git: git(root, '--version'),
    manifest, stable, clean, stress, categories, groups, rows };
}

function render(report) {
  const lines = ['# N3 offline signal replay - ' + report.verdict, '',
    'Cold includes process startup. Warm measures runOfflineCheck in process. Counts include all repeats.',
    'Nearest-rank p95 in ms. Naming reduction is shown for text and GitHub respectively.', '',
    'Corpus | Profile | p95 before / after | Actionable before / after | Hints before / after | Reduction | Unintended strict | Result',
    '---|---|---|---|---|---|---|---'];
  for (const g of report.groups) {
    const { before: b, after: a } = g;
    lines.push([g.group, g.profile, b.latency_ms.p95.toFixed(1) + ' / ' + a.latency_ms.p95.toFixed(1),
      b.actionable + ' / ' + a.actionable, b.hints + ' / ' + a.hints,
      g.lines.map(l => l.reduction == null ? 'N/A' : (100 * l.reduction).toFixed(1) + '%').join(' / '),
      a.unintended_strict, g.ok ? 'GO' : 'STOP'].join(' | '));
  }
  lines.push('', 'Detector counts for the first cold pass (26 cases)');
  for (const c of report.categories) lines.push('- ' + c.category + ' ' + c.before + ' / ' + c.after + ' ' + c.status);
  lines.push('', 'Clean reference probe ' + report.clean.ok, 'Stress 83 ' + report.stress.ok + ' (' + report.stress.ms.toFixed(1) + ' ms)');
  for (const r of report.rows) if (r.issues.length) lines.push('- ' + [r.id, r.profile, r.round, ...r.issues].join(' '));
  return lines.join('\n') + '\n';
}

function main() {
  Object.assign(process.env, { GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' });
  if (process.argv[2] === '--child') {
    process.stdout.write(JSON.stringify(measure(runtime(process.argv[3]), read(0))));
    return;
  }
  const options = Object.fromEntries(['manifest', 'baseline-ref', 'count', 'candidate', 'profiles', 'repeat', 'stress', 'json', 'out']
    .map(n => [n, { type: 'string' }]));
  options['freeze-corpus'] = { type: 'boolean' };
  const { values: a } = parseArgs({ options });
  assert(a.manifest && /^[0-9a-f]{7,40}$/.test(a['baseline-ref']));
  const manifest = corpus(a['baseline-ref']);
  if (a['freeze-corpus']) {
    assert.equal(a.count || '20', '20');
    fs.mkdirSync(path.dirname(a.manifest), { recursive: true });
    fs.writeFileSync(a.manifest, json(manifest), { flag: 'wx' });
    return;
  }
  assert.deepEqual(read(a.manifest), manifest);
  assert.equal(a.candidate, 'working-tree');
  assert.equal(a.profiles || 'cold,warm', 'cold,warm');
  assert.equal(a.stress || '83', '83');
  const repeat = Number(a.repeat || 3);
  assert(Number.isSafeInteger(repeat) && repeat >= 1);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-n3-'));
  try {
    const report = replay(manifest, scratch, repeat);
    if (a.json) fs.writeFileSync(a.json, json(report), { flag: 'wx' });
    if (a.out) fs.writeFileSync(a.out, render(report), { flag: 'wx' });
    else process.stdout.write(render(report));
    process.exitCode = report.verdict === 'GO' ? 0 : 1;
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}
if (require.main === module) {
  try { main(); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
module.exports = { compare, summarize, warningLines, measure };
