'use strict';
// Cheap machine evidence collected before planning and frozen with the
// evidence pack: CI check results for the head commit, linter hits on the
// changed files, and which tests cover the changed sources. These are leads
// for the reviewers, never findings by themselves.
//
// Linters run on the PR checkout with secrets removed from the environment,
// without a shell (file names come from the PR), and only tools that read
// source without executing it are built in: ruff, semgrep (using ARW's own
// pinned baseline rules by default), PMD, plus a built-in secret scanner.
// Anything else is opt-in per repository ("static_commands").
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ROOT, nowIso, envInt } = require('./util');
const git = require('./git');
const { scrubbedEnv } = require('./worker-env');

const MAX_HITS = 80;
const MAX_ANNOTATIONS = 30;
const UNSAFE_CMD_CHARS = /[&|<>^%!\r\n"]/;
const DEFAULT_SEMGREP_RULES = path.join(ROOT, 'config', 'policies', 'semgrep', 'baseline.yml');

function resolveWinBin(cmd) {
  if (process.platform !== 'win32') return null;
  if (/\.(bat|cmd)$/i.test(cmd) && fs.existsSync(cmd)) return cmd;
  if (path.isAbsolute(cmd) || /[\\/]/.test(cmd)) return null;
  try {
    const out = execFileSync('where.exe', [cmd], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    const first = String(out).split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    return first && /\.(bat|cmd)$/i.test(first) ? first : null;
  } catch {
    return null;
  }
}

function npmShimJsEntry(cmdFile) {
  try {
    const text = fs.readFileSync(cmdFile, 'utf8');
    const m = text.match(/"%(?:dp0|_prog)%"[\\/]([^"\r\n]+\.(?:m?c?js))"/i) || text.match(/%dp0%\\([^\s"\r\n]+\.(?:m?c?js))/i);
    if (!m) return null;
    const candidate = path.resolve(path.dirname(cmdFile), m[1]);
    return fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function run(cmd, args, cwd, timeoutMs) {
  const execOpts = { cwd, env: scrubbedEnv(), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true };
  const execBatch = (batchPath) => {
    const jsEntry = npmShimJsEntry(batchPath);
    if (jsEntry) return run(process.execPath, [jsEntry, ...args], cwd, timeoutMs);
    if (args.some((a) => UNSAFE_CMD_CHARS.test(String(a)))) {
      return { ok: false, error: 'refused unsafe argument for Windows batch wrapper' };
    }
    try {
      return { ok: true, out: execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', batchPath, ...args], execOpts) };
    } catch (err) {
      if (err.code === 'ENOENT') return { ok: false, missing: true };
      if (err.stdout) return { ok: true, out: String(err.stdout) };
      return { ok: false, error: (err.stderr ? String(err.stderr) : err.message).trim().split('\n')[0].slice(0, 200) };
    }
  };
  if (process.platform === 'win32' && /\.(bat|cmd)$/i.test(cmd)) {
    return fs.existsSync(cmd) ? execBatch(cmd) : { ok: false, missing: true };
  }
  try {
    return { ok: true, out: execFileSync(cmd, args, execOpts) };
  } catch (err) {
    if (err.code === 'ENOENT') {
      const winBatch = resolveWinBin(cmd);
      if (winBatch) return execBatch(winBatch);
      return { ok: false, missing: true };
    }
    // Linters exit non-zero when they find something; their stdout is the result.
    if (err.stdout) return { ok: true, out: String(err.stdout) };
    return { ok: false, error: (err.stderr ? String(err.stderr) : err.message).trim().split('\n')[0].slice(0, 200) };
  }
}

// ARW_RUFF_BIN, ARW_SEMGREP_BIN, ARW_PMD_BIN: a tool that is not on PATH.
function binOf(name) {
  return process.env[`ARW_${name.toUpperCase()}_BIN`] || name;
}

function available(cmd) {
  return !run(cmd, ['--version'], process.cwd(), 15000).missing;
}

// A path that cannot be read as an option, whatever the PR named the file.
const arg = (f) => `./${f}`;

function rel(checkout, file) {
  const p = path.isAbsolute(file) ? path.relative(checkout, file) : file;
  return p.split(path.sep).join('/').replace(/^\.\//, '');
}

function semgrepConfig(checkout, env = process.env) {
  if (env.ARW_SEMGREP_CONFIG) return env.ARW_SEMGREP_CONFIG;
  if (env.ARW_SEMGREP_ALLOW_REPO_CONFIG === '1') {
    const repoCfg = ['.semgrep.yml', '.semgrep.yaml', '.semgrep'].map((c) => path.join(checkout, c)).find((c) => fs.existsSync(c));
    if (repoCfg) return repoCfg;
  }
  return fs.existsSync(DEFAULT_SEMGREP_RULES) ? DEFAULT_SEMGREP_RULES : null;
}

const SECRET_RULES = [
  ['private-key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/, 'Private key header added in diff'],
  ['aws-access-key', /\bAKIA[0-9A-Z]{16}\b/, 'Potential AWS access key ID added in diff'],
  ['github-token', /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/, 'Potential GitHub token added in diff'],
  ['slack-token', /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/, 'Potential Slack token added in diff'],
  ['stripe-live-key', /\bsk_live_[0-9A-Za-z]{20,}\b/, 'Potential Stripe live secret key added in diff'],
  ['hardcoded-secret', /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|private[_-]?key|auth[_-]?token)\s*[:=]\s*['"]([A-Za-z0-9/+=_-]{20,})['"]/i, 'Potential hardcoded credential literal added in diff'],
];
const PLACEHOLDER_SECRET = /example|dummy|sample|placeholder|changeme|your[_-]|xxxx|0000|123456|fake|mock/i;

function scanAddedSecrets(parsed, files) {
  const allowed = files ? new Set(files) : null;
  const hits = [];
  for (const f of parsed || []) {
    if (allowed && !allowed.has(f.path)) continue;
    for (const hunk of f.hunks || []) {
      for (const l of hunk.lines || []) {
        if (l.type !== '+') continue;
        for (const [rule, re, message] of SECRET_RULES) {
          const m = re.exec(l.text);
          if (!m) continue;
          if (rule === 'hardcoded-secret' && PLACEHOLDER_SECRET.test(m[1] || '')) continue;
          hits.push({ path: f.path, line: l.new_line, rule: `arw.secret.${rule}`, message, on_added_line: true });
          break;
        }
      }
    }
  }
  return hits;
}

const LINTERS = [
  {
    name: 'ruff',
    applies: (f) => f.endsWith('.py'),
    enabled: () => available(binOf('ruff')),
    args: (files) => ['check', '--output-format=json', '--no-cache', '--exit-zero', ...files.map(arg)],
    parse: (out, checkout) => JSON.parse(out || '[]').map((h) => ({ path: rel(checkout, h.filename), line: h.location && h.location.row, rule: h.code, message: h.message })),
  },
  {
    name: 'semgrep',
    applies: () => true,
    config: (checkout) => semgrepConfig(checkout),
    enabled() {
      return available(binOf('semgrep'));
    },
    args(files, checkout) {
      return ['scan', '--json', '--quiet', '--metrics=off', '--disable-version-check', '--config', this.config(checkout), ...files.map(arg)];
    },
    parse: (out, checkout) => (JSON.parse(out || '{}').results || []).map((h) => ({ path: rel(checkout, h.path), line: h.start && h.start.line, rule: h.check_id, message: (h.extra && h.extra.message) || '' })),
  },
  {
    name: 'pmd',
    applies: (f) => f.endsWith('.java'),
    enabled: () => available(binOf('pmd')),
    args: (files) => ['check', '--no-progress', '--no-cache', '-f', 'json', '-R', process.env.ARW_PMD_RULESETS || 'rulesets/java/quickstart.xml', '-d', files.map(arg).join(',')],
    parse: (out, checkout) => (JSON.parse(out || '{}').files || []).flatMap((f) => (f.violations || []).map((v) => ({ path: rel(checkout, f.filename), line: v.beginline, rule: v.rule, message: v.description }))),
  },
];

// `path:line[:col]: message` lines from an opt-in command.
function parseLines(out, checkout) {
  const hits = [];
  for (const line of String(out).split('\n')) {
    const m = /^(.+?):(\d+)(?::\d+)?:?\s+(.*)$/.exec(line.trim());
    if (m) hits.push({ path: rel(checkout, m[1]), line: Number(m[2]), rule: '', message: m[3] });
  }
  return hits;
}

function addedLineSet(parsed) {
  const out = new Map();
  for (const f of parsed) {
    const set = new Set();
    for (const hunk of f.hunks || []) for (const l of hunk.lines || []) if (l.type === '+') set.add(l.new_line);
    out.set(f.path, set);
  }
  return out;
}

function runLinters({ checkout, head = 'HEAD', files, repoCfg, parsed, callees = null, flows = null, dbSchema = null, implicitSpec = null, log = () => {} }) {
  const timeout = envInt('ARW_STATIC_TIMEOUT_MS', 120000);
  const added = addedLineSet(parsed);
  const results = [];
  const tools = [...LINTERS];
  for (const c of (repoCfg && repoCfg.static_commands) || []) {
    if (!c || !c.name || !Array.isArray(c.command) || !c.command.length) continue;
    tools.push({ name: c.name, applies: (f) => !c.extensions || c.extensions.some((e) => f.endsWith(e)), enabled: () => true, args: (files) => c.command.slice(1).flatMap((a) => (a === '{files}' ? files.map(arg) : [a])), cmd: c.command[0], parse: parseLines });
  }
  const secretHits = scanAddedSecrets(parsed, files);
  if (files.length) {
    if (secretHits.length) log(`static: secrets ${secretHits.length} hit(s) on added lines`);
    results.push({ tool: 'secrets', hits: secretHits.slice(0, MAX_HITS), total: secretHits.length });
  }
  if (files.length && process.env.ARW_STRUCTURAL_LEADS !== 'off') {
    const structHits = require('./structural-leads').scanStructuralLeads({ checkout, head, parsed, files, callees });
    if (structHits.length) {
      log(`static: structural ${structHits.length} lead(s) on added lines`);
      results.push({ tool: 'structural', hits: structHits.slice(0, MAX_HITS), total: structHits.length });
    }
  }
  if (files.length && flows && process.env.ARW_FLOW_INVARIANTS !== 'off') {
    const readFileText = (relPath) => {
      if (!relPath || !checkout) return null;
      const abs = path.join(checkout, relPath);
      if (fs.existsSync(abs)) {
        try { return fs.readFileSync(abs, 'utf8'); } catch { /* ignore */ }
      }
      return git.showFile(checkout, head, relPath);
    };
    const flowHits = require('./flow-spine').detectFlowInvariants(flows, { parsed, readFileText, dbSchema, implicitSpec });
    if (flowHits.length) {
      log(`static: flow-invariants ${flowHits.length} lead(s) on added lines`);
      results.push({ tool: 'flow-invariants', hits: flowHits.slice(0, MAX_HITS), total: flowHits.length });
    }
  }
  for (const tool of tools) {
    const mine = files.filter((f) => tool.applies(f));
    if (!mine.length) continue;
    if (tool.config && !tool.config(checkout)) {
      results.push({ tool: tool.name, skipped: true, reason: 'no rules configured', hits: [], total: 0 });
      continue;
    }
    if (!tool.enabled()) {
      results.push({ tool: tool.name, skipped: true, reason: 'binary not found on PATH', hits: [], total: 0 });
      continue;
    }
    const res = run(tool.cmd || binOf(tool.name), tool.args(mine, checkout), checkout, timeout);
    if (!res.ok) {
      results.push({ tool: tool.name, error: res.error || 'not runnable', hits: [] });
      continue;
    }
    let hits;
    try {
      hits = tool.parse(res.out, checkout);
    } catch (err) {
      results.push({ tool: tool.name, error: `unreadable output: ${err.message.slice(0, 120)}`, hits: [] });
      continue;
    }
    const inPr = new Set(mine);
    hits = hits.filter((h) => inPr.has(h.path) && h.line).map((h) => ({ ...h, on_added_line: Boolean(added.get(h.path) && added.get(h.path).has(h.line)) }));
    hits.sort((a, b) => b.on_added_line - a.on_added_line || a.path.localeCompare(b.path) || a.line - b.line);
    log(`static: ${tool.name} ${hits.length} hit(s) on changed files (${hits.filter((h) => h.on_added_line).length} on added lines)`);
    results.push({ tool: tool.name, hits: hits.slice(0, MAX_HITS), total: hits.length });
  }
  return results;
}

function ciChecks({ repo, head, files, api, log }) {
  if (!api) return null;
  const out = { checks: [], statuses: [], annotations: [], error: null };
  try {
    const runs = api(`repos/${repo}/commits/${head}/check-runs?per_page=100`).check_runs || [];
    out.checks = runs.map((r) => ({ id: r.id, name: r.name, app: r.app && r.app.name, status: r.status, conclusion: r.conclusion, title: r.output && r.output.title, summary: ((r.output && r.output.summary) || '').slice(0, 300), url: r.html_url }));
    const inPr = new Set(files);
    for (const r of out.checks.filter((c) => ['failure', 'timed_out', 'action_required'].includes(c.conclusion))) {
      if (out.annotations.length >= MAX_ANNOTATIONS) break;
      const anns = api(`repos/${repo}/check-runs/${r.id}/annotations?per_page=50`) || [];
      for (const a of anns) {
        if (inPr.has(a.path) && out.annotations.length < MAX_ANNOTATIONS) out.annotations.push({ check: r.name, path: a.path, line: a.start_line, level: a.annotation_level, message: String(a.message || '').slice(0, 300) });
      }
    }
    const status = api(`repos/${repo}/commits/${head}/status`);
    out.statuses = (status.statuses || []).map((s) => ({ context: s.context, state: s.state, description: s.description }));
    log(`static: ${out.checks.length} check run(s), ${out.statuses.length} status(es), ${out.annotations.length} annotation(s) on changed files`);
  } catch (err) {
    out.error = err.message.split('\n')[0].slice(0, 200);
    log(`static: CI checks unavailable: ${out.error}`);
  }
  return out;
}

// Which tests cover each changed source file, by naming convention or by a
// reference to the class/module name in test code (composed from language packs).
function isTest(f) {
  if (/(^|\/)(tests?|__tests__|spec)\//.test(f)) return true;
  return require('./adapters').allTestMatchers().some((m) => m.isTest(f));
}

const TEST_IMPACT_SRC_RE = /\.(java|py|tsx?|jsx?|mjs|cjs|go|kts?|swift|rs)$/i;

// Generic file basenames whose bare name appears in dozens of unrelated tests across modules.
const GENERIC_BASENAMES = new Set([
  'index', 'main', 'app', 'utils', 'util', 'helpers', 'helper', 'common', 'base', 'core',
  'types', 'models', 'model', 'views', 'view', 'urls', 'tasks', 'task', 'constants', 'defaults',
  'config', 'settings', 'schemas', 'schema', 'serializers', 'serializer', 'integration', 'integrations',
  'client', 'server', 'service', 'services', 'handler', 'handlers', 'manager', 'managers',
  'controller', 'controllers', 'processor', 'processors', 'worker', 'workers', 'factory',
  'router', 'routes', 'middleware', 'errors', 'exceptions', 'mixins', 'endpoints', 'api',
  'cli', 'db', 'store', 'state', 'hooks', 'context', 'actions', 'reducers', 'selectors',
  'components', 'test', 'tests', 'spec',
]);

const GENERIC_DIR_SEGMENTS = new Set(['', '.', 'src', 'lib', 'app', 'main', 'java', 'kotlin', 'python', 'js', 'ts', 'test', 'tests', '__tests__', 'spec']);

function normalizedDirSegments(p) {
  const dir = path.posix.dirname(p || '');
  if (!dir || dir === '.') return [];
  const raw = dir.split('/').filter(Boolean);
  let start = 0;
  // Strip common top-level layout roots (src/main/java, src/test/java, src, lib, tests, etc.).
  while (start < raw.length && GENERIC_DIR_SEGMENTS.has(raw[start])) start += 1;
  let end = raw.length;
  while (end > start && (raw[end - 1] === '__tests__' || raw[end - 1] === 'tests' || raw[end - 1] === 'test' || raw[end - 1] === 'spec')) end -= 1;
  return raw.slice(start, end);
}

// Higher score means the test directory lives closer to the source's module/package directory.
function commonDirDepth(testPath, srcPath) {
  const s = normalizedDirSegments(srcPath);
  const t = normalizedDirSegments(testPath);
  if (!s.length || !t.length) return 0;
  let score = 0;
  const maxPrefix = Math.min(s.length, t.length);
  for (let i = 0; i < maxPrefix; i += 1) {
    if (s[i] === t[i]) score += 1;
    else break;
  }
  // Immediate parent module/package match is the strongest directory signal.
  if (s[s.length - 1] === t[t.length - 1]) score += 2;
  return score;
}

const TEST_HOW_RANK = { 'name+call': 3, call: 2, name: 1, reference: 0 };

function testCandidatesByName(src, tests) {
  const pack = require('./adapters').packForPath(src);
  return pack && pack.testPatterns ? pack.testPatterns.matchByName(src, tests) : [];
}

function testGrepGlob(src) {
  const pack = require('./adapters').packForPath(src);
  return pack && pack.testPatterns ? pack.testPatterns.grepGlobs : [];
}

// impact: the call-site analysis of the evidence pack, when available. A test
// that (transitively) calls a changed declaration is the strongest link.
function testImpact({ checkout, head, changed, impact = null }) {
  const all = String(git.git(checkout, ['ls-files'], { allowFail: true }) || '').split('\n').filter(Boolean);
  const tests = all.filter(isTest);
  const changedSet = new Set(changed);
  const sources = changed.filter((f) => !isTest(f) && TEST_IMPACT_SRC_RE.test(f) && !/__init__\.py$/.test(f));
  const out = [];
  for (const src of sources) {
    const ext = path.posix.extname(src);
    const name = path.posix.basename(src, ext);
    const byName = testCandidatesByName(src, tests);
    // Rust inline #[cfg(test)] inside the same file counts as self-coverage.
    if (ext === '.rs') {
      const content = git.showFile(checkout, head, src);
      if (content && /#\[cfg\(test\)\]/.test(content) && !byName.includes(src)) byName.push(src);
    }
    const globs = testGrepGlob(src);
    const parent = path.posix.basename(path.posix.dirname(src));
    const useQualifiedGrep = GENERIC_BASENAMES.has(name.toLowerCase()) && parent && !GENERIC_DIR_SEGMENTS.has(parent);
    const grepArgs = useQualifiedGrep
      ? ['grep', '-l', '-F', '-e', `${parent}/${name}`, '-e', `${parent}.${name}`, head, '--', ...globs]
      : ['grep', '-l', '-w', '-F', name, head, '--', ...globs];
    const grep = globs.length
      ? String(git.git(checkout, grepArgs, { allowFail: true }) || '')
        .split('\n').filter(Boolean).map((l) => l.slice(head.length + 1)).filter((t) => isTest(t) && !byName.includes(t)).slice(0, 10)
      : [];
    // Tests that call a changed declaration of this file, directly or through up to two callers.
    const reached = new Set([src]);
    const calls = [];
    for (const level of [1, 2, 3]) {
      for (const e of ((impact && impact.edges) || []).filter((x) => x.level === level && ['ast', 'ast-dispatch', 'typed', 'resolved', 'interface'].includes(x.confidence) && !x.repo && reached.has(x.to.path))) {
        if (isTest(e.from.path)) calls.push(e.from.path);
        else reached.add(e.from.path);
      }
    }
    const callsSet = new Set(calls);
    const callers = [...callsSet].filter((t) => !byName.includes(t));
    const found = [
      ...byName.map((t) => ({ path: t, how: callsSet.has(t) ? 'name+call' : 'name' })),
      ...callers.map((t) => ({ path: t, how: 'call' })),
      ...grep.filter((t) => !callsSet.has(t)).map((t) => ({ path: t, how: 'reference' })),
    ].map((t) => ({ ...t, changed_in_pr: changedSet.has(t.path) }));
    found.sort((a, b) =>
      Number(b.changed_in_pr) - Number(a.changed_in_pr)
      || (TEST_HOW_RANK[b.how] || 0) - (TEST_HOW_RANK[a.how] || 0)
      || commonDirDepth(b.path, src) - commonDirDepth(a.path, src)
      || a.path.localeCompare(b.path)
    );
    out.push({ source: src, tests: found });
  }
  return { sources: out, tests_changed: changed.filter(isTest) };
}

function isPriorityTest(x) {
  return Boolean(x.changed_in_pr || x.how === 'call' || x.how === 'name+call');
}

function renderMarkdown(s) {
  const lines = [`## Machine evidence (collected ${s.collected_at}; leads to verify, not findings)`];
  if (s.ci) {
    lines.push('', `### CI at ${s.head.slice(0, 12)}`);
    if (s.ci.error) lines.push(`- unavailable: ${s.ci.error}`);
    else if (!s.ci.checks.length && !s.ci.statuses.length) lines.push('- no check runs or statuses reported');
    for (const c of s.ci.checks) lines.push(`- check "${c.name}"${c.app ? ` (${c.app})` : ''}: ${c.status}${c.conclusion ? ` / ${c.conclusion}` : ''}${c.title ? ` — ${c.title}` : ''}`);
    for (const st of s.ci.statuses) lines.push(`- status "${st.context}": ${st.state}${st.description ? ` — ${st.description}` : ''}`);
    for (const a of s.ci.annotations) lines.push(`  - ${a.check} annotation ${a.path}:${a.line} [${a.level}] ${a.message.replace(/\s+/g, ' ')}`);
  }
  if (s.linters.length) {
    lines.push('', '### Linters on changed files');
    for (const r of s.linters) {
      if (r.skipped) {
        lines.push(`- ${r.tool}: skipped (${r.reason}) — capability gap`);
        continue;
      }
      if (r.error) {
        lines.push(`- ${r.tool}: not run (${r.error})`);
        continue;
      }
      lines.push(`- ${r.tool}: ${r.total} hit(s)${r.total > r.hits.length ? `, first ${r.hits.length} shown` : ''}`);
      for (const h of r.hits) lines.push(`  - ${h.path}:${h.line}${h.rule ? ` [${h.rule}]` : ''} ${String(h.message).replace(/\s+/g, ' ').slice(0, 200)}${h.on_added_line ? ' (on an added line)' : ''}`);
    }
  }
  lines.push('', '### Test impact');
  if (!s.tests.sources.length) lines.push('- no changed Java/Python source files');
  const maxLoose = Math.max(0, envInt('ARW_MAX_TESTS_PER_SOURCE', 4));
  for (const t of s.tests.sources) {
    if (!t.tests.length) {
      lines.push(`- ${t.source}: no test found by name or reference`);
      continue;
    }
    const sorted = [...t.tests].sort((a, b) =>
      Number(Boolean(b.changed_in_pr)) - Number(Boolean(a.changed_in_pr))
      || (TEST_HOW_RANK[b.how] || 0) - (TEST_HOW_RANK[a.how] || 0)
      || commonDirDepth(b.path, t.source) - commonDirDepth(a.path, t.source)
      || a.path.localeCompare(b.path)
    );
    let shown = sorted;
    if (maxLoose > 0) {
      const priority = sorted.filter(isPriorityTest);
      const loose = sorted.filter((x) => !isPriorityTest(x));
      const looseBudget = Math.max(0, maxLoose - priority.length);
      shown = [...priority, ...loose.slice(0, looseBudget)];
    }
    const omitted = sorted.length - shown.length;
    const suffix = omitted > 0 ? ` (+${omitted} more in static.json)` : '';
    lines.push(`- ${t.source}: ${shown.map((x) => `${x.path} (${x.how}${x.changed_in_pr ? ', changed in this PR' : ', not changed in this PR'})`).join('; ')}${suffix}`);
  }
  lines.push(`- test files changed in this PR: ${s.tests.tests_changed.length ? s.tests.tests_changed.join(', ') : 'none'}`);
  return `${lines.join('\n')}\n`;
}

function collectStatic({ repo, checkout, base, head, changed: changedFiles, reviewable, parsed, local, repoCfg, api, impact = null, callees = null, flows = null, dbSchema = null, implicitSpec = null, log = () => {} }) {
  // git.changedFiles entries ({status, path}); deleted files have no head side.
  const changed = changedFiles.filter((f) => typeof f === 'string' || f.status !== 'D').map((f) => (typeof f === 'string' ? f : f.path));
  const s = {
    collected_at: nowIso(),
    head,
    base,
    ci: local ? null : ciChecks({ repo, head, files: changed, api, log }),
    linters: process.env.ARW_STATIC === 'off' ? [] : runLinters({ checkout, head, files: reviewable, repoCfg, parsed, callees, flows, dbSchema, implicitSpec, log }),
    tests: testImpact({ checkout, head, changed, impact }),
  };
  s.markdown = renderMarkdown(s);
  return s;
}

module.exports = { collectStatic, runLinters, testImpact, parseLines, renderMarkdown, isTest, semgrepConfig, scanAddedSecrets, DEFAULT_SEMGREP_RULES, run };
