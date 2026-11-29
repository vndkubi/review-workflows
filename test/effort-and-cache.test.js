'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpDir, makeRepo } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-effort-runs-');
process.env.ARW_WT_DIR = tmpDir('arw-effort-wt-');
process.env.ARW_SMALL_PR = 'off';

const { effortFor } = require('../src/lib/effort');
const { reviewPr } = require('../src/lib/pr-review');
const fake = require('./fixtures/fake-review-executor');

test('effortFor uses medium by default for plain_convert while keeping hunt packet at max', () => {
  assert.equal(effortFor('plain_convert', { id: 'P0', hunt: true, plain: true }, 'high', {}), 'medium');
  assert.equal(effortFor('plain_convert', { id: 'P0', hunt: true, plain: true }, 'high', { ARW_PLAIN_CONVERT_EFFORT: 'low' }), 'low');
  assert.equal(effortFor('plain_convert', { id: 'P0', hunt: true, plain: true }, 'high', { ARW_PLAIN_CONVERT_EFFORT: 'inherit' }), 'high');
  assert.equal(effortFor('packet', { id: 'P0', hunt: true, plain: true }, 'high', {}), 'max');
  assert.equal(effortFor('plain_convert', { id: 'P0', hunt: true, plain: true }, 'high', { CODEX_EFFORT: 'managed' }), null);
});

test('driver runs P0 prose at max, P0 conversion at medium, and staggers a non-hunt W1 job when ARW_CACHE_WARM=on', async () => {
  const repo = makeRepo();
  const efforts = new Map();
  let inFlightW1 = 0;
  let firstW1Done = false;
  let firstW1SawConcurrent = false;
  let firstW1Tag = null;

  const executor = async (opts) => {
    const isPlain = opts.prompt.startsWith('You are reviewing a pull request in this repository.');
    const unitMatch = opts.prompt.match(/^UNIT: \{"id":"([^"]+)"/m);
    const tag = isPlain ? 'P0-plain' : unitMatch ? `unit-${unitMatch[1]}` : 'other';
    efforts.set(tag, opts.effort);

    const isW1 = isPlain || (unitMatch && !unitMatch[1].startsWith('S'));
    if (isW1) {
      inFlightW1 += 1;
      if (!firstW1Tag) firstW1Tag = tag;
      if (!firstW1Done && inFlightW1 > 1) firstW1SawConcurrent = true;
      await new Promise((r) => setTimeout(r, 25));
      if (tag === firstW1Tag) firstW1Done = true;
      inFlightW1 -= 1;
    }

    if (isPlain) {
      fs.mkdirSync(opts.attemptDir, { recursive: true });
      return {
        ok: true,
        output: 'No issues found.\n\nApprove',
        exit_code: 0,
        elapsed_ms: 1,
        usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 },
        turns: 1,
        commands: 1,
        error_class: null,
        error_message: null,
        model: 'fake',
        prompt_bytes: opts.prompt.length,
      };
    }
    return fake(opts);
  };

  const prepared = {
    info: { title: 'Effort & cache warm', body: 'Test body', headRefName: 'feature', baseRefName: 'main', url: null },
    checkout: repo.dir,
    head: repo.head,
    base: repo.base,
  };
  const savedPlain = process.env.ARW_PLAIN_REVIEW;
  const savedWarm = process.env.ARW_CACHE_WARM;
  process.env.ARW_PLAIN_REVIEW = 'on';
  process.env.ARW_CACHE_WARM = 'on';
  try {
    const res = await reviewPr({
      repo: 'acme/effort-test',
      pr: 1,
      executor,
      prepared,
      models: { effort: 'high' },
      workers: 4,
      noRepro: true,
      skipSeams: true,
      skipRebuttals: true,
      skipSynthesis: true,
    });
    assert.equal(res.validation.status, 'EXECUTED_PASS');
    assert.equal(efforts.get('P0-plain'), 'max', 'P0 prose stays at max effort');
    assert.equal(efforts.get('unit-P0'), 'medium', 'P0 packet conversion defaults to medium effort');
    assert.equal(firstW1Tag, 'unit-T1', 'cache warming picks a non-hunt unit rather than slow max-effort V0');
    assert.equal(firstW1SawConcurrent, false, 'lead W1 job finishes alone to warm prefix cache before fanning out');
  } finally {
    if (savedPlain === undefined) delete process.env.ARW_PLAIN_REVIEW;
    else process.env.ARW_PLAIN_REVIEW = savedPlain;
    if (savedWarm === undefined) delete process.env.ARW_CACHE_WARM;
    else process.env.ARW_CACHE_WARM = savedWarm;
  }
});
