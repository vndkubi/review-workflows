'use strict';
// Findings of an external deep review (2026-10-13): F3 budget admission race,
// B/B2 frozen context & policy drift, F6 non-atomic driver lock.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-audit-runs-');

const { runModelJob, acquireLock } = require('../src/lib/driver');

test('F3: the call budget is reserved before a model call, so parallel workers cannot overshoot it', async () => {
  process.env.ARW_MAX_CALLS = '1';
  try {
    const runDir = tmpDir('arw-audit-f3-');
    let calls = 0;
    const executor = async (opts) => {
      calls += 1;
      fs.mkdirSync(opts.attemptDir, { recursive: true });
      await new Promise((r) => setTimeout(r, 30));
      return { ok: true, output: '{}', exit_code: 0, elapsed_ms: 30, usage: { input_tokens: 1, output_tokens: 1 }, error_class: null, model: 'fake', prompt_bytes: 1 };
    };
    const env = { runDir, context: { context_id: 'c1', context_digest: 'd', source: { checkout: runDir } }, executor, log: () => {}, receipts: {}, flushReceipts: () => {}, sources: {}, verify: () => [] };
    const job = (i) => runModelJob(env, { label: `j${i}`, outRel: `j${i}.json`, buildPrompt: () => 'p', validate: () => [] });
    const results = await Promise.all([0, 1, 2, 3].map(job));
    assert.equal(calls, 1, `ARW_MAX_CALLS=1 but ${calls} calls started`);
    assert.equal(results.filter((r) => r.status === 'BUDGET_EXCEEDED').length, 3);
  } finally {
    delete process.env.ARW_MAX_CALLS;
  }
});

test('B: the frozen context covers the execution, not only the source: a model change is drift', () => {
  const { freezeContext, verifyContext } = require('../src/lib/freeze');
  const repo = makeRepo();
  const runDir = tmpDir('arw-audit-b-');
  const review = { units: [] };
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ review }));
  const saved = process.env.CODEX_MODEL;
  process.env.CODEX_MODEL = 'model-a';
  try {
    const context = freezeContext({ runDir, checkout: repo.dir, base: repo.base, head: repo.head, changed: [], reviewable: [], patch: '', review, inputs: [] });
    assert.deepEqual(verifyContext(runDir, context), []);
    assert.equal(context.execution.model, 'model-a');
    process.env.CODEX_MODEL = 'model-b';
    assert.match(verifyContext(runDir, context).join('\n'), /execution settings changed since freeze: model "model-a" -> "model-b", judge_model "model-a" -> "model-b"/);
  } finally {
    if (saved === undefined) delete process.env.CODEX_MODEL;
    else process.env.CODEX_MODEL = saved;
  }
});

// Incident: the validator reads config/schemas live, so a schema edited after
// the freeze changed what "valid" means without any drift being reported.
test('B2: a policy file (schema, charter, checklist) that differs from its frozen snapshot is drift', () => {
  const { freezeContext, verifyContext, revisionDir } = require('../src/lib/freeze');
  const { sha256 } = require('../src/lib/util');
  const repo = makeRepo();
  const runDir = tmpDir('arw-audit-b2-');
  const review = { units: [] };
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ review }));
  const context = freezeContext({ runDir, checkout: repo.dir, base: repo.base, head: repo.head, changed: [], reviewable: [], patch: '', review, inputs: [] });
  assert.deepEqual(verifyContext(runDir, context), []);
  // Frozen with an older review schema: the snapshot is consistent with its
  // own hash, but the live file the validator reads is not that schema.
  const input = context.inputs.find((i) => i.id === 'policy-schemas-review-schema');
  assert.ok(input, 'the review schema is frozen');
  const older = '{"older": true}';
  fs.writeFileSync(path.join(revisionDir(runDir, context.context_id), input.snapshot), older);
  const stale = { ...context, inputs: context.inputs.map((i) => (i === input ? { ...i, sha256: sha256(older) } : i)) };
  assert.match(verifyContext(runDir, stale).join('\n'), /policy files changed since freeze: policy-schemas-review-schema/);
  // A policy file added since the freeze is drift too.
  const fewer = { ...context, inputs: context.inputs.filter((i) => i !== input) };
  assert.match(verifyContext(runDir, fewer).join('\n'), /policy files changed since freeze: policy-schemas-review-schema/);
});

test('F6: the driver lock is taken atomically; a live holder blocks, a dead one is reclaimed', () => {
  const runDir = tmpDir('arw-audit-f6-');
  const lock = path.join(runDir, 'review', 'driver.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, at: 'x' }));
  assert.throws(() => acquireLock(runDir), /another driver/);
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, at: 'x' }));
  const release = acquireLock(runDir);
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, process.pid);
  assert.throws(() => acquireLock(runDir), /another driver|already holds/, 'a second acquisition while held fails');
  release();
  assert.ok(!fs.existsSync(lock));
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'driver.js'), 'utf8');
  assert.match(src, /openSync\([^)]*'wx'/, 'exclusive create, not check-then-write');
});

// An initialized input counter can be zero even when the provider never
// finished a turn. Planning and review share the same input allowance.
for (const route of ['plan', 'plan to review', 'review']) {
  test('input budget distinguishes missing metering from measured zero during ' + route, async t => {
    const { runLooseJob } = require('../src/lib/loose-job');
    const { summarizeEvents } = require('../src/lib/codex');
    const saved = process.env.ARW_MAX_INPUT_TOKENS;
    t.after(() => {
      if (saved === undefined) delete process.env.ARW_MAX_INPUT_TOKENS;
      else process.env.ARW_MAX_INPUT_TOKENS = saved;
    });
    const start = {type:'turn.started'};
    const end = usage => ({type:'turn.completed', usage});
    const meter = (...events) => summarizeEvents(events.map(e=>JSON.stringify(e)).join('\n'), {usageEvents:true});
    const zero = {input_tokens:0, output_tokens:0, cached_input_tokens:0, reasoning_output_tokens:0};
    const run = async (sample, input) => {
      process.env.ARW_MAX_INPUT_TOKENS = String(input);
      const runDir = tmpDir('arw-meter-');
      const workDir = path.join(runDir, 'plan-work');
      let calls = 0;
      const executor = async opts => {
        fs.mkdirSync(opts.attemptDir, {recursive:true});
        calls++;
        return {ok:true, output:'{}', model:'fake', exit_code:0, elapsed_ms:1, ...sample};
      };
      const env = {runDir, context:{context_id:'c1', context_digest:'d', source:{checkout:runDir}},
        executor, log:()=>{}, receipts:{}, flushReceipts:()=>{}, sources:{}, verify:()=>[]};
      const job = i => {
        const spec = {label:'j'+i, outRel:'j'+i+'.json', buildPrompt:()=>'p', validate:()=>[]};
        return route==='plan' || (route==='plan to review' && !i)
          ? runLooseJob({...spec, executor, workDir, cwd:runDir, budget:{input, calls:3}})
          : runModelJob(env,spec);
      };
      await job(0);
      const next = await job(1);
      return [calls, Boolean(next.blocked || next.status==='BUDGET_EXCEEDED')];
    };
    const interrupted = summarizeEvents([start,end({...zero,input_tokens:5}),start].map(e=>JSON.stringify(e)).join('\n'));
    assert.equal(interrupted.usage.input_tokens,5);
    for (const unknown of [interrupted, meter(start), meter(start,end({output_tokens:2})),
      meter(start,end({...zero,input_tokens:5}),start), meter(start,end(),start,end(zero)),
      {usage:zero,turns:0}, {usage:zero,turns:1,missing_usage:['input_tokens']}]) {
      assert.deepEqual(await run(unknown,100000), [1,true]);
    }
    for (const known of [meter(start,end(zero)), meter(start,end({input_tokens:4})), {usage:zero}]) {
      assert.deepEqual(await run(known,100000), [2,false]);
    }
    assert.deepEqual(await run(meter(start),0), [2,false]);
  });
}
