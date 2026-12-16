'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, scriptedExecutor } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-c4-drv-');

const { runModelJob } = require('../src/lib/driver');
const { validatePacket } = require('../src/lib/validate');

const codeEv = (p, line, quote = 'return value;') => ({ kind: 'code', path: p, start_line: line, end_line: line, quote });

function makeFinding(id, evs, links) {
  return {
    id,
    title: `Bug ${id}`,
    severity: 'P2',
    category: 'defect',
    confidence: 'LIKELY',
    asis: 'buggy',
    tobe: 'fixed',
    impact: 'wrong',
    items: [],
    evidence: evs,
    evidence_links: links,
    authority: { kind: 'inferred', id: 'engineering-judgement', source: evs[0] },
    trigger: { given: 'x', when: 'run()', then: 'fails' },
    verification: { method: 'inspected', detail: 'checked', evidence: [] },
    fix: { kind: 'not_code', asis: '', tobe: '', reason: 'design' },
  };
}

test('9. driver separates isolated, full_fallback and resume telemetry with exact sent_bytes even with refs: []', async (t) => {
  const oldEnv = { ...process.env };
  t.after(() => { process.env = oldEnv; });
  process.env.ARW_SESSION_RESUME = 'on';
  process.env.ARW_MAX_NETWORK_RETRIES = '1';
  process.env.ARW_NETWORK_BACKOFF_MS = '100';

  const unit = { id: 'T1', covers: ['file:a.java'], evidence_contract: { version: 1, mode: 'required', repo: 'acme/app', refs: [] } };
  const sources = {
    context: { context_digest: 'e'.repeat(64) },
    code: (p) => (p === 'a.java' ? ['return value;', 'guard();'] : null),
    input: () => null,
    inputIds: () => [],
    relatedNames: () => [],
    anchors: () => [{ id: 'H1', path: 'a.java', revision: 'reviewed', start: 1, end: 2, first_line: 1, first: 'return value;', added: 1, removed: 0 }],
    policyText: () => '',
  };
  const f1 = makeFinding('T1-technical-F1', [codeEv('a.java', 1)], {
    sources: [{ evidence_index: 0, role: 'trigger' }],
    supports: ['Prose text that triggers unknown ID'],
    counter_evidence: [],
    graph_status: 'PARTIAL',
    limitations: ['no refs'],
  });
  const f2 = makeFinding('T1-technical-F2', [codeEv('a.java', 2, 'guard();')], {
    sources: [{ evidence_index: 0, role: 'trigger' }],
    supports: [],
    counter_evidence: [],
    graph_status: 'UNAVAILABLE',
    limitations: ['no refs'],
  });
  const draft = {
    schema_version: '1.0', context_digest: 'e'.repeat(64), unit_id: 'T1', role: 'technical',
    summary: 'checked', dependency_refs: [],
    coverage: [{ id: 'file:a.java', disposition: 'reviewed', note: 'ok', evidence: [codeEv('a.java', 1)] }],
    item_verdicts: [], viewpoint_verdicts: [], impact_verdicts: [],
    findings: [f1, f2], recommendation: 'findings',
  };
  const bigPrompt = 'LARGE_BASE_PROMPT\n' + 'diff and semantic payload '.repeat(1200);
  const context = {
    context_id: 'c4drv1', context_digest: 'e'.repeat(64), source: { checkout: '.' },
    execution: { evidence_repair: 'targeted', context_compaction: 'compact', evidence_refs: 'id' },
  };

  // Call 0: returns draft with unknown prose in F1.
  // Call 1 (isolated repair): simulates timeout with thread_id -> triggers Call 2 (resume)!
  // Call 2 (resume on same thread): returns valid patch -> accepted!
  const seenPrompts = [];
  let callIdx = 0;
  const executor = async ({ prompt }) => {
    seenPrompts.push(prompt);
    const idx = callIdx++;
    const prompt_bytes = Buffer.byteLength(prompt, 'utf8');
    if (idx === 0) return { ok: true, output: JSON.stringify(draft), exit_code: 0, elapsed_ms: 5, prompt_bytes, model: 'test' };
    if (idx === 1) return { ok: false, error_class: 'timeout', error_message: 'timeout', thread_id: 'thr-1', output: null, exit_code: 1, elapsed_ms: 5, prompt_bytes, model: 'test' };
    return {
      ok: true,
      output: JSON.stringify({ changes: [{ path: '/findings/0/evidence_links', value: { ...f1.evidence_links, supports: [] } }] }),
      exit_code: 0, elapsed_ms: 5, prompt_bytes, model: 'test',
    };
  };
  const env = { runDir: tmpDir('arw-c4-run1-'), context, sources, log: () => {}, verify: () => [], receipts: {}, flushReceipts: () => {}, executor };
  const res = await runModelJob(env, {
    unit, packetRole: 'technical', label: 'T1-technical', outRel: 'packets/technical/T1.json',
    buildPrompt: () => bigPrompt,
    validate: (p) => validatePacket(p, { sources, unit, role: 'technical' }),
  });

  assert.equal(res.status, 'EXECUTED_PASS', JSON.stringify(res.errors));
  const recs = env.receipts['packets/technical/T1.json'];
  assert.equal(recs.length, 3);
  assert.equal(recs[1].repair_context.mode, 'isolated');
  assert.equal(recs[1].repair_context.kind, 'evidence');
  assert.equal(recs[1].repair_context.fallback, null);
  assert.equal(recs[1].repair_context.sent_bytes, Buffer.byteLength(seenPrompts[1], 'utf8'));
  assert.ok(recs[1].repair_context.sent_bytes < recs[1].repair_context.full_bytes * 0.6);
  assert.ok(!seenPrompts[1].includes('T1-technical-F2'), 'isolated prompt must omit unaffected finding');

  // Call 2 MUST record mode === 'resume' (NOT 'isolated') and exact resume prompt bytes!
  assert.equal(recs[2].repair_context.mode, 'resume');
  assert.equal(recs[2].repair_context.sent_bytes, Buffer.byteLength(seenPrompts[2], 'utf8'));
  assert.ok(recs[2].repair_context.sent_bytes < 500);

  // Full fallback case: tiny base prompt where short >= full -> mode === 'full_fallback', fallback === 'no_savings'!
  const tinyPrompts = [];
  const envFb = {
    runDir: tmpDir('arw-c4-run2-'), context, sources, log: () => {}, verify: () => [], receipts: {}, flushReceipts: () => {},
    executor: scriptedExecutor((prompt, _opts, idx) => {
      tinyPrompts.push(prompt);
      if (idx === 0) return JSON.stringify(draft);
      return JSON.stringify({ changes: [{ path: '/findings/0/evidence_links', value: { ...f1.evidence_links, supports: [] } }] });
    }),
  };
  const resFb = await runModelJob(envFb, {
    unit, packetRole: 'technical', label: 'T1-technical', outRel: 'packets/technical/T1.json',
    buildPrompt: () => 'TINY',
    validate: (p) => validatePacket(p, { sources, unit, role: 'technical' }),
  });
  assert.equal(resFb.status, 'EXECUTED_PASS', JSON.stringify(resFb.errors));
  const fbRec = envFb.receipts['packets/technical/T1.json'][1];
  assert.equal(fbRec.repair_context.mode, 'full_fallback');
  assert.equal(fbRec.repair_context.fallback, 'no_savings');
  assert.equal(fbRec.repair_context.sent_bytes, Buffer.byteLength(tinyPrompts[1], 'utf8'));
});
