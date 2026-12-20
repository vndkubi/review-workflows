'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const hook = 'scripts/hooks/offline-pre-commit.js';
const secret = 'ghp_' + 'A'.repeat(36);
const env = { ...process.env, ARW_PRECOMMIT_STRICT: '0', ARW_RUFF_BIN: 'missing-m4-ruff',
  ARW_SEMGREP_BIN: 'missing-m4-semgrep', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function cli(file, args, cwd = root, extra = {}) {
  return spawnSync(process.execPath, [path.join(root, file), ...args],
    { cwd, env: { ...env, ...extra }, encoding: 'utf8' });
}
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arw m4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function fixture(t) {
  const dir = temp(t);
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  const input = [1, 2, 3, 4].map(n => [
    'commit refs/heads/main', 'committer Fixture <fixture@example.org> ' + (1700000000+n) + ' +0000',
    'data 1', String(n), 'M 100644 inline sample.py', 'data 1', String(n),
    'M 100644 inline a.test.js', 'data 18', 'assert.equal(x, 5)', '',
  ].join('\n')).join('\n');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, env, input });
  git('read-tree', 'HEAD');
  fs.writeFileSync(path.join(dir, 'sample.py'), 'token = "' + secret + '"\n');
  git('add', 'sample.py');
  return { dir, git };
}
test('hook refuses user hooks, overrides and non-repos; installs LF and removes only its own', t => {
  const { dir, git } = fixture(t);
  const target = path.join(dir, '.git/hooks/pre-commit');
  const manage = op => cli(hook, [op, '--repo', dir]);
  assert.notEqual(cli(hook, ['--install', '--repo', temp(t)]).status, 0);
  const installed = manage('--install');
  assert.equal(installed.status, 0, installed.stderr);
  const body = fs.readFileSync(target, 'utf8');
  assert.match(body, /^# managed-by: arw-offline-pre-commit$/m);
  assert.doesNotMatch(body, /\r/);
  assert.match(body, /--run/);
  assert.equal(manage('--uninstall').status, 0);
  assert.ok(!fs.existsSync(target));
  fs.writeFileSync(target, '# personal\n');
  for (const op of ['--install', '--uninstall']) {
    assert.notEqual(manage(op).status, 0);
    assert.equal(fs.readFileSync(target, 'utf8'), '# personal\n');
  }
  fs.unlinkSync(target);
  git('config', 'core.hooksPath', '.githooks');
  assert.notEqual(manage('--install').status, 0);
  assert.ok(!fs.existsSync(target));
});
test('hook management accepts an alias of the root but rejects a different Git directory', t => {
  const { dir } = fixture(t);
  const other = temp(t);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: other, env });
  const target = repo => path.join(repo, '.git/hooks/pre-commit');
  const manage = (op, repo, extra) => cli(hook, [op, '--repo', repo], root, extra);
  const foreign = manage('--install', dir, { GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: dir });
  assert.notEqual(foreign.status, 0);
  assert.ok(!fs.existsSync(target(dir)));
  assert.ok(!fs.existsSync(target(other)));

  // Git for Windows can report a different spelling of the same directory
  // (including a long name for a runner's 8.3 temporary directory).
  const alias = process.platform === 'win32'
    ? path.join(path.dirname(dir), path.basename(dir).toUpperCase())
    : path.join(other, 'alias');
  if (process.platform !== 'win32') fs.symlinkSync(dir, alias, 'dir');
  const installed = manage('--install', alias);
  assert.equal(installed.status, 0, installed.stderr);
  assert.ok(fs.existsSync(target(dir)));
  assert.equal(manage('--uninstall', dir).status, 0);
  assert.ok(!fs.existsSync(target(dir)));
});
test('staged secret with partial coverage blocks only explicit strict mode', t => {
  const { dir, git } = fixture(t);
  const r = cli(hook, ['--run'], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /PARTIAL/);
  assert.match(r.stdout, /arw.secret.github-token/);
  assert.ok(!r.stdout.includes(secret));
  assert.equal(cli(hook, ['--run', '--strict'], dir).status, 1);
  assert.equal(cli(hook, ['--run'], dir, { ARW_PRECOMMIT_STRICT: '1' }).status, 1);
  git('read-tree', 'HEAD');
  assert.equal(cli(hook, ['--run', '--strict'], dir).status, 0);
  fs.writeFileSync(path.join(dir, 'unmatched.py'), 'value = 1\n');
  git('add', 'unmatched.py');
  for (const extra of [[], ['--strict']]) {
    const hints = cli(hook, ['--run', ...extra], dir, { ARW_PRECOMMIT_STRICT: extra.length ? '0' : '1' });
    assert.equal(hints.status, 0);
    assert.match(hints.stdout, /0 actionable.*1 coverage hint/);
  }
});
function report(t, name, args = []) {
  const json = path.join(temp(t), 'report.json');
  const file = 'scripts/quality/' + name + '.js';
  const r = cli(file, [...args, '--json', json]);
  assert.equal(r.status, 0, r.stderr);
  const data = fs.readFileSync(json, 'utf8');
  for (const flag of ['--out', '--json']) {
    assert.notEqual(cli(file, [...args, flag, json]).status, 0);
    assert.equal(fs.readFileSync(json, 'utf8'), data);
  }
  return JSON.parse(data);
}
test('dogfood excludes root, preserves index and uses nearest-rank p95', t => {
  const { dir, git } = fixture(t);
  const index = git('ls-files', '-s');
  const r = report(t, 'dogfood-offline-check', ['--repo', dir]);
  assert.equal(r.rows.length, 3);
  assert.equal(r.rows[0].sha, git('rev-parse', 'HEAD').trim());
  assert.equal(r.unintended_blocks, 0);
  assert.equal(r.unintended_strict_blocks, 0);
  assert.ok(r.rows.every(x => x.leads === x.actionable + x.hints && x.strict_exit === Number(x.actionable > 0)));
  assert.equal(r.verdict, r.latency_ms.p95 <= 2000 ? 'GO' : 'STOP');
  assert.equal(git('ls-files', '-s'), index);
  const { stats } = require('../scripts/quality/dogfood-offline-check');
  assert.deepEqual(stats(Array.from({ length: 20 }, (_, i) => 20-i)), { min: 1, median: 10.5, p95: 19, max: 20 });
});
test('GitHub summary retains partial gaps, escapes untrusted cells and redacts', t => {
  const { dir } = fixture(t);
  const r = cli('src/cli/arw.js', ['check', '--offline', '--mode', 'staged', '--local', dir, '--format', 'github-summary']);
  assert.equal(r.status, 3, r.stderr);
  for (const s of ['Approval: none (advisory leads only — human verification required)', 'PARTIAL',
    'Checks & Blind Spots', 'Coverage Gaps', 'cross-file', 'arw review', 'arw.secret.github-token']) assert.ok(r.stdout.includes(s), s);
  assert.ok(!r.stdout.includes(secret));
  const { renderGithubSummary, runOfflineCheck } = require('../src/lib/offline-check');
  const res = runOfflineCheck({ dir, mode: 'staged', env });
  res.leads.find(l => l.tier === 'actionable').message = 'bad|<tag>\n# injection ' + secret;
  const md = renderGithubSummary(res);
  assert.doesNotMatch(md, /bad\||<tag>|\n# injection/);
  assert.ok(md.includes('[REDACTED]') && !md.includes(secret));
});
test('workflow uses trusted tool and read-only permissions with advisory exits', () => {
  const yml = fs.readFileSync(path.join(root, 'docs/examples/arw-offline-check.yml'), 'utf8');
  assert.match(yml, /contents: read/);
  assert.doesNotMatch(yml, /write|gh pr|comment|npm |pull_request_target|node (?:\.\/)?target\//i);
  assert.match(yml, /node tool\/src\/cli\/arw.js check --offline --local target/);
  assert.match(yml, /github-summary >> "\$GITHUB_STEP_SUMMARY"/);
  assert.match(yml, /0\|3/);
  assert.match(yml, /ref: .*base.sha/);
});
test('S9 locked gate and actual staged detector agree', t => {
  const r = report(t, 's9-killtest');
  assert.ok(r.cases.length >= 20 && r.deletions >= 5 && r.refactors >= 10);
  const go = r.caught / r.deletions >= .8 && r.false_positives / r.refactors <= .1;
  assert.equal(r.verdict, go ? 'GO' : 'STOP / NO-GO');
  const { detectDeletedAssertions } = require('../scripts/quality/s9-killtest');
  const diff = text => [{ path: 'test/a.test.js', hunks: [{ lines: [
    { type: '-', text: 'assert.equal(x, 5)', old_line: 4 }, { type: '+', text },
  ] }] }];
  assert.equal(detectDeletedAssertions(diff('log(x)')).length, 1);
  assert.equal(detectDeletedAssertions(diff('assert.deepEqual(x, 5)')).length, 0);
  const { dir, git } = fixture(t);
  fs.writeFileSync(path.join(dir, 'a.test.js'), 'log(x)\n');
  git('add', 'a.test.js');
  const res = require('../src/lib/offline-check').runOfflineCheck({ dir, mode: 'staged', env });
  assert.equal(res.leads.some(l => l.rule === 'arw.test.deleted-assertion'), go);
});
test('A-S7 reports 20 distinct source pairs with line evidence and alternatives', t => {
  const r = report(t, 'as7-oracle-audit');
  assert.equal(r.pairs.length, 20);
  assert.equal(new Set(r.pairs.map(p => p.test_file)).size, 20);
  for (const p of r.pairs) {
    for (const f of [p.prod_file, p.test_file]) {
      assert.ok(fs.existsSync(path.join(root, f)));
      assert.ok(p.evidence.some(s => s.startsWith(f + ':') && Number(s.split(':')[1]) > 0));
    }
    assert.ok(['coupled_oracle', 'partially_coupled', 'independent'].includes(p.classification));
    if (p.classification === 'coupled_oracle') assert.ok(p.alternative);
  }
  assert.equal(r.verdict, r.pairs.filter(p => p.classification === 'coupled_oracle').length >= 3 ? 'GO' : 'STOP');
});
test('inventory counts exact tokens and assigns all settings once', t => {
  const r = report(t, 'env-inventory');
  const keys = require('../src/lib/settings').ENV_SETTINGS.map(s => s.key);
  assert.deepEqual(r.rows.map(x => x.key).sort(), keys.sort());
  assert.equal(Object.keys(r.buckets).length, 6);
  assert.equal(Object.values(r.buckets).reduce((a,b) => a+b), keys.length);
  const { countTokens } = require('../scripts/quality/env-inventory');
  assert.equal(countTokens('ARW_STATIC ARW_STATIC_X $ARW_STATIC').get('ARW_STATIC'), 2);
});

test('advisory and strict decisions separate coverage from leads', () => {
  const { hookExit } = require('../scripts/hooks/offline-pre-commit');
  const partial = { execution_status: 'PARTIAL', summary: { leads_total: 1, actionable_leads_total: 1 } };
  assert.equal(hookExit({ summary: { leads_total: 1, actionable_leads_total: 0 } }, true), 0);
  assert.equal(hookExit(partial, false), 0);
  assert.equal(hookExit(partial, true), 1);
  assert.equal(hookExit({ ...partial, summary: { leads_total: 0 } }, true), 0);
});
test('pure reports are runnable without Git or subprocesses', () => {
  for (const name of ['s9-killtest', 'as7-oracle-audit', 'env-inventory']) {
    const r = require('../scripts/quality/' + name).buildReport();
    assert.ok((r.cases || r.pairs || r.rows).length >= 20);
  }
});
test('summary escapes markup in every column and includes gaps', () => {
  const { renderGithubSummary } = require('../src/lib/offline-check');
  const md = renderGithubSummary({ repo: { path: '<bad>', mode: 'staged' }, summary: { risk_domains: [] },
    leads: [{ message: 'bad|<tag>\n# injection ' + secret }], checks: [], gaps: [{ detail: '<bad>' }] });
  assert.doesNotMatch(md, /bad\||<tag>|<bad>|\n# injection/);
  assert.ok(md.includes('[REDACTED]') && !md.includes(secret));
  assert.match(md, /Coverage Gaps/);
});

test('A-S7 distinguishes copied expressions from predicate messages and relational checks', () => {
  const { inspect } = require('../scripts/quality/as7-oracle-audit');
  const source = ['function f(x) { return x * 99; }', 'module.exports = { f };'];
  const classify = assertion => inspect(['demo', 'f', 'Enumerate fixture outputs.'], source, [
    "const { f } = require('../src/lib/demo');", "test('sample', () => {", assertion, '});',
  ]).classification;
  assert.equal(classify('assert.equal(f(x), x * 99);'), 'coupled_oracle');
  assert.equal(classify('assert.equal(f(x), f(x));'), 'coupled_oracle');
  assert.equal(classify("assert.ok(f(x) > 0, 'must be positive');"), 'independent');
  assert.equal(classify("assert.equal(f(x), 'fixed text');"), 'partially_coupled');
});
test('S9 separates unrelated replacements and ignores non-test files', () => {
  const { detectDeletedAssertions } = require('../scripts/quality/s9-killtest');
  const file = { path: 'test/a.test.js', hunks: [{ lines: [
    { type: '-', text: 'assert.equal(status, 200)', old_line: 3 },
    { type: '+', text: 'assert.equal(other, 200)' },
  ] }] };
  assert.equal(detectDeletedAssertions([file]).length, 1);
  assert.equal(detectDeletedAssertions([{ ...file, path: 'src/main.js' }]).length, 0);
});
