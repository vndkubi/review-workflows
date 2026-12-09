'use strict';
// First-run setup, shared by `arw setup`, the dashboard's setup wizard and
// the setup scripts: what this machine has, the project files, and presets
// that set the few settings that matter for a way of working.
const fs = require('node:fs');
const cp = require('node:child_process');
const settings = require('./settings');
const { fixHint } = require('./setup-hints');

// A preset writes these settings (and ARW_PRESET). leavesOut says what it
// gives up, so choosing the cheap one is an informed choice.
const PRESETS = [
  {
    id: 'fast',
    name: 'Fast and cheap',
    summary: 'One reviewer over the whole diff, low effort, at most 20 model calls.',
    leavesOut: ['no planner, seams, red team or synthesis', 'reviews stop at 20 model calls'],
    needs: [],
    values: { CODEX_EFFORT: 'low', ARW_REVIEW_MODE: 'single-agent', ARW_MAX_CALLS: '20' },
  },
  {
    id: 'thorough',
    name: 'Thorough',
    summary: 'Every wave (units, seams, red team, synthesis), high effort, at most 120 model calls.',
    leavesOut: ['reviews stop at 120 model calls (raise ARW_MAX_CALLS for very large PRs)'],
    needs: [],
    values: { CODEX_EFFORT: 'high', ARW_REVIEW_MODE: 'multi-agent', ARW_MAX_CALLS: '120' },
  },
];

// id, label, required, the doctor check name its fix hint is filed under.
const TOOLS = [
  ['node', 'Node 20+', true, 'node >= 20'],
  ['git', 'git', true, 'git'],
  ['codex', 'codex CLI', true, 'codex'],
  ['codex login', 'codex signed in', true, null],
  ['gh', 'GitHub CLI (for GitHub PRs)', false, 'gh auth'],
  ['gh auth', 'GitHub signed in', false, null],
  ['jdk', 'JDK 11+ (Java call resolution)', false, 'JDK for Java impact (javac)'],
];
const SIGN_IN = { 'codex login': 'run: codex login', 'gh auth': 'run: gh auth login (only needed for GitHub PR reviews and publishing)' };

function run(cmd, args) {
  const r = cp.spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000, windowsHide: true });
  return { ok: !r.error && r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}`.trim().split(/\r?\n/)[0] || '', missing: Boolean(r.error && r.error.code === 'ENOENT') };
}

function runAsync(cmd, args, timeout = 10000) {
  return new Promise((resolve) => {
    try {
      cp.execFile(cmd, args, { encoding: 'utf8', timeout, windowsHide: true }, (err, stdout, stderr) => {
        resolve({
          ok: !err,
          out: `${stdout || ''}${stderr || ''}`.trim().split(/\r?\n/)[0] || '',
          missing: Boolean(err && err.code === 'ENOENT'),
        });
      });
    } catch (err) {
      resolve({ ok: false, out: '', missing: Boolean(err && err.code === 'ENOENT') });
    }
  });
}

async function defaultProbeAsync(id) {
  const { resolveCodex } = require('./codex');
  const codex = (args) => {
    const { cmd, pre } = resolveCodex();
    return runAsync(cmd, [...pre, ...args]);
  };
  switch (id) {
    case 'node':
    case 'jdk':
      return defaultProbe(id);
    case 'git': {
      const r = await runAsync('git', ['--version']);
      return { ok: r.ok, detail: r.ok ? r.out : 'not found' };
    }
    case 'codex': {
      const r = await codex(['--version']);
      return { ok: r.ok, detail: r.ok ? r.out : 'not found' };
    }
    case 'codex login': {
      const r = await codex(['login', 'status']);
      return { ok: r.ok, detail: r.ok ? r.out : 'not signed in' };
    }
    case 'gh': {
      const r = await runAsync('gh', ['--version']);
      return { ok: r.ok, detail: r.ok ? r.out : 'not found' };
    }
    case 'gh auth': {
      const r = await runAsync('gh', ['auth', 'status']);
      return { ok: r.ok, detail: r.ok ? 'signed in' : 'not signed in' };
    }
    default:
      return { ok: false, detail: 'unknown check' };
  }
}

// { ok, detail } for one tool on this machine.
function defaultProbe(id) {
  const { resolveCodex } = require('./codex');
  const codex = (args) => {
    const { cmd, pre } = resolveCodex();
    return run(cmd, [...pre, ...args]);
  };
  switch (id) {
    case 'node': {
      const major = Number(process.versions.node.split('.')[0]);
      return { ok: major >= 20, detail: process.version };
    }
    case 'git': {
      const r = run('git', ['--version']);
      return { ok: r.ok, detail: r.ok ? r.out : 'not found' };
    }
    case 'codex': {
      const r = codex(['--version']);
      return { ok: r.ok, detail: r.ok ? r.out : 'not found' };
    }
    case 'codex login': {
      const r = codex(['login', 'status']);
      return { ok: r.ok, detail: r.ok ? r.out : 'not signed in' };
    }
    case 'gh': {
      const r = run('gh', ['--version']);
      return { ok: r.ok, detail: r.ok ? r.out : 'not found' };
    }
    case 'gh auth': {
      const r = run('gh', ['auth', 'status']);
      return { ok: r.ok, detail: r.ok ? 'signed in' : 'not signed in' };
    }
    case 'jdk': {
      const ji = require('./java-ast').javaInfo();
      const ok = Boolean(ji.version >= 11 && ji.compiler);
      let detail = ji.version ? `Java ${ji.version}${ji.compiler ? '' : ' (no javac: a JRE?)'}` : 'not found';
      if (ok && !process.env.ARW_JAVA_HOME) {
        const extra = [...new Set(require('./host-env').findJdks().map((j) => j.version).filter((v) => v > ji.version))];
        if (extra.length) detail += ` (auto-pick available: Java ${extra.join(', ')})`;
      }
      return { ok, detail };
    }
    default:
      return { ok: false, detail: 'unknown check' };
  }
}

// { items: [{ id, label, required, ok, detail, fix }], ready } — ready when
// every required tool is there.
function checkEnvironment({ probe = defaultProbe, platform = process.platform } = {}) {
  const items = TOOLS.map(([id, label, required, hintName]) => {
    const r = probe(id);
    const fix = r.ok ? null : r.fix || SIGN_IN[id] || (hintName && fixHint(hintName, platform)) || null;
    return { id, label, required, ok: Boolean(r.ok), detail: r.detail || '', fix };
  });
  return { items, ready: items.every((i) => !i.required || i.ok) };
}

async function checkEnvironmentAsync({ probe = defaultProbeAsync, platform = process.platform } = {}) {
  const items = await Promise.all(TOOLS.map(async ([id, label, required, hintName]) => {
    const r = await probe(id);
    const fix = r.ok ? null : r.fix || SIGN_IN[id] || (hintName && fixHint(hintName, platform)) || null;
    return { id, label, required, ok: Boolean(r.ok), detail: r.detail || '', fix };
  }));
  return { items, ready: items.every((i) => !i.required || i.ok) };
}

function projectState() {
  const { env } = settings.files();
  const preset = (settings.readEnvSettings().find((e) => e.key === 'ARW_PRESET') || {}).value || null;
  return { env: fs.existsSync(env), repos: Object.keys(settings.readRepos()).length, preset: preset || null };
}

// The project files a first run needs; existing ones are left as they are.
function init() {
  const { env, repos } = settings.files();
  const created = [];
  if (!fs.existsSync(env)) {
    fs.writeFileSync(env, '# arw settings, created by arw setup. Edit here or in the dashboard (Settings).\n');
    created.push('.env');
  }
  if (!fs.existsSync(repos)) {
    fs.writeFileSync(repos, `${JSON.stringify({ repos: {} }, null, 2)}\n`);
    created.push('repos.json');
  }
  return { created };
}

function applyPreset(id, { probe = defaultProbe, force = false } = {}) {
  const preset = PRESETS.find((p) => p.id === id);
  if (!preset) throw Object.assign(new Error(`unknown preset "${id}": one of ${PRESETS.map((p) => p.id).join(', ')}`), { status: 400 });
  if (!force) {
    const missing = preset.needs.map((need) => [need, probe(need)]).filter(([, r]) => !r.ok);
    if (missing.length) {
      const why = missing.map(([need, r]) => `${need} (${r.detail || 'missing'})`).join(', ');
      throw Object.assign(new Error(`${preset.name} needs ${why}: install it first, or apply anyway`), { status: 409, missing: missing.map(([need]) => need) });
    }
  }
  const r = settings.writeEnvSettings({ ...preset.values, ARW_PRESET: id });
  return { preset: id, updated: r.updated };
}

// Review options from settings when the command line does not set them.
function reviewDefaults(args, env = process.env) {
  return {
    singleAgent: Boolean(args.singleAgent) || env.ARW_REVIEW_MODE === 'single-agent',
    freeReview: !args.singleAgent && (Boolean(args.freeReview) || env.ARW_REVIEW_MODE === 'free-review'),
  };
}

module.exports = { PRESETS, TOOLS, checkEnvironment, checkEnvironmentAsync, defaultProbe, defaultProbeAsync, projectState, init, applyPreset, reviewDefaults };
