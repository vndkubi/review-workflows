'use strict';
// Phase 6B TDD: Codex session resume, silent-turn resume, network stall guard,
// provider circuit breaker, jittered network retry, live progress events, and
// Phase 6A PowerShell prompt removal.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo } = require('./helpers');
const { codexArgs, codexResumeArgs, summarizeEvents, classifyError, cleanupSession, runCodex } = require('../src/lib/codex');
const { ProviderBreaker } = require('../src/lib/provider-breaker');
const { runModelJob, STATUS } = require('../src/lib/driver');
const { freezeContext } = require('../src/lib/freeze');
const prompts = require('../src/lib/prompts');

function withEnv(vars, fn) {
  const before = {};
  for (const k of Object.keys(vars)) {
    before[k] = process.env[k];
    if (vars[k] == null) delete process.env[k];
    else process.env[k] = vars[k];
  }
  const restore = () => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') return r.finally(restore);
    restore();
    return r;
  } catch (err) {
    restore();
    throw err;
  }
}

test('6A: globalRules avoids advising PowerShell Get-Content and recommends git show / git grep', () => {
  const rules = prompts.globalRules();
  assert.doesNotMatch(rules, /Windows PowerShell:\s*Get-Content/i);
  assert.match(rules, /git show/i);
  assert.match(rules, /git grep/i);
  assert.match(rules, /SCOPED UNIT DOSSIER/i);
});

test('6B: codexResumeArgs enforces read-only sandbox and isolation flags', () => {
  withEnv({ CODEX_OUTPUT_SCHEMA: '1', CODEX_OUTPUT_SCHEMA_OFF_FOR: null, CODEX_USE_USER_CONFIG: null, CODEX_WINDOWS_SANDBOX: 'unelevated', CODEX_EFFORT: null }, () => {
    const args = codexResumeArgs({
      threadId: '019a0000-1111-2222-3333-444444444444',
      outFile: '/tmp/out.txt',
      model: 'gpt-6-luna',
      effort: 'high',
      sandbox: 'read-only',
      schemaFile: '/tmp/schema.json',
    });
    assert.equal(args[0], 'exec');
    assert.equal(args[1], 'resume');
    assert.ok(args.includes('--json'));
    assert.ok(args.includes('--skip-git-repo-check'));
    assert.ok(args.includes('--ignore-user-config'));
    assert.ok(args.includes('project_doc_max_bytes=0'));
    assert.ok(args.includes('skills.include_instructions=false'));
    assert.ok(args.includes('sandbox_mode="read-only"'));
    assert.ok(args.includes('--output-schema'));
    assert.equal(args[args.length - 2], '019a0000-1111-2222-3333-444444444444');
    assert.equal(args[args.length - 1], '-');
    if (process.platform === 'win32') {
      assert.ok(args.includes('windows.sandbox="unelevated"'));
    }
  });
});

test('6B: codexArgs omits --ephemeral when ARW_SESSION_RESUME is on and keeps it when off', () => {
  withEnv({ ARW_SESSION_RESUME: 'on' }, () => {
    const args = codexArgs({ cwd: '.', outFile: 'o', sandbox: 'read-only' });
    assert.ok(!args.includes('--ephemeral'));
  });
  withEnv({ ARW_SESSION_RESUME: 'off' }, () => {
    const args = codexArgs({ cwd: '.', outFile: 'o', sandbox: 'read-only' });
    assert.ok(args.includes('--ephemeral'));
  });
});

test('6B: summarizeEvents extracts thread_id and classifyError separates network errors', () => {
  const jsonl = [
    JSON.stringify({ type: 'thread.started', thread_id: 'thr-1234567890' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'git show HEAD:a.js' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } }),
  ].join('\n');
  const s = summarizeEvents(jsonl);
  assert.equal(s.thread_id, 'thr-1234567890');
  assert.equal(s.turns, 1);
  assert.equal(s.commands, 1);

  assert.equal(classifyError('stream disconnected: ECONNRESET'), 'network');
  assert.equal(classifyError('502 Bad Gateway'), 'network');
  assert.equal(classifyError('503 Service Unavailable'), 'network');
  assert.equal(classifyError('socket hang up'), 'network');
  assert.equal(classifyError('401 Unauthorized'), 'auth');
  assert.equal(classifyError('429 Too Many Requests'), 'rate_limit');
});

test('6B: cleanupSession deletes matching thread session files and rejects path traversal', () => {
  const home = tmpDir('arw-sess-');
  const sub = path.join(home, 'sessions', '2026', '11', '30');
  fs.mkdirSync(sub, { recursive: true });
  const target = path.join(sub, 'rollout-2026-11-30-thr_abcdef123456.jsonl');
  const other = path.join(sub, 'rollout-2026-11-30-thr_other999999.jsonl');
  fs.writeFileSync(target, '{}\n');
  fs.writeFileSync(other, '{}\n');

  assert.equal(cleanupSession('../escape', home), 0);
  assert.equal(cleanupSession('thr_abcdef123456', home), 1);
  assert.ok(!fs.existsSync(target));
  assert.ok(fs.existsSync(other));
});

test('6B: runCodex stall guard kills silent hanging process with error_class=stall while preserving thread_id', async () => {
  const dir = tmpDir('arw-stall-');
  const fake = path.join(dir, 'stall-codex.js');
  fs.writeFileSync(fake, [
    "process.stdin.resume();",
    "process.stdin.on('end', () => {",
    "  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr_stall_12345678' }) + '\\n');",
    "  setTimeout(() => {}, 30000);",
    "});",
  ].join('\n'));
  const progress = [];
  const res = await withEnv({ CODEX_BIN: fake, CODEX_ARW_HOME: path.join(dir, 'home'), ARW_NETWORK_STALL_MS: '1500' }, () =>
    runCodex({
      prompt: 'hi',
      cwd: dir,
      attemptDir: path.join(dir, 'att1'),
      timeoutMs: 15000,
      onProgress: (ev) => progress.push(ev),
    }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.error_class, 'stall');
  assert.equal(res.thread_id, 'thr_stall_12345678');
});

test('6B: runCodex emits live progress events for commands and turns', async () => {
  const dir = tmpDir('arw-prog-');
  const fake = path.join(dir, 'prog-codex.js');
  fs.writeFileSync(fake, [
    "const a = process.argv.slice(2);",
    "process.stdin.resume();",
    "process.stdin.on('end', () => {",
    "  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr_prog_12345678' }) + '\\n');",
    "  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'git show HEAD:a.js' } }) + '\\n');",
    "  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 55, output_tokens: 12 } }) + '\\n');",
    "  require('fs').writeFileSync(a[a.indexOf('-o') + 1], '{\"ok\":true}');",
    "});",
  ].join('\n'));
  const progress = [];
  const res = await withEnv({ CODEX_BIN: fake, CODEX_ARW_HOME: path.join(dir, 'home') }, () =>
    runCodex({
      prompt: 'hi',
      cwd: dir,
      attemptDir: path.join(dir, 'att1'),
      timeoutMs: 15000,
      onProgress: (ev) => progress.push(ev),
    }),
  );
  assert.equal(res.ok, true);
  assert.equal(res.thread_id, 'thr_prog_12345678');
  assert.ok(progress.some((p) => p.kind === 'command' && /git show/.test(p.command)));
  assert.ok(progress.some((p) => p.kind === 'turn' && p.turns === 1));
});

test('6B: ProviderBreaker opens after threshold failures, cools down to half-open, and resets on success', () => {
  let clock = 1000;
  const breaker = new ProviderBreaker({ threshold: 2, cooldownMs: 5000, now: () => clock });
  assert.equal(breaker.beforeCall().open, false);
  breaker.recordFailure('network');
  assert.equal(breaker.beforeCall().open, false);
  breaker.recordFailure('stall');
  const open1 = breaker.beforeCall();
  assert.equal(open1.open, true);
  assert.equal(open1.waitMs, 5000);
  // Timeout alone does not trip a closed breaker; while open, cooldown must elapse.
  clock += 5000;
  const probe = breaker.beforeCall();
  assert.equal(probe.open, false);
  assert.equal(probe.halfOpen, true);
  // Second concurrent caller waits while half-open probe is in flight.
  const concurrent = breaker.beforeCall();
  assert.equal(concurrent.open, true);
  breaker.recordSuccess();
  assert.equal(breaker.beforeCall().open, false);
  assert.equal(breaker.state, 'CLOSED');
});

test('6B: runModelJob resumes same thread on timeout and on silent turn with short continuation prompt', async () => {
  const repo = makeRepo();
  const runDir = tmpDir('arw-drv-resume-');
  const context = freezeContext({
    runDir,
    checkout: repo.dir,
    base: repo.base,
    head: repo.head,
    changed: [{ status: 'M', path: 'a.txt' }],
    reviewable: ['a.txt'],
    patch: '',
    review: { units: [], required_coverage: [] },
    inputs: [],
  });
  const calls = [];
  const receipts = {};
  const logs = [];
  const executor = async (opts) => {
    calls.push({ prompt: opts.prompt, resumeThreadId: opts.resumeThreadId || null });
    if (calls.length === 1) {
      // Simulate timeout after thread started
      return { ok: false, output: null, exit_code: null, elapsed_ms: 100, usage: { input_tokens: 1000, output_tokens: 0 }, turns: 1, commands: 4, error_class: 'timeout', error_message: 'killed', thread_id: 'thr_resume_999999' };
    }
    if (calls.length === 2) {
      // Simulate silent turn (exit 0, no final output)
      return { ok: false, output: null, exit_code: 0, elapsed_ms: 50, usage: { input_tokens: 200, output_tokens: 0 }, turns: 1, commands: 1, error_class: null, error_message: null, thread_id: 'thr_resume_999999' };
    }
    return { ok: true, output: JSON.stringify({ value: 'done' }), exit_code: 0, elapsed_ms: 40, usage: { input_tokens: 150, output_tokens: 20 }, turns: 1, commands: 0, error_class: null, error_message: null, thread_id: 'thr_resume_999999' };
  };
  const env = {
    runDir,
    context,
    executor,
    log: (m) => logs.push(m),
    receipts,
    flushReceipts: () => {},
    sources: { context },
    verify: () => [],
    breaker: new ProviderBreaker({ threshold: 5, cooldownMs: 10 }),
  };
  const res = await withEnv({ ARW_SESSION_RESUME: 'on', ARW_MAX_RESUME_ATTEMPTS: '2', ARW_NETWORK_BACKOFF_MS: '1' }, () =>
    runModelJob(env, {
      label: 'U1-technical',
      outRel: 'packets/technical/U1.json',
      buildPrompt: () => 'FULL HUGE PROMPT WITH THOUSANDS OF TOKENS',
      validate: (c) => (c && c.value === 'done' ? [] : ['bad']),
    }),
  );
  assert.equal(res.status, STATUS.PASS);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].resumeThreadId, null);
  assert.equal(calls[1].resumeThreadId, 'thr_resume_999999');
  assert.match(calls[1].prompt, /Continue exactly where you left off/i);
  assert.ok(calls[1].prompt.length < 300);
  assert.equal(calls[2].resumeThreadId, 'thr_resume_999999');
  assert.match(calls[2].prompt, /without a final message/i);
  assert.equal(receipts['packets/technical/U1.json'].length, 3);
  assert.equal(receipts['packets/technical/U1.json'][1].mode, 'resume');
  assert.equal(receipts['packets/technical/U1.json'][2].mode, 'resume');
});

test('6B: runModelJob retries transient network error with jittered backoff and honors budget ceiling', async () => {
  const repo = makeRepo();
  const runDir = tmpDir('arw-drv-net-');
  const context = freezeContext({
    runDir,
    checkout: repo.dir,
    base: repo.base,
    head: repo.head,
    changed: [{ status: 'M', path: 'a.txt' }],
    reviewable: ['a.txt'],
    patch: '',
    review: { units: [], required_coverage: [] },
    inputs: [],
  });
  let count = 0;
  const receipts = {};
  const executor = async () => {
    count += 1;
    if (count === 1) {
      return { ok: false, output: null, exit_code: 1, elapsed_ms: 20, usage: { input_tokens: 10, output_tokens: 0 }, turns: 0, commands: 0, error_class: 'network', error_message: 'ECONNRESET', thread_id: null };
    }
    return { ok: true, output: JSON.stringify({ value: 'recovered' }), exit_code: 0, elapsed_ms: 25, usage: { input_tokens: 100, output_tokens: 10 }, turns: 1, commands: 0, error_class: null, error_message: null, thread_id: 'thr_net_11111111' };
  };
  const env = {
    runDir,
    context,
    executor,
    log: () => {},
    receipts,
    flushReceipts: () => {},
    sources: { context },
    verify: () => [],
    breaker: new ProviderBreaker({ threshold: 5, cooldownMs: 10 }),
  };
  const res = await withEnv({ ARW_NETWORK_BACKOFF_MS: '5', ARW_MAX_CALLS: '5' }, () =>
    runModelJob(env, {
      label: 'U2-technical',
      outRel: 'packets/technical/U2.json',
      buildPrompt: () => 'FULL PROMPT',
      validate: (c) => (c && c.value === 'recovered' ? [] : ['bad']),
    }),
  );
  assert.equal(res.status, STATUS.PASS);
  assert.equal(count, 2);
  assert.equal(receipts['packets/technical/U2.json'][0].mode, 'network_retry');
});
