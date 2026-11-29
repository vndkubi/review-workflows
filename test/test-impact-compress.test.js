'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, sh, write } = require('./helpers');
const git = require('../src/lib/git');
const { testImpact, renderMarkdown } = require('../src/lib/static-evidence');

function makeRepoWithTests() {
  const dir = tmpDir('arw-test-impact-');
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, 'src/integrations/github/integration.py', 'def sync():\n    return 1\n');
  write(dir, 'tests/integrations/github/test_integration.py', 'from src.integrations.github.integration import sync\ndef test_gh(): assert sync() == 1\n');
  for (const other of ['slack', 'jira', 'discord', 'gitlab', 'bitbucket', 'pagerduty']) {
    write(dir, `tests/integrations/${other}/test_integration.py`, `def test_${other}():\n    # generic integration test\n    assert True\n`);
  }
  write(dir, 'tests/e2e/test_sync_changed.py', 'from src.integrations.github.integration import sync\ndef test_changed(): assert sync() == 1\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  write(dir, 'src/integrations/github/integration.py', 'def sync():\n    return 2\n');
  write(dir, 'tests/e2e/test_sync_changed.py', 'from src.integrations.github.integration import sync\ndef test_changed(): assert sync() == 2\n');
  sh(dir, ['commit', '-q', '-am', 'head']);
  const head = git.revParse(dir, 'HEAD');
  return { dir, head };
}

test('testImpact ranks changed_in_pr, call, and directory-proximate tests first without generic basename noise', () => {
  const { dir, head } = makeRepoWithTests();
  const res = testImpact({
    checkout: dir,
    head,
    changed: ['src/integrations/github/integration.py', 'tests/e2e/test_sync_changed.py'],
    impact: {
      edges: [
        {
          level: 1,
          confidence: 'resolved',
          from: { path: 'tests/integrations/github/test_integration.py', line: 2, symbol: 'test_gh' },
          to: { path: 'src/integrations/github/integration.py', symbol: 'sync' },
        },
      ],
    },
  });
  assert.equal(res.sources.length, 1);
  const tests = res.sources[0].tests;
  // Changed-in-PR test and direct-call/same-dir github test must rank at the very top.
  assert.equal(tests[0].path, 'tests/e2e/test_sync_changed.py');
  assert.equal(tests[0].changed_in_pr, true);
  assert.equal(tests[1].path, 'tests/integrations/github/test_integration.py');
  // Full list in static.json still preserves every match.
  assert.ok(tests.length >= 7, `expected full test list preserved in static.json, got ${tests.length}`);
});

test('renderMarkdown keeps 100% of changed_in_pr and call tests, caps loose matches, and reports (+N more in static.json)', () => {
  const prev = process.env.ARW_MAX_TESTS_PER_SOURCE;
  process.env.ARW_MAX_TESTS_PER_SOURCE = '2';
  try {
    const s = {
      collected_at: '2026-11-29T00:00:00Z',
      head: 'a'.repeat(40),
      ci: null,
      linters: [],
      tests: {
        sources: [
          {
            source: 'src/integrations/github/integration.py',
            tests: [
              { path: 'tests/e2e/test_sync_changed.py', how: 'reference', changed_in_pr: true },
              { path: 'tests/integrations/github/test_integration.py', how: 'name+call', changed_in_pr: false },
              { path: 'tests/integrations/github/test_sync_call.py', how: 'call', changed_in_pr: false },
              { path: 'tests/integrations/slack/test_integration.py', how: 'name', changed_in_pr: false },
              { path: 'tests/integrations/jira/test_integration.py', how: 'name', changed_in_pr: false },
              { path: 'tests/integrations/discord/test_integration.py', how: 'name', changed_in_pr: false },
              { path: 'tests/integrations/gitlab/test_integration.py', how: 'reference', changed_in_pr: false },
            ],
          },
        ],
        tests_changed: ['tests/e2e/test_sync_changed.py'],
      },
    };
    const md = renderMarkdown(s);
    // All 3 high-priority tests (changed_in_pr + 2 call tests) MUST stay even though cap=2!
    assert.match(md, /tests\/e2e\/test_sync_changed\.py/);
    assert.match(md, /tests\/integrations\/github\/test_integration\.py/);
    assert.match(md, /tests\/integrations\/github\/test_sync_call\.py/);
    // Distant loose tests are truncated and honestly counted.
    assert.doesNotMatch(md, /tests\/integrations\/gitlab\/test_integration\.py/);
    assert.match(md, /\(\+\d+ more in static\.json\)/);
  } finally {
    if (prev === undefined) delete process.env.ARW_MAX_TESTS_PER_SOURCE;
    else process.env.ARW_MAX_TESTS_PER_SOURCE = prev;
  }
});
