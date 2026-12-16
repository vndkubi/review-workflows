'use strict';
const { execFileSync } = require('node:child_process');
const { runOfflineCheck } = require('../../src/lib/offline-check');
const { hookExit } = require('../hooks/offline-pre-commit');
const { main } = require('./m4-report');

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) throw new Error('No non-merge commits with a parent');
  return { min: sorted[0], median: (sorted[Math.floor((n-1)/2)] + sorted[Math.floor(n/2)]) / 2,
    p95: sorted[Math.ceil(.95*n)-1], max: sorted[n-1] };
}

function buildReport({ repo: dir, count = '20' }) {
  if (!dir || !/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(Number(count))) {
    throw new Error('Usage: --repo DIR [--count 20] [--out FILE] [--json FILE]');
  }
  const commits = execFileSync('git', ['rev-list', '--parents', '--min-parents=1', '--max-parents=1',
    '--max-count=' + count, 'HEAD'], { cwd: dir, encoding: 'utf8',
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' } });
  const rows = commits.trim().split(/\r?\n/).filter(Boolean).map(line => {
    const [sha, parent] = line.split(' ');
    const start = performance.now();
    const result = runOfflineCheck({ dir, mode: 'branch', base: parent, head: sha });
    return { sha, parent, ms: performance.now() - start, leads: result.summary.leads_total,
      execution_status: result.execution_status, gaps: result.gaps, advisory_exit: hookExit(result, false) };
  });
  const latency_ms = stats(rows.map(r => r.ms));
  const unintended_blocks = rows.filter(r => r.advisory_exit !== 0).length;
  return { rows, latency_ms, unintended_blocks, verdict: latency_ms.p95 <= 2000 && !unintended_blocks ? 'GO' : 'STOP' };
}
function render(r) {
  return ['# Offline replay — ' + r.verdict, '', r.rows.length + ' parent comparisons. In-process latency (ms), nearest-rank p95.',
    JSON.stringify(r.latency_ms), 'Unintended blocks (advisory policy replay): ' + r.unintended_blocks, '',
    'Commit | Parent | ms | Leads | Status | Gaps | Advisory exit', '---|---|---|---|---|---|---',
    ...r.rows.map(x => [x.sha, x.parent, x.ms.toFixed(2), x.leads, x.execution_status, x.gaps.length, x.advisory_exit].join(' | '))].join('\n');
}
if (require.main === module) main(buildReport, render, ['repo', 'count']);
module.exports = { stats, buildReport };
