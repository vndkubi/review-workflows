'use strict';
// Setting up a new machine: the setup scripts parse, `arw doctor` says how to
// fix what is missing on this OS, and a standalone codex binary can be used.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { fixHint } = require('../src/lib/setup-hints');
const { resolveCodex } = require('../src/lib/codex');

const ROOT = path.join(__dirname, '..');

test('setup accepts supported stable Node lines until their UTC retirement date', () => {
  const { supportsNode } = require('../src/lib/node-support');
  for (const version of ['20.19.0', '21.0.0', '23.1.0', '25.0.0', '26.0.0-rc.1', '27.0.0', '28.0.0']) {
    assert.equal(supportsNode(version, '2026-12-29'), false, version);
  }
  for (const [major, year] of [[22, 2027], [24, 2028], [26, 2029]]) {
    assert.equal(supportsNode(major + '.1.0', year + '-04-29'), true);
    assert.equal(supportsNode(major + '.1.0', year + '-04-30'), false);
  }
  assert.equal(require('../package.json').engines.node, '22.x || 24.x || 26.x');
});

test('unsupported Node stops setup and doctor before loading providers or writing configuration', () => {
  const preload = path.join(tmpDir(), 'node20.cjs');
  fs.writeFileSync(preload, "Object.defineProperty(process.versions, 'node', {value: '20.19.0'});");
  for (const cmd of ['setup', 'doctor']) {
    const result = spawnSync(process.execPath, ['--require', preload, path.join(ROOT, 'src/cli/arw.js'), cmd], {
      encoding: 'utf8', cwd: path.dirname(preload),
      env: { ...process.env, ARW_EXECUTOR_MODULE: path.join(path.dirname(preload), 'never-load.cjs') },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Unsupported Node.js 20\.19\.0/);
  }
});

test('doctor hints name the install command for the platform', () => {
  assert.match(fixHint('node LTS', 'win32'), /winget install OpenJS\.NodeJS\.LTS/);
  assert.match(fixHint('node LTS', 'darwin'), /brew install node/);
  assert.match(fixHint('git', 'linux'), /apt install git|your package manager/);
  assert.match(fixHint('gh auth', 'win32'), /winget install GitHub\.cli[\s\S]*gh auth login/);
  assert.match(fixHint('codex', 'darwin'), /npm i -g @openai\/codex[\s\S]*codex login/);
  const jdk = fixHint('JDK for Java impact (javac)', 'linux');
  assert.match(jdk, /openjdk-17-jdk/);
  assert.match(jdk, /ARW_JAVA_AST=off/, 'Java is optional and the hint says how to do without');
  assert.match(fixHint('config/repos.json', 'win32'), /project onboard/);
  assert.match(fixHint('codex preflight (model gpt-x)', 'win32'), /CODEX_MODEL/);
  assert.equal(fixHint('something new', 'win32'), null);
  // Every hint points a Windows user at the one-step setup.
  assert.match(fixHint('git', 'win32'), /scripts[\\/]setup\.ps1/);
  assert.match(fixHint('git', 'darwin'), /scripts\/setup\.sh/);
  assert.doesNotMatch(fixHint('Jira (REST)', 'win32'), /setup/, 'the setup scripts install tools; they do not configure Jira');
});

test('CODEX_BIN can be a standalone codex binary, not only the npm JS entry', () => {
  const saved = process.env.CODEX_BIN;
  try {
    process.env.CODEX_BIN = path.join('C:', 'tools', 'codex.exe');
    assert.deepEqual(resolveCodex(), { cmd: process.env.CODEX_BIN, pre: [] });
    process.env.CODEX_BIN = path.join('npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    assert.deepEqual(resolveCodex(), { cmd: process.execPath, pre: [process.env.CODEX_BIN] });
  } finally {
    if (saved === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = saved;
  }
});

test('the setup scripts parse', { skip: false }, (t) => {
  const sh = spawnSync('bash', ['-n', path.join(ROOT, 'scripts', 'setup.sh')], { encoding: 'utf8' });
  // Windows' WSL bash stub exists even with no distro installed and fails before running anything.
  if (sh.error || /WSL .*execvpe\(\/bin\/bash\) failed/.test(sh.stderr || '')) t.diagnostic('bash not available: setup.sh not checked');
  else assert.equal(sh.status, 0, sh.stderr);
  if (process.platform === 'win32') {
    const file = path.join(ROOT, 'scripts', 'setup.ps1').replace(/'/g, "''");
    const ps = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file}', [ref]$null, [ref]$e); if ($e.Count) { $e | ForEach-Object { $_.Message }; exit 1 }`], { encoding: 'utf8' });
    assert.equal(ps.status, 0, ps.stdout + ps.stderr);
  }
});

// ---------- essentials, presets and the shared setup core ----------
const fs = require('node:fs');
const { tmpDir } = require('./helpers');

function withFiles(fn) {
  const dir = tmpDir('arw-setup-');
  const saved = { env: process.env.ARW_ENV_FILE, repos: process.env.ARW_REPOS_FILE };
  process.env.ARW_ENV_FILE = path.join(dir, '.env');
  process.env.ARW_REPOS_FILE = path.join(dir, 'repos.json');
  const restore = () => {
    for (const [k, v] of [['ARW_ENV_FILE', saved.env], ['ARW_REPOS_FILE', saved.repos]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const k of ['ARW_PRESET', 'CODEX_EFFORT', 'ARW_MAX_CALLS', 'ARW_REVIEW_MODE', 'ARW_JAVA_AST', 'ARW_WORKERS']) delete process.env[k];
  };
  return Promise.resolve().then(() => fn(dir)).finally(restore);
}

const allOk = { node: true, git: true, codex: true, 'codex login': true, gh: true, 'gh auth': true, jdk: true };
const probeWith = (ok) => (id) => ({ ok: Boolean(ok[id]), detail: ok[id] ? `${id} fine` : `${id} missing` });

test('six essential settings (plus repositories) are flagged; everything else is advanced', () => {
  const settings = require('../src/lib/settings');
  assert.deepEqual(settings.ESSENTIAL_KEYS, ['CODEX_MODEL', 'CODEX_EFFORT', 'ARW_OUTPUT_LANGUAGE', 'ARW_WORKERS', 'ARW_MAX_CALLS', 'ARW_PR_INTENT']);
  const rows = settings.readEnvSettings();
  for (const key of settings.ESSENTIAL_KEYS) assert.equal(rows.find((r) => r.key === key).essential, true, key);
  assert.equal(rows.filter((r) => r.essential).length, 6);
});

test('presets: fast and thorough, with valid values, what they leave out and what they need', async () => {
  const { PRESETS } = require('../src/lib/setup');
  const settings = require('../src/lib/settings');
  assert.deepEqual(PRESETS.map((p) => p.id), ['fast', 'thorough']);
  for (const p of PRESETS) {
    assert.ok(p.name && p.summary && Array.isArray(p.leavesOut) && Array.isArray(p.needs), p.id);
    await withFiles(() => assert.doesNotThrow(() => settings.writeEnvSettings(p.values), p.id));
  }
  const fast = PRESETS.find((p) => p.id === 'fast');
  assert.equal(fast.values.ARW_REVIEW_MODE, 'single-agent');
  assert.deepEqual(PRESETS.find((p) => p.id === 'thorough').needs, []);
});

test('applying a preset writes its settings and its name; unknown preset throws', async () => {
  const { applyPreset } = require('../src/lib/setup');
  const settings = require('../src/lib/settings');
  await withFiles(() => {
    const r = applyPreset('fast', { probe: probeWith(allOk) });
    assert.deepEqual(r.preset, 'fast');
    const env = Object.fromEntries(settings.readEnvSettings().map((e) => [e.key, e.value]));
    assert.deepEqual([env.ARW_PRESET, env.ARW_REVIEW_MODE, env.CODEX_EFFORT], ['fast', 'single-agent', 'low']);
    const th = applyPreset('thorough', { probe: probeWith({ ...allOk, jdk: false }) });
    assert.equal(th.preset, 'thorough');
    assert.throws(() => applyPreset('nope', { probe: probeWith(allOk) }), /unknown preset/);
  });
});

test('the environment check lists each tool, says which are required and how to fix what is missing', () => {
  const { checkEnvironment } = require('../src/lib/setup');
  const r = checkEnvironment({ probe: probeWith({ ...allOk, codex: false, 'codex login': false, jdk: false }), platform: 'win32' });
  const byId = Object.fromEntries(r.items.map((i) => [i.id, i]));
  assert.deepEqual(Object.keys(byId), ['node', 'git', 'codex', 'codex login', 'gh', 'gh auth', 'jdk']);
  assert.equal(r.ready, false, 'codex is required');
  assert.equal(byId.codex.required, true);
  assert.match(byId.codex.fix, /npm i -g @openai\/codex/);
  assert.equal(byId.jdk.required, false);
  assert.match(byId.jdk.fix, /Temurin/);
  assert.equal(byId.git.fix, null, 'nothing to fix');
  assert.equal(checkEnvironment({ probe: probeWith(allOk) }).ready, true);
});

test('checkEnvironmentAsync runs probes in parallel and matches checkEnvironment', async () => {
  const { checkEnvironment, checkEnvironmentAsync } = require('../src/lib/setup');
  let active = 0;
  let peak = 0;
  const asyncProbe = async (id) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 25));
    active -= 1;
    return probeWith({ ...allOk, codex: false, jdk: false })(id);
  };
  const syncRes = checkEnvironment({ probe: probeWith({ ...allOk, codex: false, jdk: false }), platform: 'win32' });
  const asyncRes = await checkEnvironmentAsync({ probe: asyncProbe, platform: 'win32' });
  assert.deepEqual(asyncRes, syncRes);
  assert.ok(peak >= 2, `probes ran in parallel (peak concurrency ${peak})`);
});

test('init creates .env and an empty repos.json once, never overwriting them', async () => {
  const { init, projectState } = require('../src/lib/setup');
  await withFiles((dir) => {
    assert.deepEqual(projectState(), { env: false, repos: 0, preset: null });
    assert.deepEqual(init().created, ['.env', 'repos.json']);
    assert.match(fs.readFileSync(path.join(dir, '.env'), 'utf8'), /arw setup/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'repos.json'), 'utf8')), { repos: {} });
    fs.writeFileSync(path.join(dir, '.env'), 'ARW_WORKERS=2\n');
    assert.deepEqual(init().created, []);
    assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'ARW_WORKERS=2\n');
  });
});

test('review defaults come from settings; flags given on the command line still apply', () => {
  const { reviewDefaults } = require('../src/lib/setup');
  assert.deepEqual(reviewDefaults({}, {}), { singleAgent: false, freeReview: false });
  assert.deepEqual(reviewDefaults({}, { ARW_REVIEW_MODE: 'single-agent' }), { singleAgent: true, freeReview: false });
  assert.deepEqual(reviewDefaults({ singleAgent: true }, {}), { singleAgent: true, freeReview: false });
});

test('arw setup: --check reports and changes nothing; --preset applies one', async () => {
  await withFiles((dir) => {
    // A stand-in codex that is installed and signed in: CI runners have no codex,
    // and a missing required tool makes setup exit 1 (checked below).
    const codex = path.join(dir, 'codex-ok.js');
    fs.writeFileSync(codex, "console.log(process.argv[2] === 'login' ? 'Logged in' : 'codex-cli 0.0.0');\n");
    const env = { ...process.env, CODEX_BIN: codex, ARW_ENV_FILE: path.join(dir, '.env'), ARW_REPOS_FILE: path.join(dir, 'repos.json') };
    const check = spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli', 'arw.js'), 'setup', '--check'], { encoding: 'utf8', env, timeout: 120000 });
    assert.ifError(check.error);
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /Offline checks\s+READY\b/i);
    assert.match(check.stdout, /Model review\s+READY\b/i);
    assert.match(check.stdout, /arw demo/i);
    assert.match(check.stdout, /arw check --offline/i);
    assert.match(check.stdout, /Presets/);
    assert.match(check.stdout, /fast .*Fast/);
    assert.ok(!fs.existsSync(path.join(dir, '.env')), '--check writes nothing');
    const apply = spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli', 'arw.js'), 'setup', '--preset', 'fast'], { encoding: 'utf8', env, timeout: 120000 });
    assert.equal(apply.status, 0, apply.stdout + apply.stderr);
    assert.match(fs.readFileSync(path.join(dir, '.env'), 'utf8'), /ARW_PRESET=fast/);
    assert.ok(fs.existsSync(path.join(dir, 'repos.json')));
    // Without codex the preset is still applied, but setup reports it and exits 1.
    const missing = path.join(dir, 'codex-missing.js');
    fs.writeFileSync(missing, 'process.exit(1);\n');
    const noCodex = spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli', 'arw.js'), 'setup', '--preset', 'thorough', '--force'], { encoding: 'utf8', env: { ...env, CODEX_BIN: missing }, timeout: 120000 });
    assert.equal(noCodex.status, 1, noCodex.stdout + noCodex.stderr);
    assert.match(noCodex.stdout, /MISS codex CLI/);
    assert.match(fs.readFileSync(path.join(dir, '.env'), 'utf8'), /ARW_PRESET=thorough/);
  });
});

// A BYOK codex setup has no login: `codex login status` says "Not logged in"
// (seen with codex 0.166 and only a provider in config.toml), so setup must
// not call it missing, and must say when workers would not load the provider.
test('codex sign-in: a subscription login, or a BYOK provider the workers load', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const { codexAuthState } = require('../src/lib/setup');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-codex-home-'));
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-codex-empty-'));
  try {
    fs.writeFileSync(path.join(home, 'config.toml'), 'model_provider = "corp"\n\n[model_providers.corp]\nname = "Corp"\nbase_url = "https://llm.example.com/v1"\nenv_key = "CORP_API_KEY"\nwire_api = "responses"\n');

    const login = codexAuthState({ loginOk: true, loginOut: 'Logged in using ChatGPT', home, env: {} });
    assert.deepEqual([login.ok, login.detail], [true, 'Logged in using ChatGPT']);

    const notLoaded = codexAuthState({ loginOk: false, home, env: { CORP_API_KEY: 'sk-secret-1' } });
    assert.equal(notLoaded.ok, false);
    assert.match(notLoaded.detail, /workers do not load it/);
    assert.match(notLoaded.fix, /CODEX_USE_USER_CONFIG=1/);

    const isolated = codexAuthState({ home, env: { ARW_PAYMENT_DATA: 'restricted', CODEX_USE_USER_CONFIG: '1', CORP_API_KEY: 'fixture' } });
    assert.equal(isolated.ok, false);
    assert.match(isolated.detail, /ignore Codex user profiles/);
    assert.doesNotMatch(isolated.fix, /CODEX_USE_USER_CONFIG=1/);

    const noKey = codexAuthState({ loginOk: false, home, env: { CODEX_USE_USER_CONFIG: '1' } });
    assert.equal(noKey.ok, false);
    assert.match(noKey.detail, /CORP_API_KEY/);
    assert.match(noKey.fix, /CORP_API_KEY/);

    const byok = codexAuthState({ loginOk: false, home, env: { CODEX_USE_USER_CONFIG: '1', CORP_API_KEY: 'sk-secret-1' } });
    assert.equal(byok.ok, true);
    assert.match(byok.detail, /BYOK/);
    assert.doesNotMatch(JSON.stringify(byok), /sk-secret-1/, 'a key value is never shown');

    const none = codexAuthState({ loginOk: false, home: empty, env: {} });
    assert.equal(none.ok, false);
    assert.match(none.fix, /codex login/);
    assert.match(none.fix, /BYOK/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(empty, { recursive: true, force: true });
  }
});
