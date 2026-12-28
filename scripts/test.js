'use strict';
// Runs every test/*.test.js with node --test. Node 20 does not expand globs
// itself, and cmd.exe does not either, so the file list is built here.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const dir = path.join(__dirname, '..', 'test');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join(dir, f));
const args = process.argv.slice(2);
const only = args.filter(arg => arg !== '--fast');
if (!only.length && args.includes('--fast')) {
  for (const name of ['ai-config', 'eval-matcher-controls', 'eval-sensitivity-avoidance',
    'p3a-measurement-integrity', 'p4-2a0-contract-clarity', 'evidence-links',
    'evidence-repair', 'p3b-json-recovery-corpus',
    // Run whole files so generated cases (including both SPEC modes) stay in scope.
    'citation-selection', 'phase21-syntax', 'phase21', 'draft-retention',
    'reviewer-b751', 'reviewer-summary', 'web-dom']) only.push(path.join(dir, name + '.test.js'));
}
// A git hook (pre-push) exports GIT_DIR and friends; left in place, every
// fixture repository's git commands would act on this repository instead
// (one set core.bare=true here). Drop git's repository-local variables.
const env = { ...process.env };
let local = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX'];
const listed = spawnSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8', env: {} });
if (listed.status === 0) local = local.concat(listed.stdout.split(/\s+/).filter(Boolean));
for (const key of local) delete env[key];
// Fixture PRs are small: keep the planner path unless a test asks otherwise.
// The plain review adds a unit to every plan; tests that need it turn it on.
const res = spawnSync(process.execPath, ['--test', ...(only.length ? only : files)], { stdio: 'inherit', env: { ...env, ARW_SMALL_PR: process.env.ARW_SMALL_PR || 'off', ARW_PLAIN_REVIEW: process.env.ARW_PLAIN_REVIEW || 'off', ARW_REBUTTAL_SEVERITY: process.env.ARW_REBUTTAL_SEVERITY || 'P2', ARW_HOTSPOT_REHUNT: process.env.ARW_HOTSPOT_REHUNT || 'off', ARW_HOTSPOT_VOTE: process.env.ARW_HOTSPOT_VOTE || 'off', ARW_SPEC_MODE: process.env.ARW_SPEC_MODE || 'formal', ARW_REDTEAM_ACTION: process.env.ARW_REDTEAM_ACTION || 'withdraw', ARW_RUNTIME_GROUNDER: process.env.ARW_RUNTIME_GROUNDER || 'off', ARW_GRAPH_PLANNER: process.env.ARW_GRAPH_PLANNER || 'off', ARW_SKIP_SYNTHESIS: process.env.ARW_SKIP_SYNTHESIS || 'off', ARW_GRAPH_MCP: process.env.ARW_GRAPH_MCP || 'off' } });
process.exit(res.status == null ? 1 : res.status);
