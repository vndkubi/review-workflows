'use strict';
// Impacted tests: grouped per toolchain and module, run at base and head in
// their own worktree, compared per test file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, sh, write } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-impacted-runs-');

const git = require('../src/lib/git');
const { testImpact } = require('../src/lib/static-evidence');
const { runImpactedTests, renderImpacted, planRuns, parseCases, verdict } = require('../src/lib/impacted-tests');

test('junit cases, verdicts, and grouping by module', () => {
  const cases = parseCases('<testsuite><testcase classname="com.acme.ATest" name="ok"/><testcase classname="com.acme.ATest" name="bad"><failure message="expected &lt;1&gt;">x</failure></testcase><testcase classname="t.test_x" name="s"><skipped/></testcase></testsuite>');
  assert.deepEqual(cases.map((c) => [c.name, c.status, c.message]), [['ok', 'pass', null], ['bad', 'fail', 'expected <1>'], ['s', 'skipped', null]]);
  // Seen with real pytest: newlines in messages arrive as &#10;.
  assert.equal(parseCases('<testcase classname="t.test_x" name="late"><failure message="assert 112 == 110&#10; + where 112 = total(100, 35)"/></testcase>')[0].message, 'assert 112 == 110\n + where 112 = total(100, 35)');
  assert.equal(verdict({ status: 'pass' }, { status: 'fail' }), 'newly_failing');
  assert.equal(verdict({ status: 'fail' }, { status: 'fail' }), 'still_failing');
  assert.equal(verdict(null, { status: 'fail' }), 'new_test_failing');
  assert.equal(verdict({ status: 'fail' }, { status: 'pass' }), 'fixed');
  const root = tmpDir('arw-mod-');
  write(root, 'pom.xml', '<project/>');
  write(root, 'billing/pom.xml', '<project/>');
  const groups = planRuns(root, ['src/test/java/com/acme/ATest.java', 'billing/src/test/java/com/acme/BTest.java', 'tests/test_fees.py']);
  assert.deepEqual(groups.map((g) => [g.toolchain, g.module, g.tests.map((t) => t.selector)]), [['maven', '', ['com.acme.ATest']], ['maven', 'billing', ['com.acme.BTest']], ['pytest', '', ['tests/test_fees.py']]]);
});

test('runs at base and head, finds the test this change broke, cleans up', async () => {
  const dir = tmpDir('arw-impacted-repo-');
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, 'pom.xml', '<project/>');
  write(dir, 'src/main/java/com/acme/OrderService.java', 'class OrderService { int discount() { return 10; } }\n');
  write(dir, 'src/test/java/com/acme/OrderServiceTest.java', 'class OrderServiceTest { }\n');
  write(dir, 'billing/fees.py', 'def fee():\n    return 1\n');
  write(dir, 'tests/test_fees.py', 'from billing.fees import fee\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = sh(dir, ['rev-parse', 'HEAD']);
  write(dir, 'src/main/java/com/acme/OrderService.java', 'class OrderService { int discount() { return 0; } }\n');
  write(dir, 'billing/fees.py', 'def fee():\n    return 1  # same\n');
  sh(dir, ['commit', '-q', '-am', 'change']);
  const head = sh(dir, ['rev-parse', 'HEAD']);
  const changed = git.changedFiles(dir, base, head).map((f) => f.path);
  const impact = testImpact({ checkout: dir, head, changed });
  const runDir = tmpDir('arw-impacted-run-');
  const commands = [];
  // Stands in for mvn/pytest: OrderServiceTest fails once discount() returns 0.
  const runner = async ({ command, cwd, logFile }) => {
    commands.push(command);
    fs.writeFileSync(logFile, command);
    const broken = fs.readFileSync(path.join(cwd, 'src/main/java/com/acme/OrderService.java'), 'utf8').includes('return 0');
    if (command.startsWith('mvn')) {
      fs.mkdirSync(path.join(cwd, 'target', 'surefire-reports'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'target', 'surefire-reports', 'TEST-com.acme.OrderServiceTest.xml'), `<testsuite><testcase classname="com.acme.OrderServiceTest" name="memberDiscount">${broken ? '<failure message="expected: &lt;10&gt; but was: &lt;0&gt;"/>' : ''}</testcase></testsuite>`);
    } else {
      const junit = command.match(/--junitxml=(\S+)/)[1];
      fs.writeFileSync(junit, '<testsuite><testcase classname="tests.test_fees" name="test_fee"/></testsuite>');
    }
    return { exit_code: broken && command.startsWith('mvn') ? 1 : 0, elapsed_ms: 1 };
  };
  assert.equal(await runImpactedTests({ runDir, checkout: dir, base, head, impact, repoCfg: {}, runner }), null, 'off unless enabled');
  const r = await runImpactedTests({ runDir, checkout: dir, base, head, impact, repoCfg: { run_impacted_tests: true }, runner });
  assert.deepEqual(r.results.map((x) => [x.test, x.verdict]).sort(), [['src/test/java/com/acme/OrderServiceTest.java', 'newly_failing'], ['tests/test_fees.py', 'passing']]);
  assert.match(r.results.find((x) => x.verdict === 'newly_failing').head.failing[0].message, /expected: <10> but was: <0>/);
  assert.equal(commands.length, 4, 'two groups, at base and at head');
  assert.ok(commands.some((c) => /-Dtest=com\.acme\.OrderServiceTest\b/.test(c)));
  assert.ok(!fs.existsSync(path.join(runDir, 'tests-wt')), 'the test worktree is removed');
  assert.equal(sh(dir, ['status', '--porcelain']), '', 'the checkout is untouched');
  assert.match(renderImpacted(r), /OrderServiceTest\.java: FAILS ON HEAD, passed on base \(broken by this change\)\n {2}- memberDiscount: expected: <10> but was: <0>/);
});

// Incident (enterprise audit, R1): a test in a submodule ran with the module
// directory as cwd and no -pl/-am, so a sibling it depends on came from the
// local repository (stale or missing) and, in docker, only the module was
// mounted. It runs from the worktree root, scoped to its module and the
// modules it depends on, like repro does.
test('a test in a submodule runs from the worktree root, scoped with -pl <module> -am; a module outside the reactor falls back to -f', async () => {
  const dir = tmpDir('arw-impacted-reactor-');
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, 'pom.xml', '<project><modules><module>core</module><module>api</module></modules></project>\n');
  write(dir, 'core/pom.xml', '<project/>\n');
  write(dir, 'core/src/main/java/com/acme/Pricing.java', 'class Pricing { int round() { return 1; } }\n');
  write(dir, 'api/pom.xml', '<project/>\n');
  write(dir, 'api/src/test/java/com/acme/PriceApiTest.java', 'class PriceApiTest { }\n');
  write(dir, 'tools/pom.xml', '<project/>\n');
  write(dir, 'tools/src/test/java/com/acme/ToolTest.java', 'class ToolTest { }\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = sh(dir, ['rev-parse', 'HEAD']);
  write(dir, 'core/src/main/java/com/acme/Pricing.java', 'class Pricing { int round() { return 2; } }\n');
  sh(dir, ['commit', '-q', '-am', 'change']);
  const head = sh(dir, ['rev-parse', 'HEAD']);
  const calls = [];
  // Stands in for Maven/Gradle: the reactor sees the sibling at this revision
  // only when it is run from the root with -am.
  const runner = async ({ argv, cwd, logFile }) => {
    calls.push({ argv, cwd });
    const pl = argv.indexOf('-pl');
    const module = pl >= 0 ? argv[pl + 1] : argv.includes('-f') ? argv[argv.indexOf('-f') + 1].replace(/\/pom\.xml$/, '') : argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : null;
    if (pl >= 0 && module === 'tools') {
      fs.writeFileSync(logFile, '[ERROR] Could not find the selected project in the reactor: tools\n');
      return { exit_code: 1, elapsed_ms: 1 };
    }
    fs.writeFileSync(logFile, 'ok\n');
    const cls = { api: 'PriceApiTest', tools: 'ToolTest', app: 'AppTest' }[module];
    if (!cls) return { exit_code: 1, elapsed_ms: 1 };
    const broken = module === 'api' && argv.includes('-am') && fs.readFileSync(path.join(cwd, 'core/src/main/java/com/acme/Pricing.java'), 'utf8').includes('return 2');
    const reports = argv[0].includes('gradle') ? path.join(cwd, module, 'build', 'test-results', 'test') : path.join(cwd, module, 'target', 'surefire-reports');
    fs.mkdirSync(reports, { recursive: true });
    fs.writeFileSync(path.join(reports, `TEST-com.acme.${cls}.xml`), `<testsuite><testcase classname="com.acme.${cls}" name="t">${broken ? '<failure message="expected: &lt;1&gt; but was: &lt;2&gt;"/>' : ''}</testcase></testsuite>`);
    return { exit_code: broken ? 1 : 0, elapsed_ms: 1 };
  };
  const impact = { sources: [{ source: 'core/src/main/java/com/acme/Pricing.java', tests: [{ path: 'api/src/test/java/com/acme/PriceApiTest.java' }, { path: 'tools/src/test/java/com/acme/ToolTest.java' }] }], tests_changed: [] };
  const runDir = tmpDir('arw-impacted-reactor-run-');
  const r = await runImpactedTests({ runDir, checkout: dir, base, head, impact, repoCfg: { run_impacted_tests: true }, runner });
  const wt = path.join(runDir, 'tests-wt');
  assert.ok(calls.every((c) => path.resolve(c.cwd) === path.resolve(wt)), `every build runs from the worktree root: ${calls.map((c) => c.cwd).join(', ')}`);
  const api = calls.filter((c) => c.argv.includes('-Dtest=com.acme.PriceApiTest'));
  assert.equal(api.length, 2);
  for (const c of api) assert.deepEqual(c.argv.slice(c.argv.indexOf('-pl'), c.argv.indexOf('-pl') + 3), ['-pl', 'api', '-am']);
  const tools = calls.filter((c) => c.argv.includes('-Dtest=com.acme.ToolTest'));
  assert.ok(tools.some((c) => c.argv.join(' ').includes('-f tools/pom.xml')), 'a module the root reactor does not list runs from its own pom');
  const verdictOf = (t) => r.results.find((x) => x.test === t).verdict;
  assert.equal(verdictOf('api/src/test/java/com/acme/PriceApiTest.java'), 'newly_failing', 'the sibling is built at head');
  assert.equal(verdictOf('tools/src/test/java/com/acme/ToolTest.java'), 'passing');
  assert.match(r.ran.find((x) => x.module === 'tools').command, /-f tools\/pom\.xml/);

  // Gradle: the wrapper is at the root, the project is chosen with -p.
  const g = tmpDir('arw-impacted-gradle-');
  sh(g, ['init', '-q', '-b', 'main']);
  write(g, 'settings.gradle', "include 'app'\n");
  write(g, 'app/build.gradle', '\n');
  write(g, 'app/src/test/java/com/acme/AppTest.java', 'class AppTest { }\n');
  sh(g, ['add', '-A']);
  sh(g, ['commit', '-q', '-m', 'base']);
  const gbase = sh(g, ['rev-parse', 'HEAD']);
  write(g, 'app/src/test/java/com/acme/AppTest.java', 'class AppTest { int x; }\n');
  sh(g, ['commit', '-q', '-am', 'change']);
  calls.length = 0;
  const gRunDir = tmpDir('arw-impacted-gradle-run-');
  const gr = await runImpactedTests({ runDir: gRunDir, checkout: g, base: gbase, head: sh(g, ['rev-parse', 'HEAD']), impact: { sources: [], tests_changed: ['app/src/test/java/com/acme/AppTest.java'] }, repoCfg: { run_impacted_tests: true }, runner });
  assert.deepEqual(calls.map((c) => c.argv.slice(1, 3)), [['-p', 'app'], ['-p', 'app']]);
  assert.ok(calls.every((c) => path.resolve(c.cwd) === path.resolve(gRunDir, 'tests-wt')), 'gradle runs from the root too');
  assert.equal(gr.results[0].verdict, 'passing');
});
