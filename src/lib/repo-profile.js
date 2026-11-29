'use strict';
// Zero-token repository profiler (profile.json v0).
// Inspects tracked file paths and manifest blobs at one git revision (no build,
// no execution of repo code) to classify languages, build systems, modules,
// wire/DB contracts, risk surfaces, available host tools, and archetype hints.
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const git = require('./git');
const { nowIso } = require('./util');

const LANG_EXT = new Map([
  ['.java', 'java'],
  ['.kt', 'kotlin'],
  ['.kts', 'kotlin'],
  ['.py', 'python'],
  ['.ts', 'typescript'],
  ['.tsx', 'typescript'],
  ['.js', 'javascript'],
  ['.jsx', 'javascript'],
  ['.mjs', 'javascript'],
  ['.cjs', 'javascript'],
  ['.go', 'go'],
  ['.rs', 'rust'],
  ['.swift', 'swift'],
  ['.cs', 'csharp'],
  ['.rb', 'ruby'],
  ['.php', 'php'],
  ['.scala', 'scala'],
  ['.sql', 'sql'],
]);

const CODE_LANGS = new Set(['java', 'kotlin', 'python', 'typescript', 'javascript', 'go', 'rust', 'swift', 'csharp', 'ruby', 'php', 'scala']);

const BUILD_DETECTORS = [
  ['maven', /(^|\/)pom\.xml$/],
  ['gradle', /(^|\/)build\.gradle(\.kts)?$/],
  ['npm', /(^|\/)package\.json$/],
  ['pnpm', /(^|\/)pnpm-workspace\.yaml$/],
  ['python', /(^|\/)(pyproject\.toml|setup\.py|setup\.cfg|requirements[^/]*\.txt)$/],
  ['go', /(^|\/)go\.(mod|work)$/],
  ['cargo', /(^|\/)Cargo\.toml$/],
  ['swiftpm', /(^|\/)Package\.swift$|\.xcodeproj\//],
  ['bazel', /(^|\/)(WORKSPACE(\.bazel)?|MODULE\.bazel)$/],
];

const CONTRACT_PATTERNS = {
  proto: /\.proto$/,
  graphql: /\.(graphql|gql)$/,
  avro: /\.avsc$/,
  openapi: /(^|\/)(openapi|swagger)[^/]*\.(ya?ml|json)$/i,
  migrations: /(^|\/)(migrations?|flyway|liquibase|changelog|alembic)\/[^/]+$|\.sql$/i,
};

const RISK_PATTERNS = [
  ['auth', /(^|\/)(auth|oauth|security|iam|rbac|jwt|sso|login|permission|keycloak)[^/]*(\/|\.)/i],
  ['money', /(^|\/)(billing|payment|invoice|ledger|wallet|pricing|checkout|settlement|tax|fee|currency)[^/]*(\/|\.)/i],
  ['db_migrations', /(^|\/)(migrations?|flyway|liquibase|alembic)\//i],
  ['messaging', /(^|\/)(kafka|rabbit|amqp|sqs|pubsub|event|events|consumer|producer|queue|worker|celery)[^/]*(\/|\.)/i],
  ['public_api', /(^|\/)(api|sdk|public|client|proto|openapi|graphql|controller|endpoint|routes?)[^/]*(\/|\.)/i],
];

let cachedHostTools = null;

function probeBinary(cmd, versionArgs = ['--version']) {
  try {
    const out = execFileSync(cmd, versionArgs, { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const first = String(out || '').trim().split(/\r?\n/)[0] || 'available';
    return { available: true, version: first.slice(0, 80) };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { available: false };
    const text = String((err && (err.stdout || err.stderr)) || '').trim().split(/\r?\n/)[0];
    if (text && !/not recognized|not found/i.test(text)) return { available: true, version: text.slice(0, 80) };
    return { available: false };
  }
}

function detectHostTools(env = process.env) {
  if (cachedHostTools && env === process.env) return cachedHostTools;
  const bin = (k, def) => env[k] || def;
  const tools = {
    javac: probeBinary(env.ARW_JAVA_HOME ? path.join(env.ARW_JAVA_HOME, 'bin', 'javac') : 'javac', ['-version']),
    javap: probeBinary(env.ARW_JAVA_HOME ? path.join(env.ARW_JAVA_HOME, 'bin', 'javap') : 'javap', ['-version']),
    semgrep: probeBinary(bin('ARW_SEMGREP_BIN', 'semgrep'), ['--version']),
    ruff: probeBinary(bin('ARW_RUFF_BIN', 'ruff'), ['--version']),
    pmd: probeBinary(bin('ARW_PMD_BIN', 'pmd'), ['--version']),
    'ast-grep': probeBinary(bin('ARW_AST_GREP_BIN', 'ast-grep'), ['--version']),
    ctags: probeBinary(bin('ARW_CTAGS_BIN', 'ctags'), ['--version']),
  };
  if (env === process.env) cachedHostTools = tools;
  return tools;
}

function detectModules(files) {
  const dirs = new Set();
  for (const f of files) {
    if (/(^|\/)src\//.test(f) && /(pom\.xml|build\.gradle(\.kts)?|package\.json|Cargo\.toml|go\.mod)$/.test(f)) continue;
    if (/(^|\/)(pom\.xml|build\.gradle(\.kts)?|Cargo\.toml|go\.mod|Package\.swift)$/.test(f)) {
      const d = path.posix.dirname(f);
      if (d !== '.') dirs.add(d);
    } else if (/^[^/]+\/package\.json$/.test(f) || /^(packages|apps|services|libs|modules)\/[^/]+\/package\.json$/.test(f)) {
      dirs.add(path.posix.dirname(f));
    }
  }
  const sorted = [...dirs].sort();
  return { modules: sorted.slice(0, 50), total_modules: sorted.length };
}

function inferArchetypes({ languages, buildSystems, modules, contracts, riskSurfaces, files }) {
  const hints = [];
  const codeLangs = languages.filter((l) => CODE_LANGS.has(l.lang) && l.pct >= 5);
  const hasFrontend = languages.some((l) => l.lang === 'typescript' || l.lang === 'javascript');
  const hasMobile = languages.some((l) => l.lang === 'swift' || l.lang === 'kotlin');
  const hasBackend = languages.some((l) => ['java', 'python', 'go', 'rust', 'csharp', 'kotlin'].includes(l.lang));
  if (codeLangs.length >= 2 && (hasFrontend || hasMobile || buildSystems.length >= 2)) hints.push('polyglot-monorepo');
  if (modules.total_modules >= 2 && hasBackend) hints.push('multi-module-backend');
  if (riskSurfaces.includes('messaging') || contracts.proto.length > 0 || contracts.avro.length > 0) hints.push('event-driven');
  const hasAppEntry = files.some((f) => /(^|\/)(Dockerfile|docker-compose|helm|k8s|deploy|cmd\/|server\/|controllers?\/)/i.test(f));
  const hasLibLayout = files.some((f) => /(^|\/)(pkg\/|lib\/|sdk\/|src\/main\/java\/)/i.test(f)) && (buildSystems.includes('go') || buildSystems.includes('cargo') || buildSystems.includes('maven') || buildSystems.includes('npm') || buildSystems.includes('python'));
  if (hasLibLayout && !hasAppEntry && modules.total_modules <= 2) hints.push('library-sdk');
  if (!hints.length) hints.push('single-service');
  return hints;
}

function buildRepoProfile({ checkout, rev = 'HEAD', repo = null, probeTools = true, env = process.env }) {
  const revision = git.revParse(checkout, rev);
  const raw = git.git(checkout, ['ls-tree', '-r', '--name-only', '-z', revision], { allowFail: true }) || '';
  const files = raw.split('\0').filter(Boolean);

  const langCounts = new Map();
  let codeTotal = 0;
  for (const f of files) {
    if (/(^|\/)(node_modules|vendor|dist|target|build|__generated__)\//.test(f)) continue;
    const ext = path.posix.extname(f).toLowerCase();
    const lang = LANG_EXT.get(ext);
    if (!lang) continue;
    langCounts.set(lang, (langCounts.get(lang) || 0) + 1);
    if (CODE_LANGS.has(lang)) codeTotal += 1;
  }
  const denom = Math.max(1, codeTotal);
  const languages = [...langCounts.entries()]
    .map(([lang, count]) => ({ lang, files: count, pct: Math.round((count / denom) * 1000) / 10 }))
    .sort((a, b) => b.files - a.files || a.lang.localeCompare(b.lang));

  const buildSystems = BUILD_DETECTORS.filter(([, re]) => files.some((f) => re.test(f))).map(([name]) => name);
  const modInfo = detectModules(files);

  const contracts = {};
  for (const [kind, re] of Object.entries(CONTRACT_PATTERNS)) {
    const matched = files.filter((f) => re.test(f));
    contracts[kind] = matched.slice(0, 20);
  }

  const riskSurfaces = RISK_PATTERNS.filter(([, re]) => files.some((f) => re.test(f))).map(([name]) => name);
  const hostTools = probeTools ? detectHostTools(env) : {};
  const archetypeHints = inferArchetypes({ languages, buildSystems, modules: modInfo, contracts, riskSurfaces, files });

  return {
    schema_version: '1.0',
    generated_at: nowIso(),
    repo: repo || path.basename(path.resolve(checkout)),
    revision,
    total_files: files.length,
    languages,
    build_systems: buildSystems,
    modules: modInfo.modules,
    total_modules: modInfo.total_modules,
    contract_files: contracts,
    risk_surfaces: riskSurfaces,
    host_tools: hostTools,
    archetype_hints: archetypeHints,
  };
}

function renderProfileLine(profile) {
  if (!profile) return '';
  const langs = (profile.languages || []).slice(0, 4).map((l) => `${l.lang} (${l.files})`).join(', ') || 'unknown';
  const builds = (profile.build_systems || []).join(', ') || 'none';
  const hints = (profile.archetype_hints || []).join(', ');
  const tools = Object.entries(profile.host_tools || {}).filter(([, v]) => v && v.available).map(([k]) => k);
  return `${langs} · build: ${builds}${profile.total_modules ? ` (${profile.total_modules} modules)` : ''} · archetype: ${hints}${tools.length ? ` · tools: ${tools.join(', ')}` : ''}`;
}

function renderProfileSummary(profile) {
  if (!profile) return '';
  const lines = ['', '## Repository profile (deterministic, zero-token)'];
  lines.push(`- ${renderProfileLine(profile)}`);
  const contracts = Object.entries(profile.contract_files || {}).filter(([, v]) => v && v.length).map(([k, v]) => `${k}: ${v.length}`);
  if (contracts.length) lines.push(`- contracts: ${contracts.join(', ')}`);
  if (profile.risk_surfaces && profile.risk_surfaces.length) lines.push(`- risk surfaces: ${profile.risk_surfaces.join(', ')}`);
  return `${lines.join('\n')}\n`;
}

module.exports = { buildRepoProfile, detectHostTools, renderProfileSummary, renderProfileLine };
