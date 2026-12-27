'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');
const root = tmpDir('arw-interrupted-');
process.env.ARW_RUNS_DIR = root;
process.env.ARW_ENV_FILE = path.join(root, 'empty.env');
process.env.ARW_REPOS_FILE = path.join(root, 'repos.json');
const { JobQueue } = require('../src/web/jobs');
const { createServer } = require('../src/web/server');
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

test('losing an adopted child cannot establish failure, even after a queue restart', t => {
  const queue = new JobQueue();
  const job = { id: 'orphan', kind: 'review', args: [], status: 'running', pid: 2147483647 };
  queue.jobs.push(job);
  let tick;
  t.mock.method(global, 'setInterval', fn => { tick = fn; return { unref() {} }; });
  t.mock.method(process, 'kill', () => { throw Object.assign(Error('gone'), { code: 'ESRCH' }); });
  queue.watchAdopted(job);
  tick();
  assert.equal(job.status, 'interrupted');
  assert.equal(job.exit_code, null);
  assert.equal(new JobQueue().get(job.id).status, 'interrupted');
  for (const [code, status] of [[0,'succeeded'], [1,'failed'], [3,'awaiting'], [null,'failed']]) {
    const direct = { kind: 'review', args: [], status: 'running' };
    queue.finish(direct, code);
    assert.equal(direct.status, status);
  }
});

test('a manual retry respects the PR owner and does not enqueue a partial batch', async t => {
  const repo = 'acme/shop', token = 't'.repeat(48);
  fs.writeFileSync(process.env.ARW_REPOS_FILE, JSON.stringify({ repos: { [repo]: { checkout: root } } }));
  const jobs = [];
  const queue = { list: () => jobs, enqueue(j) {
    const row = { ...j, id: 'j' + jobs.length, status: 'queued' };
    jobs.push(row);
    return row;
  } };
  const probe = createServer({ port: 0, token, queue });
  await new Promise(r => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise(r => probe.close(r));
  const server = createServer({ port, token, queue });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const post = (body, suffix = '') => fetch('http://127.0.0.1:' + port + '/api/reviews' + suffix, {
    method: 'POST', headers: { 'X-ARW-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo, ...body }),
  });
  const dir = path.join(root, 'prs', 'acme__shop__2');
  const lease = require('../src/lib/review-owner').acquire(dir, 'review');
  const blocked = await post({ pr: 2 });
  assert.equal(blocked.status, 409);
  assert.match(await blocked.text(), /owner\.lock/);
  assert.equal((await post({ prs: [1, 2] }, '/batch')).status, 409);
  assert.equal((await post({ pr: 2, reviewer: true, requestId: 'a'.repeat(32), maxCalls: 8, minutes: 10 })).status, 409);
  assert.equal(jobs.length, 0);
  lease.check();
  lease.release();
  const started = await post({ pr: 2 });
  assert.equal(started.status, 200);
  const again = require('../src/lib/review-owner').acquire(dir, 'review');
  jobs[0].status = 'running';
  assert.equal((await (await post({ pr: 2 })).json()).id, jobs[0].id);
  assert.equal(jobs.length, 1);
  again.release();
  const local = path.resolve(__dirname, '..');
  const id = require('../src/lib/local-review').localRunId({ dir: local });
  const localLease = require('../src/lib/review-owner').acquire(path.join(root, 'prs', id), 'review');
  assert.equal((await post({ dir: local }, '/local')).status, 409);
  assert.equal(jobs.length, 1);
  localLease.check();
  localLease.release();
  assert.equal((await post({ dir: local }, '/local')).status, 200);
});
