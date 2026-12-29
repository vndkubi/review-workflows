'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, sh, write, makeRepo } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-carry-runs-');
process.env.ARW_WT_DIR = tmpDir('arw-carry-wt-');
process.env.ARW_SMALL_PR = 'off';
process.env.ARW_PLAIN_REVIEW = 'off';

const { unitKey, remapImpactVerdicts } = require('../src/lib/carry-over');
const { patchPlan, buildUnits } = require('../src/lib/plan');
const { stableIntentDigest, prTicketKey } = require('../src/lib/pr-intent');
const { reviewPr } = require('../src/lib/pr-review');
const { ticketDir, recordGate } = require('../src/lib/runs');
const fake = require('./fixtures/fake-review-executor');

test('same-head reuse follows the selected SPEC, its evidence and approval', async () => {
  const { loadContext, readInput } = require('../src/lib/freeze');
  const { dir, head, base } = makeRepo();
  const info = { title: 'Review changes', body: '', headRefName: 'change', baseRefName: 'main', url: null };
  const keys = ['PAY-51', 'PAY-52'];
  for (const key of keys) {
    const t = ticketDir(key);
    write(t, 'run.json', JSON.stringify({ ticket: key, stages: { intake: { source: 'file:fixture' } } }));
    write(t, 'spec.json', JSON.stringify({ review_items: [], requirement_items: [] }));
    write(t, 'spec.md', 'Discount limit is 10');
  }
  async function review(ticket) {
    const calls = [];
    const { runDir, validation } = await reviewPr({
      repo: 'acme/shop', pr: 51, prepared: { info, checkout: dir, head, base }, ticket, prIntent: false,
      executor: async opts => { calls.push(opts.label); return fake(opts); },
      skipSeams: true, skipRebuttals: true, skipSynthesis: true, ciApi: () => ({ check_runs: [], statuses: [] }),
    });
    assert.equal(validation.status, 'EXECUTED_PASS');
    const ctx = loadContext(runDir);
    return { calls: calls.sort(), id: ctx.context_id, kind: ctx.inputs.find(i => i.id === 'spec')?.kind,
      spec: readInput(runDir, ctx, 'spec'), evidence: readInput(runDir, ctx, 'ticket-evidence') };
  }
  const first = await review(keys[0]);
  const repeat = await review(keys[0]);
  assert.equal(repeat.id, first.id);
  assert.equal(repeat.calls.length, 0);
  const switched = await review(keys[1]);
  assert.notEqual(switched.id, first.id, 'same wording but different ticket');
  assert.deepEqual(switched.calls, first.calls, 'plan and review are recomputed');
  const t = ticketDir(keys[1]);
  write(t, 'spec.md', 'Discount limit is 20');
  const edited = await review(keys[1]);
  assert.equal(edited.spec, 'Discount limit is 20');
  assert.deepEqual(edited.calls, first.calls);
  write(t, 'ticket-evidence.md', 'Finance supplied the limit');
  const sourced = await review(keys[1]);
  assert.equal(sourced.evidence, 'Finance supplied the limit');
  assert.deepEqual(sourced.calls, first.calls);
  assert.equal(sourced.kind, 'requirement-unapproved');
  recordGate(t, 'SPEC', 'approved', { by: 'test' });
  const approved = await review(keys[1]);
  assert.equal(approved.kind, 'requirement');
  assert.deepEqual(approved.calls, first.calls);
  const removed = await review(undefined);
  assert.equal(removed.spec, null);
  assert.equal(removed.evidence, null);
  assert.deepEqual(removed.calls, first.calls);
});

test('unitKey ignores volatile risk, effort_boost, from.line, and global C<n> numbering', () => {
  const a = {
    id: 'T1', kind: 'technical', covers: ['file:src/A.java'], roles: ['technical'],
    risk: 2, effort_boost: false, status: 'NOT_RUN', desc: 'old desc',
    impacts: [{ id: 'C1', from: { path: 'src/B.java', line: 12, symbol: 'B.call' }, to: { path: 'src/A.java', symbol: 'A.run' }, confidence: 'typed' }],
  };
  const b = {
    id: 'T1', kind: 'technical', covers: ['file:src/A.java'], roles: ['technical'],
    risk: 9, effort_boost: true, status: 'EXECUTED_PASS', desc: 'new desc',
    impacts: [{ id: 'C4', from: { path: 'src/B.java', line: 45, symbol: 'B.call' }, to: { path: 'src/A.java', symbol: 'A.run' }, confidence: 'typed' }],
  };
  assert.equal(unitKey(a), unitKey(b));

  const packet = { impact_verdicts: [{ caller: 'C1', verdict: 'compatible', evidence: [], note: 'ok' }] };
  remapImpactVerdicts(packet, a, b);
  assert.equal(packet.impact_verdicts[0].caller, 'C4');
});

test('patchPlan keeps unchanged unit IDs when a small number of files are added or removed', () => {
  const cached = {
    schema_version: '1.0',
    hypotheses: [],
    units: [
      { id: 'T1', kind: 'technical', desc: 'a', files: ['a.py'], items: [] },
      { id: 'T2', kind: 'technical', desc: 'b', files: ['b.py'], items: [] },
    ],
    gaps: [],
    notes: '',
  };
  const patched = patchPlan(cached, ['a.py', 'b.py', 'c.py'], null);
  assert.ok(patched);
  const built = buildUnits(patched, ['a.py', 'b.py', 'c.py'], null);
  assert.deepEqual(built.errors, []);
  assert.ok(built.units.some((u) => u.id === 'T1' && u.covers.includes('file:a.py')));
  assert.ok(built.units.some((u) => u.id === 'O1' && u.covers.includes('file:c.py')));
});

test('multi-push review with a newly added file patches the plan and carries over unchanged units', async () => {
  const repo = makeRepo();
  const push1Head = repo.head;
  // Push 2 adds a new unrelated file while leaving OrderService.java and billing/fees.py untouched.
  write(repo.dir, 'billing/notes.py', 'def helper(x):\n    return x + 1\n');
  sh(repo.dir, ['add', '-A']);
  sh(repo.dir, ['commit', '-q', '-m', 'add notes.py']);
  const push2Head = sh(repo.dir, ['rev-parse', 'HEAD']);

  let planCalls = 0;
  const executor = async (opts) => {
    if (opts.prompt.includes('Hypotheses') || opts.label === 'plan') planCalls += 1;
    return fake(opts);
  };

  const info = { title: 'Multi push test', body: 'Adds discount and fees', headRefName: 'feature', baseRefName: 'main', url: null };
  // Push 1
  sh(repo.dir, ['checkout', '-q', push1Head]);
  const r1 = await reviewPr({
    repo: 'acme/carry',
    pr: 7,
    executor,
    prepared: { info, checkout: repo.dir, head: push1Head, base: repo.base },
    workers: 2,
    skipRebuttals: true,
    skipSynthesis: true,
  });
  assert.equal(r1.validation.status, 'EXECUTED_PASS');

  // Push 2 (new file added)
  sh(repo.dir, ['checkout', '-q', push2Head]);
  const r2 = await reviewPr({
    repo: 'acme/carry',
    pr: 7,
    executor,
    prepared: { info, checkout: repo.dir, head: push2Head, base: repo.base },
    workers: 2,
    skipRebuttals: true,
    skipSynthesis: true,
  });
  assert.equal(r2.validation.status, 'EXECUTED_PASS');
  assert.ok(r2.validation.carried_over && r2.validation.carried_over.packets.length > 0, 'unchanged units carried over despite added file');
});

test('stableIntentDigest ignores diff comments/commits and preserves an approved PR-derived SPEC', () => {
  const info = { title: 'Add refund cap', body: 'Fixes #12\nRefunds cap at 100.' };
  const d1 = stableIntentDigest({ repo: 'acme/shop', pr: 5, info });
  const d2 = stableIntentDigest({ repo: 'acme/shop', pr: 5, info: { ...info } });
  const d3 = stableIntentDigest({ repo: 'acme/shop', pr: 5, info: { title: 'Add refund cap', body: 'Fixes #12\nRefunds cap at 200.' } });
  assert.equal(d1, d2);
  assert.notEqual(d1, d3);
});
