'use strict';
// The isolation workflow must install ruff and fail if any ruff test was skipped.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WORKFLOW = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'isolation.yml'), 'utf8');

test('the isolation workflow installs ruff and runs check-skips.js', () => {
  assert.match(WORKFLOW, /pip install .*ruff/);
  assert.match(WORKFLOW, /node scripts\/check-skips\.js/);
});

test('PRs and main always exercise the real tools and propagate failed tests', () => {
  assert.match(WORKFLOW, /^  pull_request:/m);
  assert.match(WORKFLOW, /push:\s+branches: \[main\]/);
  assert.doesNotMatch(WORKFLOW, /^    paths(?:-ignore)?:/m);
  assert.match(WORKFLOW, /set -o pipefail/);
  assert.match(WORKFLOW, /test\/static-evidence\.test\.js test\/impact\.test\.js/);
  assert.match(WORKFLOW, /npm test/);
});

test('free review and usage tests must leave the inherited directories empty', () => {
  // 5a5505d: a green test wrote a fixture into the user's run directory.
  const lines = WORKFLOW.split(/\r?\n/).map(line => line.trim());
  const run = lines.findIndex(line => line.includes('test/free-review.test.js') && line.includes('test/usage-limit.test.js'));
  assert.ok(run > 0);
  for (const key of ['ARW_RUNS_DIR', 'ARW_WT_DIR']) {
    assert.ok(lines.slice(0, run).includes(key + '=$(mktemp -d)'));
    assert.ok(lines.slice(0, run).some(line => line.startsWith('export ') && line.includes(key)));
    assert.ok(lines.slice(run + 1).some(line => line.startsWith('rmdir ') && line.includes('$' + key)));
  }
});
