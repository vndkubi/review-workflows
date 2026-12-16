'use strict';
// Zero-model, isolated `arw demo` launcher.
// Spawns `src/lib/demo-runner.js` in a child process with a strictly scrubbed
// allowlist environment so real ARW_RUNS_DIR, ARW_PROJECTS_DIR, credentials,
// host Git config/hooks, NODE_OPTIONS, and ARW_EXECUTOR_MODULE are never loaded.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { parseArgs } = require('./util');

const ALLOWED_SYSTEM_ENV = [
  'PATH', 'Path', 'PATHEXT', 'COMSPEC', 'ComSpec', 'SYSTEMROOT', 'SystemRoot',
  'WINDIR', 'windir', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE',
  'HOMEDRIVE', 'HOMEPATH', 'LANG', 'LC_ALL', 'TERM',
];

function scrubbedDemoEnv(demoDir) {
  const env = {};
  for (const k of ALLOWED_SYSTEM_ENV) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  const runsDir = path.join(demoDir, 'runs');
  const wtDir = path.join(demoDir, 'wt');
  const evalDir = path.join(demoDir, 'evals');
  const projectsDir = path.join(demoDir, 'projects');
  const emptyHooksDir = path.join(demoDir, 'empty-hooks');
  const gitConfigFile = path.join(demoDir, 'gitconfig');
  const reposFile = path.join(demoDir, 'repos.json');
  const envFile = path.join(demoDir, '.env');

  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });
  fs.mkdirSync(evalDir, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(emptyHooksDir, { recursive: true });
  fs.writeFileSync(gitConfigFile, '[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n', 'utf8');
  fs.writeFileSync(reposFile, JSON.stringify({ repos: {} }, null, 2) + '\n', 'utf8');
  fs.writeFileSync(envFile, '# isolated arw demo environment\n', 'utf8');

  return {
    ...env,
    ARW_RUNS_DIR: runsDir,
    ARW_WT_DIR: wtDir,
    ARW_EVAL_DIR: evalDir,
    ARW_PROJECTS_DIR: projectsDir,
    ARW_REPOS_FILE: reposFile,
    ARW_ENV_FILE: envFile,
    ARW_DEMO_HOOKS_DIR: emptyHooksDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitConfigFile,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    ARW_STATIC: 'off',
    ARW_PLAIN_REVIEW: 'off',
    ARW_HUNT_LENSES: '0',
    ARW_GRAPH_PLANNER: 'off',
    ARW_SKIP_SYNTHESIS: 'off',
    ARW_EVIDENCE_LINKS: 'off',
    ARW_SMALL_PR: 'off',
    ARW_WATCH: 'off',
    ARW_AUTO_APPROVE_SPEC: '0',
    CODEX_OUTPUT_SCHEMA: '0',
    ARW_PACKET_COMPLETION: 'targeted',
  };
}

function createOwnedDemoDir(parentOpt) {
  const base = parentOpt ? path.resolve(String(parentOpt)) : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const suffix = `arw-demo-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const owned = path.join(base, suffix);
  fs.mkdirSync(owned);
  return owned;
}

function runDemoCli(argv = []) {
  const args = parseArgs(argv, ['noServe', 'noOpen']);
  const ownedDir = createOwnedDemoDir(args.dir || null);
  const env = scrubbedDemoEnv(ownedDir);
  const runnerPath = path.join(__dirname, 'demo-runner.js');
  const childArgs = [runnerPath, '--demo-dir', ownedDir];
  if (args.noServe) childArgs.push('--no-serve');
  if (args.noOpen) childArgs.push('--no-open');
  if (args.port != null) childArgs.push('--port', String(args.port));

  // When serving interactively, clean up ONLY the owned demo subdirectory AFTER the child exits.
  // Retryable if an initial unlink races with Windows handle release.
  let cleaned = false;
  const cleanupOwned = () => {
    if (cleaned || args.noServe) return;
    try {
      if (fs.existsSync(ownedDir)) fs.rmSync(ownedDir, { recursive: true, force: true });
      if (!fs.existsSync(ownedDir)) cleaned = true;
    } catch {
      /* leave cleaned=false so process exit handler can retry once handles close */
    }
  };

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, childArgs, { env, stdio: 'inherit', windowsHide: false });
    const forward = (sig) => {
      try { child.kill(sig); } catch { /* ignore */ }
    };
    const onSigInt = () => forward('SIGINT');
    const onSigTerm = () => forward('SIGTERM');
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
    process.once('exit', cleanupOwned);

    const detach = () => {
      process.removeListener('SIGINT', onSigInt);
      process.removeListener('SIGTERM', onSigTerm);
    };
    child.on('error', (err) => {
      detach();
      cleanupOwned();
      reject(err);
    });
    child.on('exit', (code) => {
      detach();
      cleanupOwned();
      resolve(code == null ? 1 : code);
    });
  });
}

module.exports = { runDemoCli, createOwnedDemoDir, scrubbedDemoEnv };
