'use strict';
// codex CLI executor. One `codex exec --json` per job; the prompt goes in on
// stdin (Windows argv limits), the final message is captured with -o, and
// token usage is read from the JSONL `turn.completed` events — never from a
// log-tail regex.
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { ensureDir, envInt, samePath } = require('./util');
const { redactSecrets } = require('./guard');
const { isUsageLimit } = require('./quota');
const { workerEnv } = require('./worker-env');
const { paymentProvider, paymentKey } = require('./payment-provider');
const { acquireRelay } = require('./proxy-relay');

function resolveCodex() {
  // CODEX_BIN: the npm package's JS entry (run with this node) or a
  // standalone codex binary (run as it is).
  if (process.env.CODEX_BIN) return /\.[cm]?js$/i.test(process.env.CODEX_BIN) ? { cmd: process.execPath, pre: [process.env.CODEX_BIN] } : { cmd: process.env.CODEX_BIN, pre: [] };
  if (process.platform === 'win32') {
    // npm installs a .cmd shim that cannot be spawned without a shell;
    // run the package's JS entry with this node instead.
    const js = path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (fs.existsSync(js)) return { cmd: process.execPath, pre: [js] };
  }
  return { cmd: 'codex', pre: [] };
}

function mcpArgs(mcpServer) {
  if (!mcpServer || !mcpServer.name || !mcpServer.command || process.env.ARW_GRAPH_MCP === 'off') return [];
  const cmd = String(mcpServer.command).replace(/\\/g, '/');
  const srvArgs = (mcpServer.args || []).map((a) => String(a).replace(/\\/g, '/'));
  return [
    '-c', `mcp_servers.${mcpServer.name}.command=${JSON.stringify(cmd)}`,
    '-c', `mcp_servers.${mcpServer.name}.args=${JSON.stringify(srvArgs)}`,
    '-c', `mcp_servers.${mcpServer.name}.default_tools_approval_mode="approve"`,
  ];
}

// Even with a custom provider, Codex can sync plugins via GitHub and contact
// ChatGPT for discovery and analytics. A blocked git child can hold stdio
// open after turn.completed. Apply these overrides on every worker launch.
const workerDefaults = [
  '-c', 'features.plugins=false', '-c', 'features.apps=false',
  '-c', 'analytics.enabled=false', '-c', 'check_for_update_on_startup=false',
  '-c', 'web_search="disabled"',
];

function codexArgs({ cwd, outFile, model, effort, sandbox, schemaFile, images = [], ephemeral, mcpServer = null, promptOnly = false }, provider = null) {
  // project_doc_max_bytes=0: never auto-load AGENTS.md from the working
  // directory — in a PR checkout that file is author-controlled and would be
  // an instruction channel into the reviewer.
  // --image takes several values: each one is followed by another option so
  // the trailing '-' (prompt on stdin) is never read as an image.
  // skills.include_instructions=false: no skill list in the developer
  // message. codex lists the checkout's .agents/skills and .codex/skills
  // there, and a PR author controls those.
  const isEphemeral = promptOnly || (ephemeral !== undefined ? Boolean(ephemeral) : process.env.ARW_SESSION_RESUME === 'off');
  const args = ['exec', ...images.flatMap((img) => ['--image', img]), '--json', '--skip-git-repo-check', ...(isEphemeral ? ['--ephemeral'] : []), '-s', sandbox, '-C', cwd, '-o', outFile, '-c', 'project_doc_max_bytes=0', '-c', 'skills.include_instructions=false'];
  args.push(...workerDefaults);
  if (promptOnly || process.env.CODEX_USE_USER_CONFIG !== '1') {
    args.push('--ignore-user-config');
    // Since codex 0.162 Windows has no default sandbox: without one, every
    // shell command is rejected ("blocked by policy") and workers silently
    // review nothing. The restricted-token sandbox still enforces read-only.
    if (process.platform === 'win32') args.push('-c', `windows.sandbox="${process.env.CODEX_WINDOWS_SANDBOX || 'unelevated'}"`);
  } else if (process.env.CODEX_PROFILE) args.push('-p', process.env.CODEX_PROFILE);
  if (model) args.push('-m', model);
  // CODEX_EFFORT=managed: the provider's own default applies (a company that
  // fixes the effort, or a server that rejects the parameter); no stage of
  // the review may send one.
  if (effort && effort !== 'managed' && process.env.CODEX_EFFORT !== 'managed') args.push('-c', `model_reasoning_effort="${effort}"`);
  if (schemaFile && require('./output-policy').nativeAllowed(model, 'codex')) args.push('--output-schema', schemaFile);
  if (promptOnly) {
    if (provider) {
      args.push('-c','model_provider="arw_payment"');
      for (const [name, value] of Object.entries({ name:'Payment BYOK', base_url:provider.base_url,
        env_key:'ARW_BYOK_API_KEY', wire_api:'responses', requires_openai_auth:false })) {
        args.push('-c', 'model_providers.arw_payment.' + name + '=' + JSON.stringify(value));
      }
    }
    // Disable shell_tool itself. unified_exec selects a shell implementation
    // and some CLI builds keep that feature enabled regardless of the flag.
    for (const feature of ['shell_tool','shell_snapshot','multi_agent','view_image',
      'browser_use','computer_use','image_generation','hooks','skill_search','skill_mcp_dependency_install',
      'goals','sleep_tool','workspace_dependencies']) {
      args.push('-c', 'features.' + feature + '=false');
    }
    args.push('-c','approval_policy="never"','-c','agents.max_depth=0','-c','mcp_servers={}');
  } else args.push(...mcpArgs(mcpServer));
  args.push('-');
  return args;
}

// Continue an existing codex thread after a timeout, stall, network drop or
// silent turn. `codex exec resume` has no `-s` flag, so read-only sandbox
// isolation is enforced explicitly via `-c sandbox_mode="..."` alongside
// `project_doc_max_bytes=0`, `skills.include_instructions=false`, and
// `windows.sandbox` on Windows.
function codexResumeArgs({ threadId, outFile, model, effort, sandbox = 'read-only', schemaFile, mcpServer = null }) {
  // Profile is an exec option, not an option of its resume subcommand.
  const profile = process.env.CODEX_USE_USER_CONFIG === '1' && process.env.CODEX_PROFILE;
  const args = [
    'exec',
    ...(profile ? ['-p', profile] : []),
    'resume',
    ...workerDefaults,
    '--json',
    '--skip-git-repo-check',
    '-o',
    outFile,
    '-c',
    'project_doc_max_bytes=0',
    '-c',
    'skills.include_instructions=false',
    '-c',
    `sandbox_mode="${sandbox}"`,
  ];
  if (process.env.CODEX_USE_USER_CONFIG !== '1') {
    args.push('--ignore-user-config');
    if (process.platform === 'win32') args.push('-c', `windows.sandbox="${process.env.CODEX_WINDOWS_SANDBOX || 'unelevated'}"`);
  }
  if (model) args.push('-m', model);
  if (effort && effort !== 'managed' && process.env.CODEX_EFFORT !== 'managed') args.push('-c', `model_reasoning_effort="${effort}"`);
  if (schemaFile && require('./output-policy').nativeAllowed(model, 'codex')) args.push('--output-schema', schemaFile);
  args.push(...mcpArgs(mcpServer));
  args.push(threadId, '-');
  return args;
}

// Delete temporary session rollout files created for a completed job's thread.
function cleanupSession(threadId, home = codexHome()) {
  if (!threadId || !/^[A-Za-z0-9_-]{8,128}$/.test(String(threadId))) return 0;
  const sessionsRoot = path.join(home, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return 0;
  let removed = 0;
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.includes(threadId)) {
        try {
          fs.unlinkSync(full);
          removed += 1;
        } catch {
          /* ignore race */
        }
      }
    }
  };
  walk(sessionsRoot);
  return removed;
}

// Workers run with their own CODEX_HOME. codex reads the global AGENTS.md
// and the personal skills from CODEX_HOME whatever project_doc_max_bytes and
// --ignore-user-config say (seen with codex 0.163: a persona prompt reached
// every worker). The private home gets the login and, when the user config is
// wanted (CODEX_USE_USER_CONFIG=1, e.g. a BYOK profile), the top-level .toml
// files; never AGENTS.md, AGENTS.override.md or skills/. No auth.json is no
// error: an API key or a BYOK provider needs no login.
function userCodexHome() {
  return process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), '.codex');
}

function codexHome() {
  return process.env.CODEX_ARW_HOME ? path.resolve(process.env.CODEX_ARW_HOME) : path.join(require('./runs').RUNS, '.codex-home');
}

// A file is copied when the private copy is missing or older: codex may
// refresh the login in the private home, and an older user file must not
// undo that.
function prepareCodexHome({ source = userCodexHome(), home = codexHome(), userConfig = process.env.CODEX_USE_USER_CONFIG === '1' } = {}) {
  ensureDir(home);
  let names = [];
  try {
    names = fs.readdirSync(source);
  } catch {
    return home;
  }
  const wanted = names.filter((n) => n === 'auth.json' || (userConfig && n.endsWith('.toml')));
  for (const name of wanted) {
    const from = path.join(source, name);
    const to = path.join(home, name);
    try {
      const src = fs.statSync(from);
      if (!src.isFile()) continue;
      if (fs.existsSync(to) && fs.statSync(to).mtimeMs >= src.mtimeMs) continue;
      const tmp = `${to}.${process.pid}.tmp`;
      fs.copyFileSync(from, tmp);
      fs.utimesSync(tmp, src.atime, src.mtime);
      fs.renameSync(tmp, to);
    } catch {
      // Another worker holds or replaced the file: the copy there serves.
    }
  }
  return home;
}

// A missing -p file can silently select the default provider. The private
// home may still contain an older copy after a rename or failed refresh.
function currentProfile(home, profile) {
  if (!/^[A-Za-z0-9_.-]+$/.test(profile)) return false;
  const name = profile + '.config.toml';
  try {
    const source = path.join(userCodexHome(), name);
    const copy = path.join(home, name);
    return fs.lstatSync(source).isFile() && fs.lstatSync(copy).isFile() &&
      fs.readFileSync(source).equals(fs.readFileSync(copy));
  } catch {
    return false;
  }
}

function classifyError(text) {
  const t = String(text || '');
  // The account's usage limit: a retry fails the same way until it resets.
  if (isUsageLimit(t)) return 'quota';
  if (!/\b429\b|rate.?limit|max_output_tokens/i.test(t) &&
      /\bcontext_(?:length_exceeded|window_exceeded|overflow)\b|maximum context length (?:is|of)|(?:input|prompt|request).{0,80}exceeds?.{0,40}context (?:window|length)|context window (?:exceeded|is full)|prompt is too long/i.test(t)) return 'context_overflow';
  // A rejected request (bad schema, bad parameter) fails identically on every
  // retry: report it as configuration, not as a flaky model.
  if (/invalid_request_error|invalid_json_schema/i.test(t) && !/rate.?limit|not supported when using/i.test(t)) return 'config';
  if (/\b429\b|rate.?limit|too many requests/i.test(t)) return 'rate_limit';
  if (/\b402\b|insufficient (balance|quota)|billing|payment required/i.test(t)) return 'billing';
  if (/\b401\b|\b403\b|unauthori[sz]ed|forbidden|not logged in|login required|not supported when using/i.test(t)) return 'auth';
  if (/\b(502|503|504)\b|econnreset|econnrefused|etimedout|enotfound|eai_again|socket hang up|stream disconnected|connection reset|network error|tls handshake|bad gateway|service unavailable|gateway timeout|reconnecting/i.test(t)) return 'network';
  return 'error';
}

function summarizeEvents(jsonl, {usageEvents=false}={}) {
  const usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
  const errors = [];
  let turns = 0;
  const observed = {started:0, completed:0, reported:0};
  let maxTurn=null;
  const missing = new Set();
  let commands = 0;
  let mcpCalls = 0;
  let threadId = null;
  for (const line of String(jsonl).split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!threadId && typeof ev.thread_id === 'string' && ev.thread_id) threadId = ev.thread_id;
    else if (!threadId && ev.thread && typeof ev.thread.id === 'string' && ev.thread.id) threadId = ev.thread.id;
    if (ev.type === 'turn.started') observed.started++;
    if (ev.type === 'turn.completed') {
      observed.completed++;
      if (ev.usage && typeof ev.usage === 'object' && !Array.isArray(ev.usage)) observed.reported++;
      for (const k of Object.keys(usage)) {
        const n = ev.usage?.[k];
        const valid = Number.isSafeInteger(n) && n >= 0 && Number.isSafeInteger(usage[k]+n);
        if (!valid) missing.add(k);
        if (usageEvents) {
          if (valid) usage[k] += n;
        } else usage[k] += Number(n) || 0;
      }
    }
    if (ev.type === 'turn.completed' && ev.usage) {
      if (Number.isSafeInteger(ev.usage.input_tokens)) maxTurn=Math.max(maxTurn||0,ev.usage.input_tokens);
      turns += 1;
    } else if (ev.type === 'turn.failed') {
      errors.push([ev.error?.code, ev.error?.message].filter(Boolean).join(' ') || 'turn failed');
    } else if (ev.type === 'error') {
      errors.push([ev.code || ev.error?.code, ev.message || ev.error?.message].filter(Boolean).join(' ') || 'error');
    } else if (ev.type === 'item.completed' && ev.item) {
      if (ev.item.type === 'command_execution') commands += 1;
      else if (ev.item.type === 'mcp_tool_call') mcpCalls += 1;
    }
  }
  // A trailing unfinished turn has no reported final usage. Keep the known
  // subtotal, but do not admit another budgeted call on that subtotal.
  if (observed.started > observed.completed) missing.add('input_tokens');
  return { ...(usageEvents ? {usage_events:observed} : {}),
    ...(process.env.ARW_CONTEXT_TELEMETRY==='observe'?{max_turn_input:maxTurn}:{}), ...(missing.size ? { missing_usage: [...missing] } : {}), usage, errors, turns, commands, mcp_calls: mcpCalls, thread_id: threadId };
}

function killTree(child) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL'); // the whole process group (codex and its children)
  } catch {
    /* already gone */
  }
}

// Returns { ok, output, exit_code, elapsed_ms, usage, turns, commands,
// error_class, error_message, model }. Never throws for model-side failures.
// Native output schemas are opt-in. Some providers cannot use tools
// with --output-schema, even when each capability works separately.
// One line of codex --json output: an error event telling the response was
// cut at max_output_tokens.
function degenerateEvent(line) {
  if (!/max_output_tokens/.test(line)) return false;
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    return false;
  }
  if (!ev || !['error', 'turn.failed'].includes(ev.type)) return false;
  const message = ev.message || (ev.error && ev.error.message) || '';
  return /max_output_tokens/.test(String(message));
}

async function runCodex(options) {
  const {prompt,images,resumeThreadId,outputSchema} = options;
  const payment = require('./payment-data').paymentRequest({prompt,images,resumeThreadId,outputSchema});
  if (!payment.paymentRestricted) return runWorker(options, payment);
  const provider = paymentProvider();
  const key = provider && paymentKey(provider);
  // Do not put checkout paths, run IDs or prior attempts in session metadata.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-worker-'));
  let byokHome, owner;
  try {
    if (provider) {
      byokHome = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-byok-home-'));
      owner = fs.lstatSync(byokHome, {bigint:true});
    }
    return await runWorker({...options,cwd,promptOnly:true,mcpServer:null,ephemeral:true}, payment, {provider,byokHome,key});
  } finally {
    // Only remove the private home created here. Never recurse into the working directory.
    if (owner) {
      const current = fs.lstatSync(byokHome, {bigint:true});
      if (!current.isDirectory() || current.dev !== owner.dev || current.ino !== owner.ino ||
          path.dirname(fs.realpathSync(byokHome)) !== fs.realpathSync(os.tmpdir())) throw Error('Payment BYOK home changed');
      fs.rmSync(byokHome, {recursive:true,force:true,maxRetries:3});
    }
    try { fs.rmdirSync(cwd); } catch (err) {
      if (err.code !== 'ENOENT') throw Error('Cannot clean up private worker directory');
    }
  }
}

async function runWorker({ prompt: rawPrompt, cwd, attemptDir, model, effort, sandbox = 'read-only', timeoutMs, outputSchema, images = [], resumeThreadId = null, onProgress = null, onCheckpoint, onRead, watchInput, stallMs = null, ephemeral, mcpServer = null, promptOnly = false }, payment, {provider,byokHome,key} = {}) {
  const isolated = payment.paymentRestricted === true;
  const privateHome = codexHome();
  const workerHome = byokHome || (isolated ? path.join(privateHome, 'payment') : privateHome);
  if (promptOnly && (resumeThreadId || mcpServer || sandbox !== 'read-only' || images.length || (!isolated && process.env.CODEX_USE_USER_CONFIG === '1'))) {
    throw Error('Source-only jobs require a fresh read-only session without custom config or tools');
  }
  if (promptOnly && (samePath(privateHome, userCodexHome()) || samePath(workerHome, userCodexHome()) ||
      ['AGENTS.md','AGENTS.override.md'].some(name => fs.existsSync(path.join(workerHome,name))))) {
    throw Error('Repository review requires a private Codex home without instructions');
  }
  if (isolated && fs.existsSync(workerHome) && (fs.lstatSync(workerHome).isSymbolicLink() ||
      fs.readdirSync(workerHome).some(name => /\.toml$/i.test(name)))) {
    throw Error('Restricted Codex home must be a private directory without user configuration');
  }
  // Codex adds its working directory to session context outside stdin.
  // Check both the supplied path and junction targets after isolation.
  const { redactPayment } = require('./payment-data');
  for (const location of new Set([cwd, path.resolve(cwd), fs.realpathSync.native(cwd)])) {
    // A label and value or groups of digits can occupy adjacent components.
    const parts = location.split(/[\\/]+/);
    if ([...parts, parts.join(' ')].some(part => redactPayment(part).redactions.length)) {
      throw Error('Payment data in worker directory');
    }
  }
  ensureDir(attemptDir);
  const { text: prompt, redactions } = redactSecrets(rawPrompt);
  const outFile = path.join(attemptDir, 'last-message.txt');
  const eventsFile = path.join(attemptDir, 'events.jsonl');
  const stderrFile = path.join(attemptDir, 'stderr.txt');
  fs.writeFileSync(path.join(attemptDir, 'prompt.txt'), prompt);
  if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
  let schemaFile = null;
  if (outputSchema && require('./output-policy').nativeAllowed(model, 'codex')) {
    schemaFile = path.join(attemptDir, 'output-schema.json');
    fs.writeFileSync(schemaFile, JSON.stringify(outputSchema));
  }
  const { cmd, pre } = resolveCodex();
  const cliArgs = resumeThreadId
    ? codexResumeArgs({ threadId: resumeThreadId, outFile, model, effort, sandbox, schemaFile, mcpServer })
    : codexArgs({ cwd, outFile, model, effort, sandbox, schemaFile, images, ephemeral, mcpServer, promptOnly }, provider);
  const args = [...pre, ...cliArgs];
  const limit = timeoutMs || envInt('CODEX_TIMEOUT_MS', 30 * 60 * 1000);
  const explicitNetStall =
    stallMs !== null && stallMs !== undefined
      ? Number(stallMs)
      : process.env.ARW_NETWORK_STALL_MS !== undefined && process.env.ARW_NETWORK_STALL_MS !== ''
        ? Number(process.env.ARW_NETWORK_STALL_MS)
        : null;
  const explicitReasonStall =
    process.env.ARW_REASONING_STALL_MS !== undefined && process.env.ARW_REASONING_STALL_MS !== ''
      ? Number(process.env.ARW_REASONING_STALL_MS)
      : null;
  const firstByteStallLimit = explicitNetStall !== null && Number.isFinite(explicitNetStall) ? explicitNetStall : 180000;
  // Preserve explicit ARW_NETWORK_STALL_MS / stallMs across both phases unless ARW_REASONING_STALL_MS is set.
  const reasoningStallLimit =
    explicitReasonStall !== null && Number.isFinite(explicitReasonStall)
      ? explicitReasonStall
      : explicitNetStall !== null && Number.isFinite(explicitNetStall)
        ? explicitNetStall
        : 600000;
  const started = Date.now();
  const home = byokHome || (isolated ? prepareCodexHome({ home: workerHome, userConfig: false }) : prepareCodexHome());
  const profile = !promptOnly && process.env.CODEX_USE_USER_CONFIG === '1' && process.env.CODEX_PROFILE;
  if (profile && !currentProfile(home, profile)) {
    return { ok: false, output: null, exit_code: null, elapsed_ms: Date.now() - started,
      ...summarizeEvents(''), model: model || null, error_class: 'config',
      error_message: 'CODEX_PROFILE requires a current <name>.config.toml in the user and private Codex homes. Check the profile name and file permissions.' };
  }
  const relay = await acquireRelay();
  const proxyExtra = relay ? { HTTP_PROXY: relay.url, HTTPS_PROXY: relay.url } : {};

  try {
    return await new Promise((resolve) => {
      const events = fs.createWriteStream(eventsFile);
      const stderr = fs.createWriteStream(stderrFile);
      let stdoutText = '';
      let stderrText = '';
      let timedOut = false;
      let stalled = false;
      let stalledAfterMs = firstByteStallLimit;
      let inReasoningPhase = false;
      let degenerate = false;
      let unexpectedItem = false;
      let liveThreadId = resumeThreadId || null;
      let liveCmds = 0;
      let liveTurns = 0;
      const env = workerEnv({ home, homeKey: 'CODEX_HOME', systemOnly:!!provider,
        extra: { RUST_LOG: provider ? 'warn' : process.env.RUST_LOG || 'warn', ...proxyExtra } });
      if (provider) env.ARW_BYOK_API_KEY = key;
      if (isolated) {
        for (const key of Object.keys(env)) if (/^CODEX_(PROFILE|USE_USER_CONFIG)$/i.test(key)) delete env[key];
      }
      const child = spawn(cmd, args, {
        cwd,
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
      const timer = limit === Infinity ? null : setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, limit);
      let stallTimer = null;
      const activeStallLimit = () => (inReasoningPhase ? reasoningStallLimit : firstByteStallLimit);
      const armStall = () => {
        if (stallTimer) clearTimeout(stallTimer);
        const ms = activeStallLimit();
        if (ms > 0) {
          stallTimer = setTimeout(() => {
            stalled = true;
            stalledAfterMs = ms;
            killTree(child);
          }, ms);
        }
      };
      armStall();
      const emitProgress = (ev) => {
        if (typeof onProgress !== 'function') return;
        try {
          onProgress(ev);
        } catch {
          /* never fail the job on a progress logger */
        }
      };
      const deepEffort = ['high', 'xhigh', 'max'].includes(String(effort || '').toLowerCase());
      const inspectLine = (line) => {
        if (!line.trim().startsWith('{')) return;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          return;
        }
        // Some Codex builds still expose helper tools. Reject any unexpected
        // item even when a plausible final JSON object has already been saved.
        if (promptOnly && String(ev.type).startsWith('item.') &&
            !['agent_message','reasoning','error'].includes(ev.item?.type)) {
          if (!unexpectedItem && child.exitCode === null) killTree(child);
          unexpectedItem = true;
          return;
        }
        if (onRead && ev.type==='item.completed' && ev.item?.type==='mcp_tool_call' &&
            ev.item.server==='arw_graph' && ev.item.tool==='arw_read_lines' &&
            ev.item.status==='completed' && !ev.item.error) onRead(ev.item.arguments?.path);
        if (onCheckpoint) {
          const data = require('./reviewer-checkpoints').event(ev);
          if (data) onCheckpoint(data);
          const batch=require('./reviewer-records').event(ev);
          if(batch) onCheckpoint({records:batch});
        }
        if (!liveThreadId && ev.type === 'thread.started' && typeof ev.thread_id === 'string' &&
            watchInput && !resumeThreadId && !ephemeral && path.resolve(home) !== userCodexHome()) {
          watchInput(require('./reviewer-usage').inputReader(home, ev.thread_id, started));
        }
        if (!liveThreadId && typeof ev.thread_id === 'string' && ev.thread_id) liveThreadId = ev.thread_id;
        else if (!liveThreadId && ev.thread && typeof ev.thread.id === 'string' && ev.thread.id) liveThreadId = ev.thread.id;
        if (!inReasoningPhase && liveThreadId && (deepEffort || resumeThreadId)) {
          inReasoningPhase = true;
          armStall();
        }
        if (ev.type === 'item.completed' && ev.item && ev.item.type === 'command_execution') {
          liveCmds += 1;
          if (!inReasoningPhase) inReasoningPhase = true;
          emitProgress({ kind: 'command', count: liveCmds, command: String(ev.item.command || '').replace(/\s+/g, ' ').trim() });
        } else if (ev.type === 'turn.completed') {
          liveTurns += 1;
          emitProgress({ kind: 'turn', turns: liveTurns, usage: ev.usage || null });
        }
      };
      let pending = '';
      child.stdout.on('data', (d) => {
        armStall();
        events.write(d);
        stdoutText += d;
        // A response cut at max_output_tokens is degenerate output (seen: endless
        // whitespace under a strict schema). codex would reconnect and repeat it
        // until the timeout, so stop now and let the runner fall back. Only
        // codex's own error events count: the repository's code can contain the
        // same words (Sentry does), and it reaches stdout inside command output.
        const lines = (pending + d).split('\n');
        pending = lines.pop();
        for (const l of lines) inspectLine(l);
        if (!degenerate && lines.some(degenerateEvent)) {
          degenerate = true;
          killTree(child);
        }
      });
      child.stderr.on('data', (d) => {
        armStall();
        stderr.write(d);
        if (stderrText.length < 200000) stderrText += d;
      });
      const finish = (exitCode, spawnError) => {
        clearTimeout(timer);
        if (stallTimer) clearTimeout(stallTimer);
        if (pending) inspectLine(pending);
        events.end();
        stderr.end();
        const summary = summarizeEvents(stdoutText, {usageEvents:promptOnly});
        const output = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : null;
        let errorClass = null;
        let errorMessage = null;
        if (unexpectedItem) {
          errorClass = 'integrity';
          errorMessage = 'Unexpected worker activity during source review';
        } else if (degenerate) {
          errorClass = 'degenerate';
          errorMessage = 'response hit max_output_tokens (degenerate output); stopped early';
        } else if (stalled) {
          errorClass = 'stall';
          errorMessage = `no output for ${stalledAfterMs} ms (network/provider stall)`;
        } else if (timedOut) {
          errorClass = 'timeout';
          errorMessage = `killed after ${limit} ms`;
        } else if (spawnError) {
          errorClass = 'spawn';
          errorMessage = spawnError.message;
        } else if (exitCode !== 0 || summary.errors.length) {
          errorMessage = summary.errors.join(' | ') || stderrText.trim().split('\n').slice(-3).join(' | ') || `exit ${exitCode}`;
          errorClass = classifyError(`${errorMessage}\n${stderrText}`);
        }
        resolve({
          ok: !errorClass && output != null,
          output: unexpectedItem ? null : output,
          exit_code: exitCode,
          elapsed_ms: Date.now() - started,
          ...(summary.max_turn_input!=null?{max_turn_input:summary.max_turn_input}:{}),
          usage: summary.usage,
          ...(summary.usage_events ? {usage_events:summary.usage_events} : {}),
          turns: summary.turns,
          missing_usage: summary.missing_usage,
          commands: summary.commands,
          mcp_calls: summary.mcp_calls || 0,
          thread_id: payment.paymentRestricted ? null : summary.thread_id || liveThreadId || null,
          error_class: errorClass,
          error_message: errorMessage,
          model: model || null,
          prompt_bytes: Buffer.byteLength(prompt),
          redactions: redactions.reduce((n, r) => n + r.count, 0),
        });
      };
      child.on('error', (err) => finish(null, err));
      child.on('close', (code) => finish(code, null));
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);
    });
  } finally {
    if (relay) await relay.release();
  }
}

// Fail fast before any real job is spent: the model must answer AND be able
// to run a read-only shell command. A worker that cannot read files still
// returns valid JSON — full of honest "cannot_determine" — so a reply alone
// proves nothing (seen after a codex upgrade removed the Windows sandbox).
async function preflight({ cwd, attemptDir, model }) {
  ensureDir(attemptDir);
  const token = `arw-canary-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const prompt = 'Use a shell command to read the file canary.txt in the working directory. Reply with exactly its first line and nothing else.';
  const canaryDir = ensureDir(path.join(attemptDir, 'canary'));
  fs.writeFileSync(path.join(canaryDir, 'canary.txt'), `${token}\n`);
  const res = await runCodex({
    prompt: require('./payment-data').restricted() ? 'Reply with exactly ' + token : prompt,
    cwd: canaryDir,
    attemptDir,
    model,
    effort: process.env.CODEX_EFFORT === 'managed' ? null : 'low',
    timeoutMs: 180000,
    ephemeral: true,
  });
  const counters={turns:res.turns,missing_usage:res.missing_usage,usage:res.usage,
    elapsed_ms:res.elapsed_ms,commands:res.commands,mcp_calls:res.mcp_calls,prompt_bytes:Buffer.byteLength(prompt)};
  if (!res.ok) return { ...counters,ok: false, error_class: res.error_class, error_message: res.error_message };
  if (!res.output.includes(token)) {
    if (require('./payment-data').restricted()) {
      return { ...counters, ok:false, error_class:'integrity', error_message:'Payment text-only preflight did not return its canary' };
    }
    return { ...counters,ok: false, error_class: 'tools', error_message: `the worker could not read a file with a shell command (replied: ${res.output.trim().slice(0, 160)}); check the codex sandbox (CODEX_WINDOWS_SANDBOX) or approval settings` };
  }
  return { ...counters,ok:true };
}

const DEFAULT_MODEL = 'gpt-6-luna';

function executorConfig() {
  const model = process.env.CODEX_MODEL || DEFAULT_MODEL;
  return {
    model,
    judgeModel: process.env.CODEX_JUDGE_MODEL || model,
    effort: process.env.CODEX_EFFORT && process.env.CODEX_EFFORT !== 'managed' ? process.env.CODEX_EFFORT : null,
  };
}

module.exports = { degenerateEvent, runCodex, preflight, summarizeEvents, classifyError, executorConfig, resolveCodex, mcpArgs, codexArgs, codexResumeArgs, cleanupSession, codexHome, prepareCodexHome, killTree, DEFAULT_MODEL };
