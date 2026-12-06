'use strict';
// Dashboard server: request guards and the ticket/gate endpoints. No model
// calls: the ticket below has an explicit acceptance-criteria section.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, scriptedExecutor, makeRepo } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-web-runs-');
// Never touch the real .env / repos.json from tests.
process.env.ARW_ENV_FILE = path.join(tmpDir('arw-web-env-'), '.env');
process.env.ARW_REPOS_FILE = path.join(tmpDir('arw-web-repos-'), 'repos.json');
process.env.ARW_EVAL_DIR = tmpDir('arw-web-evals-');

const { createServer } = require('../src/web/server');
const { advanceTicket } = require('../src/lib/ticket-pipeline');
const { gateState, ticketDir, prDir } = require('../src/lib/runs');
const { revisionDir } = require('../src/lib/freeze');

const TOKEN = 't'.repeat(48);
const fakeQueue = { list: () => [], get: () => null, readLog: () => ({ text: '', next: 0 }), cancel: () => null, enqueue: (j) => ({ id: 'job1', ...j }) };

function call(port, method, url, { body, headers = {} } = {}) {
  return fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (res) => ({ status: res.status, headers: res.headers, json: res.headers.get('content-type').includes('json') ? await res.json() : null, text: res.headers.get('content-type').includes('html') ? await res.text() : null }));
}

test('dashboard server', async (t) => {
  const ticketFile = path.join(tmpDir(), 'T.md');
  fs.writeFileSync(ticketFile, '# WEB-1\n\n## Acceptance Criteria\n- Refunds over 500 need a second approver.\n');
  const refundModel = {
    schema_version: '1.0',
    ticket: 'WEB-1',
    features: [{
      id: 'F1',
      name: 'Refund approval',
      variables: [{ id: 'amount', description: 'refund amount', type: 'integer', classes: [
        { id: 'neg', label: 'negative', validity: 'invalid', max: '0', max_inclusive: false },
        { id: 'small', label: '0..500', validity: 'valid', min: '0', min_inclusive: true, max: '500', max_inclusive: true },
        { id: 'large', label: '> 500', validity: 'valid', min: '500', min_inclusive: false },
      ] }],
      outcomes: [{ id: 'approvers', description: 'approvers needed' }],
      rules: [
        { id: 'R1', conditions: [{ variable: 'amount', classes: ['large'] }], results: [{ outcome: 'approvers', value: '2' }], acs: ['AC1'], label: 'CONFIRMED', source: { source: 'ticket', quote: 'Refunds over 500 need a second approver.' } },
        { id: 'R2', conditions: [{ variable: 'amount', classes: ['small'] }], results: [{ outcome: 'approvers', value: '1' }], acs: ['AC1'], label: 'INFERRED', source: { source: 'ticket', quote: '' } },
      ],
    }],
    other_acs: [],
    notes: '',
  };
  const exec = scriptedExecutor((prompt) => (prompt.startsWith('You audit') ? '{"missing":[],"invalid":[]}' : JSON.stringify(refundModel)));
  const res = await advanceTicket({ key: 'WEB-1', fromFile: ticketFile, executor: exec });
  assert.equal(res.state, 'AWAIT_GATE_SPEC', res.message);

  // A run with the appsmith#42411 shape: execution passed, but verification
  // still has four unverified areas and one cannot_determine item.
  const fixtureId = 'acme__web__9';
  const fixtureDir = prDir('acme/web', 9);
  const fixtureContext = '0123456789abcdef';
  fs.mkdirSync(path.join(fixtureDir, 'review'), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, 'run.json'), JSON.stringify({
    created_at: '2026-11-04T00:00:00.000Z',
    identity: { repo: 'acme/web', pr: 9, title: 'fixture with unverified work' },
    phases: {},
  }));
  fs.writeFileSync(path.join(fixtureDir, 'review', 'context.json'), JSON.stringify({ context_id: fixtureContext, context_digest: 'fixture' }));
  const fixtureRev = revisionDir(fixtureDir, fixtureContext);
  fs.mkdirSync(fixtureRev, { recursive: true });
  fs.writeFileSync(path.join(fixtureRev, 'validation.json'), JSON.stringify({
    context_id: fixtureContext,
    status: 'EXECUTED_PASS',
    recommendation: 'no_blocking_findings',
    complete: true,
    findings: [],
    items: [{ result: 'cannot_determine' }],
    gaps: [],
    usage: { calls: 1, input_tokens: 1, output_tokens: 1, elapsed_ms: 1 },
  }));
  fs.writeFileSync(path.join(fixtureRev, 'synthesis.json'), JSON.stringify({ unverified: ['a', 'b', 'c', 'd'] }));

  const server = createServer({ port: 0, token: TOKEN, queue: fakeQueue });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  // createServer computed allowed hosts from port 0; rebuild with the real port.
  server.close();
  const real = createServer({ port, token: TOKEN, queue: fakeQueue });
  await new Promise((r) => real.listen(port, '127.0.0.1', r));
  t.after(() => real.close());
  const auth = { 'X-ARW-Token': TOKEN };

  await t.test('page carries the token and a strict CSP', async () => {
    const r = await call(port, 'GET', '/');
    assert.equal(r.status, 200);
    assert.ok(r.text.includes(TOKEN));
    assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  });

  await t.test('unexpected Host is refused (DNS rebinding)', async () => {
    // fetch() drops a custom Host header, so use a raw request.
    const status = await new Promise((resolve, reject) => {
      const req = require('node:http').request({ host: '127.0.0.1', port, path: '/api/runs', headers: { Host: `evil.example:${port}` } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 421);
  });

  await t.test('writes need the token and a same-origin request', async () => {
    const body = { gate: 'SPEC', decision: 'approved' };
    assert.equal((await call(port, 'POST', '/api/tickets/WEB-1/gate', { body })).status, 403);
    assert.equal((await call(port, 'POST', '/api/tickets/WEB-1/gate', { body, headers: { ...auth, Origin: 'http://evil.example' } })).status, 403);
    assert.equal(gateState(ticketDir('WEB-1'), 'SPEC').decision, 'NOT_RECORDED');
  });

  await t.test('runs and ticket detail', async () => {
    const runs = await call(port, 'GET', '/api/runs');
    assert.deepEqual(runs.json.tickets.map((x) => [x.key, x.state]), [['WEB-1', 'AWAIT_GATE_SPEC']]);
    assert.ok(runs.json.tickets[0].items >= 3);
    const row = runs.json.prs.find((p) => p.id === fixtureId);
    assert.ok(row, 'the fixture PR is listed');
    assert.deepEqual([row.unverified, row.cannot_determine, row.gaps], [4, 1, 0]);
    assert.equal(row.status, 'EXECUTED_PASS');
    assert.equal(row.recommendation, 'no_blocking_findings');
    const d = await call(port, 'GET', '/api/tickets/WEB-1');
    assert.equal(d.json.requirements.items[0].risk, 'money');
    assert.equal((await call(port, 'GET', '/api/tickets/..%2F..%2Fetc')).status, 400);
  });

  await t.test('spec detail; a rejection needs a note; approval binds the spec', async () => {
    const d = await call(port, 'GET', '/api/tickets/WEB-1');
    assert.equal(d.json.spec.features[0].boundaries[0].at.join('|'), '-1|0');
    assert.ok(d.json.spec.features[0].boundaries.some((b) => b.at.join('|') === '500|501'));
    const noNote = await call(port, 'POST', '/api/tickets/WEB-1/gate', { body: { gate: 'SPEC', decision: 'rejected' }, headers: auth });
    assert.equal(noNote.status, 400);
    assert.equal((await call(port, 'PUT', '/api/tickets/WEB-1/requirements', { body: { items: [] }, headers: auth })).status, 404, 'no editing: approve or reject only');
    const ok = await call(port, 'POST', '/api/tickets/WEB-1/gate', { body: { gate: 'SPEC', decision: 'approved', note: 'checked' }, headers: auth });
    assert.equal(ok.status, 200);
    assert.match(ok.json.by, /\(dashboard\)$/);
    assert.equal(gateState(ticketDir('WEB-1'), 'SPEC').valid, true);
  });

  await t.test('an invalid review gate is a 409, not a 500', async () => {
    const file = path.join(fixtureRev, 'validation.json');
    const original = fs.readFileSync(file, 'utf8');
    const validation = JSON.parse(original);
    validation.complete = false;
    fs.writeFileSync(file, JSON.stringify(validation, null, 2));
    try {
      const refused = await call(port, 'POST', '/api/prs/acme__web__9/gate', { body: { decision: 'approved', note: 'looks fine' }, headers: auth });
      assert.equal(refused.status, 409, JSON.stringify(refused.json));
      assert.match(refused.json.error, /cannot approve REVIEW/);
    } finally {
      fs.writeFileSync(file, original);
    }
  });

  await t.test('job logs stream over SSE until the job ends', async () => {
    // A queue whose job writes its log in three steps, then finishes.
    let step = 0;
    const lines = ['$ node src/cli/arw.js review\n', 'start B1-business attempt=1 mode=full\n', 'accepted B1-business\n'];
    const job = { id: 'j1', kind: 'review', title: 'x', status: 'running' };
    const streamQueue = {
      ...fakeQueue,
      get: () => job,
      readLog: (id, from) => {
        const text = lines.slice(0, step).join('');
        return { text: text.slice(from), next: text.length, size: text.length };
      },
    };
    const probe = createServer({ port: 0, token: TOKEN, queue: streamQueue });
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const ssePort = probe.address().port;
    probe.close();
    const srv = createServer({ port: ssePort, token: TOKEN, queue: streamQueue });
    await new Promise((r) => srv.listen(ssePort, '127.0.0.1', r));
    const timer = setInterval(() => {
      step += 1;
      if (step >= lines.length) {
        step = lines.length;
        job.status = 'succeeded';
        clearInterval(timer);
      }
    }, 150);
    try {
      const res = await fetch(`http://127.0.0.1:${ssePort}/api/jobs/j1/stream`);
      assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
      const body = await res.text(); // the server closes the stream after "end"
      const events = body.split('\n\n').filter((b) => b.startsWith('event:')).map((b) => [b.match(/^event: (\w+)/)[1], JSON.parse(b.split('\ndata: ')[1])]);
      const logText = events.filter(([e]) => e === 'log').map(([, d]) => d.text).join('');
      assert.equal(logText, lines.join(''), 'every line arrives exactly once, in order');
      assert.deepEqual(events.filter(([e]) => e === 'status').map(([, d]) => d.status), ['running', 'succeeded']);
      assert.deepEqual(events[events.length - 1], ['end', { status: 'succeeded' }]);
    } finally {
      clearInterval(timer);
      srv.close();
    }
  });

  await t.test('run files are readable only inside their run', async () => {
    const ok = await call(port, 'GET', '/api/tickets/WEB-1/file?path=spec.md');
    assert.equal(ok.status, 200);
    assert.match(ok.json.text, /# Spec — WEB-1/);
    assert.equal((await call(port, 'GET', `/api/tickets/WEB-1/file?path=${encodeURIComponent('../../../package.json')}`)).status, 400);
    assert.equal((await call(port, 'GET', '/api/tickets/WEB-1/file?path=nope.md')).status, 404);
    const calls = await call(port, 'GET', '/api/tickets/WEB-1/calls');
    // (prompt.txt is written by the real codex runner; the scripted one does not)
    assert.ok(calls.json.some((c) => c.label === 'spec' && c.files.some((f) => f.endsWith('raw-candidate.txt'))), 'each call lists its attempt files');
    const intake = await call(port, 'GET', '/api/tickets/WEB-1/intake');
    assert.match(intake.json.source, /^file:/);
    const sys = await call(port, 'GET', '/api/system');
    assert.equal(sys.json.ticket_source.kind, 'file');
    assert.ok(!JSON.stringify(sys.json).includes('secret'), 'no secret values in the system view');
  });

  await t.test('settings: writes need the token; secrets never come back', async () => {
    const changes = { CODEX_EFFORT: 'medium', JIRA_PAT: 'pat-from-ui' };
    assert.equal((await call(port, 'PUT', '/api/settings/env', { body: { changes } })).status, 403);
    const ok = await call(port, 'PUT', '/api/settings/env', { body: { changes }, headers: auth });
    assert.equal(ok.status, 200);
    const s = await call(port, 'GET', '/api/settings');
    assert.equal(s.json.env.find((e) => e.key === 'CODEX_EFFORT').value, 'medium');
    assert.equal(s.json.env.find((e) => e.key === 'JIRA_PAT').set, true);
    assert.ok(!JSON.stringify(s.json).includes('pat-from-ui'));
    assert.equal((await call(port, 'GET', '/api/config')).json.effort, 'medium', 'applies without a restart');
    const bad = await call(port, 'PUT', '/api/settings/env', { body: { changes: { ARW_WORKERS: '0' } }, headers: auth });
    assert.equal(bad.status, 422);
    const mcpTest = await call(port, 'POST', '/api/settings/mcp/test', { body: { server: { transport: 'stdio', command: process.execPath, args: [path.join(__dirname, 'fixtures', 'fake-mcp.js')] } }, headers: auth });
    assert.equal(mcpTest.json.ok, true, 'a draft MCP config can be tested before saving');
  });

  await t.test('reviews only for configured repositories', async () => {
    const r = await call(port, 'POST', '/api/reviews', { body: { repo: 'someone/else', pr: 1 }, headers: auth });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /not in config\/repos\.json/);
  });

  await t.test('first-run setup: environment, project files, presets; applying one needs the token', async () => {
    const s = await call(port, 'GET', '/api/setup');
    assert.equal(s.status, 200);
    assert.deepEqual(s.json.presets.map((p) => p.id), ['fast', 'thorough']);
    assert.ok(s.json.environment.items.some((i) => i.id === 'codex'));
    assert.equal(typeof s.json.environment.ready, 'boolean');
    assert.deepEqual(Object.keys(s.json.state).sort(), ['env', 'preset', 'repos']);
    assert.deepEqual(s.json.essentials, ['CODEX_MODEL', 'CODEX_EFFORT', 'ARW_OUTPUT_LANGUAGE', 'ARW_WORKERS', 'ARW_MAX_CALLS', 'ARW_PR_INTENT']);
    assert.equal((await call(port, 'POST', '/api/setup/preset', { body: { id: 'fast' } })).status, 403, 'writes need the token');
    assert.equal((await call(port, 'POST', '/api/setup/preset', { body: { id: 'nope' }, headers: auth })).status, 400);
    const applied = await call(port, 'POST', '/api/setup/preset', { body: { id: 'fast' }, headers: auth });
    assert.deepEqual([applied.status, applied.json.preset], [200, 'fast']);
    const env = (await call(port, 'GET', '/api/settings')).json.env;
    assert.equal(env.find((e) => e.key === 'ARW_REVIEW_MODE').value, 'single-agent');
    assert.equal(env.find((e) => e.key === 'CODEX_MODEL').essential, true);
    const init = await call(port, 'POST', '/api/setup/init', { body: {}, headers: auth });
    assert.equal(init.status, 200);
    assert.ok(Array.isArray(init.json.created));
    await call(port, 'PUT', '/api/settings/env', { body: { changes: { ARW_PRESET: null, CODEX_EFFORT: null, ARW_REVIEW_MODE: null, ARW_MAX_CALLS: null } }, headers: auth });
  });

  await t.test('several PRs of a repository are queued in one request, one review job each', async () => {
    fs.writeFileSync(process.env.ARW_REPOS_FILE, JSON.stringify({ repos: { 'acme/shop': { checkout: tmpDir() } } }));
    try {
      const r = await call(port, 'POST', '/api/reviews/batch', { body: { repo: 'acme/shop', prs: [3, '5', 7, 3], workers: 2 }, headers: auth });
      assert.equal(r.status, 200);
      assert.deepEqual(r.json.jobs.map((j) => j.title), ['acme/shop#3', 'acme/shop#5', 'acme/shop#7'], 'in order, each PR once');
      assert.deepEqual(r.json.jobs[1].args, ['review', '--repo', 'acme/shop', '--pr', '5', '--workers', '2']);
      assert.deepEqual(r.json.jobs.map((j) => j.target.id), ['acme__shop__3', 'acme__shop__5', 'acme__shop__7']);
      const one = await call(port, 'POST', '/api/reviews', { body: { repo: 'acme/shop', pr: 9, ticket: 'SHOP-1' }, headers: auth });
      assert.deepEqual([one.status, one.json.args], [200, ['review', '--repo', 'acme/shop', '--pr', '9', '--ticket', 'SHOP-1']]);
      assert.equal((await call(port, 'POST', '/api/reviews', { body: { repo: 'acme/shop', pr: 9, ticket: 'bad key' }, headers: auth })).status, 400);
      for (const body of [{ repo: 'acme/shop', prs: [] }, { repo: 'acme/shop', prs: ['x'] }, { repo: 'acme/shop', prs: Array.from({ length: 21 }, (_, i) => i + 1) }, { repo: 'someone/else', prs: [1] }]) {
        assert.equal((await call(port, 'POST', '/api/reviews/batch', { body, headers: auth })).status, 400, JSON.stringify(body).slice(0, 80));
      }
      assert.equal((await call(port, 'POST', '/api/reviews/batch', { body: { repo: 'acme/shop', prs: [1] } })).status, 403, 'writes need the token');
    } finally {
      fs.rmSync(process.env.ARW_REPOS_FILE, { force: true });
    }
  });

  await t.test('rejection memory and acceptance endpoints', async () => {
    assert.equal((await call(port, 'POST', '/api/prs/acme__shop__1/findings/B1-business-F1/reject', { body: { reason: 'x' } })).status, 403, 'writes need the token');
    const noReason = await call(port, 'POST', '/api/prs/acme__shop__1/findings/B1-business-F1/reject', { body: {}, headers: auth });
    assert.equal(noReason.status, 400);
    assert.match(noReason.json.error, /reason is needed/);
    assert.equal((await call(port, 'POST', '/api/prs/acme__shop__1/findings/B1-business-F1/reject', { body: { reason: 'noise' }, headers: auth })).status, 400, 'no such run');
    assert.deepEqual((await call(port, 'GET', '/api/memory')).json, []);
    assert.equal((await call(port, 'POST', '/api/memory/RJ-0123456789/forget', { body: {}, headers: auth })).status, 404);
    assert.equal((await call(port, 'GET', '/api/acceptance')).json.total.rate, null);
  });

  await t.test('evals: list, run as a job, unknown runs are 404', async () => {
    const list = await call(port, 'GET', '/api/evals');
    assert.deepEqual([list.json.cases, list.json.runs], [[], []]);
    assert.equal((await call(port, 'GET', '/api/evals/nope')).status, 404);
    assert.equal((await call(port, 'POST', '/api/evals/run', { body: {} })).status, 403);
    const job = await call(port, 'POST', '/api/evals/run', { body: { cases: ['a', 'b;rm -rf', 'c'], label: 'prompt-v2' }, headers: auth });
    assert.deepEqual(job.json.args, ['eval', 'run', '--case', 'a,c', '--label', 'prompt-v2'], 'case ids are filtered');
    assert.equal((await call(port, 'POST', '/api/evals/nope/label', { body: { case: 'a', finding: 'x', as: 'tp' }, headers: auth })).status, 404);
  });

  await t.test('local reviews: a git directory becomes a queued job; bad input is refused', async () => {
    const repo = makeRepo();
    const ok = await call(port, 'POST', '/api/reviews/local', { body: { dir: repo.dir, base: 'main', mode: 'staged' }, headers: auth });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json.args, ['review', '--local', repo.dir, '--base', 'main', '--mode', 'staged']);
    assert.match(ok.json.target.id, /^local__arw-repo-\w+__\d{6}$/);
    for (const body of [{ dir: 'relative/path' }, { dir: repo.dir, base: '--upload-pack=x' }, { dir: repo.dir, mode: 'everything' }, { dir: tmpDir() }]) {
      assert.equal((await call(port, 'POST', '/api/reviews/local', { body, headers: auth })).status, 400, JSON.stringify(body));
    }
  });
});

// Incident: GET /api/github/prs for a repository gh cannot see threw the gh
// process error, whose `status` is the exit code (1); the server used it as
// the HTTP status, writeHead threw and the dashboard died with its jobs.
test('a failing route never uses a process exit code as the HTTP status', () => {
  const { httpStatusOf } = require('../src/web/server');
  const gh = Object.assign(new Error('Command failed: gh pr list'), { status: 1 });
  assert.equal(httpStatusOf(gh), 500);
  assert.equal(httpStatusOf(Object.assign(new Error('x'), { status: 404 })), 404);
  assert.equal(httpStatusOf(new Error('x')), 500);
  assert.equal(httpStatusOf(Object.assign(new Error('x'), { status: 700 })), 500);
});

test('a list of PR numbers: commas or spaces, each once, 1..20 of them', () => {
  const { parsePrList } = require('../src/lib/github');
  assert.deepEqual(parsePrList('12,15, 20 12'), [12, 15, 20]);
  assert.deepEqual(parsePrList([7, '8']), [7, 8]);
  assert.deepEqual(parsePrList(42), [42]);
  for (const bad of ['', 'x', '0', '1.5', '-3', Array.from({ length: 21 }, (_, i) => i + 1)]) assert.throws(() => parsePrList(bad), /PR number/);
});

// Incident: browsers compile pattern="" with the v flag, where an unescaped
// "/" or "-" in a class is a syntax error; the field then breaks the form.
test('every input pattern of the dashboard is a valid v-flag regular expression', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'web', 'public', 'app.js'), 'utf8');
  // Each value as the browser gets it: the JS string literal, evaluated.
  const patterns = [...src.matchAll(/pattern: ('(?:[^'\\]|\\.)*')/g)].map((m) => new Function(`return ${m[1]};`)());
  assert.ok(patterns.length >= 4);
  for (const p of patterns) assert.doesNotThrow(() => new RegExp(`^(?:${p})$`, 'v'), p);
});

test('dashboard reads historical PR runs containing legacy repro/impacted_tests artifacts cleanly', async (t) => {
  const { prDir } = require('../src/lib/runs');
  const legacyDir = prDir('acme/legacy', 42);
  const revDir = path.join(legacyDir, 'review', 'revisions', 'c_legacy');
  fs.mkdirSync(path.join(revDir, 'repro'), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'run.json'), JSON.stringify({
    identity: { repo: 'acme/legacy', pr: 42, title: 'Legacy PR', head_sha: 'a'.repeat(40), base_sha: 'b'.repeat(40) },
    phases: {
      prepare: { status: 'EXECUTED_PASS', at: '2026-10-01T10:00:00Z' },
      batch: { status: 'EXECUTED_PASS', at: '2026-10-01T10:05:00Z' },
      repro: { status: 'EXECUTED_PASS', at: '2026-10-01T10:06:00Z', counts: { confirmed: 1 } },
    },
  }));
  fs.writeFileSync(path.join(legacyDir, 'static.json'), JSON.stringify({
    impacted_tests: { status: 'EXECUTED_PASS', ran: [{ path: 'tests/test_x.py', verdict: 'passing', elapsed_ms: 120 }] },
  }));
  fs.writeFileSync(path.join(legacyDir, 'review', 'context.json'), JSON.stringify({ context_id: 'c_legacy' }));
  fs.writeFileSync(path.join(revDir, 'validation.json'), JSON.stringify({
    context_id: 'c_legacy',
    status: 'EXECUTED_PASS',
    complete: true,
    recommendation: 'changes_requested',
    jobs: [],
    findings: [
      { id: 'B1-business-F1', severity: 'P1', label: 'CONFIRMED', evidence_level: 'L3', state: 'stands', votes: 2, suggestion: false },
    ],
    gaps: [],
  }));
  fs.writeFileSync(path.join(revDir, 'repro', 'B1-business-F1.json'), JSON.stringify({ finding_id: 'B1-business-F1', status: 'RED_PROVEN', runs: [{ elapsed_ms: 300 }] }));
  fs.writeFileSync(path.join(revDir, 'receipts.json'), JSON.stringify({}));

  const probe = createServer({ port: 0, token: TOKEN, queue: fakeQueue });
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  probe.close();
  const server = createServer({ port, token: TOKEN, queue: fakeQueue });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => server.close());

  for (const url of ['/api/runs', '/api/prs/acme__legacy__42', '/api/prs/acme__legacy__42/progress', '/api/prs/acme__legacy__42/calls']) {
    const r = await call(port, 'GET', url);
    assert.equal(r.status, 200, `${url} should return 200`);
    assert.ok(r.json !== null, `${url} should return JSON`);
  }
  const runs = await call(port, 'GET', '/api/runs');
  assert.ok(runs.json.prs.some((p) => p.id === 'acme__legacy__42'));
  const detail = await call(port, 'GET', '/api/prs/acme__legacy__42');
  assert.equal(detail.json.findings.length, 1);
});
