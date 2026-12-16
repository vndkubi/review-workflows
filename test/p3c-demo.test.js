'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tmpDir } = require('./helpers');

const CLI = path.join(__dirname, '..', 'src', 'cli', 'arw.js');

function req(port, method, urlPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: data, json: (() => { try { return JSON.parse(data); } catch { return null; } })() }));
    });
    r.on('error', reject);
    if (body != null) r.write(typeof body === 'string' ? body : JSON.stringify(body));
    r.end();
  });
}

test('P3C-2a: arw demo --no-serve builds a real runtime fixture isolated from host executor, project policy, Git config/hooks, and NODE_OPTIONS', () => {
  const parentDir = tmpDir('arw-p3c-demo-parent-');
  const sentinelFile = path.join(parentDir, 'user-existing-file.txt');
  fs.writeFileSync(sentinelFile, 'must never be deleted');

  const boomExec = path.join(tmpDir('arw-p3c-demo-boom-'), 'boom.js');
  fs.writeFileSync(boomExec, 'throw new Error("DEMO_LOADED_HOST_EXECUTOR");\n');

  // Hostile host project policy matching demo/billing-service (malformed checklist would abort if read!)
  const hostileProjects = tmpDir('arw-p3c-demo-proj-');
  const hostilePolicyDir = path.join(hostileProjects, 'demo', 'billing-service');
  fs.mkdirSync(hostilePolicyDir, { recursive: true });
  fs.writeFileSync(path.join(hostilePolicyDir, 'checklist.md'), '- PRJ-BROKEN-1: malformed host rule missing source\n');

  // Hostile global git config (forces GPG sign with nonexistent binary + failing global hook)
  const hostileGitDir = tmpDir('arw-p3c-demo-gitcfg-');
  const hostileHooks = path.join(hostileGitDir, 'hooks');
  fs.mkdirSync(hostileHooks, { recursive: true });
  fs.writeFileSync(path.join(hostileHooks, 'pre-commit'), '#!/bin/sh\necho HOST_HOOK_RAN >&2\nexit 1\n');
  const hostileGitConfig = path.join(hostileGitDir, 'gitconfig');
  fs.writeFileSync(hostileGitConfig, `[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = arw-nonexistent-gpg-binary\n[core]\n\thooksPath = ${hostileHooks.replace(/\\/g, '/')}\n`);

  // Preload script that stays quiet in the parent CLI process, but throws if NODE_OPTIONS leaks into the demo child!
  const preloadSentinel = path.join(hostileGitDir, 'preload-check.js');
  fs.writeFileSync(preloadSentinel, 'if (process.env.ARW_DEMO_HOOKS_DIR) { throw new Error("DEMO_INHERITED_NODE_OPTIONS"); }\n');

  const { scrubbedDemoEnv } = require('../src/lib/demo');
  assert.equal(scrubbedDemoEnv(tmpDir('arw-p3c-demo-env-')).NODE_OPTIONS, undefined, 'scrubbedDemoEnv must strip NODE_OPTIONS');

  const res = spawnSync(process.execPath, [CLI, 'demo', '--no-serve', '--dir', parentDir], {
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      ARW_EXECUTOR_MODULE: boomExec,
      ARW_PROJECTS_DIR: hostileProjects,
      GIT_CONFIG_GLOBAL: hostileGitConfig,
      NODE_OPTIONS: `--require=${preloadSentinel}`,
      GITHUB_TOKEN: 'ghp_HostTokenMustBeScrubbed0123456789012345',
    },
  });
  assert.equal(res.status, 0, `arw demo --no-serve failed (${res.status}): ${res.stderr}\n${res.stdout}`);
  assert.doesNotMatch(res.stdout + res.stderr, /DEMO_LOADED_HOST_EXECUTOR|HOST_HOOK_RAN|PRJ-BROKEN|DEMO_INHERITED_NODE_OPTIONS/);
  assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'must never be deleted', 'existing files in --dir must stay untouched');

  const meta = JSON.parse(res.stdout.trim());
  assert.ok(meta.demo_dir && meta.demo_dir.startsWith(parentDir) && meta.demo_dir !== parentDir, 'demo must own a dedicated child subdir');
  assert.ok(fs.existsSync(meta.runs_dir), 'isolated runs dir must exist');
  assert.equal(meta.gate_approved, false, 'REVIEW gate must stay unapproved');
  assert.ok(meta.open_findings >= 1, 'must have >=1 valid open finding');
  assert.ok(meta.duplicate_aliases >= 1, 'must have >=1 runtime duplicate cluster alias');
  assert.ok(meta.withdrawn_findings >= 1, 'must have >=1 rebuttal-withdrawn finding');
  assert.equal(meta.coverage_gaps, 1, 'must have exactly 1 intentional unverified file coverage gap (no failed jobs)');
  assert.ok(meta.pr_id, 'must report synthetic PR run id');
});

test('P3C-2b: createServer({ demoMode: true }) enforces GET allowlist, serves synthetic /api/config, and rejects ALL writes and external GETs with 403', async () => {
  const parentDir = tmpDir('arw-p3c-demo-srv-');
  const gen = spawnSync(process.execPath, [CLI, 'demo', '--no-serve', '--dir', parentDir], {
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(gen.status, 0, gen.stderr);
  const meta = JSON.parse(gen.stdout.trim());

  // Point ARW_RUNS_DIR at the isolated demo runs dir and start a demoMode server
  const prevRuns = process.env.ARW_RUNS_DIR;
  process.env.ARW_RUNS_DIR = meta.runs_dir;
  // Clear cached runs/server modules so createServer reads isolated ARW_RUNS_DIR
  for (const k of Object.keys(require.cache)) {
    if (k.includes(`${path.sep}src${path.sep}web${path.sep}`) || k.includes(`${path.sep}src${path.sep}lib${path.sep}runs.js`)) {
      delete require.cache[k];
    }
  }
  const { createServer } = require('../src/web/server');
  const server = createServer({ port: 0, demoMode: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const host = `127.0.0.1:${port}`;
  try {
    // 1. Fetch index.html & extract per-start CSRF token
    const home = await req(port, 'GET', '/', { Host: host });
    assert.equal(home.status, 200);
    const tok = home.text.match(/<meta name="arw-token" content="([^"]+)"/)[1];
    assert.ok(tok);

    // 2. Bootstrap GETs succeed with synthetic demo_mode: true and ZERO 403s
    const cfg = await req(port, 'GET', '/api/config', { Host: host });
    assert.equal(cfg.status, 200);
    assert.equal(cfg.json.demo_mode, true);

    const sys = await req(port, 'GET', '/api/system', { Host: host });
    assert.equal(sys.status, 200);
    assert.equal(sys.json.demo_mode, true);

    const setup = await req(port, 'GET', '/api/setup', { Host: host });
    assert.equal(setup.status, 200);
    assert.equal(setup.json.demo_mode, true);

    const acc = await req(port, 'GET', '/api/acceptance', { Host: host });
    assert.equal(acc.status, 200);

    const settings = await req(port, 'GET', '/api/settings', { Host: host });
    assert.equal(settings.status, 200);
    assert.equal(settings.json.demo_mode, true);
    assert.ok(Array.isArray(settings.json.models), '/api/settings must include models array');
    assert.ok(settings.json.files && typeof settings.json.files.env === 'string', '/api/settings must include files metadata');

    const watch = await req(port, 'GET', '/api/watch', { Host: host });
    assert.equal(watch.status, 200);
    assert.ok(Array.isArray(watch.json.repos), '/api/watch must include repos array');
    assert.ok(watch.json.state && typeof watch.json.state === 'object', '/api/watch must include state object');

    const evals = await req(port, 'GET', '/api/evals', { Host: host });
    assert.equal(evals.status, 200);
    assert.ok(Array.isArray(evals.json.cases) && Array.isArray(evals.json.runs), '/api/evals must include cases and runs arrays');

    const retro = await req(port, 'GET', '/api/retro', { Host: host });
    assert.equal(retro.status, 200);
    assert.ok(retro.json.totals && typeof retro.json.totals === 'object', '/api/retro must include totals object');

    const runs = await req(port, 'GET', '/api/runs', { Host: host });
    assert.equal(runs.status, 200);
    assert.equal(runs.json.prs.length, 1);

    const detail = await req(port, 'GET', `/api/prs/${encodeURIComponent(meta.pr_id)}`, { Host: host });
    assert.equal(detail.status, 200);
    assert.equal(detail.json.gate?.decision, 'NOT_RECORDED', 'demo REVIEW gate must remain unapproved');

    const prog = await req(port, 'GET', `/api/prs/${encodeURIComponent(meta.pr_id)}/progress`, { Host: host });
    assert.equal(prog.status, 200);

    // 3. External/host GETs and SSE streams MUST be blocked with 403 (deny-by-default)!
    const gh = await req(port, 'GET', '/api/github/prs?repo=demo/billing-service', { Host: host });
    assert.equal(gh.status, 403, '/api/github/prs must be blocked in demo mode');
    const sse = await req(port, 'GET', '/api/jobs/any-job-id/stream', { Host: host });
    assert.equal(sse.status, 403, '/api/jobs/:id/stream SSE must be blocked with 403 in demo mode');

    // 4. ALL non-GET write requests (publish, gate approve, new review, settings) MUST return 403 EVEN WITH VALID TOKEN!
    const writeHeaders = { Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json', 'X-ARW-Token': tok };
    for (const [method, urlPath, body] of [
      ['POST', `/api/prs/${encodeURIComponent(meta.pr_id)}/publish`, { minSeverity: 'P3' }],
      ['POST', `/api/prs/${encodeURIComponent(meta.pr_id)}/gate`, { gate: 'REVIEW', decision: 'approved', note: 'try' }],
      ['POST', '/api/reviews', { repo: 'demo/billing-service', pr: 1 }],
      ['PUT', '/api/settings/env', { changes: { ARW_WORKERS: '2' } }],
    ]) {
      const r = await req(port, method, urlPath, writeHeaders, body);
      assert.equal(r.status, 403, `${method} ${urlPath} must be rejected with 403 in demo mode`);
      assert.match(r.json?.error || '', /demo mode is read-only/i);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (prevRuns === undefined) delete process.env.ARW_RUNS_DIR;
    else process.env.ARW_RUNS_DIR = prevRuns;
  }
});
