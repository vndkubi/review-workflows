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
