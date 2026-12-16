'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { hookExit } = require('../scripts/hooks/offline-pre-commit');
const { captureSnapshot, computeOfflineTestImpact: impact, runOfflineCheck, renderSummary, renderGithubSummary } = require('../src/lib/offline-check');
const hint = { category: 'test-impact', rule: 'arw.test.no-matching-test' };
const env = { ...process.env, ARW_SEMGREP_BIN: 'missing-n3', ARW_PMD_BIN: 'missing-n3', ARW_RUFF_BIN: 'missing-n3' };

test('strict ignores legacy hints and gaps, preserves unknown and actionable rules', () => {
  const payload = { summary: { leads_total: 1 }, leads: [hint] };
  assert.equal(hookExit(payload, true), 0);
  for (const category of ['secrets', 'structural', 'disabled-tests', 'deleted-assertions', 'linter', 'unknown', 'test-impact']) {
    const mixed = { ...payload, leads: [hint, { category, rule: category === 'test-impact' ? 'new' : hint.rule }] };
    assert.equal(hookExit(mixed, true), 1);
    assert.equal(hookExit(mixed, false), 0);
  }
  assert.equal(hookExit({ summary: { leads_total: 1, actionable_leads_total: 0 } }, true), 0);
});

test('100 hints remain accessible, escaped and outside both actionable lists', () => {
  const paths = Array.from({ length: 100 }, (_, i) => 'src/part-' + i + '.js');
  paths[0] = 'src/<bad>|[x]@a.js';
  const leads = paths.map(p => ({ ...hint, path: p, tier: 'coverage_hint', message: 'naming' }));
  for (let i = 0; i < 5; i++) leads.push({ rule: 'keep-' + i, tier: 'actionable', path: 'a' });
  const res = { summary: { risk_domains: [], actionable_leads_total: 5, coverage_hints_total: 100 },
    repo: { changed_files: [] }, snapshot_digest: '', leads, checks: [], gaps: [] };
  const plain = renderSummary(res), md = renderGithubSummary(res);
  assert.doesNotMatch(plain, /naming|part-\d/);
  assert.match(plain.split('\n')[0], /5 actionable.*100 coverage/);
  assert.match(md, /<details>\s*<summary>Test Coverage Hints \(100 files\)<\/summary>/);
  assert.doesNotMatch(md, /<bad>|\[x\]|@a|naming/);
  assert.match(md, /&#60;bad&#62;/);
  const expanded = renderSummary(res, { includeHints: true });
  for (const p of paths) assert.ok(expanded.includes(p));
  for (const p of paths.slice(1)) assert.ok(md.split('<details>')[1].includes(p));
  for (const output of [plain, md.split('<details>')[0]]) assert.equal(output.match(/keep-\d/g).length, 5);
});

function snapshot(files, tests = ['tests/other.js']) {
  return { mode: 'range', top: process.cwd(), headSha: 'a'.repeat(40), changedFiles: files, nonDeletedFiles: files,
    entries: new Map([...files, ...tests].map(p => [p, { mode: '100644', oid: 'b'.repeat(40) }])),
    listFiles() { return [...this.entries.keys()]; }, binaryFiles: new Set(), symlinks: new Set(), readBlob: () => '' };
}
const none = () => ({ status: 1, stdout: '' });
test('83 patterns share a scan, substring matches use separate batches and NUL paths survive', () => {
  const files = Array.from({ length: 83 }, (_, i) => 'Item' + String(i).padStart(3, '0') + '.js');
  let calls = 0;
  const r = impact(snapshot(files), { runner: () => { calls++; return none(); } });
  assert.equal(calls, 1);
  assert.equal(r.reference_coverage.scanned_sources, 83);
  assert.deepEqual(r.sources_without_matching_tests, files);
  const s = snapshot(['Box.js', 'BigBox.js', 'pay/index.js', 'repay/index.js'], ['tests/đ 1\t\nother.js']);
  const batches = [];
  const out = impact(s, { runner: args => {
    const patterns = args.filter((_, i) => args[i - 1] === '-e');
    batches.push({ patterns, word: args.includes('-w') });
    return { status: 0, stdout: patterns.map(p => s.headSha + ':tests/đ 1\t\nother.js\0' + (p.length + 1) + '\0' + '1\0' + p + '\n').join('') };
  } });
  for (const { patterns, word } of batches) {
    if (!word) assert.ok(!patterns.some(p => patterns.some(q => q !== p && q.includes(p))));
    assert.ok(patterns.every(p => word === !p.includes('index')));
  }
  assert.equal(out.reference_matches.length, 4);
  assert.ok(out.reference_matches.every(x => x.tests.length === 1));
});

test('failure, timeout, overflow, malformed records and budget keep hints and explicit gaps', () => {
  for (const [reply, reason] of [[{ status: 2 }, 'grep_error'], [{ error: { code: 'ETIMEDOUT' } }, 'budget_exceeded'],
    [{ error: { code: 'ENOBUFS' } }, 'output_limit'], [{ status: 0, stdout: 'bad' }, 'invalid_output']]) {
    const out = impact(snapshot(['Box.js']), { runner: () => reply });
    assert.deepEqual(out.sources_without_matching_tests, ['Box.js']);
    assert.equal(out.reference_coverage.failures[0].reason, reason);
    assert.equal(out.reference_coverage.scanned_sources, 0);
  }
  const out = impact(snapshot(['Box.js']), { reference_budget_ms: 0, runner: assert.fail });
  assert.equal(out.reference_coverage.budget_exceeded, true);
  assert.deepEqual(out.reference_coverage.unscanned_sources, ['Box.js']);
});
test('staged skips unnecessary indexes, filters modes and cleans up failed index creation', () => {
  for (const tests of [[], ['Box.test.js']]) {
    const s = snapshot(['Box.js'], tests);
    s.mode = 'staged';
    assert.equal(impact(s, { runner: assert.fail }).reference_coverage.failures.length, 0);
  }
  const s = snapshot(['Box.js']);
  s.mode = 'staged';
  s.entries.set('tests/link.js', { mode: '120000' });
  s.entries.set('tests/sub.js', { mode: '160000' });
  let index, input;
  const r = impact(s, { runner: (args, opts) => {
    index = opts.env.GIT_INDEX_FILE;
    input = opts.input;
    return { status: 2 };
  } });
  assert.doesNotMatch(input, /link|sub/);
  assert.match(input, /100644 [b]{40}\tBox.js\0/);
  assert.equal(fs.existsSync(path.dirname(index)), false);
  assert.equal(r.reference_coverage.failures[0].reason, 'index_error');
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'n3 fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const write = (p, body) => {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), body);
  };
  return { dir, git, write };
}
test('Git staged unborn index is frozen across worktree and real index changes', t => {
  const { dir, git, write } = fixture(t);
  const p = 'tests/đặc biệt.test.js';
  for (const f of ['-Box.js', 'Missing.js', 'pay/index.js', 'src/utils.js', 'main/Main.java', 'lib.rs']) {
    write(f, f === 'lib.rs' ? '#[cfg(test)]' : 'x');
  }
  write('binary.js', Buffer.from([0, 1]));
  write(p, '-Box pay/index utils Main');
  git('add', '--', '.');
  const s = captureSnapshot({ dir, mode: 'staged' });
  write(p, 'Missing');
  const reference = { reference_budget_ms: 10000 };
  const check = () => runOfflineCheck({ dir, mode: 'staged', env, reference });
  const result = check();
  assert.equal(result.schema_version, 'arw.check.v1');
  assert.equal(result.summary.leads_total, result.summary.coverage_hints_total + result.summary.actionable_leads_total);
  assert.equal(result.summary.coverage_hints_total, result.test_impact.sources_without_matching_tests.length);
  assert.equal(hookExit(result, true), 0);
  assert.ok(!result.gaps.some(g => g.check === 'test-impact'));
  assert.equal(result.checks.find(c => c.id === 'test-impact').reason, null);
  assert.deepEqual(result.test_impact.sources_without_matching_tests, ['Missing.js', 'main/Main.java', 'src/utils.js']);
  assert.deepEqual(result.test_impact.reference_matches.map(m => m.source), ['-Box.js', 'pay/index.js']);
  assert.ok(result.test_impact.reference_matches.every(m => m.tests[0].path === p && m.tests[0].changed_in_pr));
  git('add', '--', p);
  const index = git('ls-files', '-s');
  assert.deepEqual(impact(s, reference), result.test_impact);
  assert.equal(git('ls-files', '-s'), index);
  assert.deepEqual(check().test_impact.reference_matches.map(m => m.source), ['Missing.js']);
  const failed = runOfflineCheck({ dir, mode: 'staged', env, reference: { ...reference, runner: () => ({ status: 2 }) } });
  assert.equal(failed.execution_status, 'PARTIAL');
  assert.ok(failed.gaps.some(g => g.check === 'test-impact' && g.reason === 'index_error'));
});
test('Git range uses requested tree with unchanged reference test and divergent checkout', t => {
  const { dir, git, write } = fixture(t);
  write('tests/other.js', 'Widget');
  git('add', '.');
  const commitTree = (...parents) => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org',
    'commit-tree', git('write-tree'), ...parents, '-m', 'fixture');
  const base = commitTree();
  write('Widget.js', 'x');
  git('add', '.');
  const head = commitTree('-p', base);
  git('update-ref', 'refs/heads/main', base);
  write('tests/other.js', 'nothing');
  git('add', '.');
  const reference = { reference_budget_ms: 10000 };
  const r = runOfflineCheck({ dir, base, head, env, reference });
  assert.deepEqual(r.test_impact.sources_without_matching_tests, []);
  assert.deepEqual(r.test_impact.sources_without_changed_tests, ['Widget.js']);
  assert.equal(r.test_impact.reference_matches[0].tests[0].changed_in_pr, false);
  git('update-ref', 'refs/heads/main', head);
  const branch = runOfflineCheck({ dir, base, mode: 'branch', env, reference });
  assert.equal(branch.repo.mode, 'branch');
  assert.deepEqual(branch.test_impact, r.test_impact);
});

test('overlap resolves the longer token but retains a separate occurrence at another column', () => {
  const s = snapshot(['pay/index.js', 'repay/index.js']);
  const scan = extra => impact(s, { runner: args => {
    const literal = args.find(v => v.endsWith('/index'));
    if (!literal) return none();
    const hit = col => [s.headSha + ':tests/other.js', '7', col, literal].join('\0') + '\n';
    return { status: 0, stdout: literal === 'pay/index' ? hit(3) + (extra ? hit(21) : '') : hit(1) };
  } });
  assert.deepEqual(scan(false).sources_without_matching_tests, ['pay/index.js']);
  assert.deepEqual(scan(true).sources_without_matching_tests, []);
  assert.deepEqual(scan(true), scan(true));
});

test('staged success uses only the private index and respects exact argv and cleanup', () => {
  const s = snapshot(['-Box.js', 'skip.js', 'link.js', 'inline.rs']);
  s.binaryFiles.add('skip.js');
  s.symlinks.add('link.js');
  s.entries.get('link.js').mode = '120000';
  s.readBlob = () => '#[cfg(test)]';
  s.mode = 'staged';
  s.headSha = null;
  const calls = [];
  const r = impact(s, { runner: (args, opts) => {
    calls.push({ args, index: opts.env.GIT_INDEX_FILE });
    return { status: 0, stdout: ['tests/other.js', '1', '1', '-Box'].join('\0') + '\n' };
  } });
  assert.equal(calls.length, 2);
  assert.ok(calls[0].args.includes('update-index'));
  assert.ok(calls[0].index && calls[0].index === calls[1].index);
  assert.equal(fs.existsSync(path.dirname(calls[1].index)), false);
  assert.ok(calls[1].args.includes('--cached') && calls[1].args.includes('--no-textconv'));
  assert.equal(calls[1].args[calls[1].args.indexOf('-e') + 1], '-Box');
  assert.deepEqual(r.changed_sources, ['-Box.js', 'inline.rs']);
  assert.deepEqual(r.sources_without_matching_tests, []);
  assert.deepEqual(r.sources_without_changed_tests, ['-Box.js']);
});

test('branch verifies the exact tree prefix and rejects foreign paths and competitors', () => {
  const s = snapshot(['Box.js']);
  s.mode = 'branch';
  for (const file of ['HEAD:tests/other.js', s.headSha + ':tests/unknown.js']) {
    let argv;
    const r = impact(s, { runner: args => {
      argv = args;
      return { status: 0, stdout: [file, '1', '1', 'Box'].join('\0') + '\n' };
    } });
    assert.equal(argv[argv.indexOf('--') - 1], s.headSha);
    assert.ok(!argv.includes('--cached'));
    assert.equal(r.reference_coverage.failures[0].reason, 'invalid_output');
  }
  const sameName = impact(snapshot(['a/Box.js', 'b/Box.js']), { runner: args => {
    assert.ok(!args.includes('Box'));
    return none();
  } });
  assert.deepEqual(sameName.sources_without_matching_tests, ['a/Box.js', 'b/Box.js']);
});

test('partial budget keeps completed batches and does not spend another subprocess', () => {
  let time = 0, calls = 0;
  const r = impact(snapshot(['One.js', 'Two.js']), { pattern_batch_size: 1, reference_budget_ms: 20,
    now: () => time, runner: () => { calls++; time = 20; return none(); } });
  assert.equal(calls, 1);
  assert.equal(r.reference_coverage.scanned_sources, 1);
  assert.deepEqual(r.reference_coverage.unscanned_sources, ['Two.js']);
  assert.equal(r.reference_coverage.budget_exceeded, true);
  assert.equal(impact(snapshot(['LongName.js']), { arg_bytes: 3, runner: assert.fail })
    .reference_coverage.failures[0].reason, 'argument_limit');
});

test('gate detects lost duplicates, missing paths, incomplete scans, strict mistakes and latency regressions', () => {
  const { compare, warningLines, summarize } = require('../scripts/quality/p5-n3-offline-signal');
  const before = { actionable: ['a', 'a'], hints: ['x'], lines: [1, 1], ms: 100, strict: 1, advisory: 0 };
  const after = { ...before, contract: true, paths_ok: true, hints: [], references: [{ source: 'x', tests: [{ how: 'reference' }] }],
    coverage: { eligible_sources: 1, scanned_sources: 1, unscanned_sources: [], skipped: [], failures: [], budget_exceeded: false }, lines: [0, 0] };
  assert.deepEqual(compare({}, before, after), []);
  assert.deepEqual(compare({}, before, { ...after, actionable: ['a'], references: [], strict: 0,
    coverage: { ...after.coverage, budget_exceeded: true } }), ['actionable', 'paths', 'reference_scan', 'hook']);
  assert.equal(warningLines('header\nNo matching test file\n<details>Test Coverage Hints</details>'), 1);
  const rows = ['cold', 'warm'].flatMap(profile => ['arw', 'pr'].map(group =>
    ({ profile, group, round: 1, before, after, issues: [] })));
  assert.ok(summarize(rows).every(g => g.ok));
  rows[0].after = { ...after, ms: 2001 };
  rows[1].after = { ...after, lines: [0, 1] };
  assert.equal(summarize(rows).filter(g => !g.ok).length, 2);
});

test('Java scope includes test suffixes and test directories', () => {
  const s = snapshot(['AdminPermissionsSchema.java'], ['tests/base/PermissionClientTest.java']);
  let paths;
  const runner = args => { paths = args.slice(args.indexOf('--') + 1); return none(); };
  impact(s, { runner });
  assert.ok(paths.includes('*Test.java') && paths.includes('*/test/*.java'));
  s.entries.set('src/test/foo.java', { mode: '100644' });
  impact(s, { runner });
  assert.ok(paths.includes('*/test/*.java'));
});

test('gate measures real renderers, exact escaped hint paths and legacy totals', () => {
  const { measure } = require('../scripts/quality/p5-n3-offline-signal');
  const paths = ['a&b.js', 'a|b.js', 'x<y>.js', 'tab\tline\nname.js'];
  const result = { schema_version: 'arw.check.v1', snapshot_digest: 's', repo: { changed_files: paths },
    summary: { leads_total: paths.length, actionable_leads_total: 0, coverage_hints_total: paths.length, risk_domains: [] },
    checks: [], gaps: [], leads: paths.map(p => ({ ...hint, tier: 'coverage_hint', path: p })),
    test_impact: { sources_without_matching_tests: paths } };
  const r = measure({ runOfflineCheck: () => result, renderSummary, renderGithubSummary, hookExit }, {});
  assert.ok(r.paths_ok && r.contract);
  assert.deepEqual(r.lines, [0, 0]);
  assert.equal(r.strict, 0);
});

test('d4cb1d99 keeps quality/report evidence and the ambiguous lib/report hint', () => {
  const files = ['scripts/quality/report.js', 'src/lib/report.js'];
  const file = 'test/review-quality.test.js';
  const s = snapshot(files, [file]);
  const r = impact(s, { runner: args => {
    if (!args.includes('quality/report')) return none();
    return { status: 0, stdout: [s.headSha + ':' + file, '7', '11', 'quality/report'].join('\0') + '\n' };
  } });
  assert.deepEqual(r.reference_matches, [{ source: files[0], tests: [{ path: file, how: 'reference', changed_in_pr: false }] }]);
  assert.deepEqual(r.sources_without_matching_tests, [files[1]]);
  assert.deepEqual(r.reference_coverage, { eligible_sources: 2, scanned_sources: 1, skipped_sources: [files[1]],
    skipped: [{ source: files[1], reason: 'ambiguous_name' }], unscanned_sources: [], failures: [], budget_exceeded: false });
  const { compare } = require('../scripts/quality/p5-n3-offline-signal');
  const before = { hints: files, actionable: [] };
  const after = { ...before, contract: true, paths_ok: true, advisory: 0, strict: 0,
    hints: r.sources_without_matching_tests, references: r.reference_matches, coverage: r.reference_coverage };
  assert.deepEqual(compare({}, before, after), []);
  assert.deepEqual(compare({}, before, { ...after, hints: [] }), ['paths']);
  assert.deepEqual(compare({}, before, { ...after, coverage: { ...after.coverage,
    failures: [{ source: files[0], reason: 'grep_error' }] } }), ['reference_scan']);
});

test('only failed batch literals containing the matched literal cause incomplete_overlap', () => {
  const s = snapshot(['pay/index.js', 'repay/index.js']);
  const scan = literal => impact(s, { pattern_batch_size: 1, runner: args => {
    if (args.includes('repay/index')) return { status: 2 };
    if (!args.includes(literal)) return none();
    return { status: 0, stdout: [s.headSha + ':tests/other.js', '1', '1', literal].join('\0') + '\n' };
  } });
  assert.deepEqual(scan('pay/index').reference_coverage.failures, [
    { source: 'pay/index.js', reason: 'incomplete_overlap' }, { source: 'repay/index.js', reason: 'grep_error' }]);
  assert.deepEqual(scan('pay.index').sources_without_matching_tests, ['repay/index.js']);
});

test('intentional skips stay separate from a runtime failure and all hints survive', () => {
  const s = snapshot(['src/index.js', 'bad\nname.js', 'Box.js']);
  const r = impact(s, { runner: () => ({ status: 2 }) });
  const c = r.reference_coverage;
  assert.deepEqual(c.skipped, [{ source: 'bad\nname.js', reason: 'unsupported_pattern' },
    { source: 'src/index.js', reason: 'ambiguous_name' }]);
  assert.deepEqual(c.failures, [{ source: 'Box.js', reason: 'grep_error' }]);
  assert.equal(c.scanned_sources + c.skipped.length + c.failures.length, c.eligible_sources);
  assert.deepEqual(r.sources_without_matching_tests, [...s.changedFiles].sort());
});
