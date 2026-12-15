'use strict';
// Offline fixture generation only. No review jobs, model calls or network.
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, sha256, sha256Value, readJson, writeJsonAtomic } = require('../src/lib/util');
const { git, diffPatch } = require('../src/lib/git');
const { validateCase } = require('../src/lib/eval');
const { parsePatch } = require('../src/lib/patch');
const { selectChecks } = require('../src/lib/viewpoint-checks');
const { scenarios: definitions } = require('./security-scenarios');

function scenarios() {
  return definitions().map(c => ({ ...c, id: 'sample-' + sha256(c.sourceText).slice(0, 12) }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function data(text) {
  return 'data ' + Buffer.byteLength(text) + '\n' + text + '\n';
}

// Import two commits directly so timestamps, identity and line endings are
// independent of global user settings. Each repository sees only one head.
function createRepo(repo, file, c) {
  fs.mkdirSync(repo);
  git(repo, ['init', '--quiet', '--template=', '--object-format=sha1', '-b', 'main']);
  const commit = (text, message, timestamp) =>
    'commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> ' + timestamp + ' +0000\n' +
    data(message + '\n') + 'M 100644 inline ' + file + '\n' + data(text) + '\n';
  git(repo, ['fast-import', '--quiet', '--done'], {
    input: commit(c.baseText, 'Define the service contract', 1700000000) +
      commit(c.sourceText, 'Implement the service method', 1700000001) + 'done\n',
  });
  git(repo, ['-c', 'core.autocrlf=false', 'read-tree', '-u', '--reset', 'HEAD']);
}

function inspect(root, create) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_INDEX_FILE ||
      process.env.GIT_OBJECT_DIRECTORY || process.env.GIT_COMMON_DIR) {
    throw Error('Run outside a Git hook with repository overrides cleared');
  }
  const cases = path.join(root, 'cases');
  const checklist = fs.readFileSync(path.join(ROOT, 'config/policies/checklist.md'), 'utf8');
  const rows = [];
  const all = scenarios();
  const manifestFile = path.join(root, 'manifest.json');
  const savedManifest = create ? null : readJson(manifestFile);
  if (!create) {
    if (!Array.isArray(savedManifest?.cases) || savedManifest.fingerprint !== sha256Value(savedManifest.cases)) {
      throw Error('Manifest fingerprint mismatch');
    }
    const files = fs.readdirSync(cases).filter(f => f.endsWith('.json')).sort();
    if (sha256Value(files) !== sha256Value(all.map(c => c.id + '.json').sort())) throw Error('Missing or unexpected case files');
  }
  for (const c of all) {
    const { id, pair_id, check, clean, expected, not_expected } = c;
    const repo = path.join(root, 'repos', id);
    const label = expected[0] || not_expected[0];
    const file = label.path;
    if (create) createRepo(repo, file, c);
    if (!fs.existsSync(path.join(repo, '.git', 'HEAD'))) throw Error(id + ': missing repository');
    const history = git(repo, ['log', '--root', '--no-renames', '--format=%H', '--name-only', 'HEAD']).trim().split(/\s+/);
    const [head, headFile, base, baseFile] = history;
    if (history.length !== 4 || headFile !== file || baseFile !== file) throw Error(id + ': unexpected fixture history');
    const entry = { id, repo, base, head, clean, expected, not_expected, pair_id, source: { kind: 'synthetic', check } };
    const dest = path.join(cases, id + '.json');
    if (create) writeJsonAtomic(dest, entry);
    const saved = readJson(dest);
    if (sha256Value(saved) !== sha256Value(entry)) throw Error(id + ': case revision or label mismatch');
    const gitCheck = new Map([[repo, { isRepo: true, commits: new Set([base, head]) }]]);
    const errors = validateCase(saved, { gitCheck });
    if (errors.length) throw Error(id + ': ' + errors.join(', '));
    // Read both pinned blobs in one process and compare their exact boundaries.
    const blobs = git(repo, ['cat-file', '--batch=%(objecttype) %(objectsize)'], {
      input: base + ':' + file + '\n' + head + ':' + file + '\n',
    });
    const blob = text => 'blob ' + Buffer.byteLength(text) + '\n' + text + '\n';
    if (blobs !== blob(c.baseText) + blob(c.sourceText)) throw Error(id + ': source mismatch');
    const files = parsePatch(diffPatch(repo, base, head));
    if (!files[0]?.hunks.some(h => h.lines.some(l => l.type === '+' && l.new_line === label.lines[0] &&
        l.text.trim().startsWith('return ')))) throw Error(id + ': label must point to the changed decision');
    if (!selectChecks(files, checklist, { hasSpec: false }).includes(check)) throw Error(id + ': missing ' + check);
    const { repo: localPath, ...portable } = entry;
    rows.push({ id, pair_id, check, base, head, clean, case_sha256: sha256Value(portable) });
  }
  const manifest = { version: 1, cases: rows, fingerprint: sha256Value(rows) };
  if (create) writeJsonAtomic(manifestFile, manifest);
  else if (sha256Value(savedManifest) !== sha256Value(manifest)) throw Error('Manifest content mismatch');
  return manifest;
}

function verify(dir) {
  return inspect(path.resolve(dir), false);
}

function build(dir) {
  const root = path.resolve(dir);
  if (fs.existsSync(path.join(root, 'manifest.json'))) return verify(root);
  if (fs.existsSync(root) && fs.readdirSync(root).length) throw Error('Refusing non-empty benchmark directory');
  fs.mkdirSync(path.join(root, 'repos'), { recursive: true });
  fs.mkdirSync(path.join(root, 'cases'));
  return inspect(root, true);
}

if (require.main === module) {
  try {
    const command = process.argv[2];
    if (!['build', 'verify'].includes(command) || process.argv.length !== 3) {
      throw Error('Usage: node scripts/security-benchmark.js build|verify');
    }
    const dir = process.env.ARW_EVAL_DIR || path.join(ROOT, 'evals/security-study');
    const start = Date.now();
    const manifest = command === 'build' ? build(dir) : verify(dir);
    console.log(JSON.stringify({ command, fingerprint: manifest.fingerprint, cases: manifest.cases.length,
      assigned: manifest.cases.length, elapsed_ms: Date.now() - start, model_review: 'NOT_RUN' }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { build, verify, scenarios };
