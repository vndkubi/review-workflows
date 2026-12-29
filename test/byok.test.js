'use strict';
// Self-hosted models through codex (BYOK): the company fixes the reasoning
// effort, the server may lack structured output or effort, and two models
// (GLM, DeepSeek flash) can share the work. The tool must never send an
// effort the company did not allow, must say what the provider supports, and
// can spread the free review over several lenses and models.
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir } = require('./helpers');
const { codexArgs, executorConfig } = require('../src/lib/codex');
const { effortFor } = require('../src/lib/effort');
const { probeProvider } = require('../src/lib/provider');
const { huntUnits, LENSES } = require('../src/lib/plan');
const { modelFor } = require('../src/lib/driver');
const settings = require('../src/lib/settings');
// Native capability probes below exercise an explicit opt-in.
process.env.CODEX_OUTPUT_SCHEMA = '1';
delete process.env.CODEX_OUTPUT_SCHEMA_OFF_FOR;

function withEnv(vars, fn) {
  const before = {};
  for (const k of Object.keys(vars)) { before[k] = process.env[k]; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return fn(); } finally { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

// Codex 0.163/0.166 contacted ChatGPT and spawned git for plugin sync even
// with a local provider. A blocked git process outlived turn.completed.
test('fresh, resumed and text-only Codex workers disable background network clients', () => {
  const { codexResumeArgs } = require('../src/lib/codex');
  withEnv({ CODEX_USE_USER_CONFIG: '1', CODEX_PROFILE: 'corp' }, () => {
    const job = { cwd: '.', outFile: 'out', model: 'DeepSeek-Flash', sandbox: 'read-only' };
    const fresh = codexArgs(job);
    const resumed = codexResumeArgs({ ...job, threadId: 'thread' });
    const restricted = codexArgs({ ...job, promptOnly: true }, { base_url: 'https://gateway.example/v1' });
    for (const args of [fresh, resumed, restricted, codexArgs({ ...job, promptOnly: true })]) {
      for (const setting of ['features.plugins=false', 'features.apps=false', 'analytics.enabled=false',
        'check_for_update_on_startup=false', 'web_search="disabled"', 'project_doc_max_bytes=0',
        'skills.include_instructions=false']) {
        assert.equal(args[args.indexOf(setting) - 1], '-c', setting);
      }
      assert.equal(args[args.indexOf('-m') + 1], job.model);
    }
    for (const args of [fresh, resumed]) assert.equal(args[args.indexOf('-p') + 1], 'corp');
    assert.ok(resumed.indexOf('-p') < resumed.indexOf('resume'));
    assert.ok(resumed.includes('sandbox_mode="read-only"'));
    assert.ok(!restricted.includes('-p') && restricted.includes('--ignore-user-config'));
    assert.ok(restricted.includes('model_provider="arw_payment"'));
    assert.ok(restricted.includes('features.shell_tool=false'));
  });
});

test('managed effort: no stage and no call ever sends model_reasoning_effort', () => {
  withEnv({ CODEX_EFFORT: 'managed' }, () => {
    for (const effort of ['low', 'high', 'max', 'managed']) {
      const args = codexArgs({ cwd: '.', outFile: 'o', model: 'glm-5.3', effort, sandbox: 'read-only' });
      assert.ok(!args.join(' ').includes('model_reasoning_effort'), args.join(' '));
    }
    assert.equal(executorConfig().effort, null);
    assert.equal(effortFor('packet', { kind: 'viewpoint', hunt: true }, null), null);
    assert.equal(effortFor('packet', { kind: 'technical', effort_boost: true }, null), null);
    assert.equal(effortFor('synthesis', null, null), null);
    assert.equal(effortFor('rebuttal', null, null), null);
  });
  // Without managed, an explicit effort is still passed through.
  withEnv({ CODEX_EFFORT: 'high' }, () => {
    assert.ok(codexArgs({ cwd: '.', outFile: 'o', model: 'm', effort: 'high', sandbox: 'read-only' }).includes('model_reasoning_effort="high"'));
  });
});

// A scripted provider: what it supports decides each answer.
function provider({ tools = true, schema = true, effort = true } = {}) {
  const calls = [];
  const exec = async (opts) => {
    calls.push(opts);
    if (opts.effort && !effort) return { ok: false, error_class: 'config', error_message: 'unsupported parameter: reasoning_effort' };
    if (opts.outputSchema && !schema) return { ok: false, error_class: 'config', error_message: 'response_format json_schema is not supported' };
    if (/canary/.test(opts.prompt)) {
      const token = require('node:fs').readFileSync(require('node:path').join(opts.cwd, 'canary.txt'), 'utf8').trim();
      return { ok: true, output: tools ? (opts.outputSchema ? JSON.stringify({token}) : token) : 'I cannot run commands', usage: { input_tokens: 10 }, elapsed_ms: 5, commands: tools ? 1 : 0 };
    }
    return { ok: true, output: '{"ok":true}', usage: { input_tokens: 10 }, elapsed_ms: 5, commands: 0 };
  };
  exec.calls = calls;
  return exec;
}

test('doctor --provider: a capable server passes every probe', async () => {
  const run = provider();
  const res = await probeProvider({ run, models: ['deepseek-v4-flash'], dir: tmpDir('arw-probe-'), effort: 'high' });
  assert.deepEqual(res.checks.map(([n, s]) => [n, s]), [
    ['tools (deepseek-v4-flash)', 'ok'],
    ['structured output (deepseek-v4-flash)', 'ok'],
    ['tools with schema (deepseek-v4-flash)', 'ok'],
    ['reasoning effort "high" (deepseek-v4-flash)', 'ok'],
  ]);
  assert.deepEqual(res.recommend, {});
});

test('doctor --provider: what the server lacks becomes a setting to change', async () => {
  const run = provider({ schema: false, effort: false });
  const res = await probeProvider({ run, models: ['glm-5.3', 'deepseek-v4-flash'], dir: tmpDir('arw-probe-'), effort: 'high' });
  const status = Object.fromEntries(res.checks.map(([n, s]) => [n, s]));
  assert.equal(status['tools (glm-5.3)'], 'ok');
  assert.equal(status['structured output (glm-5.3)'], 'WARN');
  assert.equal(status['reasoning effort "high" (deepseek-v4-flash)'], 'WARN');
  assert.deepEqual(res.recommend, { CODEX_OUTPUT_SCHEMA_OFF_FOR: 'glm-5.3,deepseek-v4-flash', CODEX_EFFORT: 'managed' });
});

test('doctor --provider: a model that cannot run commands fails; managed effort is not probed', async () => {
  const run = provider({ tools: false });
  const res = await probeProvider({ run, models: ['glm-5.3'], dir: tmpDir('arw-probe-'), effort: 'managed' });
  const rows = Object.fromEntries(res.checks.map(([n, s, d]) => [n, [s, d]]));
  assert.equal(rows['tools (glm-5.3)'][0], 'FAIL');
  assert.deepEqual(rows['reasoning effort (glm-5.3)'], ['ok', 'managed: never sent; the server default applies']);
  assert.ok(!run.calls.some((c) => c.effort), 'no call carried an effort');
});

test('hunt lenses: several free reviews, each with its own lens and model in turn', () => {
  const files = ['a.java', 'b.java'];
  const one = withEnv({ ARW_HUNT_LENSES: null, ARW_HUNT_MODELS: null }, () => huntUnits(files));
  assert.deepEqual(one.map((u) => [u.id, u.lens, u.model || null]), [['V0', 'general', null]]);
  const three = withEnv({ ARW_HUNT_LENSES: '3', ARW_HUNT_MODELS: 'deepseek-v4-flash,glm-5.3' }, () => huntUnits(files));
  assert.deepEqual(three.map((u) => [u.id, u.lens, u.model]), [['V0', 'general', 'deepseek-v4-flash'], ['V1', 'business', 'glm-5.3'], ['V2', 'adversarial', 'deepseek-v4-flash']]);
  assert.ok(three.every((u) => u.hunt && u.covers.includes('file:a.java')));
  assert.ok(LENSES.every((l) => l.name && l.brief));
  // Named lenses pick the set.
  const named = withEnv({ ARW_HUNT_LENSES: 'general,maintainer', ARW_HUNT_MODELS: null }, () => huntUnits(files));
  assert.deepEqual(named.map((u) => [u.id, u.lens]), [['V0', 'general'], ['V1', 'maintainer']]);
});

test('models per role: a hunt unit runs on its own model, then CODEX_HUNT_MODEL, then the review model', () => {
  const models = { review: 'deepseek-v4-flash', hunt: 'glm-5.3' };
  assert.equal(modelFor({ kind: 'technical' }, models), 'deepseek-v4-flash');
  assert.equal(modelFor({ kind: 'viewpoint', hunt: true }, models), 'glm-5.3');
  assert.equal(modelFor({ kind: 'viewpoint', hunt: true, model: 'qwen' }, models), 'qwen');
  assert.equal(modelFor({ kind: 'viewpoint', hunt: true }, { review: 'r' }), 'r');
});

test('settings: managed effort and the BYOK keys are documented', () => {
  const byKey = Object.fromEntries(settings.ENV_SETTINGS.map((s) => [s.key, s]));
  assert.ok(byKey.CODEX_EFFORT.options.includes('managed'));
  for (const k of ['CODEX_HUNT_MODEL', 'CODEX_REVIEW_MODEL', 'ARW_HUNT_LENSES', 'ARW_HUNT_MODELS']) assert.ok(byKey[k], k);
});

test('native schema is opt-in for all models, including resume and the frozen manifest', () => {
  const { codexResumeArgs } = require('../src/lib/codex');
  const { executionManifest } = require('../src/lib/freeze');
  for (const value of [null, '', '0', '1']) withEnv({ CODEX_OUTPUT_SCHEMA: value, ARW_EXECUTOR: 'codex' }, () => {
    const enabled = value === '1';
    for (const model of ['gpt-6-luna','DeepSeek-V4.1-Flash','other']) {
      for (const args of [codexArgs,codexResumeArgs]) {
        assert.equal(args({model,cwd:'.',threadId:'t',outFile:'o',schemaFile:'s',sandbox:'read-only'}).includes('--output-schema'),enabled);
      }
    }
    const manifest = executionManifest();
    assert.equal(manifest.output_schema, enabled);
    assert.equal(manifest.schema_enabled, enabled);
  });
  assert.equal(settings.ENV_SETTINGS.find(s => s.key === 'CODEX_OUTPUT_SCHEMA').default, '0');
});

test('OFF_FOR disables schema for the exact model on full and resume calls', () => {
  const { codexResumeArgs } = require('../src/lib/codex');
  withEnv({ CODEX_OUTPUT_SCHEMA:'1', CODEX_OUTPUT_SCHEMA_OFF_FOR:' GLM-5.3, DeepSeek-V4.1-Flash ' }, () => {
    for (const args of [codexArgs,codexResumeArgs]) {
      const has = model => args({model,cwd:'.',threadId:'t',outFile:'o',schemaFile:'s',sandbox:'read-only'}).includes('--output-schema');
      assert.equal(has('deepseek-v4.1-flash'),false);
      assert.equal(has('GLM-5.3'),false);
      assert.equal(has('GLM-5.30'),true);
      process.env.CODEX_OUTPUT_SCHEMA='0';
      assert.equal(has('other'),false);
      process.env.CODEX_OUTPUT_SCHEMA='1';
    }
  });
});

test('provider diagnostics reject extra fields and detect tools lost only under schema', async () => {
  for (const extra of [false,true]) {
    const basic = provider();
    const run = opts => opts.outputSchema ? {ok:true,commands:0,output:extra?'{"ok":true,"unexpected":"x"}':'{"ok":true}'} : basic(opts);
    const {checks} = await probeProvider({run,models:['mock'],dir:tmpDir('arw-probe-')});
    assert.ok(checks.some(([label,status])=>label.startsWith(extra?'structured output':'tools with schema') && status==='WARN'));
  }
});
