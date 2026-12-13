'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-wfg-runs-');
process.env.ARW_ENV_FILE = path.join(tmpDir('arw-wfg-env-'), '.env');
process.env.ARW_REPOS_FILE = path.join(tmpDir('arw-wfg-repos-'), 'repos.json');
process.env.ARW_EVAL_DIR = tmpDir('arw-wfg-evals-');

const { createServer } = require('../src/web/server');
const { prDir } = require('../src/lib/runs');
const { revisionDir } = require('../src/lib/freeze');
const { packetHashes, validationDigest } = require('../src/lib/artifacts');
const { writeJsonAtomic, sha256Value } = require('../src/lib/util');
const git = require('../src/lib/git');
const memory = require('../src/lib/memory');

const TOKEN = 'w'.repeat(48);
const fakeQueue = { list: () => [], get: () => null, readLog: () => ({ text: '', next: 0 }), cancel: () => null, enqueue: (j) => ({ id: 'j1', ...j }) };

function req(port, method, url, { body, headers = {} } = {}) {
  return fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (res) => {
    const ct = res.headers.get('content-type') || '';
    return {
      status: res.status,
      headers: res.headers,
      json: ct.includes('json') ? await res.json() : null,
      text: !ct.includes('json') ? await res.text() : null,
    };
  });
}

test('Dashboard Wave 2.5: /flow-view.js, flow_graph + buckets + publish_summary, and structured rejection kind', async (t) => {
  const ORDER = 'src/main/java/com/acme/OrderService.java';
  const CTRL = 'src/main/java/com/acme/CheckoutController.java';
  const UTIL = 'billing/fees.py';
  const repo = makeRepo();

  const id = 'acme__flowui__12';
  const dir = prDir('acme/flowui', 12);
  const ctxId = 'a1b2c3d4e5f60719';
  const rdir = revisionDir(dir, ctxId);
  const patch = git.diffPatch(repo.dir, repo.base, repo.head);
  const ctxBody = {
    schema_version: '1.0',
    project: null,
    source: { checkout: repo.dir, base_sha: repo.base, head_sha: repo.head, patch_sha256: sha256Value(patch), changed_files: [ORDER], reviewable: [ORDER] },
    plan_sha256: '1'.repeat(64),
    tool_sha256: '2'.repeat(64),
    execution: {},
    inputs: [],
  };
  const ctxDigest = sha256Value(ctxBody);

  fs.mkdirSync(path.join(dir, 'review'), { recursive: true });
  fs.mkdirSync(path.join(rdir, 'packets', 'technical'), { recursive: true });
  writeJsonAtomic(path.join(dir, 'review', 'context.json'), { context_id: ctxId, context_digest: ctxDigest });
  writeJsonAtomic(path.join(rdir, 'context.json'), { ...ctxBody, context_id: ctxId, context_digest: ctxDigest, frozen_at: '2026-12-06T00:00:00Z' });
  fs.writeFileSync(path.join(rdir, 'review.patch'), patch);

  writeJsonAtomic(path.join(dir, 'static.json'), {
    touched_flow_files: [CTRL, ORDER],
  });
  writeJsonAtomic(path.join(dir, 'flow-graph.json'), {
    fanout_mode: 'full',
    fanout_capped: false,
    entrypoints: 1,
    flows: [{
      id: 'FLOW-1',
      entrypoint: { kind: 'HTTP', label: 'POST /api/orders', path: CTRL, symbol: 'CheckoutController.submit', line: 3, tags: ['tx'] },
      chain: [
        { path: CTRL, symbol: 'CheckoutController.submit', line: 3, start: 3, end: 5, changed: false, tags: [], summary: { guards: 'requireAuth()', effects: 'orderService.discount()', exit: 'void' } },
        { path: ORDER, symbol: 'OrderService.discount', line: 3, start: 3, end: 6, changed: true, tags: ['tx'] },
      ],
      sinks: [{ kind: 'DB-write', symbol: 'repo.save', path: ORDER, line: 5, in_tx: true }],
      delta: ['Added threshold guard'],
      siblings: [],
      entity_siblings: [],
      async_consumers: [],
    }],
    witness_flows: [],
  });

  const orderLines = fs.readFileSync(path.join(repo.dir, ORDER), 'utf8').split('\n');
  const ctrlLines = fs.readFileSync(path.join(repo.dir, CTRL), 'utf8').split('\n');
  const utilLines = fs.readFileSync(path.join(repo.dir, UTIL), 'utf8').split('\n');
  const mkFinding = (fid, sev, cat, filePath, lineNo, quote) => ({
    id: fid,
    severity: sev,
    category: cat,
    confidence: 'LIKELY',
    title: `${fid} title`,
    asis: 'old',
    tobe: 'new',
    impact: 'impact',
    items: [],
    evidence: [{ kind: 'code', path: filePath, start_line: lineNo, end_line: lineNo, quote }],
    fix: { kind: 'not_code', asis: '', tobe: '', reason: 'check' },
    authority: { kind: 'inferred', id: 'engineering-judgement', source: { kind: 'code', path: filePath, start_line: lineNo, end_line: lineNo, quote } },
    trigger: { given: 'g', when: 'w', then: 't' },
    verification: { method: 'inspected', detail: 'ok', evidence: [{ kind: 'code', path: filePath, start_line: lineNo, end_line: lineNo, quote }] },
  });

  const findingsList = [
    mkFinding('T1-technical-F1', 'P2', 'defect', ORDER, 8, orderLines[7]),
    mkFinding('T1-technical-F2', 'P2', 'defect', CTRL, 4, ctrlLines[3]),
    mkFinding('T1-technical-F3', 'P2', 'defect', UTIL, 2, utilLines[1]),
    mkFinding('T1-technical-F4', 'P3', 'question', ORDER, 8, orderLines[7]),
    mkFinding('T1-technical-F5', 'P4', 'test_gap', ORDER, 8, orderLines[7]),
  ];

  writeJsonAtomic(path.join(rdir, 'packets', 'technical', 'T1.json'), {
    schema_version: '1.0',
    context_digest: ctxDigest,
    unit_id: 'T1',
    role: 'technical',
    summary: 'ok',
    dependency_refs: [],
    coverage: [],
    item_verdicts: [],
    viewpoint_verdicts: [],
    impact_verdicts: [],
    lead_verdicts: [],
    findings: findingsList,
    recommendation: 'changes_requested',
  });
  writeJsonAtomic(path.join(rdir, 'synthesis.json'), { overview: [], unverified: [], aliases: [] });

  const jobs = [{ unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS', errors: [] }];
  const validation = {
    context_id: ctxId,
    context_digest: ctxDigest,
    status: 'EXECUTED_PASS',
    recommendation: 'changes_requested',
    complete: true,
    human_gate: { recorded: 'NOT_RECORDED', bound_to_current_context: false },
    jobs,
    findings: [
      { id: 'T1-technical-F1', severity: 'P2', votes: 2, state: 'stands', corroborated: true, canonical: true, bucket: 'defect' },
      { id: 'T1-technical-F2', severity: 'P2', votes: 1, state: 'stands', pre_existing: true, canonical: true, bucket: 'pre_existing' },
      { id: 'T1-technical-F3', severity: 'P2', votes: 1, state: 'stands', pre_existing: true, canonical: true, bucket: 'pre_existing' },
      { id: 'T1-technical-F4', severity: 'P3', votes: 1, state: 'stands', canonical: true, bucket: 'question' },
      { id: 'T1-technical-F5', severity: 'P4', votes: 1, state: 'stands', canonical: true, bucket: 'suggestion' },
    ],
    items: [],
    checks: [],
    impacts: [],
    warnings: [],
    opt_outs: [],
    gaps: [],
    size: null,
    carried_over: null,
    synthesis: { present: true, valid: true, errors: [] },
    usage: { calls: 1, repair_calls: 0, input_tokens: 100, cached_input_tokens: 0, output_tokens: 50, elapsed_ms: 100, plan: { calls: 0, input_tokens: 0, output_tokens: 0 } },
  };
  validation.artifacts = { packets: packetHashes(dir, ctxId, jobs) };
  writeJsonAtomic(path.join(dir, 'run.json'), {
    created_at: '2026-12-06T00:00:00Z',
    identity: { repo: 'acme/flowui', pr: 12, title: 'Checkout flow fix', head_sha: repo.head, base_sha: repo.base },
    phases: {},
    validation_sha256: validationDigest(validation),
  });
  writeJsonAtomic(path.join(rdir, 'validation.json'), validation);

  const s0 = createServer({ port: 0, token: TOKEN, queue: fakeQueue });
  await new Promise((r) => s0.listen(0, '127.0.0.1', r));
  const port = s0.address().port;
  s0.close();
  const server = createServer({ port, token: TOKEN, queue: fakeQueue });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => server.close());

  const jsRes = await req(port, 'GET', '/flow-view.js');
  writeJsonAtomic(process.env.ARW_REPOS_FILE,{repos:{'acme/flowui':{checkout:repo.dir}}});
  const indexJob=(sha,token=TOKEN,repo='acme/flowui')=>req(port,'POST','/api/explore/index',{
    headers:{'x-arw-token':token},body:{repo,sha}
  });
  assert.equal((await indexJob(repo.head,'wrong')).status,403);
  assert.equal((await indexJob('HEAD')).status,400);
  assert.equal((await indexJob(repo.head,TOKEN,'other/unmapped')).status,400);
  const queued=await indexJob(repo.head);
  assert.deepEqual(queued.json.args,['explore','index','--repo','acme/flowui','--sha',repo.head,'--json']);
  assert.equal((await req(port,'GET','/api/explore/symbol?pr='+id)).status,400,'a mutable legacy file cannot be used as a frozen graph');
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.text, /renderFlowGraphView/);
  assert.equal(/innerHTML/.test(jsRes.text), false, 'flow-view.js must never use innerHTML');

  const prRes = await req(port, 'GET', `/api/prs/${id}`);
  assert.equal(prRes.status, 200);
  const d = prRes.json;
  assert.equal(d.flow_graph.flows.length, 1);
  assert.deepEqual(d.touched_flow_files, [CTRL, ORDER]);
  assert.ok(d.publish_summary);
  assert.equal(d.publish_summary.recommendation, 'changes_requested');
  assert.equal(d.publish_summary.inline, 1);
  assert.equal(d.publish_summary.advisory_preexisting, 2);

  const byId = new Map(d.findings.map((f) => [f.id, f]));
  assert.equal(byId.get('T1-technical-F1').ui_bucket, 'blocking');
  assert.equal(byId.get('T1-technical-F1').in_touched_flow, true);
  assert.equal(byId.get('T1-technical-F2').ui_bucket, 'advisory_preexisting');
  assert.equal(byId.get('T1-technical-F2').in_touched_flow, true);
  assert.equal(byId.get('T1-technical-F3').ui_bucket, 'preexisting');
  assert.equal(byId.get('T1-technical-F3').in_touched_flow, false);
  assert.equal(byId.get('T1-technical-F4').ui_bucket, 'question');
  assert.equal(byId.get('T1-technical-F5').ui_bucket, 'suggestion');

  const badKind = await req(port, 'POST', `/api/prs/${id}/findings/T1-technical-F1/reject`, {
    headers: { 'x-arw-token': TOKEN },
    body: { reason: 'nope', kind: 'invalid_kind' },
  });
  assert.equal(badKind.status, 400);

  const okReject = await req(port, 'POST', `/api/prs/${id}/findings/T1-technical-F1/reject`, {
    headers: { 'x-arw-token': TOKEN },
    body: { reason: 'Belongs to legacy payment service', kind: 'out_of_scope' },
  });
  assert.equal(okReject.status, 200, JSON.stringify(okReject.json));
  assert.equal(okReject.json.kind, 'out_of_scope');

  const entries = memory.loadMemory().entries;
  assert.ok(entries.some((e) => e.finding_id === 'T1-technical-F1' && e.kind === 'out_of_scope'));

  const prAfter = await req(port, 'GET', `/api/prs/${id}`);
  const f1After = prAfter.json.findings.find((f) => f.id === 'T1-technical-F1');
  assert.equal(f1After.rejected.kind, 'out_of_scope');
});
