'use strict';
// Reproduction: a model proposes a test for a blocking finding; the harness
// writes it into a separate worktree, runs it twice on the reviewed head and
// once with the finding's fix applied, and judges from JUnit XML. Only an
// executed, repeated assertion failure makes a finding CONFIRMED (L3).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { sha256, writeJsonAtomic, readJson, readJsonIfExists, nowIso, ensureDir, envInt } = require('./util');
const git = require('./git');
const { loadContext, verifyContext, revisionDir, readInput } = require('./freeze');
const { validateAgainst, outputSchema } = require('./schema');
const { collapse } = require('./validate');
const confine = require('./confine');

const FINAL = new Set(['RED_PROVEN', 'GREEN_NOT_PROVEN', 'FLAKY', 'INCONCLUSIVE', 'ENVIRONMENT_BLOCKED']);
// With retry, a reproduction that never got to run its test is tried again
// (after the environment was fixed); a decided one is kept.
const RETRYABLE = new Set(['INCONCLUSIVE', 'ENVIRONMENT_BLOCKED']);
function reproDone(prior, { retry = false } = {}) {
  if (!prior || !FINAL.has(prior.status)) return false;
  return !(retry && RETRYABLE.has(prior.status));
}

// ---------- toolchains ----------
// Java: the nearest build file from the test's directory up to the worktree
// root (metasfresh keeps its pom under backend/).
function detectToolchain(dir, language, testPath = null) {
  if (language === 'java') {
    const hostEnv = require('./host-env');
    const root = path.resolve(dir);
    let d = testPath ? path.dirname(path.resolve(root, String(testPath))) : root;
    if (d !== root && !d.startsWith(root + path.sep)) d = root;
    for (;; d = path.dirname(d)) {
      if (hostEnv.hasBuildFile('maven', d)) return 'maven';
      if (hostEnv.hasBuildFile('gradle', d) || fs.existsSync(path.join(d, 'gradlew'))) return 'gradle';
      if (d === root) return null;
    }
  }
  if (language === 'python') return 'pytest';
  return null;
}

function javaClass(selector) {
  return selector.split('#')[0];
}

// The Python that has pytest: ARW_PYTHON, else the first of python, python3,
// py (Windows launcher) that can import it. On some machines `python` is
// another tool's virtualenv without pytest.
let pythonCache = null;
function pythonCommand() {
  if (process.env.ARW_PYTHON) return process.env.ARW_PYTHON;
  if (pythonCache) return pythonCache;
  for (const cand of ['python', 'python3', 'py']) {
    try {
      execFileSync(cand, ['-c', 'import pytest'], { stdio: 'ignore', timeout: 20000, windowsHide: true });
      pythonCache = cand;
      return cand;
    } catch {
      /* next */
    }
  }
  pythonCache = 'python';
  return pythonCache;
}

// Inside the sandbox the command runs in a Linux image: its python and the
// POSIX Gradle wrapper, whatever the host is.
function sandboxPython() {
  return require('./sandbox').enabled() ? process.env.ARW_PYTHON || 'python' : pythonCommand();
}

function gradleWrapper() {
  return process.platform === 'win32' && !require('./sandbox').enabled() ? 'gradlew.bat' : './gradlew';
}

// The runner for PR code: with ARW_SANDBOX=bootstrap the review's prepared
// environment (runDir/sandbox-env.json; blocked when there is none), with
// ARW_SANDBOX=docker a container, else the host shell.
// fallback: false keeps PR code off the host when the sandbox is down. Only
// repro falls back: it prepares the host and runs the head offline.
const HOST_CODE_BLOCKED = 'host code execution is disabled: set ARW_ALLOW_HOST_CODE=1 to run PR code on this host (ARW_SANDBOX=off or a sandbox fallback)';

function hostCodeAllowed() {
  return process.env.ARW_ALLOW_HOST_CODE === '1';
}

function blockedHostRunner() {
  return Promise.resolve({ exit_code: null, spawn_error: HOST_CODE_BLOCKED, elapsed_ms: 0 });
}

function hostRunner(requireHostConsent = true) {
  return !requireHostConsent || hostCodeAllowed() ? shellRunner : blockedHostRunner;
}

function defaultRunner(runDir = null, log = () => {}, { fallback = true, requireHostConsent = true } = {}) {
  const sandbox = require('./sandbox');
  const choice = fallback ? require('./host-env').runnerChoice({ mode: sandbox.mode(), daemonError: sandbox.mode() === 'host' ? null : sandbox.daemonError() }) : null;
  if (choice === 'host' && sandbox.mode() !== 'host') {
    log(hostCodeAllowed()
      ? `repro: the ${sandbox.mode()} sandbox is unavailable (${sandbox.daemonError()}); running on the host (ARW_SANDBOX_FALLBACK=off to refuse)`
      : `repro: the ${sandbox.mode()} sandbox is unavailable (${sandbox.daemonError()}); host execution is disabled (set ARW_ALLOW_HOST_CODE=1 to allow it)`);
    return hostRunner(requireHostConsent);
  }
  if (sandbox.mode() === 'bootstrap') {
    const b = require('./bootstrap');
    return b.environmentRunner(runDir ? b.loadReviewEnvironment(runDir) : null);
  }
  return sandbox.enabled() ? sandbox.dockerRunner : hostRunner(requireHostConsent);
}

// What may be put into a shell command line from a test: a path or a
// selector, never shell syntax (; & | $ ` quotes spaces < > globs), never
// an option (leading -). Commands run through a shell (sh -c, cmd.exe).
const SHELL_SAFE = /^[A-Za-z0-9_][A-Za-z0-9_./#:-]*$/;

function assertShellSafe(values) {
  for (const [name, v] of Object.entries(values)) {
    if (v != null && v !== '' && !SHELL_SAFE.test(String(v))) throw new Error(`unsafe ${name} for a shell command: ${JSON.stringify(v)}`);
  }
}

// The build module a test belongs to: the nearest directory above it, inside
// the worktree, with a build file. Maven and Gradle write a module's reports
// under that module, even when the build runs from the root.
function moduleDir(toolchain, wt, testPath) {
  const root = path.resolve(wt);
  let dir = path.dirname(path.resolve(root, String(testPath || '')));
  if (dir !== root && !dir.startsWith(root + path.sep)) return root;
  for (; dir !== root && dir.startsWith(root + path.sep); dir = path.dirname(dir)) {
    if (require('./host-env').hasBuildFile(toolchain, dir)) return dir;
  }
  return root;
}

// The test's module as a relative "/"-separated path, or null at the root.
function moduleOf(toolchain, wt, testPath) {
  const rel = path.relative(path.resolve(wt), moduleDir(toolchain, wt, testPath));
  return rel ? rel.split(path.sep).join('/') : null;
}

// Returns { command, junit: absolute JUnit XML path }. A test in a module is
// run in that module (and what it depends on), not the whole build.
function commandFor(toolchain, test, wt, override, { offline: forceOffline = false, tool = null, standalone = false } = {}) {
  const cls = test.language === 'java' ? javaClass(test.selector) : null;
  const simple = cls ? cls.split('.').pop() : null;
  // Validation already allows only plain values; checked again here, where
  // model text meets the shell.
  assertShellSafe({ selector: test.selector, path: test.path, class: cls });
  const junitPytest = path.join(wt, '.arw-junit.xml');
  // A custom command without a known toolchain must write JUnit XML to {junit}.
  const mod = moduleDir(toolchain, wt, test.path);
  const junit = { maven: path.join(mod, 'target', 'surefire-reports', `TEST-${cls}.xml`), gradle: path.join(mod, 'build', 'test-results', 'test', `TEST-${cls}.xml`), pytest: junitPytest }[toolchain] || junitPytest;
  if (override) {
    // The report is read where the command was told to write it ({junit});
    // without {junit}, from the toolchain's usual place.
    return {
      command: override.replace(/\{selector\}/g, test.selector).replace(/\{class\}/g, cls || '').replace(/\{simple\}/g, simple || '').replace(/\{path\}/g, test.path).replace(/\{junit\}/g, junitPytest),
      junit: override.includes('{junit}') ? junitPytest : junit,
    };
  }
  // A program and its arguments: the sandbox runs it without a shell; the
  // host shell gets the same words joined (each one is shell-safe).
  const off = forceOffline || process.env.REPRO_MAVEN_OFFLINE === '1';
  const offline = off ? ['-o'] : [];
  const module = moduleOf(toolchain, wt, test.path);
  const scope = require('./host-env').scopeArgs(toolchain, wt, module, { standalone });
  const argvs = {
    maven: [tool || 'mvn', '-B', '-q', ...offline, ...scope, 'test', `-Dtest=${test.selector}`, '-DfailIfNoTests=false', '-Dsurefire.failIfNoSpecifiedTests=false'],
    gradle: [tool || gradleWrapper(), ...scope, 'test', '--tests', cls, ...(forceOffline ? ['--offline'] : [])],
    pytest: [sandboxPython(), '-m', 'pytest', '-q', '-p', 'no:cacheprovider', test.selector, `--junitxml=${junitPytest}`],
  };
  const argv = argvs[toolchain];
  return { command: argv && argv.join(' '), argv, junit };
}

// ---------- JUnit XML ----------
// Gradle shortens a report name too long for the file system
// (TEST-or-DQ7JRMO7GS1CO.fineract...ReproTest.xml), so besides TEST-<class>.xml
// the reports of the same directory that end in the simple class name are
// candidates; one is this test's when its <testsuite name> is the class.
function junitCandidates(wt, junit, cls) {
  const simple = cls ? cls.split('.').pop() : null;
  let names = [];
  try {
    names = simple ? fs.readdirSync(path.dirname(junit)).filter((n) => n.startsWith('TEST-') && n.endsWith(`.${simple}.xml`) && n !== path.basename(junit)) : [];
  } catch {
    names = [];
  }
  return [junit, ...names.map((n) => path.join(path.dirname(junit), n))];
}

const suiteName = (xml) => (/<testsuite\b[^>]*\bname="([^"]*)"/.exec(String(xml)) || [])[1];

function readJunitReport(wt, junit, cls) {
  for (const f of junitCandidates(wt, junit, cls)) {
    const xml = confine.readConfined(wt, f);
    if (xml != null && (f === junit || suiteName(xml) === cls)) return xml;
  }
  return null;
}

// Before a run: no report of an earlier phase may be read as this one's.
function removeJunitReports(wt, junit, cls) {
  for (const f of junitCandidates(wt, junit, cls)) {
    if (f === junit || suiteName(confine.readConfined(wt, f)) === cls) confine.removeConfined(wt, f);
  }
}

function decodeXml(s) {
  // Numeric references too: pytest writes newlines in messages as &#10;.
  return String(s).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function parseJunit(xml) {
  const suites = [...String(xml).matchAll(/<testsuite\b([^>]*)>/g)].map((m) => m[1]);
  if (!suites.length) return null;
  const attr = (s, name) => Number((s.match(new RegExp(`\\b${name}="(\\d+)"`)) || [])[1] || 0);
  const out = { tests: 0, failures: 0, errors: 0, skipped: 0, message: null };
  for (const s of suites) {
    out.tests += attr(s, 'tests');
    out.failures += attr(s, 'failures');
    out.errors += attr(s, 'errors');
    out.skipped += attr(s, 'skipped');
  }
  const first = String(xml).match(/<(failure|error)\b([^>]*)>/);
  if (first) {
    const msg = (first[2].match(/\bmessage="([^"]*)"/) || [])[1] || '';
    out.message = `${first[1]}: ${decodeXml(msg).slice(0, 400)}`;
  }
  return out;
}

function classify(run) {
  if (run.spawn_error) return 'environment';
  if (run.timed_out) return 'timeout';
  if (!run.junit) return run.exit_code === 0 ? 'no_report' : 'build_error';
  if (run.junit.tests === 0) return 'no_tests';
  if (run.junit.failures > 0) return 'red';
  if (run.junit.errors > 0) return 'error';
  if (run.junit.skipped >= run.junit.tests) return 'skipped';
  // GREEN needs the test to pass AND the command to succeed: a passing report
  // next to a failed build step (another task, a plugin) is not a clean pass.
  if (run.exit_code !== 0 && run.exit_code != null) return 'command_failed';
  return 'green';
}

// Compiler errors in the repro test file itself, from a build log: Maven
// ("[ERROR] /abs/<path>:[line,col] msg", details on indented [ERROR] lines)
// and Gradle/javac ("<abs path>:line: error: msg", then the source line, a
// caret and details). Paths are shortened to the test's repository path;
// repeats (Gradle prints them twice) are dropped.
function compileErrors(log, testPath) {
  const rel = String(testPath || '').replace(/\\/g, '/');
  if (!rel) return [];
  const pathRe = new RegExp(`^(?:\\[ERROR\\]\\s*)?\\s*\\S*?${rel.split('/').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\\\/]')}(:\\[\\d+,\\d+\\]|:\\d+: error:)(.*)$`);
  const lines = String(log).split(/\r?\n/);
  const out = [];
  const seen = new Set();
  for (let i = 0; i < lines.length && out.length < 20; i += 1) {
    const m = pathRe.exec(lines[i]);
    if (!m) continue;
    const head = `${rel}${m[1]}${m[2]}`.trimEnd();
    if (seen.has(head)) continue;
    seen.add(head);
    const details = [];
    for (let j = i + 1; j < lines.length && details.length < 4; j += 1) {
      const d = lines[j].replace(/^\[ERROR\] ?/, '');
      if (!/^\s+\S/.test(d) || pathRe.test(lines[j]) || /\.java:(\[\d|\d+: error:)/.test(d)) break;
      details.push(d.trimEnd());
    }
    out.push([head, ...details].join('\n  '));
  }
  return out;
}

// ---------- running ----------
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|_PAT$|API_KEY|^GH_|^GITHUB_|^JIRA_|^CONFLUENCE_|^CODEX_|^OPENAI|^ANTHROPIC/i;

function scrubbedEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET_ENV.test(k)));
}

// Merges extra variables, matching an existing key case-insensitively
// (Windows spells it "Path").
function withEnv(base, extra) {
  if (!extra) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    const existing = Object.keys(out).find((x) => x.toUpperCase() === k.toUpperCase());
    if (existing && existing !== k) delete out[existing];
    out[k] = v;
  }
  return out;
}

function killTree(pid) {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    /* gone */
  }
}

// Default runner: the command runs in the repro worktree with secrets removed
// from the environment. Model-written tests execute PR code, as any build of
// the PR would; keep REPRO off for repositories you do not trust.
function shellRunner({ command, cwd, logFile, timeoutMs, env: extraEnv = null }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const out = fs.openSync(logFile, 'w');
    fs.writeSync(out, `$ ${command}\n`);
    let timedOut = false;
    let child;
    try {
      child = spawn(command, { cwd, shell: true, env: withEnv(scrubbedEnv(), extraEnv), stdio: ['ignore', out, out], windowsHide: true, detached: process.platform !== 'win32' });
    } catch (err) {
      fs.closeSync(out);
      resolve({ exit_code: null, spawn_error: err.message, elapsed_ms: 0 });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      fs.closeSync(out);
      resolve({ exit_code: null, spawn_error: err.message, elapsed_ms: Date.now() - started });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        fs.closeSync(out);
      } catch {
        /* closed */
      }
      // 127 (sh) / 9009 (cmd): the tool is not installed.
      const missing = code === 127 || code === 9009;
      resolve({ exit_code: code, timed_out: timedOut, spawn_error: missing ? 'command not found' : null, elapsed_ms: Date.now() - started });
    });
  });
}

// ---------- worktree ----------
function ensureReproWorktree(runDir, context) {
  const wt = path.join(runDir, 'repro-wt');
  const { checkout, head_sha: head } = context.source;
  if (fs.existsSync(wt)) {
    const current = git.worktreeGit(checkout, wt, ['rev-parse', 'HEAD'], { allowFail: true });
    if (current && current.trim() === head) {
      git.worktreeGit(checkout, wt, ['checkout', '--', '.'], { allowFail: true });
      return wt;
    }
    git.git(checkout, ['worktree', 'remove', '--force', wt], { allowFail: true });
    fs.rmSync(wt, { recursive: true, force: true });
  }
  git.git(checkout, ['worktree', 'prune'], { allowFail: true });
  git.git(checkout, ['worktree', 'add', '--detach', wt, head]);
  return wt;
}

function trackedClean(checkout, wt) {
  return git.worktreeGit(checkout, wt, ['diff', '--quiet', 'HEAD'], { allowFail: true }) !== null;
}

// ---------- fix application ----------
// Apply fix.asis -> fix.tobe to the cited file: exact text first, then a
// unique match of the trimmed lines, re-indented to the matched block.
function applyFix(wt, finding) {
  if (finding.fix.kind !== 'code_change') return { applied: false, reason: 'not a code change' };
  const files = [...new Set(finding.evidence.filter((e) => e.kind === 'code' && e.revision !== 'base').map((e) => e.path))];
  for (const rel of files) {
    const file = path.join(wt, rel);
    // PR code has run in this worktree: the file may now be a link out of it.
    if (!confine.isConfinedFile(wt, file)) continue;
    const text = confine.readConfined(wt, file);
    const asis = finding.fix.asis.replace(/\r\n/g, '\n');
    const tobe = finding.fix.tobe.replace(/\r\n/g, '\n');
    const at = text.indexOf(asis);
    if (at >= 0 && text.indexOf(asis, at + 1) < 0) {
      confine.rewriteFile(wt, file, text.slice(0, at) + tobe + text.slice(at + asis.length));
      return { applied: true, file: rel, how: 'exact' };
    }
    const lines = text.split('\n');
    const want = asis.split('\n').map((l) => l.trim()).filter(Boolean);
    const hits = [];
    for (let i = 0; i + want.length <= lines.length; i += 1) {
      if (want.every((w, k) => lines[i + k].trim() === w)) hits.push(i);
    }
    if (hits.length === 1) {
      const i = hits[0];
      const indent = lines[i].match(/^\s*/)[0];
      const tl = tobe.split('\n');
      const minIndent = Math.min(...tl.filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0].length));
      const replaced = tl.map((l) => (l.trim() ? indent + l.slice(minIndent) : l));
      lines.splice(i, want.length, ...replaced);
      confine.rewriteFile(wt, file, lines.join('\n'));
      return { applied: true, file: rel, how: 'lines' };
    }
  }
  return { applied: false, reason: 'fix.asis not found exactly once in the cited files' };
}

// ---------- test validation ----------
// Names a reproduction test must call: declarations of the repository that the
// finding's code evidence names, and the declaration enclosing that code. A
// library call inside the quoted code (readFileSync, join) is not the code the
// finding is about, and requiring it rejected valid tests (seen on a trading
// finding whose only targets were library functions).
const NOT_TARGETS = new Set(['if', 'for', 'while', 'switch', 'return', 'print', 'assert', 'len', 'int', 'str', 'float', 'range', 'def', 'new', 'catch', 'super', 'this', 'self', 'list', 'dict', 'set', 'min', 'max', 'sum', 'abs', 'round', 'isinstance', 'Exception', 'BigDecimal', 'String', 'Integer', 'Decimal', 'equals', 'valueOf', 'compareTo', 'add', 'get']);
function reproTargetNames(finding, context) {
  const code = (finding.evidence || []).filter((e) => e.kind === 'code');
  const declared = new Set();
  if (context && context.source) {
    const { indexFile, enclosing } = require('./impact');
    for (const e of code) {
      const text = git.showFile(context.source.checkout, e.revision === 'base' ? context.source.base_sha : context.source.head_sha, e.path);
      const idx = text == null ? null : indexFile(e.path, text);
      if (!idx) continue;
      for (const m of idx.methods || []) declared.add(m.name);
      for (const t of idx.types || []) declared.add(t.name);
      const owner = enclosing(idx, e.start_line);
      if (owner) declared.add(owner.name);
    }
  }
  if (!declared.size) return [];
  const names = new Set();
  const texts = [...code.map((e) => e.quote), finding.fix && finding.fix.kind === 'code_change' ? finding.fix.asis : ''];
  for (const t of texts) {
    for (const m of String(t || '').matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) {
      if (m[1].length >= 3 && !NOT_TARGETS.has(m[1]) && declared.has(m[1])) names.add(m[1]);
    }
  }
  return [...names];
}

const ALWAYS_FAILS = /^\s*assert\s+(False|0|None)\s*(,|$)|\bassert(True|That)\s*\(\s*false\s*\)|\bfail\s*\(\s*(["'][^"']*["'])?\s*\)\s*;|\bpytest\.fail\s*\(|^\s*raise\s+AssertionError\b/m;

function validateReproTest(candidate, { context, finding = null }) {
  const errors = validateAgainst('repro', candidate, 'reproTest');
  if (errors.length) return errors;
  // A test that fails whatever the code does proves nothing about the defect.
  if (ALWAYS_FAILS.test(candidate.content)) errors.push('$.content: the test always fails (assert False, fail(), raise AssertionError): it must assert the expected result of the code under test');
  if (finding) {
    const targets = reproTargetNames(finding, context);
    const calls = (n) => new RegExp(`(^|[^\\w$])${n.replace(/\$/g, '\\$')}\\s*\\(`).test(candidate.content);
    if (targets.length && !targets.some(calls)) errors.push(`$.content: the test does not call the code the finding is about (one of: ${targets.join(', ')})`);
  }
  const p = candidate.path.replace(/\\/g, '/');
  // The path and selector reach a shell command line and the host
  // filesystem: plain characters only.
  if (p !== candidate.path || path.isAbsolute(p) || !confine.isPlainRel(p)) return ['$.path: repository-relative, forward slashes, no "..", each part only letters, digits, _ . - (not starting with . or -)'];
  if (git.showFile(context.source.checkout, context.source.head_sha, p) != null) errors.push(`$.path: ${p} already exists; write a NEW test file`);
  if (candidate.language === 'java') {
    const m = p.match(/(^|\/)src\/test\/java\/(.+)\/([A-Za-z_]\w*)\.java$/);
    if (!m) errors.push('$.path: a Java test lives under src/test/java/<package path>/<ClassName>.java');
    else {
      const pkg = m[2].replace(/\//g, '.');
      const cls = `${pkg}.${m[3]}`;
      if (javaClass(candidate.selector) !== cls || !/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*(#[A-Za-z_]\w*)?$/.test(candidate.selector)) errors.push(`$.selector: must be "${cls}" (optionally "#method")`);
      if (!new RegExp(`^\\s*package\\s+${pkg.replace(/\./g, '\\.')}\\s*;`, 'm').test(candidate.content)) errors.push(`$.content: must declare "package ${pkg};"`);
      if (!new RegExp(`\\bclass\\s+${m[3]}\\b`).test(candidate.content)) errors.push(`$.content: must declare class ${m[3]}`);
    }
  } else {
    if (!/(^|\/)(test_\w+|\w+_test)\.py$/.test(p)) errors.push('$.path: a pytest file is named test_<name>.py or <name>_test.py');
    if (!(candidate.selector === p || /^(::[A-Za-z_]\w*)+$/.test(candidate.selector.startsWith(p) ? candidate.selector.slice(p.length) : '!'))) errors.push(`$.selector: the path, optionally with ::names, e.g. "${p}::test_name"`);
  }
  if (!/assert/i.test(candidate.content)) errors.push('$.content: the test must assert the expected behaviour');
  return errors;
}

// ---------- records ----------
function reproDir(runDir, context) {
  return path.join(revisionDir(runDir, context.context_id), 'repro');
}

// Status from the runs, recomputed by the validator, never trusted from disk.
// The process outcome, written as the last line of a run's log.
function trailer(res) {
  return `[arw] exit_code=${res.exit_code == null ? 'null' : res.exit_code} timed_out=${Boolean(res.timed_out)} spawn_error=${JSON.stringify(res.spawn_error || null)}`;
}

function parseTrailer(text) {
  const m = /\[arw\] exit_code=(-?\d+|null) timed_out=(true|false) spawn_error=(.*)\s*$/.exec(String(text));
  if (!m) return null;
  let spawnError = null;
  try {
    spawnError = JSON.parse(m[3]);
  } catch {
    return null;
  }
  return { exit_code: m[1] === 'null' ? null : Number(m[1]), timed_out: m[2] === 'true', spawn_error: spawnError };
}

// What shows the test fails because of THIS defect: the finding's fix makes
// it pass ('fix'), or it passes on the base commit ('base', a regression).
// Without either, a stable failure is only REPRODUCED.
function controlOf(runs, fix) {
  if (fix && fix.verified === true && (runs || []).some((r) => r.phase === 'fix' && r.status === 'green')) return 'fix';
  if ((runs || []).some((r) => r.phase === 'base' && r.status === 'green')) return 'base';
  return null;
}

function statusFromRuns(runs) {
  const head = runs.filter((r) => r.phase.startsWith('head'));
  if (!head.length) return 'INCONCLUSIVE';
  if (head.some((r) => r.status === 'environment')) return 'ENVIRONMENT_BLOCKED';
  const s = head.map((r) => r.status);
  if (s.every((x) => x === 'red')) return s.length >= 2 ? 'RED_PROVEN' : 'INCONCLUSIVE';
  if (s.every((x) => x === 'green')) return 'GREEN_NOT_PROVEN';
  if (s.includes('red') && s.includes('green')) return 'FLAKY';
  return 'INCONCLUSIVE';
}

// Model-free check of every repro record bound to this context: artifacts
// must exist with their recorded hashes, and the status must follow from the
// recorded runs. Returns { records: Map(finding_id -> record), errors }.
function loadReproRecords(runDir, context) {
  const dir = reproDir(runDir, context);
  const records = new Map();
  const errors = [];
  if (!fs.existsSync(dir)) return { records, errors };
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
    const rec = readJsonIfExists(path.join(dir, name));
    if (!rec || !rec.finding_id) continue;
    const bad = (msg) => errors.push(`repro ${rec.finding_id}: ${msg}`);
    if (rec.context_digest !== context.context_digest) {
      bad('bound to another context');
      continue;
    }
    const retry = rec.compile_retry || {};
    const artifacts = [rec.test && rec.test.artifact, retry.test && retry.test.artifact, retry.run && retry.run.log, ...(rec.runs || []).flatMap((r) => [r.log, r.junit_xml])].filter(Boolean);
    const broken = artifacts.find((a) => {
      const f = path.join(revisionDir(runDir, context.context_id), a.path);
      return !fs.existsSync(f) || sha256(fs.readFileSync(f)) !== a.sha256;
    });
    if (broken) {
      bad(`artifact ${broken.path} is missing or changed`);
      continue;
    }
    // Re-derive every run's status from the raw evidence (log trailer and
    // JUnit XML), then the record's verdict and control from those.
    const rdir = revisionDir(runDir, context.context_id);
    let raw = true;
    const derived = (rec.runs || []).map((r) => {
      const outcome = parseTrailer(fs.readFileSync(path.join(rdir, r.log.path), 'utf8'));
      if (!outcome) {
        raw = false;
        return r;
      }
      if (r.junit_xml) {
        const f = path.join(rdir, r.junit_xml.path);
        if (!fs.existsSync(f) || sha256(fs.readFileSync(f)) !== r.junit_xml.sha256) {
          raw = false;
          return r;
        }
      }
      const junit = r.junit_xml ? parseJunit(fs.readFileSync(path.join(rdir, r.junit_xml.path), 'utf8')) : null;
      return { ...r, status: classify({ ...outcome, junit }) };
    });
    if (!raw) {
      bad('a run has no raw evidence (log trailer or JUnit XML); run the reproduction again');
      continue;
    }
    const mismatch = derived.find((d, i) => d.status !== rec.runs[i].status);
    if (mismatch) {
      bad(`run ${mismatch.phase} does not follow from its raw evidence (${rec.runs.find((r) => r.phase === mismatch.phase).status} recorded, ${mismatch.status} in the artifacts)`);
      continue;
    }
    const expected = rec.status === 'ENVIRONMENT_BLOCKED' && !(rec.runs || []).length ? 'ENVIRONMENT_BLOCKED' : statusFromRuns(derived);
    if (rec.status !== expected) {
      bad(`status ${rec.status} does not follow from its runs (${expected})`);
      continue;
    }
    const fixRun = derived.find((r) => r.phase === 'fix');
    if (rec.fix && rec.fix.verified !== null && rec.fix.verified !== Boolean(fixRun && fixRun.status === 'green')) {
      bad('fix.verified does not follow from the fix run');
      continue;
    }
    records.set(rec.finding_id, { ...rec, control: controlOf(derived, rec.fix) });
  }
  return { records, errors };
}

// ---------- orchestration ----------
// targets: [{ finding, cluster_id }] — blocking, one per cluster. Withdrawn
// findings are included: a model's withdrawal must not decide that the
// harness never runs the test that could prove it wrong.
// Findings worth proving: P1 and P2, or down to ARW_REPRO_SEVERITY (P1..P3).
// Suggestions are never run.
const NON_UNIT_PATH = /(\.(sql|ya?ml|json|xml|md|txt|rst|adoc|tf|hcl|properties|ini|toml|cfg|conf|lock|gradle|kts)$|(^|\/)(Dockerfile[^/]*|docker-compose[^/]*|Makefile|pom\.xml)$|(^|\/)(migrations?|flyway|liquibase|alembic|helm|k8s|\.github)\/)/i;

function findingCodeEvidence(finding) {
  return (finding && Array.isArray(finding.evidence) ? finding.evidence : []).filter((e) => e && e.kind === 'code' && e.revision !== 'base' && !e.repo && e.path);
}

function inferFindingLanguage(codePath) {
  if (!codePath) return null;
  if (/\.java$/i.test(codePath)) return 'java';
  if (/\.py$/i.test(codePath)) return 'python';
  return null;
}

// Deterministic pure-unit eligibility gate run before spending LLM tokens on
// test generation. Non-blocking questions and infra/migration/config files
// cannot be proven by an isolated JUnit/pytest test. Salvaged code defects
// whose fix fell back to `not_code` stay eligible (proved via base control).
function checkReproEligibility(finding, { meta = null, testCommand = null } = {}) {
  if (meta && meta.bucket === 'question') {
    return { eligible: false, reason: 'skipped repro pre-flight: non-unit-testable target (question bucket)' };
  }
  const code = findingCodeEvidence(finding);
  if (code.length && code.every((e) => NON_UNIT_PATH.test(e.path))) {
    return { eligible: false, reason: `skipped repro pre-flight: non-unit-testable target (${code[0].path})` };
  }
  const primary = code.find((e) => !NON_UNIT_PATH.test(e.path)) || code[0] || null;
  const language = inferFindingLanguage(primary && primary.path);
  if (!language && !testCommand) {
    return { eligible: false, reason: `skipped repro pre-flight: unsupported repro language for ${primary ? primary.path : 'finding'} and no test_command configured` };
  }
  return { eligible: true, language, path: primary ? primary.path : null };
}

function reproTargets(validation, findingsById, env = process.env) {
  const floor = ['P1', 'P2', 'P3'].includes(env.ARW_REPRO_SEVERITY) ? env.ARW_REPRO_SEVERITY : 'P2';
  const wanted = (m) => !m.suggestion && /^P[1-3]$/.test(m.severity) && m.severity <= floor;
  const done = new Set();
  const targets = [];
  const metas = [...validation.findings].filter(wanted).sort((a, b) => (a.canonical === b.canonical ? 0 : a.canonical ? -1 : 1));
  for (const m of metas) {
    const key = m.cluster_id || m.id;
    if (done.has(key)) continue;
    const finding = findingsById.get(m.id);
    if (!finding) continue;
    done.add(key);
    targets.push({ finding, cluster_id: m.cluster_id, meta: m });
  }
  return targets;
}

async function runRepro({ runDir, executor, models = {}, runner = null, log = () => {}, testCommand, prompts, runModelJob, makeSources, retry = false }) {
  const execRun = runner || defaultRunner(runDir, log);
  // The host runs PR code itself: prepare it (JDK, dependencies at base).
  const onHost = !runner && execRun === shellRunner && process.env.ARW_HOST_PREP !== 'off';
  const hostEnv = require('./host-env');
  const hostReady = new Map();
  const context = loadContext(runDir);
  // Check drift before deciding whether the host is allowed. A stale context
  // must be refused even when host consent is absent; otherwise a blocked
  // run would look like an environment result for an invalid frozen run.
  const drift = verifyContext(runDir, context);
  if (drift.length) throw new Error(`context no longer holds: ${drift.join('; ')}`);
  const rdir = revisionDir(runDir, context.context_id);
  const validation = readJson(path.join(rdir, 'validation.json'));
  const findingsById = new Map();
  for (const job of validation.jobs) {
    if (job.status !== 'EXECUTED_PASS') continue;
    const packet = readJsonIfExists(path.join(rdir, 'packets', job.role, `${job.unit_id}.json`));
    if (packet) for (const f of packet.findings) findingsById.set(f.id, f);
  }
  const targets = reproTargets(validation, findingsById);
  const outDir = ensureDir(reproDir(runDir, context));
  const results = [];
  const hostSelected = execRun === blockedHostRunner || execRun === shellRunner || (!runner && require('./sandbox').mode() === 'host');
  if (!hostCodeAllowed() && hostSelected) {
    log(`repro: ${HOST_CODE_BLOCKED}`);
    for (const { finding, cluster_id } of targets) {
      const rec = {
        schema_version: '1.0', context_digest: context.context_digest,
        finding_id: finding.id, cluster_id: cluster_id || null, at: nowIso(),
        status: 'ENVIRONMENT_BLOCKED', reason: HOST_CODE_BLOCKED, runs: [],
      };
      writeJsonAtomic(path.join(outDir, `${finding.id}.json`), rec);
      results.push(rec);
    }
    return results;
  }
  const existing = loadReproRecords(runDir, context).records;
  const reviewItems = JSON.parse(readInput(runDir, context, 'review-items') || '[]');
  const timeoutMs = envInt('REPRO_TIMEOUT_MS', 15 * 60 * 1000);
  const receiptsFile = path.join(rdir, 'receipts.json');
  const receipts = readJsonIfExists(receiptsFile, {});
  const env = { runDir, context, executor, log, receipts, flushReceipts: () => writeJsonAtomic(receiptsFile, receipts), sources: makeSources(runDir, context) };
  if (!targets.length) log('repro: no blocking finding to reproduce');
  let wt = null;

  const preflightOn = process.env.ARW_REPRO_PREFLIGHT !== 'off';
  const ensureHostReady = async (toolchain, targetPath) => {
    const module = moduleOf(toolchain, wt, targetPath);
    const readyKey = `${toolchain}:${module || ''}`;
    if (!hostReady.has(readyKey)) {
      const plan = hostEnv.hostPlan({ wt, toolchain });
      let ready = plan.ok ? null : plan.reason;
      let standalone = false;
      if (!ready) {
        log(`repro: preparing the host (Java ${plan.java}, dependencies at base${module ? ` for ${module}` : ''})`);
        const deps = await hostEnv.prepareDependencies({ checkout: context.source.checkout, base: context.source.base_sha, toolchain, plan, runner: shellRunner, logDir: outDir, module });
        if (!deps.ok) ready = deps.reason;
        standalone = Boolean(deps.standalone);
      }
      hostReady.set(readyKey, ready ? { ok: false, reason: ready } : { ok: true, plan, standalone });
    }
    return hostReady.get(readyKey);
  };

  for (const { finding, cluster_id, meta } of targets) {
    const prior = existing.get(finding.id);
    if (reproDone(prior, { retry })) {
      results.push(prior);
      continue;
    }
    const recordFile = path.join(outDir, `${finding.id}.json`);
    const base = { schema_version: '1.0', context_digest: context.context_digest, finding_id: finding.id, cluster_id: cluster_id || null, at: nowIso() };
    if (preflightOn) {
      const elig = checkReproEligibility(finding, { meta, testCommand });
      if (!elig.eligible) {
        log(`repro ${finding.id}: ${elig.reason}`);
        const rec = { ...base, status: 'INCONCLUSIVE', reason: elig.reason, runs: [] };
        writeJsonAtomic(recordFile, rec);
        results.push(rec);
        continue;
      }
      if (!wt) wt = ensureReproWorktree(runDir, context);
      const preToolchain = elig.language ? detectToolchain(wt, elig.language, elig.path) : null;
      if (!preToolchain && !testCommand) {
        const reason = `no ${elig.language || 'supported'} build tool detected (pom.xml, build.gradle) and no test_command configured`;
        log(`repro ${finding.id}: pre-flight blocked (${reason}); skipping test generation`);
        const rec = { ...base, status: 'ENVIRONMENT_BLOCKED', reason, runs: [] };
        writeJsonAtomic(recordFile, rec);
        results.push(rec);
        continue;
      }
      if (onHost && !testCommand && (preToolchain === 'maven' || preToolchain === 'gradle')) {
        const preState = await ensureHostReady(preToolchain, elig.path);
        if (!preState.ok) {
          log(`repro ${finding.id}: pre-flight host blocked (${preState.reason}); skipping test generation`);
          const rec = { ...base, status: 'ENVIRONMENT_BLOCKED', reason: `host: ${preState.reason}`, runs: [] };
          writeJsonAtomic(recordFile, rec);
          results.push(rec);
          continue;
        }
      }
    }
    const items = reviewItems.filter((i) => (finding.items || []).includes(i.id));
    log(`repro ${finding.id}: writing a test`);
    const writeTest = (extra = {}) => runModelJob(env, {
      label: `repro-${finding.id}`,
      outRel: `repro/${finding.id}.test.json`,
      model: models.repro || models.review,
      effort: models.effort,
      outputSchema: outputSchema('repro', 'reproTest'),
      buildPrompt: (repair) => prompts.reproPrompt(runDir, context, { finding, items, repair }),
      validate: (c) => validateReproTest(c, { context, finding }),
      ...extra,
    });
    const gen = await writeTest();
    if (gen.status !== 'EXECUTED_PASS') {
      const rec = { ...base, status: gen.status === 'ENVIRONMENT_BLOCKED' ? 'ENVIRONMENT_BLOCKED' : 'INCONCLUSIVE', reason: `no valid test: ${(gen.errors || [])[0] || gen.status}`, runs: [] };
      writeJsonAtomic(recordFile, rec);
      results.push(rec);
      continue;
    }
    let test = gen.value;
    if (!wt) wt = ensureReproWorktree(runDir, context);
    const toolchain = detectToolchain(wt, test.language, test.path);
    if (!toolchain && !testCommand) {
      const rec = { ...base, status: 'ENVIRONMENT_BLOCKED', reason: `no ${test.language} build tool detected (pom.xml, build.gradle) and no test_command configured`, runs: [] };
      writeJsonAtomic(recordFile, rec);
      results.push(rec);
      continue;
    }
    // Keep a hash-bound copy of the test the harness ran.
    ensureDir(path.join(outDir, finding.id));
    let artifactRel = `repro/${finding.id}/${path.basename(test.path)}`;
    fs.writeFileSync(path.join(rdir, artifactRel), test.content);
    let testInfo = { language: test.language, path: test.path, selector: test.selector, fails_because: test.fails_because, artifact: { path: artifactRel, sha256: sha256(test.content) } };
    // Host-side file access in the worktree goes through confine: PR code
    // (a tracked symlink, or one a build made) can point a path out of it.
    let target = path.join(wt, test.path);
    let hostRun = null;
    if (onHost && !testCommand && (toolchain === 'maven' || toolchain === 'gradle')) {
      const state = await ensureHostReady(toolchain, test.path);
      if (!state.ok) {
        const rec = { ...base, status: 'ENVIRONMENT_BLOCKED', reason: `host: ${state.reason}`, runs: [] };
        writeJsonAtomic(recordFile, rec);
        results.push(rec);
        continue;
      }
      hostRun = { ...state.plan, standalone: state.standalone };
    }
    let standalone = Boolean(hostRun && hostRun.standalone);
    const commandOf = () => commandFor(toolchain, test, wt, testCommand, { offline: Boolean(hostRun), tool: hostRun ? hostRun.tool : null, standalone });
    let { command, argv, junit } = commandOf();
    const runs = [];
    let runtimeFetched = false;
    const runPhase = async (phase) => {
      removeJunitReports(wt, junit, test.language === 'java' ? javaClass(test.selector) : null);
      const logRel = `repro/${finding.id}/${phase}.log`;
      const logFile = path.join(rdir, logRel);
      let res = await execRun({ command, argv, cwd: wt, logFile, timeoutMs, test, phase, toolchain: toolchain || 'custom', ...(hostRun ? { env: hostRun.env } : {}) });
      // A module the root reactor does not list (ruoyi-vue-pro): built from
      // its own pom from here on.
      const module = toolchain === 'maven' && !testCommand ? moduleOf(toolchain, wt, test.path) : null;
      if (module && !standalone && res.exit_code !== 0 && fs.existsSync(logFile) && hostEnv.notInReactor(fs.readFileSync(logFile, 'utf8'))) {
        standalone = true;
        ({ command, argv, junit } = commandOf());
        notes.push(`${module} is not in the reactor; ran with -f ${module}/pom.xml from ${phase} on`);
        log(`repro ${finding.id}: ${module} is not in the reactor; running with -f ${module}/pom.xml`);
        res = await execRun({ command, argv, cwd: wt, logFile, timeoutMs, test, phase, toolchain, ...(hostRun ? { env: hostRun.env } : {}) });
      }
      // On a prepared host, a test runtime the base never needed (the PR
      // added JUnit 5 tests to a JUnit 4 module) is fetched outside the
      // project, then the phase runs once more.
      if (hostRun && toolchain === 'maven' && res.exit_code !== 0 && !runtimeFetched) {
        const missing = hostEnv.testRuntimeArtifacts(fs.readFileSync(logFile, 'utf8'));
        if (missing.length) {
          runtimeFetched = true;
          log(`repro ${finding.id}: fetching the test runtime ${missing.join(', ')}`);
          const got = await hostEnv.fetchArtifacts({ artifacts: missing, plan: hostRun, runner: shellRunner, dir: path.join(os.tmpdir(), `arw-fetch-${process.pid}`) });
          if (got.ok) {
            notes.push(`fetched the test runtime ${missing.join(', ')} before ${phase}`);
            res = await execRun({ command, argv, cwd: wt, logFile, timeoutMs, test, phase, toolchain: toolchain || 'custom', env: hostRun.env });
          } else notes.push(got.reason);
        }
      }
      // Raw evidence, hash-bound: the log ends with the process outcome and
      // the JUnit XML is kept as written. Validation re-derives the status
      // from these, never from the record's own fields.
      fs.appendFileSync(logFile, `\n${trailer(res)}\n`);
      const xml = readJunitReport(wt, junit, test.language === 'java' ? javaClass(test.selector) : null);
      const junitData = xml ? parseJunit(xml) : null;
      const run = { phase, command, exit_code: res.exit_code, elapsed_ms: res.elapsed_ms, timed_out: Boolean(res.timed_out), spawn_error: res.spawn_error || null, junit: junitData, environment: res.environment || null };
      run.status = classify(run);
      run.log = { path: logRel, sha256: sha256(fs.readFileSync(logFile)) };
      if (xml) {
        const xmlRel = `repro/${finding.id}/${phase}.junit.xml`;
        fs.writeFileSync(path.join(rdir, xmlRel), xml);
        run.junit_xml = { path: xmlRel, sha256: sha256(xml) };
      }
      runs.push(run);
      log(`repro ${finding.id}: ${phase} -> ${run.status}${junitData && junitData.message ? ` (${junitData.message.slice(0, 120)})` : ''}`);
      return run;
    };
    let fix = null;
    let compileRetry = null;
    const notes = [];
    try {
      if (!trackedClean(context.source.checkout, wt)) throw new Error('repro worktree has modified tracked files');
      try {
        confine.writeNewFile(wt, test.path, test.content);
      } catch (err) {
        if (!(err instanceof confine.ConfinementError)) throw err;
        const rec = { ...base, test: testInfo, status: 'ENVIRONMENT_BLOCKED', reason: `cannot place the test in the worktree: ${err.message}`, runs: [] };
        writeJsonAtomic(recordFile, rec);
        results.push(rec);
        continue;
      }
      let first = await runPhase('head-1');
      // A test that does not compile goes back to its writer once, with the
      // compiler errors in its own file; then head-1 runs again. Errors
      // elsewhere (the PR code does not build) are not the test's to fix.
      const compile = first.status === 'build_error' ? compileErrors(fs.readFileSync(path.join(rdir, first.log.path), 'utf8'), test.path) : [];
      if (compile.length) {
        log(`repro ${finding.id}: the test does not compile (${compile.length} error(s)); asking for a corrected test`);
        const again = await writeTest({
          label: `repro-${finding.id}-compile`,
          outRel: `repro/${finding.id}.test-2.json`,
          initialRepair: { errors: compile.map((e) => `the test does not compile on the reviewed head: ${e}`), previous: JSON.stringify(test, null, 1) },
        });
        if (again.status !== 'EXECUTED_PASS') {
          notes.push(`compile retry: no valid corrected test (${(again.errors || [])[0] || again.status})`);
        } else {
          // The first attempt's test and log stay as hash-bound evidence.
          const keptLog = `repro/${finding.id}/compile-1.log`;
          fs.renameSync(path.join(rdir, first.log.path), path.join(rdir, keptLog));
          const keptTest = `repro/${finding.id}/compile-1-${path.basename(test.path)}`;
          fs.renameSync(path.join(rdir, artifactRel), path.join(rdir, keptTest));
          compileRetry = { test: { ...testInfo, artifact: { ...testInfo.artifact, path: keptTest } }, run: { ...first, phase: 'compile-1', log: { ...first.log, path: keptLog } }, errors: compile };
          runs.length = 0;
          confine.removeConfined(wt, target);
          test = again.value;
          target = path.join(wt, test.path);
          artifactRel = `repro/${finding.id}/${path.basename(test.path)}`;
          fs.writeFileSync(path.join(rdir, artifactRel), test.content);
          testInfo = { language: test.language, path: test.path, selector: test.selector, fails_because: test.fails_because, artifact: { path: artifactRel, sha256: sha256(test.content) } };
          ({ command, argv, junit } = commandOf());
          try {
            confine.writeNewFile(wt, test.path, test.content);
            first = await runPhase('head-1');
          } catch (err) {
            if (!(err instanceof confine.ConfinementError)) throw err;
            notes.push(`compile retry: cannot place the corrected test: ${err.message}`);
          }
        }
      }
      // An assertion failure must repeat before it counts; one run proves little.
      if (first.status === 'red') await runPhase('head-2');
      const status = statusFromRuns(runs);
      if (status === 'RED_PROVEN') {
        // Control 1, broken/fixed: the finding's own fix makes the test pass.
        const applied = applyFix(wt, finding);
        fix = { ...applied, status: null, verified: null };
        if (applied.applied) {
          const fixed = await runPhase('fix');
          fix.status = fixed.status;
          fix.verified = fixed.status === 'green';
        }
        // Control 2, regression: the same test passes on the base commit.
        if (!fix.verified) {
          git.worktreeGit(context.source.checkout, wt, ['checkout', '--', '.'], { allowFail: true });
          confine.removeConfined(wt, target);
          git.worktreeGit(context.source.checkout, wt, ['checkout', '--detach', '--force', context.source.base_sha]);
          let placed = true;
          try {
            confine.writeNewFile(wt, test.path, test.content);
          } catch (err) {
            if (!(err instanceof confine.ConfinementError)) throw err;
            placed = false;
            notes.push(`base control not run: ${err.message}`);
            log(`repro ${finding.id}: base control not run: ${err.message}`);
          }
          if (placed) await runPhase('base');
        }
      }
    } finally {
      confine.removeConfined(wt, target);
      git.worktreeGit(context.source.checkout, wt, ['checkout', '--', '.'], { allowFail: true });
      git.worktreeGit(context.source.checkout, wt, ['checkout', '--detach', '--force', context.source.head_sha], { allowFail: true });
    }
    const rec = { ...base, test: testInfo, toolchain: toolchain || 'custom', runs, status: statusFromRuns(runs), fix, control: controlOf(runs, fix), ...(compileRetry ? { compile_retry: compileRetry } : {}), ...(notes.length ? { notes } : {}) };
    writeJsonAtomic(recordFile, rec);
    results.push(rec);
  }
  return results;
}

module.exports = { reproDone, runRepro, checkReproEligibility, compileErrors, readJunitReport, removeJunitReports, loadReproRecords, validateReproTest, reproTargetNames, applyFix, parseJunit, classify, statusFromRuns, controlOf, trailer, parseTrailer, detectToolchain, commandFor, moduleOf, shellRunner, blockedHostRunner, hostCodeAllowed, HOST_CODE_BLOCKED, scrubbedEnv, reproTargets, pythonCommand, sandboxPython, gradleWrapper, defaultRunner };
