'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-p4-runs-');
process.env.ARW_ENV_FILE = path.join(tmpDir('arw-p4-env-'), '.env');
process.env.ARW_REPOS_FILE = path.join(tmpDir('arw-p4-repos-'), 'repos.json');
process.env.ARW_EVAL_DIR = tmpDir('arw-p4-evals-');

const { createServer } = require('../src/web/server');
const { prDir } = require('../src/lib/runs');
const { revisionDir } = require('../src/lib/freeze');
const { buildBrief, renderBrief } = require('../src/lib/brief');

const TOKEN = 'p'.repeat(48);

function call(port, method, url, { body, headers = {} } = {}) {
  return fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (res) => ({
    status: res.status,
    json: (res.headers.get('content-type') || '').includes('json') ? await res.json() : null,
  }));
}

test('brief.buildBrief enriches verdict.blocking with evidence_level, corroborated, votes, path, start_line, end_line', () => {
  const findings = new Map([
    ['B1-business-F1', {
      id: 'B1-business-F1',
      title: 'Null pointer dereference on missing user',
      evidence: [{ kind: 'code', path: 'src/auth.py', start_line: 42, end_line: 46, quote: 'user.id' }],
      authority: { kind: 'checklist', id: 'CK-NULL-1' },
    }],
  ]);
  const b = buildBrief({
    identity: { repo: 'acme/app', pr: 9, title: 'Fix auth' },
    validation: {
      recommendation: 'block_until_fixed',
      complete: true,
      jobs: [],
      items: [],
      impacts: [],
      gaps: [],
      findings: [
        { id: 'B1-business-F1', severity: 'P1', label: 'CONFIRMED', evidence_level: 'L3', votes: 2, state: 'stands', suggestion: false },
      ],
    },
    plan: { hypotheses: [], units: [{ id: 'B1', kind: 'business', desc: 'Auth', files: ['src/auth.py'] }] },
    findings,
  });
  assert.equal(b.verdict.blocking.length, 1);
  const f = b.verdict.blocking[0];
  assert.equal(f.evidence_level, 'L3');
  assert.equal(f.corroborated, true);
  assert.equal(f.votes, 2);
  assert.equal(f.path, 'src/auth.py');
  assert.equal(f.start_line, 42);
  assert.equal(f.end_line, 46);
  const md = renderBrief(b);
  assert.match(md, /B1-business-F1/);
  assert.match(md, /src\/auth\.py:42/);
});

test('Phase 4 dashboard routes: live-findings, progress ETA, freeReview, and eval audit/link', async (t) => {
  const { dir: repoDir, base: baseSha, head: headSha } = makeRepo({ 'app.py': 'x = 1\n' }, { 'app.py': 'x = 2\n' });
  fs.writeFileSync(process.env.ARW_REPOS_FILE, JSON.stringify({ repos: { 'acme/shop': { checkout: repoDir } } }));

  // Seed an in-progress PR run with accepted W1 packets + receipts + driver.log.
  const dir = prDir('acme/shop', 77);
  fs.mkdirSync(path.join(dir, 'review'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({
    identity: { repo: 'acme/shop', pr: 77, title: 'Big PR' },
    phases: { prepare: { status: 'EXECUTED_PASS', at: '2026-11-29T10:00:00Z' }, batch: { status: 'RUNNING', at: '2026-11-29T10:01:00Z' } },
    review: {
      units: [
        { id: 'B1', kind: 'business', roles: ['business', 'technical'] },
        { id: 'T1', kind: 'technical', roles: ['technical'] },
        { id: 'T2', kind: 'technical', roles: ['technical'] },
      ],
    },
  }));
  fs.writeFileSync(path.join(dir, 'review', 'context.json'), JSON.stringify({ context_id: 'c77' }));
  fs.writeFileSync(path.join(dir, 'review', 'driver.log'), [
    '2026-11-29T10:01:00Z pid=1 batch start context=c77 workers=2',
    '2026-11-29T10:01:01Z pid=1 W1 4 job(s)',
    '2026-11-29T10:01:02Z pid=1 start B1-business attempt=1 mode=full',
    '2026-11-29T10:01:22Z pid=1 accepted B1-business',
    '2026-11-29T10:01:23Z pid=1 start B1-technical attempt=1 mode=full',
    '2026-11-29T10:01:53Z pid=1 accepted B1-technical',
  ].join('\n'));
  const rdir = revisionDir(dir, 'c77');
  fs.mkdirSync(path.join(rdir, 'packets', 'business'), { recursive: true });
  fs.mkdirSync(path.join(rdir, 'packets', 'technical'), { recursive: true });
  fs.writeFileSync(path.join(rdir, 'jobs.json'), JSON.stringify({
    'B1/business': { status: 'EXECUTED_PASS' },
    'B1/technical': { status: 'EXECUTED_PASS' },
  }));
  fs.writeFileSync(path.join(rdir, 'receipts.json'), JSON.stringify({
    'packets/business/B1.json': [{ elapsed_ms: 20000, usage: { input_tokens: 1000, output_tokens: 200 } }],
    'packets/technical/B1.json': [{ elapsed_ms: 30000, usage: { input_tokens: 1200, output_tokens: 250 } }],
  }));
  fs.writeFileSync(path.join(rdir, 'packets', 'business', 'B1.json'), JSON.stringify({
    unit_id: 'B1',
    role: 'business',
    findings: [{
      id: 'B1-business-F1',
      severity: 'P1',
      category: 'defect',
      title: 'Charge skipped when amount is zero',
      evidence: [{ kind: 'code', path: 'app.py', start_line: 1, end_line: 1, quote: 'x = 1' }],
    }],
  }));

  // Seed an eval run & case with a near miss for /api/evals/:id/audit and /label --to.
  const evalDir = process.env.ARW_EVAL_DIR;
  fs.mkdirSync(path.join(evalDir, 'cases'), { recursive: true });
  fs.writeFileSync(path.join(evalDir, 'cases', 'case-1.json'), JSON.stringify({
    id: 'case-1',
    repo: repoDir,
    base: baseSha,
    head: headSha,
    expected: [{ id: 'M1', path: 'app.py', lines: [1, 1], prose: 'Wrong value on line 1', keywords: ['wrong'] }],
    not_expected: [],
  }));
  const evalRunDir = path.join(evalDir, 'runs', 'eval-p4');
  const caseRunDir = path.join(evalRunDir, 'case-1');
  fs.mkdirSync(path.join(caseRunDir, 'review', 'revisions', 'rev1', 'packets', 'technical'), { recursive: true });
  fs.writeFileSync(path.join(caseRunDir, 'review', 'context.json'), JSON.stringify({ context_id: 'rev1' }));
  fs.writeFileSync(path.join(caseRunDir, 'review', 'revisions', 'rev1', 'packets', 'technical', 'T1.json'), JSON.stringify({
    unit_id: 'T1',
    role: 'technical',
    findings: [{
      id: 'T1-technical-F1',
      severity: 'P2',
      category: 'defect',
      title: 'Incorrect constant assignment',
      asis: 'x = 1',
      tobe: 'x = 2',
      evidence: [{ kind: 'code', path: 'app.py', start_line: 1, end_line: 1, quote: 'x = 1' }],
    }],
  }));
  fs.writeFileSync(path.join(caseRunDir, 'review', 'revisions', 'rev1', 'validation.json'), JSON.stringify({
    context_id: 'rev1',
    status: 'EXECUTED_PASS',
    complete: true,
    recommendation: 'block_until_fixed',
    jobs: [{ unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS' }],
    findings: [{ id: 'T1-technical-F1', severity: 'P2', label: 'SUSPECTED', state: 'stands', suggestion: false }],
    gaps: [],
  }));
  fs.writeFileSync(path.join(evalRunDir, 'scorecard.json'), JSON.stringify({
    id: 'eval-p4',
    tool_sha256: 'a'.repeat(64),
    executor: 'codex',
    started_at: '2026-11-29T10:00:00Z',
    totals: { cases: 1, completed: 1, expected: 1, found: 0, near_found: 1, tp: 0, fp: 0, unlabelled: 1, calls: 1 },
    cases: [{
      id: 'case-1',
      repeat: 1,
      run_dir: 'case-1',
      status: 'EXECUTED_PASS',
      details: {
        expected: [{ id: 'M1', found: false, by: [], near: ['T1-technical-F1'], withdrawn_by: [] }],
        findings: [{ id: 'T1-technical-F1', severity: 'P2', title: 'Incorrect constant assignment', path: 'app.py', lines: [1, 1], verdict: 'unlabelled', labels: [] }],
      },
    }],
  }));

  const queued = [];
  const fakeQueue = {
    list: () => [],
    get: () => null,
    readLog: () => ({ text: '', next: 0 }),
    cancel: () => null,
    enqueue: (j) => {
      const rec = { id: `job${queued.length + 1}`, ...j };
      queued.push(rec);
      return rec;
    },
  };
  const probe = createServer({ port: 0, token: TOKEN, queue: fakeQueue });
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const server = createServer({ port, token: TOKEN, queue: fakeQueue });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  // 1. Live provisional findings endpoint
  const live = await call(port, 'GET', '/api/prs/acme__shop__77/live-findings');
  assert.equal(live.status, 200);
  assert.equal(live.json.provisional, true);
  assert.equal(live.json.packets, 1);
  assert.equal(live.json.findings.length, 1);
  assert.equal(live.json.findings[0].id, 'B1-business-F1');
  assert.equal(live.json.findings[0].path, 'app.py');
  assert.equal(live.json.findings[0].start_line, 1);

  // 2. Progress ETA metrics
  const prog = await call(port, 'GET', '/api/prs/acme__shop__77/progress');
  assert.equal(prog.status, 200);
  assert.equal(prog.json.done_units, 2);
  assert.equal(prog.json.total_units, 4);
  assert.equal(prog.json.avg_unit_ms, 25000);
  assert.ok(prog.json.eta_ms > 0, `expected positive eta_ms, got ${prog.json.eta_ms}`);

  // 3. Quick Triage freeReview flag on both PR and local reviews
  const r1 = await call(port, 'POST', '/api/reviews', {
    headers: { 'x-arw-token': TOKEN },
    body: { repo: 'acme/shop', pr: 77, freeReview: true },
  });
  assert.equal(r1.status, 200);
  assert.ok(r1.json.args.includes('--free-review'), `expected --free-review in ${JSON.stringify(r1.json.args)}`);

  const r2 = await call(port, 'POST', '/api/reviews/local', {
    headers: { 'x-arw-token': TOKEN },
    body: { dir: repoDir, base: 'main', mode: 'branch', freeReview: true },
  });
  assert.equal(r2.status, 200);
  assert.ok(r2.json.args.includes('--free-review'), `expected --free-review in ${JSON.stringify(r2.json.args)}`);

  // 4. Eval audit + link near miss via /api/evals/:id/label { to, repeat }
  const audit = await call(port, 'GET', '/api/evals/eval-p4/audit');
  assert.equal(audit.status, 200);
  assert.equal(audit.json.near_misses.length, 1);
  assert.equal(audit.json.near_misses[0].label_id, 'M1');
  assert.equal(audit.json.near_misses[0].candidates[0].id, 'T1-technical-F1');

  const linked = await call(port, 'POST', '/api/evals/eval-p4/label', {
    headers: { 'x-arw-token': TOKEN },
    body: { case: 'case-1', finding: 'T1-technical-F1', as: 'tp', to: 'M1', repeat: 1 },
  });
  assert.equal(linked.status, 200);
  assert.equal(linked.json.linked, 'M1');
});
