'use strict';
// Eval harness: replay labelled changes through the whole review and score
// the result, so a prompt, model or code change is measured, not guessed.
//
//   evals/cases/<id>.json   a commit range in a local clone + labels:
//     expected:     defects a good review must report (path, lines, keywords)
//     not_expected: known false positives (reporting them costs precision)
//   evals/runs/<run id>/    one isolated runs dir per case, logs, scorecard
//
// Each case runs as `arw review --local <repo> --base <base> --head <head>`
// in its own process and runs directory. Scoring is model-free.
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, readJson, readJsonIfExists, writeJsonAtomic, writeFileAtomic, ensureDir, nowIso, envInt, sha256 } = require('./util');
const { worktreeRoot } = require('./runs');
const { revisionDir, toolDigest } = require('./freeze');
const { packetRel } = require('./driver');
const { words, SEVERITY_RANK } = require('./cluster');
const { effectiveAliases } = require('./outcome');
const git = require('./git');
const measure = require('./eval-measure');
const stats = require('./eval-stats');
const { calibrate, renderCalibration } = require('./eval-calibration');
const { diagnose, renderDiagnosis } = require('./eval-diagnose');
const { lastUsageLimit } = require('./quota');

const LINE_SLACK = 3;
const ARCHETYPES = ['bff-lib', 'polyglot-monorepo', 'event-microservice', 'core-sdk'];
const FLAGS = ['singleRole', 'singleAgent', 'freeReview', 'skipSeams', 'skipRebuttals', 'skipSynthesis'];
// Named configurations, to compare on the same cases (same model and inputs):
// what the multi-agent waves add over one reviewer.
const CONFIGS = {
  // The traditional baseline: one prompt, one call (config/baselines).
  'raw-prompt': { raw: true },
  'single-agent': { singleAgent: true },
  // Only the whole-PR free reviews: set ARW_HUNT_LENSES in the matrix cell.
  'free-review': { freeReview: true },
  'multi-agent': { singleAgent: false },
};

function evalDir() {
  return process.env.ARW_EVAL_DIR ? path.resolve(process.env.ARW_EVAL_DIR) : path.join(ROOT, 'evals');
}
const casesDir = () => path.join(evalDir(), 'cases');
const runsDir = () => path.join(evalDir(), 'runs');

// ---------- cases ----------
function checkLabel(l, at, errors) {
  if (l?.root_cause_id !== undefined && (typeof l.root_cause_id !== 'string' || !/^[A-Za-z0-9._-]+$/.test(l.root_cause_id))) errors.push(at + ': invalid root_cause_id');
  if (!l || typeof l !== 'object') return errors.push(`${at}: must be an object`);
  if (!/^[A-Za-z0-9._-]+$/.test(String(l.id || ''))) errors.push(`${at}.id: letters, digits, . _ -`);
  // A prose label (a reviewer's comment without coordinates) is scoped to
  // `paths` when known and always matched by keywords: never by prose alone.
  if (l.prose !== undefined) {
    if (typeof l.prose !== 'string' || !l.prose.trim()) errors.push(`${at}.prose: the comment text`);
    if (!Array.isArray(l.keywords) || !l.keywords.length) errors.push(`${at}: a prose label needs keywords`);
    if (l.paths !== undefined && !(Array.isArray(l.paths) && l.paths.every((p) => typeof p === 'string' && p))) errors.push(`${at}.paths: list of files`);
    if (l.min_keywords !== undefined && !(Number.isInteger(l.min_keywords) && l.min_keywords >= 1)) errors.push(`${at}.min_keywords: a positive integer`);
    for (const [i, a] of (l.anchors || []).entries()) if (!a || typeof a.path !== 'string' || !(Array.isArray(a.lines) && a.lines.length === 2)) errors.push(`${at}.anchors[${i}]: { path, lines: [start, end] }`);
  } else if (!l.path || typeof l.path !== 'string') errors.push(`${at}.path: the file the defect is in`);
  if (l.lines !== undefined && !(Array.isArray(l.lines) && l.lines.length === 2 && l.lines.every(Number.isInteger) && l.lines[0] <= l.lines[1])) errors.push(`${at}.lines: [start, end]`);
  if (l.keywords !== undefined && !(Array.isArray(l.keywords) && l.keywords.every((k) => typeof k === 'string' && k.trim()))) errors.push(`${at}.keywords: list of words`);
  if (l.severity_at_least !== undefined && !SEVERITY_RANK[l.severity_at_least]) errors.push(`${at}.severity_at_least: P1..P4`);
  if (l.excluded !== undefined && !(typeof l.excluded === 'string' && l.excluded.trim())) errors.push(`${at}.excluded: why the label is wrong for the case's commits`);
  return errors;
}

// A label a person found wrong for the case's commits keeps its reason in the
// case file and is left out of scoring: neither a miss nor a hit.
const scoredLabels = (labels) => (labels || []).filter((l) => l.excluded === undefined);
const excludedLabels = (labels) => (labels || []).filter((l) => l.excluded !== undefined).map((l) => ({ id: l.id, reason: l.excluded }));

function parseBatchCheck(refs, stdout) {
  const commits = new Set();
  const lines = String(stdout || '').split(/\r?\n/);
  for (let i = 0; i < refs.length; i += 1) {
    if (/^[0-9a-f]{40} commit \d+$/.test((lines[i] || '').trim())) commits.add(refs[i]);
  }
  return commits;
}

function verifyRepoCommitsSync(repo, refs) {
  if (!fs.existsSync(repo)) return { isRepo: false, commits: new Set() };
  const probe = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (probe.error || probe.status !== 0) return { isRepo: false, commits: new Set() };
  if (!refs.length) return { isRepo: true, commits: new Set() };
  const input = `${refs.map((r) => `${r}^{commit}`).join('\n')}\n`;
  const res = spawnSync('git', ['cat-file', '--batch-check'], { cwd: repo, input, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (res.error || res.status !== 0) return { isRepo: true, commits: new Set() };
  return { isRepo: true, commits: parseBatchCheck(refs, res.stdout) };
}

function runGitAsync(cwd, args, input = null) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('git', args, { cwd, windowsHide: true, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'ignore'] });
    } catch {
      resolve({ ok: false, stdout: '' });
      return;
    }
    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    child.on('error', () => resolve({ ok: false, stdout: '' }));
    child.on('close', (code) => resolve({ ok: code === 0, stdout: Buffer.concat(chunks).toString('utf8') }));
    if (input != null) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

async function verifyRepoCommitsAsync(repo, refs) {
  if (!fs.existsSync(repo)) return { isRepo: false, commits: new Set() };
  const probe = await runGitAsync(repo, ['rev-parse', '--git-dir']);
  if (!probe.ok) return { isRepo: false, commits: new Set() };
  if (!refs.length) return { isRepo: true, commits: new Set() };
  const input = `${refs.map((r) => `${r}^{commit}`).join('\n')}\n`;
  const res = await runGitAsync(repo, ['cat-file', '--batch-check'], input);
  if (!res.ok) return { isRepo: true, commits: new Set() };
  return { isRepo: true, commits: parseBatchCheck(refs, res.stdout) };
}

function collectRepoRefs(rawCases) {
  const byRepo = new Map();
  for (const { c } of rawCases) {
    if (!c || typeof c !== 'object' || !c.repo || !path.isAbsolute(c.repo)) continue;
    if (!byRepo.has(c.repo)) byRepo.set(c.repo, new Set());
    const set = byRepo.get(c.repo);
    for (const k of ['base', 'head']) {
      if (typeof c[k] === 'string' && c[k] && !c[k].startsWith('-') && !/[\r\n]/.test(c[k])) set.add(c[k]);
    }
    if (Array.isArray(c.pushes)) {
      for (const p of c.pushes) if (typeof p === 'string' && p && !p.startsWith('-') && !/[\r\n]/.test(p)) set.add(p);
    }
  }
  return byRepo;
}

function validateCase(c, { gitCheck = null } = {}) {
  const errors = [];
  if (!c || typeof c !== 'object') return ['a case is a JSON object'];
  if (!/^[A-Za-z0-9._-]+$/.test(String(c.id || ''))) errors.push('id: letters, digits, . _ -');
  if (c.fix_revision_available !== undefined && typeof c.fix_revision_available !== 'boolean') errors.push('fix_revision_available: boolean');
  if (c.ground_truth_confidence !== undefined && !['confirmed','approximate'].includes(c.ground_truth_confidence)) errors.push('ground_truth_confidence: confirmed or approximate');
  const checked = gitCheck && c.repo ? gitCheck.get(c.repo) : null;
  if (!c.repo || !path.isAbsolute(c.repo)) errors.push('repo: absolute path of a local clone');
  else if (checked ? !checked.isRepo : !fs.existsSync(c.repo) || !git.git(c.repo, ['rev-parse', '--git-dir'], { allowFail: true })) errors.push(`repo: ${c.repo} is not a git repository`);
  for (const k of ['base', 'head']) if (!c[k] || typeof c[k] !== 'string' || c[k].startsWith('-') || /[\r\n]/.test(c[k])) errors.push(`${k}: a commit or ref`);
  if (c.pushes !== undefined) {
    if (!Array.isArray(c.pushes) || c.pushes.length < 2 || c.pushes.some((p) => typeof p !== 'string' || !p || p.startsWith('-') || /[\r\n]/.test(p))) {
      errors.push('pushes: array of at least 2 commit refs');
    }
  }
  if (!errors.length) {
    for (const k of ['base', 'head']) {
      const ok = checked ? checked.commits.has(c[k]) : Boolean(git.git(c.repo, ['rev-parse', '--verify', '--quiet', `${c[k]}^{commit}`], { allowFail: true }));
      if (!ok) errors.push(`${k}: ${c[k]} is not a commit in ${c.repo}`);
    }
    for (const [i, ref] of (c.pushes || []).entries()) {
      const ok = checked ? checked.commits.has(ref) : Boolean(git.git(c.repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true }));
      if (!ok) errors.push(`pushes[${i}]: ${ref} is not a commit in ${c.repo}`);
    }
  }
  (c.expected || []).forEach((l, i) => checkLabel(l, `expected[${i}]`, errors));
  (c.not_expected || []).forEach((l, i) => checkLabel(l, `not_expected[${i}]`, errors));
  if (c.clean !== undefined && typeof c.clean !== 'boolean') errors.push('clean: boolean');
  if (c.clean && (c.expected || []).length) errors.push('clean: a clean negative-control PR must have no expected defects');
  if (!c.clean && !(c.expected || []).length && !(c.not_expected || []).length) errors.push('label at least one expected or not_expected defect (or set clean: true)');
  if (c.archetype !== undefined && !ARCHETYPES.includes(c.archetype)) errors.push(`archetype: one of ${ARCHETYPES.join(', ')}`);
  if (c.ticket !== undefined && (typeof c.ticket !== 'string' || !c.ticket.trim())) errors.push('ticket: path to a ticket evidence file');
  if (c.repos_file !== undefined && (typeof c.repos_file !== 'string' || !c.repos_file.trim())) errors.push('repos_file: path to a repos.json file');
  for (const k of Object.keys(c.flags || {})) if (!FLAGS.includes(k)) errors.push(`flags.${k}: one of ${FLAGS.join(', ')}`);
  return errors;
}

// Single canonical labels hash shared by preflight, scoring, rescore, and quality audit.
function labelsDigest(c) {
  return sha256(JSON.stringify([scoredLabels(c?.expected), c?.not_expected, c?.clean]));
}

// Shared benchmark scoring eligibility predicate across aggregate, exclusion,
// compare, and pairedStats. Drifted or unverified runs stay in cost totals
// but never enter recall, precision, or paired comparison.
function isScoreEligible(s) {
  if (!s || s.status === 'NO_RESULT') return false;
  const v = s.inputs?.verification_status;
  if (v === 'DRIFT' || v === 'UNVERIFIED') return false;
  if (s.inputs?.preflight_drift === true || s.inputs?.artifact_drift === true) return false;
  return true;
}

// Deterministic eval preflight: resolve the effective merge-base and comparable
// diff before any model call so divergent bases (e.g., martian-keycloak-36880),
// unrelated histories (no merge-base), criss-cross merges, empty diffs and
// broken push chains fail fast at zero token cost.
function preflightCase(c) {
  const errors = [];
  const { comparableDiff } = require('./eval-patch');
  const labels_sha256 = labelsDigest(c);
  const baseOut = {
    ok: false,
    errors,
    id: c?.id || null,
    declared_base: null,
    requested_base: c?.source?.requested_base || c?.base || null,
    effective_base: null,
    base: null,
    head: c?.head || null,
    diff_sha256: null,
    comparable_sha256: null,
    labels_sha256,
    base_resolution: 'merge-base-v1',
  };
  if (!c || typeof c !== 'object') {
    errors.push('invalid case object');
    return baseOut;
  }
  const caseErrors = Array.isArray(c.errors) && c.errors.length ? c.errors : validateCase(c);
  if (caseErrors.length) {
    errors.push(...caseErrors);
    return baseOut;
  }
  const resolveRef = (ref, label) => {
    try {
      return git.revParse(c.repo, ref);
    } catch {
      errors.push(`${label}: cannot resolve commit ${ref}`);
      return null;
    }
  };
  const declaredBase = resolveRef(c.base, 'base');
  const head = resolveRef(c.head, 'head');
  if (errors.length) return baseOut;
  baseOut.declared_base = declaredBase;
  baseOut.head = head;
  const checkPair = (baseRef, headRef, label) => {
    const mbs = git.mergeBases(c.repo, baseRef, headRef);
    if (mbs.length === 0) {
      errors.push(`${label}: merge-base not found between ${baseRef.slice(0, 12)} and ${headRef.slice(0, 12)}`);
      return null;
    }
    if (mbs.length > 1) {
      errors.push(`${label}: multiple merge-bases found (${mbs.length}) between ${baseRef.slice(0, 12)} and ${headRef.slice(0, 12)}`);
      return null;
    }
    const effective = mbs[0];
    if (effective === headRef) {
      errors.push(`${label}: effective base equals head (no commits to review)`);
      return null;
    }
    let patch;
    try {
      patch = git.diffPatch(c.repo, effective, headRef);
    } catch (e) {
      errors.push(`${label}: failed to compute diff (${e.message})`);
      return null;
    }
    if (!patch || !patch.trim()) {
      errors.push(`${label}: empty diff between effective base and head`);
      return null;
    }
    return {
      effective_base: effective,
      head: headRef,
      diff_sha256: sha256(patch),
      comparable_sha256: comparableDiff(patch),
    };
  };
  const mainPair = checkPair(declaredBase, head, 'preflight');
  if (mainPair) {
    baseOut.effective_base = mainPair.effective_base;
    baseOut.base = mainPair.effective_base;
    baseOut.requested_base = c.source?.requested_base && declaredBase === mainPair.effective_base ? c.source.requested_base : declaredBase;
    baseOut.diff_sha256 = mainPair.diff_sha256;
    baseOut.comparable_sha256 = mainPair.comparable_sha256;
  }
  if (Array.isArray(c.pushes) && c.pushes.length) {
    const pushes = [];
    for (const [i, ref] of c.pushes.entries()) {
      const pHead = resolveRef(ref, `pushes[${i}]`);
      if (!pHead) continue;
      const pair = checkPair(declaredBase, pHead, `pushes[${i}]`);
      if (pair) pushes.push(pair);
    }
    if (pushes.length && pushes.length === c.pushes.length && head && pushes[pushes.length - 1].head !== head) {
      errors.push(`pushes[${pushes.length - 1}]: final push ${pushes[pushes.length - 1].head.slice(0, 12)} does not match head ${head.slice(0, 12)}`);
    }
    baseOut.pushes = pushes;
  }
  baseOut.ok = errors.length === 0;
  return baseOut;
}

function effectiveBaseFor(c) {
  if (!c?.repo || !c?.base || !c?.head) return c?.base || null;
  try {
    const mbs = git.mergeBases(c.repo, c.base, c.head);
    if (mbs.length === 1) return mbs[0];
  } catch { /* fallback */ }
  return c.base;
}

function parseRepoMap(raw) {
  if (!raw || typeof raw !== 'string' || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        return Object.entries(obj).filter(([, v]) => typeof v === 'string' && v.trim());
      }
    } catch {
      return [];
    }
  }
  const pairs = [];
  for (const part of trimmed.split(/[;,]/)) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k && v) pairs.push([k, v]);
  }
  return pairs;
}

function resolveCaseRepo(repo, env = process.env) {
  if (!repo || typeof repo !== 'string') return repo;
  const pairs = parseRepoMap(env && env.ARW_EVAL_REPO_MAP);
  if (!pairs.length) return repo;
  const norm = (s) => String(s || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const cmp = (s) => (process.platform === 'win32' ? norm(s).toLowerCase() : norm(s));
  const target = cmp(repo);
  const base = path.posix.basename(target);
  for (const [k, v] of pairs) if (cmp(k) === target) return path.resolve(v);
  for (const [k, v] of pairs) {
    const kc = cmp(k);
    if (kc && target.startsWith(`${kc}/`)) {
      return path.resolve(path.join(v, norm(repo).slice(norm(k).length + 1)));
    }
  }
  for (const [k, v] of pairs) if (cmp(k) === base) return path.resolve(v);
  return repo;
}

function readRawCases({ only } = {}) {
  const dir = casesDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => {
    const file = path.join(dir, f);
    const c = readJson(file);
    if (c && typeof c === 'object' && c.repo) c.repo = resolveCaseRepo(c.repo);
    return { file, c };
  }).filter(({ c }) => !only || (c && only.includes(c.id)));
}

function loadCases({ only } = {}) {
  const raw = readRawCases({ only });
  if (!raw.length) return [];
  const gitCheck = new Map();
  for (const [repo, refs] of collectRepoRefs(raw)) gitCheck.set(repo, verifyRepoCommitsSync(repo, [...refs]));
  return raw.map(({ file, c }) => ({ ...c, file, errors: validateCase(c, { gitCheck }) }));
}

async function loadCasesAsync({ only } = {}) {
  const raw = readRawCases({ only });
  if (!raw.length) return [];
  const entries = [...collectRepoRefs(raw).entries()];
  const results = await Promise.all(entries.map(async ([repo, refs]) => [repo, await verifyRepoCommitsAsync(repo, [...refs])]));
  const gitCheck = new Map(results);
  return raw.map(({ file, c }) => ({ ...c, file, errors: validateCase(c, { gitCheck }) }));
}

// ---------- scoring ----------
// The findings a reader of the review would see: valid, not withdrawn by
// the red team, not folded into another as a duplicate.
function reviewFindings(runDir) {
  // A raw-prompt run: the model's findings as written, nothing withdrawn.
  const rawFile = path.join(runDir, 'raw-review.json');
  if (fs.existsSync(rawFile)) {
    const r = readJson(rawFile);
    const usage = { calls: r.receipts.length, input_tokens: 0, output_tokens: 0, elapsed_ms: 0 };
    for (const x of r.receipts) {
      usage.input_tokens += (x.usage && x.usage.input_tokens) || 0;
      usage.output_tokens += (x.usage && x.usage.output_tokens) || 0;
      usage.elapsed_ms += x.elapsed_ms || 0;
    }
    return { raw: true, revision: { base: r.base, head: r.head, diff_sha256: r.diff_sha256, comparable_sha256: r.comparable_sha256 }, validation: { status: r.status, complete: r.status === 'EXECUTED_PASS', recommendation: null, usage }, shown: r.findings.map((f) => ({ ...f, label: null, state: null })), withdrawn: [] };
  }
  const pointer = readJsonIfExists(path.join(runDir, 'review', 'context.json'));
  if (!pointer) return null;
  const dir = revisionDir(runDir, pointer.context_id);
  const validation = readJsonIfExists(path.join(dir, 'validation.json'));
  if (!validation) return null;
  const byId = new Map();
  for (const job of validation.jobs) {
    if (job.status !== 'EXECUTED_PASS') continue;
    const packet = readJsonIfExists(path.join(dir, packetRel(job.unit_id, job.role)));
    if (packet) for (const f of packet.findings) byId.set(f.id, f);
  }
  const synthesis = validation.synthesis && validation.synthesis.valid ? readJsonIfExists(path.join(dir, 'synthesis.json')) : null;
  const aliased = new Set(effectiveAliases(synthesis, validation.findings).map((a) => a.id));
  const shown = [];
  const withdrawn = [];
  const pendingContract = [];
  for (const meta of validation.findings) {
    const f = byId.get(meta.id);
    if (!f || aliased.has(meta.id) || (meta.canonical === false && !meta.review_visible)) continue;
    // Contract uncertainty remains visible without becoming a label hit.
    if (meta.rebuttal_calibration && meta.bucket === 'needs_verification') {
      pendingContract.push(meta.id);
      continue;
    }
    (meta.state === 'withdrawn' ? withdrawn : shown).push({
      ...f,
      label: meta.label,
      state: meta.state,
      bucket: meta.bucket || (meta.suggestion ? 'suggestion' : 'defect'),
      pre_existing: Boolean(meta.pre_existing),
      test_only: Boolean(meta.test_only),
      trust_tier: meta.trust_tier || null,
    });
  }
  const ctx = readJsonIfExists(path.join(dir, 'context.json'));
  const source = ctx?.source;
  const revision = source && ctx.context_digest === pointer.context_digest && validation.context_digest === pointer.context_digest
    ? { base: source.base_sha, head: source.head_sha, diff_sha256: source.patch_sha256 } : null;
  if (revision) {
    const patchFile = path.join(dir, 'review.patch');
    const patch = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : null;
    if (patch === null || sha256(patch) !== revision.diff_sha256) revision.diff_sha256 = null;
    else revision.comparable_sha256 = require('./eval-patch').comparableDiff(patch);
  }
  const hidden = [...aliased].map(id => byId.get(id)).filter(Boolean);
  return { validation, shown, withdrawn, revision, hidden, dir, pendingContract };
}

// Never adopt a rejected candidate. Keep only pointers to packet attempts
// with recorded validator errors, separate from scored findings.
function rejectedPackets(dir) {
  if (!dir) return [];
  const receipts = readJsonIfExists(path.join(dir, 'receipts.json'), {});
  const out = [];
  for (const [file, attempts] of Object.entries(receipts || {})) {
    if (!file.startsWith('packets/') || !Array.isArray(attempts)) continue;
    for (const r of attempts) {
      if (!(r.validation_errors > 0) || !/^attempts\/[\w-]+$/.test(r.attempt_dir || '')) continue;
      try {
        const raw = fs.readFileSync(path.join(dir, r.attempt_dir, 'raw-candidate.txt'), 'utf8');
        const packet = require('./util').parseModelJson(raw);
        if (!Array.isArray(packet?.findings)) continue;
        for (const f of packet.findings) {
          if (!f || typeof f.id !== 'string' || !Array.isArray(f.evidence)) continue;
          const evidence = f.evidence.filter(e => e?.kind === 'code' && typeof e.path === 'string' && Number.isInteger(e.start_line) && Number.isInteger(e.end_line));
          out.push({ id:f.id, evidence, attempt:r.attempt_dir, title:String(f.title || ''), asis:String(f.asis || ''), tobe:String(f.tobe || '') });
        }
      } catch { /* missing or unparsable attempt cannot prove a candidate */ }
    }
  }
  return out;
}

function matchesWithSlack(f, label, slack) {
  const scope = label.path ? [label.path] : label.paths || [];
  const ev = (f.evidence || []).filter((e) => e.kind === 'code' && (!scope.length || scope.includes(e.path)));
  if (!ev.length) return false;
  if (label.lines && !ev.some((e) => e.start_line <= label.lines[1] + slack && label.lines[0] <= e.end_line + slack)) return false;
  if (label.keywords && label.keywords.length) {
    const text = `${f.title} ${f.asis} ${f.tobe} ${f.impact || ''}`.toLowerCase();
    if (label.keywords.filter((k) => text.includes(k.toLowerCase())).length < (label.min_keywords || 1)) return false;
  }
  return true;
}

function matches(f, label) {
  return matchesWithSlack(f, label, LINE_SLACK);
}

// A person's link of a finding to a label (`arw eval label --to`) is an
// anchor: a finding at that code meets the label on every later score.
function hitsLabelWithSlack(f, label, slack) {
  if ((label.anchors || []).some((a) => matchesWithSlack(f, { path: a.path, lines: a.lines }, slack))) return true;
  return matchesWithSlack(f, label, slack);
}

function hitsLabel(f, label) {
  return hitsLabelWithSlack(f, label, LINE_SLACK);
}

const CONTEXT_DECL_RE = /^\s*(?:(?:public|private|protected|abstract|final|static|sealed|non-sealed|export|default)\s+)*(?:class|interface|enum|record)\b/;

function isContextQuote(ev, label) {
  if (!ev || ev.kind !== 'code') return false;
  const quote = String(ev.quote || '');
  if (CONTEXT_DECL_RE.test(quote)) return true;
  const evSpan = Number.isInteger(ev.start_line) && Number.isInteger(ev.end_line) ? ev.end_line - ev.start_line + 1 : 0;
  const labelSpan = Array.isArray(label?.lines) ? label.lines[1] - label.lines[0] + 1 : 0;
  return evSpan >= 20 && labelSpan > 0 && labelSpan <= 3;
}

// Non-breaking offline L1 sensitivity audit for recall hits. Preserves
// legacy_label_hits while separately flagging slack-only, single-quote-dependent,
// context-quote-only, anchor-only, and multi-label finding overlap.
function labelSensitivity(findings, labels) {
  const list = Array.isArray(findings) ? findings : [];
  const expected = (Array.isArray(labels) ? labels : []).filter((l) => l && l.excluded === undefined);
  const prose = assignProse(list, expected);
  const hitsByLabel = new Map();
  const labelsByFinding = new Map();

  for (const l of expected) {
    const matched = l.approx
      ? list.filter((f) => (prose[l.id] || []).includes(f.id))
      : list.filter((f) => hitsLabel(f, l));
    hitsByLabel.set(l.id, matched);
    for (const f of matched) {
      if (!labelsByFinding.has(f.id)) labelsByFinding.set(f.id, []);
      labelsByFinding.get(f.id).push(l.id);
    }
  }

  const pairs = [];
  const labelRows = [];
  for (const l of expected) {
    const matched = hitsByLabel.get(l.id) || [];
    const hasLineConstraint = Boolean(l.lines || (l.anchors || []).some((a) => a.lines));
    const pairRows = matched.map((f) => {
      const evs = Array.isArray(f.evidence) ? f.evidence : [];
      const codeIndices = evs.flatMap((e, idx) => (e && e.kind === 'code' ? [idx] : []));
      const zeroSlack = l.approx ? null : hasLineConstraint ? hitsLabelWithSlack(f, l, 0) : null;
      const anchorOnly = !l.approx && Boolean((l.anchors || []).length) && !matchesWithSlack(f, l, LINE_SLACK) && hitsLabelWithSlack(f, l, LINE_SLACK);
      const criticalQuotes = [];
      if (!l.approx && codeIndices.length >= 2) {
        for (const idx of codeIndices) {
          const reduced = { ...f, evidence: evs.filter((_, j) => j !== idx) };
          if (!hitsLabelWithSlack(reduced, l, LINE_SLACK)) criticalQuotes.push(idx);
        }
      }
      const matchingCodeIndices = l.approx
        ? []
        : codeIndices.filter((idx) => hitsLabelWithSlack({ ...f, evidence: [evs[idx]] }, l, LINE_SLACK));
      const contextQuoteOnly = !l.approx && matchingCodeIndices.length > 0 && matchingCodeIndices.every((idx) => isContextQuote(evs[idx], l));
      const sharedLabels = labelsByFinding.get(f.id) || [l.id];
      const pair = {
        label_id: l.id,
        finding_id: f.id,
        legacy_hit: true,
        zero_slack_hit: zeroSlack,
        slack_only: zeroSlack === false,
        anchor_only: anchorOnly,
        single_quote_dependent: criticalQuotes.length > 0,
        critical_quotes: criticalQuotes,
        context_quote_only: contextQuoteOnly,
        shared_finding_labels: sharedLabels,
      };
      pairs.push(pair);
      return pair;
    });

    const legacyHit = pairRows.length > 0;
    const zeroSlackHit = !legacyHit ? false : !hasLineConstraint || l.approx ? null : pairRows.some((p) => p.zero_slack_hit === true);
    const contextQuoteOnly = legacyHit && !l.approx && pairRows.every((p) => p.context_quote_only);
    const anchorOnly = legacyHit && pairRows.every((p) => p.anchor_only);
    const allSingleQuoteDep = legacyHit && pairRows.every((p) => p.single_quote_dependent);
    const allSharedFinding = legacyHit && pairRows.every((p) => p.shared_finding_labels.length > 1);
    const reasons = [];
    if (legacyHit && zeroSlackHit === false) reasons.push('slack_only');
    if (contextQuoteOnly) reasons.push('context_quote_only');
    if (allSingleQuoteDep) reasons.push('single_quote_dependent');
    if (allSharedFinding) reasons.push('shared_finding');
    const robustHit = legacyHit && zeroSlackHit !== false && !contextQuoteOnly;
    const sensitive = legacyHit && reasons.length > 0;
    labelRows.push({
      id: l.id,
      approx: Boolean(l.approx),
      legacy_hit: legacyHit,
      by: pairRows.map((p) => p.finding_id),
      zero_slack_hit: zeroSlackHit,
      context_quote_only: contextQuoteOnly,
      anchor_only: anchorOnly,
      robust_hit: robustHit,
      sensitive,
      reasons,
    });
  }

  return {
    total_labels: expected.length,
    legacy_label_hits: labelRows.filter((r) => r.legacy_hit).length,
    sensitive_hits: labelRows.filter((r) => r.sensitive).length,
    robust_hits: labelRows.filter((r) => r.robust_hit).length,
    labels: labelRows,
    pairs,
  };
}

// A finding at a missed label's code, which the label's lines or keywords
// did not admit: a near miss. It is shown with the command that links it, and
// recall says how far near misses reach; only a person's link makes it a hit.
const NEAR_SLACK = 25;
function nearMisses(findings, labels, taken) {
  const out = {};
  for (const l of labels) {
    const scope = l.path ? [l.path] : l.paths || [];
    if (!scope.length) continue;
    for (const f of findings) {
      if (taken.has(f.id)) continue;
      const ev = (f.evidence || []).filter((e) => e.kind === 'code' && scope.includes(e.path));
      if (!ev.length) continue;
      if (l.lines && !ev.some((e) => e.start_line <= l.lines[1] + NEAR_SLACK && l.lines[0] <= e.end_line + NEAR_SLACK)) continue;
      (out[l.id] = out[l.id] || []).push(f.id);
    }
  }
  return out;
}

// Core labels: what a reviewer must catch. Low, style, documentation and
// speculative comments are counted apart.
const MINOR = new Set(['style', 'doc_defect', 'speculative']);
const isCore = (l) => !MINOR.has(l.category) && l.source_severity !== 'Low';

// Prose labels of one case often share identifiers (the PR's main class), so
// a shared keyword alone does not tell them apart. A label with keywords of
// its own needs one of them; each finding then meets only its best label.
// Returns { labelId: [findingId, ...] }.
function assignProse(findings, labels) {
  const prose = labels.filter((l) => l.approx);
  const count = new Map();
  for (const l of prose) for (const k of new Set(l.keywords.map((x) => x.toLowerCase()))) count.set(k, (count.get(k) || 0) + 1);
  const out = {};
  for (const f of findings) {
    const text = `${f.title} ${f.asis} ${f.tobe} ${f.impact || ''}`.toLowerCase();
    let best = null;
    for (const l of prose) {
      // Anchors are a person's links of earlier findings to this comment.
      if ((l.anchors || []).some((a) => matches(f, { path: a.path, lines: a.lines }))) {
        best = { id: l.id, score: Infinity };
        break;
      }
      if (!matches(f, l)) continue;
      const own = l.keywords.filter((k) => count.get(k.toLowerCase()) === 1);
      const ownHits = own.filter((k) => text.includes(k.toLowerCase())).length;
      if (own.length && !ownHits) continue;
      const score = 2 * ownHits + l.keywords.filter((k) => text.includes(k.toLowerCase())).length - ownHits;
      if (!best || score > best.score) best = { id: l.id, score };
    }
    if (best) (out[best.id] = out[best.id] || []).push(f.id);
  }
  return out;
}

function ratio(a, b) {
  return b ? Math.round((a / b) * 1000) / 1000 : null;
}

// What precision can be, whatever the unlabelled findings turn out to be:
// all false (lo) or all true (hi). With many unlabelled findings the point
// value on the labelled few says little, so the range is shown beside it.
function precisionBounds(tp, fp, unlabelled) {
  const n = tp + fp + unlabelled;
  if (!n) return { precision_range: null, labelled_share: null };
  return { precision_range: { lo: ratio(tp, n), hi: ratio(tp + unlabelled, n) }, labelled_share: ratio(tp + fp, n) };
}

// Adjudications are explicit human input scoped by the caller to one case execution.
// A reused anchor, model verdict or legacy tp/fp never confers human confirmation.
function humanDecisions(rows = []) {
  const decisions = new Map();
  for (const row of rows) {
    if (!row.finding_id || !['TP', 'FP'].includes(row.verdict) ||
        typeof row.reviewer !== 'string' || !row.reviewer.trim() || decisions.has(row.finding_id) ||
        (row.label_ids != null && !Array.isArray(row.label_ids))) throw Error('Invalid or duplicate adjudication');
    decisions.set(row.finding_id, row);
  }
  return decisions;
}

function matchConfidence(f, label, decision) {
  if (decision?.verdict === 'TP' && decision.label_ids?.includes(label.id)) return 'human_confirmed';
  // The legacy matcher still allows slack and anchors. Only direct overlap is exact.
  return !label.approx && label.lines && matchesWithSlack(f, label, 0) ? 'exact_line' : 'approx_candidate';
}

function confidenceBreakdown(expected) {
  const counts = { human_confirmed: 0, exact_line: 0, approx_candidate: 0 };
  for (const e of expected) if (e.match_confidence) counts[e.match_confidence]++;
  return counts;
}

function cleanOverlay(id, overlays = require('../../config/eval-overlays.json')) {
  const entry = overlays[id];
  return entry?.status === 'disputed_clean' && entry.reason && entry.provenance ? entry : null;
}

function isCleanAlarm(f) {
  return (!f.bucket || f.bucket === 'defect') && !f.pre_existing && !['test_gap', 'process'].includes(f.category);
}

function scoreCase(caseIn, runDir, pricesOrOpts = measure.loadPrices()) {
  const isOpts = Boolean(pricesOrOpts && typeof pricesOrOpts === 'object' && ('preflight' in pricesOrOpts || 'preserveInputs' in pricesOrOpts || 'prices' in pricesOrOpts || 'overlays' in pricesOrOpts || 'adjudications' in pricesOrOpts));
  const prices = isOpts ? (pricesOrOpts.prices ?? measure.loadPrices()) : pricesOrOpts;
  const preflight = isOpts ? (pricesOrOpts.preflight || null) : null;
  const preserveInputs = isOpts ? (pricesOrOpts.preserveInputs || null) : null;
  const decisions = humanDecisions(isOpts ? pricesOrOpts.adjudications : undefined);
  const overlay = caseIn.clean ? cleanOverlay(caseIn.id, isOpts ? pricesOrOpts.overlays : undefined) : null;
  const excluded = excludedLabels(caseIn.expected);
  const c = { ...caseIn, expected: scoredLabels(caseIn.expected) };
  const res = runDir && reviewFindings(runDir);
  const notExpected = (c.not_expected || []).length;
  const clean = Boolean(c.clean);
  const archetype = c.archetype || null;
  if (!res) {
    return {
      id: c.id,
      clean,
      archetype,
      status: 'NO_RESULT',
      ...require('./capabilities').fields(null),
      excluded,
      expected: (c.expected || []).length,
      scored_expected: 0,
      confidence_breakdown: confidenceBreakdown([]),
      not_expected: notExpected,
      found: 0,
      // No result is a gap, not a miss: it is excluded from the recall denominator.
      recall: null,
      tp: 0,
      fp: 0,
      unlabelled: 0,
      clean_false_alarms: 0,
      clean_alarm: false,
      needs_verification: 0,
      precision: null,
      gap: 'no review result: the case was not scored',
      evidence: null,
      time: null,
      details: { expected: [], findings: [] },
    };
  }
  const { validation, shown, withdrawn } = res;
  const labels_sha256 = labelsDigest(c);
  const rawObs = res.revision || {};
  // Raw observed fields strictly as recorded on disk (never overwritten by git reconstruction).
  const observed = {
    base: rawObs.base || null,
    head: rawObs.head || null,
    diff_sha256: rawObs.diff_sha256 || null,
    comparable_sha256: rawObs.comparable_sha256 || null,
  };
  let reconstructed = Boolean(preserveInputs?.reconstructed);
  let reconstructedDiff = null;
  let reconstructedComparable = null;
  let reconstructionConflict = false;
  // Derive comparable hash from git only when observed.diff_sha256 matches git patch.
  if (observed.diff_sha256 && !observed.comparable_sha256 && observed.base && observed.head && c.repo &&
      /^[0-9a-f]{40}$/.test(observed.base) && /^[0-9a-f]{40}$/.test(observed.head)) {
    try {
      const patch = git.diffPatch(c.repo, observed.base, observed.head);
      if (sha256(patch) === observed.diff_sha256) reconstructedComparable = require('./eval-patch').comparableDiff(patch);
    } catch { /* unverified */ }
  }
  // Archived legacy raw runs predate diff_sha256. Never reconstruct when preserveInputs
  // already recorded a non-reconstructed execution diff_sha256 (missing hash on rescore = drift),
  // and never overwrite a conflicting observed comparable_sha256.
  const hadRecordedDiff = Boolean(preserveInputs?.diff_sha256 && !preserveInputs.reconstructed);
  if (res.raw && !observed.diff_sha256 && !hadRecordedDiff && observed.base && observed.head && !c.errors?.length &&
      /^[0-9a-f]{40}$/.test(observed.base) && /^[0-9a-f]{40}$/.test(observed.head) && c.repo) {
    try {
      const patch = git.diffPatch(c.repo, observed.base, observed.head);
      const calcDiff = sha256(patch);
      const calcComp = require('./eval-patch').comparableDiff(patch);
      if (observed.comparable_sha256 && observed.comparable_sha256 !== calcComp) {
        reconstructionConflict = true;
      } else {
        reconstructedDiff = calcDiff;
        reconstructedComparable = calcComp;
        reconstructed = true;
      }
    } catch { /* unverified */ }
  }
  const effectiveObsDiff = observed.diff_sha256 || reconstructedDiff;
  const effectiveObsComp = observed.comparable_sha256 || reconstructedComparable;

  // Keep execution provenance immutable on rescore; never backfill missing
  // observed revisions/diffs from preflight.
  const inputs = preserveInputs
    ? {
      requested_base: preserveInputs.requested_base || preflight?.requested_base || c.source?.requested_base || c.base,
      effective_base: preserveInputs.effective_base ?? preserveInputs.base ?? null,
      base: preserveInputs.base ?? null,
      head: preserveInputs.head ?? null,
      diff_sha256: preserveInputs.diff_sha256 ?? null,
      comparable_sha256: preserveInputs.comparable_sha256 ?? null,
      observed_base: observed.base,
      observed_head: observed.head,
      ...(observed.diff_sha256 ? { observed_diff_sha256: observed.diff_sha256 } : {}),
      ...(observed.comparable_sha256 ? { observed_comparable_sha256: observed.comparable_sha256 } : {}),
      ...(preserveInputs.base_resolution ? { base_resolution: preserveInputs.base_resolution } : {}),
      ...(reconstructed ? { reconstructed: true } : {}),
      execution_labels_sha256: preserveInputs.execution_labels_sha256 || preserveInputs.labels_sha256 || preflight?.labels_sha256 || null,
      labels_sha256,
      ...(preserveInputs.preflight_expected ? { preflight_expected: preserveInputs.preflight_expected } : {}),
    }
    : {
      requested_base: preflight?.requested_base || c.source?.requested_base || c.base,
      effective_base: observed.base,
      base: observed.base,
      head: observed.head,
      observed_base: observed.base,
      observed_head: observed.head,
      ...(observed.diff_sha256 ? { observed_diff_sha256: observed.diff_sha256 } : {}),
      ...(observed.comparable_sha256 ? { observed_comparable_sha256: observed.comparable_sha256 } : {}),
      ...(effectiveObsDiff ? { diff_sha256: effectiveObsDiff } : {}),
      ...(effectiveObsComp ? { comparable_sha256: effectiveObsComp } : {}),
      ...(preflight?.ok ? { base_resolution: preflight.base_resolution || 'merge-base-v1' } : {}),
      ...(reconstructed ? { reconstructed: true } : {}),
      ...(preflight?.labels_sha256 ? { execution_labels_sha256: preflight.labels_sha256 } : {}),
      labels_sha256,
    };

  // Backfill comparable_sha256 on immutable preserved inputs if diff_sha256 matches git.
  if (inputs.diff_sha256 && !inputs.comparable_sha256 && inputs.base && inputs.head && c.repo &&
      /^[0-9a-f]{40}$/.test(inputs.base) && /^[0-9a-f]{40}$/.test(inputs.head)) {
    try {
      const patch = git.diffPatch(c.repo, inputs.base, inputs.head);
      if (sha256(patch) === inputs.diff_sha256) inputs.comparable_sha256 = require('./eval-patch').comparableDiff(patch);
    } catch { /* unverified */ }
  }

  const driftReasons = new Set(Array.isArray(preserveInputs?.drift_reasons) ? preserveInputs.drift_reasons : []);
  let artifactDrift = Boolean(preserveInputs?.artifact_drift);
  let preflightDrift = Boolean(preserveInputs?.preflight_drift);
  let unverified = preserveInputs?.verification_status === 'UNVERIFIED';

  if (reconstructionConflict) {
    artifactDrift = true;
    preflightDrift = true;
    driftReasons.add('diff_mismatch');
  }

  // Detect on-disk artifact mutation during rescore against immutable execution provenance.
  // Check raw observed hashes directly — reconstructing a hash from Git never proves
  // the on-disk artifact remained intact.
  if (preserveInputs) {
    const revChanged = Boolean(
      (preserveInputs.base && observed.base !== preserveInputs.base) ||
      (preserveInputs.head && observed.head !== preserveInputs.head),
    );
    const recordedDiff = preserveInputs.observed_diff_sha256 ?? (!preserveInputs.reconstructed ? preserveInputs.diff_sha256 : null);
    const recordedComp = preserveInputs.observed_comparable_sha256 || null;
    const artifactHashChanged = Boolean(
      (recordedDiff && observed.diff_sha256 !== recordedDiff) ||
      (recordedComp && observed.comparable_sha256 !== recordedComp),
    );
    const diffChanged = Boolean(
      artifactHashChanged ||
      (preserveInputs.comparable_sha256 && effectiveObsComp && effectiveObsComp !== preserveInputs.comparable_sha256) ||
      (preserveInputs.diff_sha256 && effectiveObsDiff && effectiveObsDiff !== preserveInputs.diff_sha256),
    );
    if (revChanged) {
      artifactDrift = true;
      preflightDrift = true;
      driftReasons.add('revision_mismatch');
    }
    if (diffChanged) {
      artifactDrift = true;
      preflightDrift = true;
      driftReasons.add('diff_mismatch');
    }
  }

  if (preflight?.ok) {
    const missingObs = !observed.base || !observed.head || (!effectiveObsDiff && !effectiveObsComp);
    if (missingObs) {
      unverified = true;
      driftReasons.add('missing_observed_provenance');
    } else {
      const revMismatch = observed.base !== preflight.effective_base || observed.head !== preflight.head;
      const diffMismatch = Boolean(
        reconstructionConflict ||
        ((effectiveObsComp && preflight.comparable_sha256)
          ? effectiveObsComp !== preflight.comparable_sha256
          : (effectiveObsDiff && preflight.diff_sha256 ? effectiveObsDiff !== preflight.diff_sha256 : true)),
      );
      if (revMismatch) {
        preflightDrift = true;
        driftReasons.add('revision_mismatch');
      }
      if (diffMismatch) {
        preflightDrift = true;
        driftReasons.add('diff_mismatch');
      }
    }
    if (preflightDrift) {
      inputs.preflight_expected = inputs.preflight_expected || {
        effective_base: preflight.effective_base,
        head: preflight.head,
        diff_sha256: preflight.diff_sha256,
        comparable_sha256: preflight.comparable_sha256,
      };
    }
  }

  if (preflightDrift || artifactDrift) {
    inputs.preflight_drift = true;
    if (artifactDrift) inputs.artifact_drift = true;
    inputs.verification_status = 'DRIFT';
  } else if (unverified) {
    inputs.preflight_drift = false;
    inputs.verification_status = 'UNVERIFIED';
  } else if (preflight?.ok) {
    inputs.preflight_drift = false;
    inputs.verification_status = 'VERIFIED';
  } else if (preserveInputs?.verification_status) {
    inputs.verification_status = preserveInputs.verification_status;
    if (preserveInputs.preflight_drift !== undefined) inputs.preflight_drift = preserveInputs.preflight_drift;
  }
  if (driftReasons.size) inputs.drift_reasons = [...driftReasons];
  const resolvedBase = inputs.base || observed.base || effectiveBaseFor(c) || c.base;
  const resolvedHead = inputs.head || observed.head || c.head;
  const proseShown = assignProse(shown, c.expected || []);
  const proseWithdrawn = assignProse(withdrawn, c.expected || []);
  const hidden = res.hidden || [];
  const rejected = rejectedPackets(res.dir);
  const proseHidden = assignProse(hidden, c.expected || []);
  const hitsOf = (list, assigned, e) => (e.approx ? list.filter((f) => (assigned[e.id] || []).includes(f.id)) : list.filter((f) => hitsLabel(f, e)));
  const taken = new Set();
  for (const e of c.expected || []) for (const f of hitsOf(shown, proseShown, e)) taken.add(f.id);
  for (const e of c.not_expected || []) for (const f of shown) if (matches(f, e)) taken.add(f.id);
  const near = nearMisses(shown, c.expected || [], taken);
  const expected = (c.expected || []).map((e) => {
    const hits = hitsOf(shown, proseShown, e);
    const by = Object.fromEntries(hits.map(f => [f.id, matchConfidence(f, e, decisions.get(f.id))]));
    const levels = Object.values(by);
    const best = hits.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])[0];
    return {
      id: e.id,
      ...(e.root_cause_id ? {root_cause_id:e.root_cause_id} : {}),
      found: Boolean(best),
      by: hits.map((f) => f.id),
      match_confidence_by: by,
      match_confidence: ['human_confirmed', 'exact_line', 'approx_candidate'].find(k => levels.includes(k)) || null,
      near: best ? [] : near[e.id] || [],
      core: isCore(e),
      ...(e.approx ? { approx: true, prose: e.prose } : {}),
      severity: best ? best.severity : null,
      severity_ok: best ? !e.severity_at_least || SEVERITY_RANK[best.severity] <= SEVERITY_RANK[e.severity_at_least] : null,
      // The red team withdrew a real defect: a cost of the rebuttal stage.
      withdrawn_by: hitsOf(withdrawn, proseWithdrawn, e).map((f) => f.id),
      ...(best ? {} : {
        aliased_by: hitsOf(hidden, proseHidden, e).map(f => f.id),
        rejected_by: rejected.filter(f => hitsOf([f], assignProse([f], c.expected || []), e).length)
          .map(f => ({ id:f.id, attempt:f.attempt })),
      }),
    };
  });
  const findings = shown.map((f) => {
    const exp = (c.expected || []).filter((e) => hitsOf([f], proseShown, e).length).map((e) => e.id);
    const fps = (c.not_expected || []).filter((e) => matches(f, e)).map((e) => e.id);
    const at = (f.evidence || []).find((e) => e.kind === 'code') || {};
    return { adjudication: decisions.get(f.id)?.verdict || 'PENDING_HUMAN', id: f.id, kind: f.category === 'test_gap' ? 'test_gap' : f.bucket || 'defect', severity: f.severity, label: f.label, title: f.title, path: at.path || null, lines: at.path ? [at.start_line, at.end_line] : null, verdict: exp.length ? 'tp' : fps.length ? 'fp' : 'unlabelled', labels: exp.length ? exp : fps };
  });
  const tp = findings.filter((f) => f.verdict === 'tp').length;
  const fp = findings.filter((f) => f.verdict === 'fp').length;
  let cleanFalseAlarms = 0, labelledCleanAlarms = 0;
  // findings is the ordered projection of shown. A control can have both
  // a negative label and a clean alarm for the very same finding.
  if (clean) shown.forEach((f, i) => {
    if (!isCleanAlarm(f)) return;
    findings[i].clean_alarm = true;
    cleanFalseAlarms++;
    if (findings[i].verdict === 'fp') labelledCleanAlarms++;
  });
  const needsVerification = (res.pendingContract?.length || 0) + shown.filter((f) => f.bucket === 'needs_verification').length;
  const found = expected.filter((e) => e.found).length;
  const u = validation.usage || {};
  const plan = u.plan || {};
  // Quotes checked against the effective reviewed commits; calls priced by the model
  // that served each; time split into model, execution and waiting.
  const src = { dir: c.repo, base: resolvedBase, head: resolvedHead };
  const receipts = measure.receiptsOf(runDir);
  const priced = measure.costOf(receipts, prices);
  return {
    id: c.id,
    clean,
    archetype,
    status: validation.status,
    inputs,
    complete: validation.complete,
    recommendation: validation.recommendation,
    recommendation_ok: c.expected_recommendation ? c.expected_recommendation === validation.recommendation : null,
    excluded,
    expected: expected.length,
    scored_expected: expected.length,
    confidence_breakdown: confidenceBreakdown(expected),
    not_expected: notExpected,
    found,
    recall: ratio(found, expected.length),
    near_found: expected.filter((e) => !e.found && e.near.length).length,
    core_expected: expected.filter((e) => e.core).length,
    core_found: expected.filter((e) => e.core && e.found).length,
    severity_ok: expected.filter((e) => e.severity_ok).length,
    tp,
    fp,
    unlabelled: findings.length - tp - fp,
    clean_false_alarms: cleanFalseAlarms,
    clean_overlay: overlay,
    clean_confirmed_fp_alarms: findings.filter(f => f.clean_alarm && f.adjudication === 'FP').length,
    labelled_clean_alarms: labelledCleanAlarms,
    clean_alarm: clean && cleanFalseAlarms > 0,
    needs_verification: needsVerification,
    // Precision needs at least one known false positive label to have a
    // denominator that means something. With zero not_expected labels it is
    // not measurable, not 100%.
    precision: notExpected ? ratio(tp, tp + fp) : null,
    precision_denominator: tp + fp,
    ...precisionBounds(tp, fp, findings.length - tp - fp),
    ...require('./capabilities').fields(validation),
    verification_gaps: Array.isArray(validation.gaps) ? validation.gaps.length : null,
    followup_requests: receipts.filter(r=>r.followup_requested).length,
    redteam_withdrew_real: expected.filter((e) => !e.found && e.withdrawn_by.length).map((e) => e.id),
    // Shell commands the workers ran (reads, mostly): how deep they looked.
    reads: measure.readsOf(receipts),
    usage_complete: receipts.length === (u.calls || 0) + (plan.calls || 0) &&
      receipts.every(r=>['input_tokens','output_tokens'].every(k=>Number.isSafeInteger(r.usage?.[k]) && r.usage[k]>=0)),
    cost: { calls: (u.calls || 0) + (plan.calls || 0), input_tokens: (u.input_tokens || 0) + (plan.input_tokens || 0), cached_input_tokens: receipts.reduce((n, r) => n + ((r.usage && r.usage.cached_input_tokens) || 0), 0), output_tokens: (u.output_tokens || 0) + (plan.output_tokens || 0), elapsed_ms: u.elapsed_ms || 0, usd: priced.usd, by_model: priced.by_model, unpriced: priced.unpriced },
    evidence: { final: measure.quoteStats(src, shown), attempts: measure.quoteStats(src, measure.attemptFindings(measure.attemptDirs(runDir))) },
    time: measure.timeOf(runDir, receipts),
    details: { expected, findings },
  };
}

// Nearest-rank percentiles of the values present.
function quantiles(values) {
  const v = values.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  if (!v.length) return { p50: null, p95: null };
  const at = (q) => v[Math.max(0, Math.ceil(q * v.length) - 1)];
  return { p50: at(0.5), p95: at(0.95) };
}

function quoteTotals(scores, kind) {
  const quotes = scores.reduce((n, s) => n + ((s.evidence && s.evidence[kind] && s.evidence[kind].quotes) || 0), 0);
  const fabricated = scores.reduce((n, s) => n + ((s.evidence && s.evidence[kind] && s.evidence[kind].fabricated) || 0), 0);
  const unchecked = scores.reduce((n, s) => n + ((s.evidence && s.evidence[kind] && s.evidence[kind].unchecked) || 0), 0);
  return { quotes, fabricated, unchecked, rate: ratio(fabricated, quotes - unchecked) };
}

// Clean negative-control completion gate: incomplete clean runs never enter
// the FAR denominator (avoiding fake 0% FAR), while keeping legacy synthetic
// fixtures that omit `complete` when status === 'EXECUTED_PASS'.
function isCleanCompleted(s) {
  return Boolean(s && s.status === 'EXECUTED_PASS' && s.complete !== false);
}

function aggregate(scores) {
  const sum = (k) => scores.reduce((n, s) => n + (s[k] || 0), 0);
  const cost = (k) => scores.reduce((n, s) => n + ((s.cost && s.cost[k]) || 0), 0);
  const scored = scores.filter(isScoreEligible);
  const sumScored = (k) => scored.reduce((n, s) => n + (s[k] || 0), 0);
  const expected = sum('expected');
  // NO_RESULT, DRIFT, and UNVERIFIED cases stay in `expected` and actual spend,
  // but leave recall, precision, and paired comparisons.
  const scoredExpected = scored.reduce((n, s) => n + (s.scored_expected == null ? (s.expected || 0) : s.scored_expected), 0);
  const found = scored.reduce((n, s) => n + (s.found || 0), 0);
  const nearFound = scored.reduce((n, s) => n + (s.near_found || 0), 0);
  const coreExpected = scored.reduce((n, s) => n + (s.core_expected || 0), 0);
  const coreFound = scored.reduce((n, s) => n + (s.core_found || 0), 0);
  const tp = sumScored('tp');
  const fp = sumScored('fp');
  const notExpected = sumScored('not_expected');
  const cleanAttempted = scored.filter((s) => s.clean);
  const cleanCompleted = cleanAttempted.filter(isCleanCompleted);
  const cleanIncomplete = cleanAttempted.filter((s) => !isCleanCompleted(s));
  const cleanAlarmCases = cleanCompleted.filter((s) => s.clean_alarm).length;
  const cleanFalseAlarms = cleanCompleted.reduce((n, s) => n + (s.clean_false_alarms || 0), 0);
  const cleanIncompleteAlarms = cleanIncomplete.reduce((n, s) => n + (s.clean_false_alarms || 0), 0);
  const recallVal = ratio(found, scoredExpected);
  const precisionVal = notExpected ? ratio(tp, tp + fp) : null;
  // Historical scores without overlap counts keep their original totals.
  // Labelled FP from incomplete controls stays in `fp`, while clean-inferred
  // alarms only come from completed clean controls.
  const effectiveFp = fp + cleanFalseAlarms - cleanCompleted.reduce((n, s) => n + (s.labelled_clean_alarms || 0), 0);
  const hasPrecisionSignal = notExpected > 0 || cleanCompleted.length > 0;
  const effectivePrecision = hasPrecisionSignal ? ratio(tp, tp + effectiveFp) : null;
  const fdrVal = hasPrecisionSignal ? ratio(effectiveFp, tp + effectiveFp) : null;
  const precisionForF = effectivePrecision != null ? effectivePrecision : precisionVal;
  const byArch = {};
  for (const arch of [...new Set(scores.map((s) => s.archetype).filter(Boolean))].sort()) {
    const sub = scores.filter((s) => s.archetype === arch);
    const subScored = sub.filter(isScoreEligible);
    const sExp = subScored.reduce((n, s) => n + (s.scored_expected == null ? (s.expected || 0) : s.scored_expected), 0);
    const sFound = subScored.reduce((n, s) => n + (s.found || 0), 0);
    const sTp = subScored.reduce((n, s) => n + (s.tp || 0), 0);
    const sFp = subScored.reduce((n, s) => n + (s.fp || 0), 0);
    const sNotExp = subScored.reduce((n, s) => n + (s.not_expected || 0), 0);
    const sCleanAttempted = subScored.filter((s) => s.clean);
    const sCleanCompleted = sCleanAttempted.filter(isCleanCompleted);
    byArch[arch] = {
      cases: sub.length,
      recall: ratio(sFound, sExp),
      recall_ci: stats.wilsonCI(sFound, sExp),
      precision: sNotExp ? ratio(sTp, sTp + sFp) : null,
      precision_ci: sNotExp ? stats.wilsonCI(sTp, sTp + sFp) : null,
      clean_cases: sCleanCompleted.length,
      clean_attempted_cases: sCleanAttempted.length,
      clean_incomplete_cases: sCleanAttempted.length - sCleanCompleted.length,
      clean_false_alarm_rate: ratio(sCleanCompleted.filter((s) => s.clean_alarm).length, sCleanCompleted.length),
    };
  }
  // USD only when every case is priced: a missing price is never 0.
  const usd = scores.length && scores.every((s) => s.cost && typeof s.cost.usd === 'number') ? Math.round(scores.reduce((n, s) => n + s.cost.usd, 0) * 10000) / 10000 : null;
  const time = (k) => quantiles(scores.map((s) => s.time && s.time[k]));
  return {
    cases: scores.length,
    completed: scores.filter((s) => s.status === 'EXECUTED_PASS').length,
    expected,
    scored_expected: scoredExpected,
    confidence_breakdown: confidenceBreakdown(scored.flatMap(s => s.details?.expected || [])),
    found,
    recall: recallVal,
    recall_ci: stats.wilsonCI(found, scoredExpected),
    near_found: nearFound,
    recall_upper: ratio(found + nearFound, scoredExpected),
    core_expected: coreExpected,
    core_found: coreFound,
    recall_core: ratio(coreFound, coreExpected),
    severity_ok: sumScored('severity_ok'),
    tp,
    fp,
    unlabelled: sumScored('unlabelled'),
    not_expected: notExpected,
    // No not_expected labels means labelled precision has no real denominator.
    // When completed clean negative-control PRs are present, effective_precision
    // and fdr include clean_false_alarms as known false positives.
    precision: precisionVal,
    precision_ci: notExpected ? stats.wilsonCI(tp, tp + fp) : null,
    precision_denominator: tp + fp,
    effective_fp: effectiveFp,
    effective_precision: effectivePrecision,
    effective_precision_ci: hasPrecisionSignal ? stats.wilsonCI(tp, tp + effectiveFp) : null,
    fdr: fdrVal,
    f05: stats.fBeta(precisionForF, recallVal, 0.5),
    f2: stats.fBeta(precisionForF, recallVal, 2),
    quality: require('./java-pilot').quality(scored),
    clean_cases: cleanCompleted.length,
    clean_disputed_cases: cleanCompleted.filter(s => s.clean_overlay).length,
    clean_disputed_alarms: cleanCompleted.reduce((n, s) => n + (s.clean_overlay ? s.clean_false_alarms : 0), 0),
    clean_confirmed_fp_alarms: cleanCompleted.reduce((n, s) => n + (s.clean_confirmed_fp_alarms || 0), 0),
    clean_attempted_cases: cleanAttempted.length,
    clean_incomplete_cases: cleanIncomplete.length,
    clean_alarm_cases: cleanAlarmCases,
    clean_false_alarms: cleanFalseAlarms,
    clean_incomplete_alarms: cleanIncompleteAlarms,
    clean_false_alarm_rate: ratio(cleanAlarmCases, cleanCompleted.length),
    needs_verification: sumScored('needs_verification'),
    ...(Object.keys(byArch).length ? { by_archetype: byArch } : {}),
    ...precisionBounds(tp, fp, sumScored('unlabelled')),
    gaps: scores.filter((s) => s.status === 'NO_RESULT').length,
    unverified_or_drift: scores.filter((s) => s.status !== 'NO_RESULT' && !isScoreEligible(s)).length,
    calls: cost('calls'),
    input_tokens: cost('input_tokens'),
    cached_input_tokens: cost('cached_input_tokens'),
    output_tokens: cost('output_tokens'),
    usd,
    usd_per_tp: usd != null && tp ? Math.round((usd / tp) * 10000) / 10000 : null,
    unpriced: [...new Set(scores.flatMap((s) => (s.cost && s.cost.unpriced) || []))],
    evidence: { final: quoteTotals(scores, 'final'), attempts: quoteTotals(scores, 'attempts') },
    reads: measure.readsTotal(scores.map((s) => s.reads)),
    wall_ms: quantiles(scores.map((s) => s.wall_ms)),
    model_ms: time('model_ms'),
    exec_ms: time('exec_ms'),
    wait_ms: time('wait_ms'),
  };
}

// Totals pool every repeat; with k > 1, the spread across repeats and how
// much they agree.
function finalize(card) {
  card.repeat = card.repeat || 1;
  card.totals = aggregate(card.cases);
  card.totals.capability_gaps = card.cases.reduce((n,s) => n + (s.capability_gaps?.length || 0), 0);
  card.totals.capabilities_recorded = card.cases.filter(s => s.capabilities).length;
  card.gaps = card.cases
    .filter((s) => s.status === 'NO_RESULT')
    .map((s) => ({ id: s.id, repeat: s.repeat || 1, reason: s.gap || s.error || 'NO_RESULT' }));
  const eligible = card.cases.filter(isScoreEligible);
  const byCase = new Map();
  for (const s of eligible) {
    const a = byCase.get(s.id) || { id: s.id, n: 0, recall: [], precision: [], found: [] };
    a.n += 1;
    if (s.recall != null) a.recall.push(s.recall);
    if (s.precision != null) a.precision.push(s.precision);
    a.found.push(s.found || 0);
    byCase.set(s.id, a);
  }
  card.case_spread = [...byCase.values()].map((a) => ({
    id: a.id,
    n: a.n,
    recall: stats.meanSd(a.recall),
    precision: stats.meanSd(a.precision),
    found: stats.meanSd(a.found),
  }));
  const k = card.repeat;
  if (k > 1) {
    const groups = Array.from({ length: k }, (_, i) => card.cases.filter((x) => (x.repeat || 1) === i + 1)).filter((g) => g.length);
    const eligibleGroups = Array.from({ length: k }, (_, i) => eligible.filter((x) => (x.repeat || 1) === i + 1)).filter((g) => g.length);
    const per = groups.map((g) => aggregate(g));
    const meanWall = (g) => (g.length ? g.reduce((n, x) => n + (x.wall_ms || 0), 0) / g.length : null);
    card.repeats = {
      recall: stats.meanSd(per.map((t) => t.recall)),
      precision: stats.meanSd(per.map((t) => t.precision)),
      usd: stats.meanSd(per.map((t) => t.usd)),
      wall_ms: stats.meanSd(groups.map(meanWall)),
    };
    card.stability = stats.stability(eligibleGroups);
  }
  return card;
}

function pricesNote(prices) {
  return prices ? { date: prices.date || null, models: prices.models || {} } : null;
}

function pct(x) {
  return x == null ? '–' : `${Math.round(x * 1000) / 10}%`;
}

// One line for any totals or case score: the point value on labelled
// findings, and the range the unlabelled ones leave open.
function precisionText(t) {
  const unlabelled = t.unlabelled || 0;
  // Counted from tp/fp/unlabelled, so scorecards written before the range
  // existed show it too.
  const r = precisionBounds(t.tp || 0, t.fp || 0, unlabelled).precision_range;
  if (!r) return 'no findings';
  const point = t.precision == null ? 'not measurable (no not_expected labels)' : `${pct(t.precision)} of ${(t.tp || 0) + (t.fp || 0)} labelled`;
  if (!unlabelled) return point;
  return `${point} · range ${pct(r.lo).replace('%', '')}–${pct(r.hi)} (${unlabelled} unlabelled)`;
}

const secs = (q) => (q && q.p50 != null ? `${Math.round(q.p50 / 1000)}/${Math.round(q.p95 / 1000)}` : '–');

function renderScorecard(card) {
  const t = card.totals;
  const lines = [
    `# Eval ${card.id}`,
    '',
    `- started ${card.started_at}, finished ${card.finished_at || '(running)'} · tool \`${card.tool_sha256.slice(0, 12)}\` · arw commit \`${(card.arw_commit || '?').slice(0, 12)}\` · model ${card.model || 'default'} · config ${card.config || 'per-case flags'} · repeat ${card.repeat || 1}${(card.repeat || 1) === 1 ? ' (one run per case: spread not measured)' : ''}`,
    `- **recall ${pct(t.recall)}** (${t.found}/${t.scored_expected == null ? t.expected : t.scored_expected} scored expected defects found${t.gaps ? `; ${t.expected - (t.scored_expected == null ? t.expected : t.scored_expected)} label(s) in ${t.gaps} NO_RESULT gap(s)` : ''}, ${t.severity_ok} at the expected severity)${t.near_found ? ` · up to ${pct(t.recall_upper)} if the ${t.near_found} near miss(es) are confirmed` : ''}${t.core_expected ? ` · core labels (no Low, style, doc or speculative): ${pct(t.recall_core)} (${t.core_found}/${t.core_expected})` : ''} · ${t.not_expected ? `**precision ${pct(t.precision)}** on labelled findings (${t.tp} true, ${t.fp} known false; ${t.not_expected} not_expected label(s))` : `**precision not measurable: no not_expected labels** (${t.tp} true, ${t.fp} known false)`} · ${t.unlabelled} unlabelled${t.unlabelled && t.precision_range ? ` · **precision range ${pct(t.precision_range.lo).replace('%', '')}–${pct(t.precision_range.hi)}** until they are labelled` : ''}`,
    `- ${t.completed}/${t.cases} case(s) complete · ${t.calls} model calls · tokens in ${t.input_tokens} (cached ${t.cached_input_tokens || 0}) / out ${t.output_tokens}`,
    `- reads: ${t.reads && t.reads.calls ? `${t.reads.commands} shell commands in ${t.reads.calls} counted call(s), ${t.reads.per_call} per call` : 'not counted (receipts without command counts)'}`,
    `- cost ${t.usd == null ? `USD unknown${t.unpriced && t.unpriced.length ? ` (no price for ${t.unpriced.join(', ')})` : ''}` : `$${t.usd} · $${t.usd_per_tp == null ? '–' : t.usd_per_tp} per true positive`}${card.prices && card.prices.date ? ` · prices of ${card.prices.date}` : ''}`,
    ...(t.f05 != null || t.f2 != null || t.recall_ci || t.fdr != null ? [`- F0.5 ${pct(t.f05)} · F2 ${pct(t.f2)}${t.fdr != null ? ` · FDR ${pct(t.fdr)}` : ''}${t.effective_precision != null && t.precision == null ? ` · effective precision ${pct(t.effective_precision)} (${t.tp} TP, ${t.effective_fp} FP incl. clean alarms)` : ''}${t.recall_ci ? ` · recall 95% Wilson CI [${pct(t.recall_ci.lo)}, ${pct(t.recall_ci.hi)}]` : ''}${t.precision_ci ? ` · precision 95% Wilson CI [${pct(t.precision_ci.lo)}, ${pct(t.precision_ci.hi)}]` : ''}`] : []),
    ...(t.confidence_breakdown ? [
      `- Matched labels by strongest link (legacy metrics above use matcher hits): ${t.confidence_breakdown.human_confirmed} human_confirmed, ${t.confidence_breakdown.exact_line} exact_line, ${t.confidence_breakdown.approx_candidate} approx_candidate. Only human_confirmed establishes a human judgement.`,
      `- Clean controls: ${t.clean_disputed_cases} disputed case(s), ${t.clean_disputed_alarms} disputed alarm(s), ${t.clean_confirmed_fp_alarms} human-confirmed FP alarm(s). Raw FAR retains disputed controls.`,
    ] : []),
    ...(t.clean_cases
      ? [`- clean negative-control PRs: ${t.clean_alarm_cases}/${t.clean_cases} triggered false alarms (${pct(t.clean_false_alarm_rate)} false-alarm rate, ${t.clean_false_alarms} finding(s))${t.clean_incomplete_cases ? `; ${t.clean_incomplete_cases} incomplete clean control(s) excluded from FAR (${t.clean_incomplete_alarms || 0} observed alarm(s))` : ''}`]
      : t.clean_incomplete_cases
        ? [`- clean negative-control PRs: FAR: N/A (0/${t.clean_attempted_cases || t.clean_incomplete_cases} completed clean controls; ${t.clean_incomplete_cases} incomplete, ${t.clean_incomplete_alarms || 0} observed alarm(s))`]
        : []),
    ...(t.needs_verification ? [`- non-blocking needs_verification findings: ${t.needs_verification}`] : []),
    `- fabricated quotes: final ${t.evidence ? `${t.evidence.final.fabricated}/${t.evidence.final.quotes} (${t.evidence.final.unchecked || 0} unchecked)` : '–'} · in all model attempts ${t.evidence ? `${t.evidence.attempts.fabricated}/${t.evidence.attempts.quotes} (${t.evidence.attempts.unchecked || 0} unchecked)` : '–'}`,
    `- time per case p50/p95 (s): wall ${secs(t.wall_ms)} · model ${secs(t.model_ms)} · execution ${secs(t.exec_ms)} · rate-limit waiting ${secs(t.wait_ms)}`,
    ...(card.quota_waits && card.quota_waits.length ? [`- usage limit waited out ${card.quota_waits.length} time(s): ${card.quota_waits.map((w) => `${w.case} until ${w.until}`).join(', ')}`] : []),
    ...(card.stopped ? [`- **stopped**: ${card.stopped}`] : []),
    '',
    '| Case | Status | Recall | Precision | TP | FP | Unlabelled | Calls | Missed |',
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (const s of card.cases) {
    const missed = s.status === 'NO_RESULT'
      ? 'NO_RESULT (gap, excluded from recall)'
      : (s.details.expected || []).filter((e) => !e.found).map((e) => e.id + (e.withdrawn_by && e.withdrawn_by.length ? ' (withdrawn by red team)' : '')).join(', ') || '–';
    lines.push(`| ${s.id} | ${s.status} | ${pct(s.recall)} | ${pct(s.precision)} | ${s.tp} | ${s.fp} | ${s.unlabelled} | ${s.cost ? s.cost.calls : 0} | ${missed} |`);
  }
  lines.push('', '## Analysis capabilities', '');
  for (const s of card.cases) {
    lines.push('### ' + s.id + ' (repeat ' + (s.repeat || 1) + ')', '', ...require('./capabilities').markdown(s), '');
  }
  const decision = [
    `- repeat: ${card.repeat || 1}${(card.repeat || 1) === 1 ? ' (one run per case: the per-case spread is not measured; use --repeat k)' : ''}`,
    `- precision denominator: ${t.not_expected ? `${t.not_expected} not_expected label(s)` : 'none (N/A; not a perfect score)'}`,
    `- gaps: ${(card.gaps || []).length} case(s) with NO_RESULT, excluded from recall`,
  ];
  lines.push('', '## Decision', '', ...decision);
  if (t.by_archetype && Object.keys(t.by_archetype).length) {
    lines.push('', '## By archetype', '', '| Archetype | Cases | Recall (95% CI) | Precision | Clean PR FAR |', '|---|---|---|---|---|');
    for (const [arch, a] of Object.entries(t.by_archetype)) {
      const rci = a.recall_ci ? ` [${pct(a.recall_ci.lo)}, ${pct(a.recall_ci.hi)}]` : '';
      lines.push(`| ${arch} | ${a.cases} | ${pct(a.recall)}${rci} | ${pct(a.precision)} | ${a.clean_cases ? pct(a.clean_false_alarm_rate) : '–'} |`);
    }
  }
  if (card.case_spread && card.case_spread.length) {
    const spread = (x) => (x.mean == null ? '–' : `${pct(x.mean)} ± ${pct(x.sd)}`);
    const countSpread = (x) => (x.mean == null ? '–' : `${x.mean} ± ${x.sd}`);
    lines.push('', '## Per-case spread', '', '| Case | Runs | Recall mean ± sd | Precision mean ± sd | Found mean ± sd |', '|---|---|---|---|---|',
      ...card.case_spread.map((s) => `| ${s.id} | ${s.n} | ${spread(s.recall)} | ${spread(s.precision)} | ${countSpread(s.found)} |`));
  }
  if ((card.gaps || []).length) lines.push('', '## Gaps (NO_RESULT, not counted as misses)', '', ...card.gaps.map((g) => `- ${g.id}${g.repeat > 1 ? ` (repeat ${g.repeat})` : ''}: ${g.reason}`));
  const failed = card.cases.filter((s) => s.error);
  if (failed.length) lines.push('', '## Cases without a clean result', '', ...failed.map((s) => `- ${s.id} (exit ${s.exit_code}): ${s.error}`));
  const nears = card.cases.flatMap((s) => ((s.details && s.details.expected) || []).filter((e) => !e.found && (e.near || []).length).map((e) => {
    const rep = (s.repeat || 1) > 1 ? ` --repeat ${s.repeat}` : '';
    const titles = new Map(((s.details && s.details.findings) || []).map((f) => [f.id, f.title]));
    return [`- ${s.id}${rep ? ` (repeat ${s.repeat})` : ''} · ${e.id}${e.prose ? `: ${String(e.prose).slice(0, 140)}` : ''}`,
      ...e.near.map((id) => `  - \`${id}\` ${titles.get(id) || ''} — if it is the same defect: \`arw eval label --run ${card.id} --case ${s.id} --finding ${id} --as tp --to ${e.id}${rep}\``)];
  }).flat());
  if (nears.length) lines.push('', '## Near misses', '', 'A finding at the code of a missed label that its lines or keywords did not admit. Not counted until a person links it.', '', ...nears);
  const approx = card.cases.flatMap((s) => (s.details.expected || []).filter((e) => e.approx && e.found).map((e) => `- ${s.id} · ${e.id} by \`${e.by.join(', ')}\`: ${String(e.prose || '').slice(0, 160)}`));
  if (approx.length) lines.push('', '## Prose labels matched by keywords', '', 'These came from comments without coordinates: check each finding says the same thing.', '', ...approx);
  const excl = [...new Set(card.cases.flatMap((s) => (s.excluded || []).map((e) => `- ${s.id} · ${e.id}: ${e.reason}`)))];
  if (excl.length) lines.push('', '## Labels not scored', '', 'A person found these labels wrong for the case\'s commits: neither a miss nor a hit.', '', ...excl);
  const unl = card.cases.flatMap((s) => (s.details.findings || []).filter((f) => f.verdict === 'unlabelled').map((f) => `- ${s.id} · \`${f.id}\` [${f.severity}] ${f.title}${f.path ? ` (${f.path})` : ''}`));
  if (unl.length) lines.push('', '## Unlabelled findings', '', 'Label them (`arw eval label ...`) so the next run measures them:', '', ...unl);
  return `${lines.join('\n')}\n`;
}

// ---------- running ----------
function spawnStep(args, { env, timeoutMs, logFile }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ['ignore', logFile, logFile], windowsHide: true });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function runOne(c, { outDir, arw = path.join(ROOT, 'src', 'cli', 'arw.js'), timeoutMs, log, configFlags = null, dirName = c.id, preflight = null }) {
  const caseDir = ensureDir(path.join(outDir, 'cases', dirName));
  const rawPrompt = Boolean(configFlags && configFlags.raw);
  const flags = { ...(c.flags || {}), ...(configFlags || {}) };
  // Worktrees go to a short path: git on Windows refuses long worktree paths.
  const wtDir = path.join(worktreeRoot(), `ev-${sha256(caseDir).slice(0, 10)}`);
  const env = { ...process.env, ARW_RUNS_DIR: path.join(caseDir, 'runs'), ARW_WT_DIR: wtDir };
  if (env.ARW_FEEDBACK_HINTS==='on') {
    env.ARW_EVAL_SOURCE_REPO=c.java_eval?.repository || c.source?.repo || '';
    env.ARW_EVAL_SOURCE_PR=String(c.source?.pr || '');
    if (!env.ARW_EVAL_SOURCE_REPO || !env.ARW_EVAL_SOURCE_PR) throw Error('Missing feedback isolation identity');
  }
  if (c.repos_file) env.ARW_REPOS_FILE = path.isAbsolute(c.repos_file) ? c.repos_file : path.resolve(evalDir(), c.repos_file);
  const pinnedBase = preflight?.effective_base || preflight?.declared_base || c.base;
  const pinnedHead = preflight?.head || c.head;
  const logFile = fs.openSync(path.join(caseDir, 'review.log'), 'w');
  log(`case ${c.id}: ${pinnedBase.slice(0, 12)}..${pinnedHead.slice(0, 12)} in ${c.repo}`);
  const started = Date.now();
  let code = 0;
  try {
    let ticketKey = null;
    if (!rawPrompt && c.ticket) {
      const ticketFile = path.isAbsolute(c.ticket) ? c.ticket : path.resolve(evalDir(), c.ticket);
      ticketKey = `EV-${String(c.id).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 14) || '1'}`;
      const tCode = await spawnStep([arw, 'ticket', '--key', ticketKey, '--from-file', ticketFile, '--repo', c.repo], {
        env: { ...env, ARW_AUTO_APPROVE_SPEC: '1' },
        timeoutMs,
        logFile,
      });
      if (tCode !== 0) code = tCode;
    }
    if (code === 0) {
      const steps = !rawPrompt && Array.isArray(c.pushes) && c.pushes.length >= 2
        ? (preflight?.pushes?.length === c.pushes.length
          ? preflight.pushes.map((p) => ({ base: p.effective_base, head: p.head }))
          : c.pushes.map((h) => ({ base: pinnedBase, head: h })))
        : [{ base: pinnedBase, head: pinnedHead }];
      for (const step of steps) {
        const args = rawPrompt
          ? [arw, 'raw-review', '--repo', c.repo, '--base', preflight?.effective_base || git.mergeBase(c.repo, step.base, step.head), '--head', step.head, '--out', path.join(caseDir, 'raw')]
          : [arw, 'review', '--local', c.repo, '--base', step.base, '--head', step.head, ...(ticketKey ? ['--ticket', ticketKey] : [])];
        if (!rawPrompt) for (const k of FLAGS) if (flags[k]) args.push(`--${k.replace(/[A-Z]/g, (x) => `-${x.toLowerCase()}`)}`);
        code = await spawnStep(args, { env, timeoutMs, logFile });
        if (code !== 0) break;
      }
    }
  } finally {
    fs.closeSync(logFile);
  }
  const prs = path.join(caseDir, 'runs', 'prs');
  const runDir = rawPrompt ? (fs.existsSync(path.join(caseDir, 'raw', 'raw-review.json')) ? path.join(caseDir, 'raw') : null) : fs.existsSync(prs) ? fs.readdirSync(prs).map((d) => path.join(prs, d)).find((d) => fs.existsSync(path.join(d, 'run.json'))) : null;
  // The review worktree belongs to the case repository; do not leave it registered there.
  if (fs.existsSync(wtDir)) {
    for (const d of fs.readdirSync(wtDir)) git.git(c.repo, ['worktree', 'remove', '--force', path.join(wtDir, d)], { allowFail: true });
    fs.rmSync(wtDir, { recursive: true, force: true });
  }
  git.git(c.repo, ['worktree', 'prune'], { allowFail: true });
  const tail = fs.readFileSync(path.join(caseDir, 'review.log'), 'utf8').trim().split('\n').slice(-3).join(' | ').slice(0, 500);
  return { exit_code: code, elapsed_ms: Date.now() - started, runDir, caseDir, tail };
}

function evalRunId(label) {
  const stamp = nowIso().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
  return `${stamp}${label ? `-${String(label).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40)}` : ''}`;
}

// repeat: each case k times, each in its own runs dir. shouldStop(card) is
// asked before every case; a reason stops the run cleanly, scorecard kept.
// A case cut by the account's usage limit: the review log (the driver's
// lines and the CLI's error) or a raw-prompt receipt names it.
function usageLimitOf(res, now) {
  const texts = [];
  const log = path.join(res.caseDir, 'review.log');
  if (fs.existsSync(log)) texts.push(fs.readFileSync(log, 'utf8'));
  const raw = readJsonIfExists(path.join(res.caseDir, 'raw', 'raw-review.json'));
  for (const r of (raw && raw.receipts) || []) if (r.error_message) texts.push(r.error_message);
  return lastUsageLimit(texts.join('\n'), now);
}

// After the usage limit: wait for the reset when it comes within
// ARW_EVAL_QUOTA_WAIT_HOURS (default 6) and run the case again (its valid
// packets are reused); otherwise stop. The cut case is never scored: a miss
// it did not have the calls to find is not a miss.
const QUOTA_MARGIN_MS = 2 * 60 * 1000;

function resolveConfigFlags(config = null, extraFlags = null) {
  if (config && !CONFIGS[config]) throw new Error(`--config: one of ${Object.keys(CONFIGS).join(', ')}`);
  if (extraFlags != null) {
    if (typeof extraFlags !== 'object' || Array.isArray(extraFlags)) throw new Error('cell.flags: must be an object');
    for (const k of Object.keys(extraFlags)) {
      if (!FLAGS.includes(k)) throw new Error(`unknown flag "${k}" (expected one of ${FLAGS.join(', ')})`);
    }
  }
  if (!config && !extraFlags) return null;
  return { ...(config ? CONFIGS[config] : {}), ...(extraFlags || {}) };
}

function configDigest(configFlags, javaFeatures, cases, env = process.env) {
  return sha256(JSON.stringify([configFlags, javaFeatures,require('./evidence-graph').contractClarityMode(env),
    require('./settings').redteamExcludedRangesMode(env), env.ARW_REDTEAM_STRICT === 'off' ? 'off' : 'on',
    env.ARW_QUALITY_MODE||'standard',env.ARW_QUALITY_STAGE||'full', cases.map(c=>[c.id,c.flags]),
    Object.keys(env).filter(k=>/^(CODEX|ARW)_\w*(MODEL|EFFORT)$/.test(k)).sort().map(k=>[k,env[k]])]));
}

function corpusDigest(cases) {
  return sha256(JSON.stringify(cases.map(c=>[c.id,c.base,c.head,c.source?.pr,c.java_eval,c.expected,c.not_expected,c.clean,c.ground_truth_confidence,c.fix_revision_available])));
}

async function runEval({ only, label, stopOnQuota = false, config = null, extraFlags = null, log = () => {}, arw, timeoutMs = envInt('ARW_EVAL_TIMEOUT_MS', 3600000), repeat = 1, shouldStop = null, now = () => new Date(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error('--repeat: a positive integer');
  const configFlags = resolveConfigFlags(config, extraFlags);
  require('./java-capabilities').features();
  const javaFeatures = require('./java-capabilities').settings();
  const excludedRanges = require('./settings').redteamExcludedRangesMode();
  const redteamStrict = process.env.ARW_REDTEAM_STRICT === 'off' ? 'off' : 'on';
  const cases = loadCases({ only });
  if (!cases.length) throw new Error(`no eval cases in ${casesDir()}${only ? ` matching ${only.join(', ')}` : ''}`);
  const bad = cases.filter((c) => c.errors.length);
  if (bad.length) throw new Error(bad.map((c) => `${path.basename(c.file)}: ${c.errors.join('; ')}`).join('\n'));
  const preflights = new Map();
  const preflightErrors = [];
  for (const c of cases) {
    const pre = preflightCase(c);
    preflights.set(c.id, pre);
    if (!pre.ok) preflightErrors.push(`${c.id}: ${pre.errors.join('; ')}`);
  }
  if (preflightErrors.length) throw new Error(`eval preflight failed:\n${preflightErrors.join('\n')}`);
  let id = evalRunId(label);
  for (let n = 2; fs.existsSync(path.join(runsDir(), id)); n += 1) id = `${evalRunId(label)}-${n}`;
  const outDir = ensureDir(path.join(runsDir(), id));
  const card = {
    id,
    label: label || null,
    started_at: nowIso(),
    finished_at: null,
    tool_sha256: toolDigest(),
    corpus_sha256: corpusDigest(cases),
    arw_commit: (git.git(ROOT, ['rev-parse', 'HEAD'], { allowFail: true }) || '').trim() || null,
    model: process.env.CODEX_MODEL || null,
    judge_model: process.env.CODEX_JUDGE_MODEL || null,
    effort: process.env.CODEX_EFFORT || null,
    executor: process.env.ARW_EXECUTOR_MODULE ? 'custom' : 'codex',
    config: config || 'per-case flags',
    java_features: javaFeatures,
    quality_mode: require('./quality').mode(),quality_stage:require('./quality').stage(),
    assurance_mode: process.env.ARW_ASSURANCE || 'shadow',
    evidence_contract_clarity: require('./evidence-graph').contractClarityMode(),
    redteam_excluded_ranges: excludedRanges,
    redteam_strict: redteamStrict,
    assurance_controls: sha256(JSON.stringify(['ARW_ASSURANCE_ESCALATE','ARW_WORKERS','ARW_MAX_CALLS',
      'ARW_MAX_INPUT_TOKENS','ARW_UNIT_CHECKS','ARW_HOTSPOT_VOTE','ARW_HOTSPOT_REHUNT',
      'ARW_BEHAVIORAL_IMPACT','ARW_BEHAVIOR_READERS','ARW_BEHAVIOR_COMPARE','ARW_BEHAVIOR_NEGATIVE_PATHS','ARW_EVIDENCE_LINKS','ARW_EVIDENCE_CONTRACT_CLARITY','ARW_PROMPT_DIET'].map(k=>[k,process.env[k] ?? null])
      .concat([['ARW_REDTEAM_EXCLUDED_RANGES', excludedRanges], ['ARW_REDTEAM_STRICT', redteamStrict]]))),
    config_sha256: configDigest(configFlags, javaFeatures, cases),
    ...(extraFlags && Object.keys(extraFlags).length ? { config_flags: extraFlags } : {}),
    prices: pricesNote(measure.loadPrices()),
    repeat,
    planned_cases: cases.map((c) => c.id),
    preflight: Object.fromEntries(cases.map((c) => [c.id, preflights.get(c.id)])),
    stopped: null,
    quota_waits: [],
    cases: [],
    totals: null,
  };
  const save = () => {
    finalize(card);
    writeJsonAtomic(path.join(outDir, 'scorecard.json'), card);
    writeFileAtomic(path.join(outDir, 'scorecard.md'), renderScorecard(card));
  };
  save();
  const maxWaitMs = Number(process.env.ARW_EVAL_QUOTA_WAIT_HOURS || 6) * 3600000;
  run: for (let r = 1; r <= repeat; r += 1) {
    for (const [i, c] of cases.entries()) {
      const why = shouldStop ? shouldStop(card) : null;
      if (why) {
        card.stopped = why;
        log(`stopped: ${why}`);
        break run;
      }
      let res;
      for (let waits = 0; ; waits += 1) {
        res = await runOne(c, { outDir, arw, timeoutMs, log, configFlags, dirName: repeat > 1 ? `${c.id}__r${r}` : c.id, preflight: preflights.get(c.id) });
        const limit = usageLimitOf(res, now());
        if (!limit) break;
        const wait = limit.reset ? limit.reset.getTime() - now().getTime() + QUOTA_MARGIN_MS : null;
        if (stopOnQuota || wait == null || wait > maxWaitMs || waits >= 2) {
          const left = [...cases.slice(i).map((x) => x.id), ...(r < repeat ? [`repeats ${r + 1}-${repeat}`] : [])];
          card.stopped = `usage limit until ${limit.reset ? limit.reset.toISOString() : 'an unknown time'}${waits >= 2 ? ' (still hit after two waits)' : ''}; not run: ${left.join(', ')}`;
          log(`stopped: ${card.stopped}`);
          break run;
        }
        const until = new Date(now().getTime() + wait);
        card.quota_waits.push({ case: c.id, at: now().toISOString(), until: until.toISOString(), message: limit.message });
        save();
        log(`usage limit: waiting until ${until.toISOString()} then running ${c.id} again`);
        await sleep(wait);
      }
      const score = { ...scoreCase(c, res.runDir, { preflight: preflights.get(c.id) }), repeat: r, exit_code: res.exit_code, wall_ms: res.elapsed_ms, run_dir: res.runDir ? path.relative(outDir, res.runDir).split(path.sep).join('/') : null };
      if (score.status === 'NO_RESULT' || res.exit_code !== 0) score.error = res.tail;
      card.cases.push(score);
      log(`case ${c.id}${repeat > 1 ? ` (repeat ${r})` : ''}: ${score.status} · recall ${pct(score.recall)} · precision ${pct(score.precision)} · ${score.unlabelled} unlabelled · ${score.cost ? score.cost.calls : 0} calls`);
      save();
    }
  }
  card.finished_at = nowIso();
  save();
  return { outDir, card };
}

// Resume an existing eval run: re-runs only NO_RESULT cases (and any unrun
// cases left behind when a run stopped early) into the EXACT same caseDir /
// runs/ directory, so `arw review` reuses the frozen context and every
// already-accepted W1/W3 packet on disk.
async function resumeEval(runId, { only = null, log = () => {}, arw, timeoutMs = envInt('ARW_EVAL_TIMEOUT_MS', 3600000), now = () => new Date(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const card = loadRun(runId);
  const outDir = path.join(runsDir(), runId);
  if ((card.label?.startsWith('java-pilot-improvement-') || /^java-(fast-(causal|write|hypothesis)|(pilot|holdout)-(hypothesis|feedback|combined))-/.test(card.label)) &&
      (card.tool_sha256 !== toolDigest() || card.corpus_sha256 !== corpusDigest(loadCases({only:card.planned_cases})))) {
    throw new Error('restore original tool and pilot cases before resuming');
  }
  if (card.assurance_mode && card.assurance_mode !== (process.env.ARW_ASSURANCE || 'shadow'))
    throw Error('Restore original ARW_ASSURANCE before resuming');
  if ((card.evidence_contract_clarity || 'off') !== require('./evidence-graph').contractClarityMode())
    throw Error('Restore original ARW_EVIDENCE_CONTRACT_CLARITY before resuming');
  const originalRanges = card.redteam_excluded_ranges === undefined ? 'off' : card.redteam_excluded_ranges;
  if (originalRanges !== require('./settings').redteamExcludedRangesMode())
    throw Error('Restore original ARW_REDTEAM_EXCLUDED_RANGES before resuming');
  const originalStrict = card.redteam_strict === undefined ? 'on' : card.redteam_strict;
  if (originalStrict !== (process.env.ARW_REDTEAM_STRICT === 'off' ? 'off' : 'on'))
    throw Error('Restore original ARW_REDTEAM_STRICT before resuming');
  const baseConfig = card.config && CONFIGS[card.config] ? card.config : null;
  const configFlags = resolveConfigFlags(baseConfig, card.config_flags || null);
  if (card.java_features && ['ARW_HYPOTHESIS_REVIEW','ARW_FEEDBACK_HINTS'].some(k=>(card.java_features[k]||'off')!==(process.env[k]||'off')))
    throw Error('Restore original hypothesis and feedback settings before resuming');
  if (card.java_features && Object.entries(require('./java-capabilities').settings()).some(([k, v]) => (card.java_features[k] || (k==='ARW_JAVA_ANALYSIS_LEVEL'?'legacy':'off')) !== v)) {
    throw new Error('restore original Java feature settings before resuming this evaluation');
  }
  const repeat = card.repeat || 1;
  const onlySet = only && only.length ? new Set(only) : null;

  // Build ordered list of pending tasks: existing NO_RESULT entries + unrun planned cases.
  const tasks = [];
  const covered = new Set();
  (card.cases || []).forEach((s, idx) => {
    const r = s.repeat || 1;
    covered.add(`${s.id}\0${r}`);
    if (s.status === 'NO_RESULT' && (!onlySet || onlySet.has(s.id))) {
      tasks.push({ caseId: s.id, repeat: r, existingIdx: idx, prevWallMs: s.wall_ms || 0 });
    }
  });
  // Unrun cases from planned_cases (or parsed from legacy `stopped: ...; not run: a, b`).
  let planned = Array.isArray(card.planned_cases) ? [...card.planned_cases] : [];
  if (!planned.length) {
    const existingIds = [...new Set((card.cases || []).map((s) => s.id))];
    const parsedUnrun = [];
    if (typeof card.stopped === 'string') {
      const m = /not run:\s*(.+)$/.exec(card.stopped);
      if (m) parsedUnrun.push(...m[1].split(',').map((x) => x.trim()).filter((x) => x && !x.startsWith('repeats ')));
    }
    planned = [...new Set([...existingIds, ...parsedUnrun])];
  }
  if (onlySet) {
    for (const cid of onlySet) if (!planned.includes(cid)) planned.push(cid);
  }
  // Persist backfilled planned_cases so partial --case resumes on legacy
  // scorecards never lose remaining unrun cases.
  if (planned.length) card.planned_cases = planned;
  for (let r = 1; r <= repeat; r += 1) {
    for (const cid of planned) {
      if (onlySet && !onlySet.has(cid)) continue;
      if (!covered.has(`${cid}\0${r}`)) {
        covered.add(`${cid}\0${r}`);
        tasks.push({ caseId: cid, repeat: r, existingIdx: -1, prevWallMs: 0 });
      }
    }
  }

  if (!tasks.length) {
    log(`eval resume ${runId}: no NO_RESULT or unrun cases to resume`);
    return { outDir, card, resumed: 0 };
  }

  const neededIds = [...new Set(tasks.map((t) => t.caseId))];
  const loaded = loadCases({ only: neededIds });
  const caseById = new Map(loaded.map((c) => [c.id, c]));
  const missing = neededIds.filter((id) => !caseById.has(id));
  if (missing.length) throw new Error(`missing eval case definition(s): ${missing.join(', ')}`);
  const bad = loaded.filter((c) => c.errors.length);
  if (bad.length) throw new Error(bad.map((c) => `${path.basename(c.file)}: ${c.errors.join('; ')}`).join('\n'));
  const preflights = new Map();
  const preflightErrors = [];
  const pushSig = (pre) => JSON.stringify((pre?.pushes || []).map((p) => [p.effective_base, p.head, p.comparable_sha256]));
  for (const c of loaded) {
    const pre = preflightCase(c);
    preflights.set(c.id, pre);
    if (!pre.ok) {
      preflightErrors.push(`${c.id}: ${pre.errors.join('; ')}`);
      continue;
    }
    const prior = card.preflight?.[c.id];
    if (prior) {
      if (prior.effective_base !== pre.effective_base || prior.head !== pre.head ||
          prior.comparable_sha256 !== pre.comparable_sha256 || prior.labels_sha256 !== pre.labels_sha256 ||
          pushSig(prior) !== pushSig(pre)) {
        preflightErrors.push(`${c.id}: preflight drift since run started (revision, diff, pushes, or labels changed)`);
      }
    } else {
      card.preflight = card.preflight || {};
      card.preflight[c.id] = { ...pre, reconstructed_on_resume: true };
    }
  }
  if (preflightErrors.length) throw new Error(`eval resume preflight failed:\n${preflightErrors.join('\n')}`);

  const save = () => {
    finalize(card);
    writeJsonAtomic(path.join(outDir, 'scorecard.json'), card);
    writeFileAtomic(path.join(outDir, 'scorecard.md'), renderScorecard(card));
  };

  const prevStopped = card.stopped;
  card.stopped = null;
  card.quota_waits = card.quota_waits || [];
  const maxWaitMs = Number(process.env.ARW_EVAL_QUOTA_WAIT_HOURS || 6) * 3600000;
  let resumed = 0;
  let stoppedByQuotaAny = false;

  for (let ti = 0; ti < tasks.length; ti += 1) {
    const task = tasks[ti];
    const c = caseById.get(task.caseId);
    const dirName = repeat > 1 ? `${c.id}__r${task.repeat}` : c.id;
    let res;
    let stoppedByQuota = false;
    for (let waits = 0; ; waits += 1) {
      res = await runOne(c, { outDir, arw, timeoutMs, log, configFlags, dirName, preflight: preflights.get(c.id) });
      const limit = usageLimitOf(res, now());
      if (!limit) break;
      const wait = limit.reset ? limit.reset.getTime() - now().getTime() + QUOTA_MARGIN_MS : null;
      if (wait == null || wait > maxWaitMs || waits >= 2) {
        const left = tasks.slice(ti).map((x) => x.caseId);
        card.stopped = `usage limit until ${limit.reset ? limit.reset.toISOString() : 'an unknown time'}${waits >= 2 ? ' (still hit after two waits)' : ''}; not run: ${left.join(', ')}`;
        log(`stopped: ${card.stopped}`);
        stoppedByQuota = true;
        stoppedByQuotaAny = true;
        break;
      }
      const until = new Date(now().getTime() + wait);
      card.quota_waits.push({ case: c.id, at: now().toISOString(), until: until.toISOString(), message: limit.message });
      save();
      log(`usage limit: waiting until ${until.toISOString()} then running ${c.id} again`);
      await sleep(wait);
    }
    if (stoppedByQuota) break;
    const score = {
      ...scoreCase(c, res.runDir, { preflight: preflights.get(c.id) }),
      repeat: task.repeat,
      exit_code: res.exit_code,
      wall_ms: (task.prevWallMs || 0) + res.elapsed_ms,
      resume_wall_ms: res.elapsed_ms,
      run_dir: res.runDir ? path.relative(outDir, res.runDir).split(path.sep).join('/') : null,
    };
    if (score.status === 'NO_RESULT' || res.exit_code !== 0) score.error = res.tail;
    if (task.existingIdx >= 0) card.cases[task.existingIdx] = score;
    else card.cases.push(score);
    resumed += 1;
    log(`resumed ${c.id}${repeat > 1 ? ` (repeat ${task.repeat})` : ''}: ${score.status} · recall ${pct(score.recall)} · precision ${pct(score.precision)} · ${score.unlabelled} unlabelled · ${score.cost ? score.cost.calls : 0} calls`);
    save();
  }

  if (!stoppedByQuotaAny) {
    const doneKeys = new Set((card.cases || []).map((s) => `${s.id}\0${s.repeat || 1}`));
    const stillUnrun = [];
    for (let r = 1; r <= repeat; r += 1) {
      for (const cid of planned) {
        if (!doneKeys.has(`${cid}\0${r}`) && !stillUnrun.includes(cid)) stillUnrun.push(cid);
      }
    }
    if (stillUnrun.length) {
      const prefix = prevStopped ? prevStopped.replace(/;\s*not run:.*$/, '') : 'partial resume';
      card.stopped = `${prefix}; not run: ${stillUnrun.join(', ')}`;
    }
  }
  card.resumed_at = nowIso();
  card.finished_at = nowIso();
  save();
  return { outDir, card, resumed };
}

// Re-score an earlier eval run against the current labels (no model calls):
// after labelling, the same review is measured again.
function rescore(runId) {
  const outDir = path.join(runsDir(), runId);
  const card = readJson(path.join(outDir, 'scorecard.json'));
  const cases = new Map(loadCases().map((c) => [c.id, c]));
  card.cases = card.cases.map((s) => {
    const c = cases.get(s.id);
    if (!c) return s;
    return {
      ...s,
      ...scoreCase(c, s.run_dir ? path.join(outDir, s.run_dir) : null, {
        preserveInputs: s.inputs || null,
        preflight: card.preflight?.[s.id] || null,
      }),
    };
  });
  finalize(card);
  card.prices = pricesNote(measure.loadPrices());
  card.rescored_at = nowIso();
  writeJsonAtomic(path.join(outDir, 'scorecard.json'), card);
  writeFileAtomic(path.join(outDir, 'scorecard.md'), renderScorecard(card));
  return card;
}

function listRuns() {
  if (!fs.existsSync(runsDir())) return [];
  return fs.readdirSync(runsDir()).map((id) => readJsonIfExists(path.join(runsDir(), id, 'scorecard.json'))).filter(Boolean)
    .map(({ cases, ...rest }) => ({ ...rest, case_ids: cases.map((c) => c.id) }))
    .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
}

function loadRun(id) {
  if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error('bad eval run id');
  const card = readJsonIfExists(path.join(runsDir(), id, 'scorecard.json'));
  if (!card) throw new Error(`no eval run ${id}`);
  return card;
}

// Scores of a stored run against the current labels (nothing is written),
// so two runs are compared on the same labels.
function scoredNow(id) {
  const card = loadRun(id);
  const outDir = path.join(runsDir(), id);
  const only = [...new Set(card.cases.map((s) => s.id))];
  const cases = new Map(loadCases({ only }).map((c) => [c.id, c]));
  const scored = card.cases.map((s) => (cases.get(s.id) ? {
    ...s,
    ...scoreCase(cases.get(s.id), s.run_dir ? path.join(outDir, s.run_dir) : null, {
      preserveInputs: s.inputs || null,
      preflight: card.preflight?.[s.id] || null,
    }),
  } : s));
  return finalize({ ...card, cases: scored });
}

// What changed between two eval runs, case by case, on the current labels.
function exclusion(x, y) {
  if (!x || !y) return 'unpaired repeat';
  if ([x, y].some(s => s.status !== 'EXECUTED_PASS' || s.complete === false || s.gap)) return 'incomplete';
  if (!isScoreEligible(x) || !isScoreEligible(y)) {
    const reasons = [...(x.inputs?.drift_reasons || []), ...(y.inputs?.drift_reasons || [])];
    if (reasons.includes('revision_mismatch')) return 'revision mismatch';
    if (reasons.includes('diff_mismatch')) return 'diff mismatch';
    if ([x, y].some(s => s.inputs?.verification_status === 'UNVERIFIED')) return 'unverified provenance';
    return 'preflight drift';
  }
  const a = x.inputs, b = y.inputs;
  if (!a?.base || !a.head || !b?.base || !b.head) return 'unknown revision';
  if (a.base !== b.base || a.head !== b.head) return 'revision mismatch';
  if (!a.diff_sha256 || !b.diff_sha256) return 'unknown diff';
  if (a.diff_sha256 !== b.diff_sha256 && (!a.comparable_sha256 || a.comparable_sha256 !== b.comparable_sha256)) return 'diff mismatch';
  if (!a.labels_sha256 || a.labels_sha256 !== b.labels_sha256) return 'unknown or different labels';
  return null;
}

function compare(aId, bId, { allowToolDiff = false } = {}) {
  const a = scoredNow(aId);
  const b = scoredNow(bId);
  const key = s => s.id + '\0' + (s.repeat || 1);
  const left = new Map(a.cases.map(s => [key(s), s]));
  const right = new Map(b.cases.map(s => [key(s), s]));
  const pairedA = [], pairedB = [];
  const rows = [...new Set([...left.keys(), ...right.keys()])].map(k => {
    const o = left.get(k);
    const s = right.get(k);
    const excluded = exclusion(o, s);
    if (excluded) return {
      id: (s || o).id, repeat: (s || o).repeat || 1, excluded,
      recall:[null,null], precision:[null,null], fp:[null,null], calls:[null,null], newly_missed: [], newly_found: [],
    };
    pairedA.push(o);
    pairedB.push(s);
    const foundIds = (x) => new Set(((x && x.details.expected) || []).filter((e) => e.found).map((e) => e.id));
    const before = foundIds(o);
    const after = foundIds(s);
    return {
      id: s.id,
      recall: [o ? o.recall : null, s.recall],
      repeat: s.repeat || 1,
      precision: [o ? o.precision : null, s.precision],
      fp: [o ? o.fp : null, s.fp],
      calls: [o && o.cost ? o.cost.calls : null, s.cost ? s.cost.calls : null],
      newly_missed: [...before].filter((x) => !after.has(x)),
      newly_found: [...after].filter((x) => !before.has(x)),
    };
  });
  const summary = (card, cases) => ({ id: card.id, totals: aggregate(cases), model: card.model, config: card.config, tool: card.tool_sha256 });
  return { a: summary(a, pairedA), b: summary(b, pairedB), rows, stats: pairedStats({ ...a, cases: pairedA }, { ...b, cases: pairedB }, { allowToolDiff }) };
}

// Per case, averaged over its repeats; per label, found by a majority of them.
function perCase(card) {
  const out = new Map();
  for (const s of card.cases) {
    if (!isScoreEligible(s)) continue;
    const o = out.get(s.id) || { n: 0, found: 0, expected: 0, not_expected: 0, tp: 0, fp: 0, usd: 0, priced: true, wall: 0, labels: new Map() };
    o.n += 1;
    o.found += s.found || 0;
    // A NO_RESULT case is a gap, not a miss, so it leaves the denominator.
    o.expected += s.status === 'NO_RESULT' ? 0 : (s.expected || 0);
    o.not_expected += s.not_expected || 0;
    o.tp += s.tp || 0;
    o.fp += s.fp || 0;
    if (s.cost && typeof s.cost.usd === 'number') o.usd += s.cost.usd;
    else o.priced = false;
    o.wall += s.wall_ms || 0;
    for (const e of (s.details && s.details.expected) || []) o.labels.set(e.id, (o.labels.get(e.id) || 0) + (e.found ? 1 : 0));
    out.set(s.id, o);
  }
  for (const o of out.values()) {
    for (const k of ['found', 'expected', 'tp', 'fp', 'usd', 'wall']) o[k] /= o.n;
    if (!o.priced) o.usd = null;
    o.majority = new Map([...o.labels].map(([id, hits]) => [id, hits / o.n >= 0.5]));
  }
  return out;
}

// McNemar on the labels both runs scored, and bootstrap CIs (cases resampled,
// fixed seed) for B - A. Runs on different tool code are not compared.
function pairedStats(a, b, { n = 10000, seed = 42, allowToolDiff = false } = {}) {
  const toolDiff = a.tool_sha256 !== b.tool_sha256
    ? `tool_sha256 differs (${String(a.tool_sha256).slice(0, 12)} vs ${String(b.tool_sha256).slice(0, 12)})`
    : null;
  if (toolDiff && !allowToolDiff) return { tool_mismatch: `${toolDiff}: rerun both on the same code, or pass --allow-tool-diff to compare and see the warning` };
  const pa = perCase(a);
  const pb = perCase(b);
  const ids = [...pa.keys()].filter((id) => pb.has(id)).sort();
  let only_a = 0;
  let only_b = 0;
  for (const id of ids) {
    for (const [label, foundA] of pa.get(id).majority) {
      if (!pb.get(id).majority.has(label)) continue;
      const foundB = pb.get(id).majority.get(label);
      if (foundA && !foundB) only_a += 1;
      if (!foundA && foundB) only_b += 1;
    }
  }
  const ra = ids.map((id) => pa.get(id));
  const rb = ids.map((id) => pb.get(id));
  const sum = (rows, k) => rows.reduce((x, r) => x + r[k], 0);
  const recall = (rows) => (sum(rows, 'expected') ? sum(rows, 'found') / sum(rows, 'expected') : null);
  const precision = (rows) => (sum(rows, 'not_expected') && sum(rows, 'tp') + sum(rows, 'fp') ? sum(rows, 'tp') / (sum(rows, 'tp') + sum(rows, 'fp')) : null);
  const usdPerTp = (rows) => (rows.every((r) => r.usd != null) && sum(rows, 'tp') ? sum(rows, 'usd') / sum(rows, 'tp') : null);
  const wall = (rows) => (rows.length ? sum(rows, 'wall') / rows.length : null);
  const opts = { n, seed };
  return {
    tool_mismatch: null,
    tool_changed: toolDiff,
    cases: ids.length,
    mcnemar: stats.mcnemar(only_a, only_b),
    recall_diff: stats.bootstrapDiff(ra, rb, recall, opts),
    precision_diff: stats.bootstrapDiff(ra, rb, precision, opts),
    usd_per_tp_diff: stats.bootstrapDiff(ra, rb, usdPerTp, opts),
    wall_ms_diff: stats.bootstrapDiff(ra, rb, wall, opts),
  };
}

// ---------- matrix ----------
// A campaign cap stops admission between cases. It cannot interrupt a running provider call.
function tokenStop(cards, budget) {
  if (!budget.input && !budget.output) return null;
  const scores = cards.flatMap(c=>c.cases);
  if (scores.some(s=>!s.usage_complete || !s.cost || s.status==='NO_RESULT'))
    return 'budget: incomplete token receipts';
  for (const key of ['input','output']) {
    const used = scores.reduce((n,s)=>n+s.cost[key+'_tokens'],0);
    if (budget[key] && (!Number.isSafeInteger(used) || used>=budget[key]))
      return 'budget: '+used+' '+key+' tokens (limit '+budget[key]+')';
  }
  return null;
}

// Cells run one after another, each with its env (model, effort...) set for
// its review processes. Before every case the accumulated spend is checked
// against the budget; reaching it stops cleanly and keeps every scorecard.
async function runMatrix({ cells, label = 'matrix', budget = {}, repeat = 1, only, log = () => {}, arw } = {}) {
  for (const key of ['input','output']) {
    if (budget[key] != null && (!Number.isSafeInteger(budget[key]) || budget[key]<=0))
      throw Error('budget-'+key+'-tokens must be a positive integer');
  }
  const started = Date.now();
  const done = [];
  let stopped = null;
  let tool = null;
  for (const cell of cells) {
    if (stopped) break;
    if (!cell.name || !/^[A-Za-z0-9._-]+$/.test(cell.name)) throw new Error('every cell needs a name of letters, digits, . _ -');
    const saved = {};
    for (const [k, v] of Object.entries(cell.env || {})) {
      saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
      process.env[k] = String(v);
    }
    const spentBefore = () => done.reduce((acc, d) => ({ calls: acc.calls + d.card.totals.calls, usd: acc.usd == null || d.card.totals.usd == null ? null : acc.usd + d.card.totals.usd }), { calls: 0, usd: 0 });
    const shouldStop = (card) => {
      const before = spentBefore();
      const calls = before.calls + ((card.totals && card.totals.calls) || 0);
      const usd = before.usd == null || !card.totals || card.totals.usd == null ? null : before.usd + card.totals.usd;
      const limit = tokenStop([...done.map(d=>d.card),card], budget);
      if (limit) return limit;
      if (done.length && done[0].card.corpus_sha256 !== card.corpus_sha256) return 'the corpus changed during the matrix';
      if (tool && card.tool_sha256 !== tool) return `the tool code changed during the matrix (${tool.slice(0, 12)} -> ${card.tool_sha256.slice(0, 12)})`;
      if (budget.calls && calls >= budget.calls) return `budget: ${budget.calls} model calls reached (${calls})`;
      if (budget.usd && card.cases.length && usd == null) return `budget: ${budget.usd} USD cannot be checked, a price is missing (${(card.totals.unpriced || []).join(', ') || 'unknown'})`;
      if (budget.usd && usd != null && usd >= budget.usd) return `budget: ${budget.usd} USD reached (${Math.round(usd * 100) / 100})`;
      if (budget.hours && (Date.now() - started) / 3600000 >= budget.hours) return `budget: ${budget.hours} hours of wall clock reached`;
      return null;
    };
    try {
      log(`cell ${cell.name}: ${cell.config} ${JSON.stringify(cell.env || {})}${cell.flags ? ` flags=${JSON.stringify(cell.flags)}` : ''}`);
      const { card } = await runEval({ only, label: `${label}-${cell.name}`, stopOnQuota:Boolean(budget.input || budget.output), config: cell.config, extraFlags: cell.flags || null, repeat, shouldStop, log, arw });
      tool = tool || card.tool_sha256;
      done.push({ name: cell.name, card });
      if (card.stopped) stopped = card.stopped;
      else stopped = tokenStop(done.map(d=>d.card),budget);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }
  const summary = { label, started_at: new Date(started).toISOString(), finished_at: nowIso(), budget, repeat, stopped, tool_sha256: tool, cells: done.map((d) => ({ name: d.name, run: d.card.id, config: d.card.config, model: d.card.model, totals: d.card.totals })) };
  writeJsonAtomic(path.join(ensureDir(path.join(evalDir(), 'matrix')), `${evalRunId(label)}.json`), summary);
  return { cells: done, stopped, summary };
}

// ---------- blind labelling ----------
// Every unlabelled finding of the given runs, shuffled, with nothing naming
// the model or configuration. The key that maps them back is a separate file.
function blindExport(runIds, { out, seed = 1, allFindings = false } = {}) {
  if (!out) throw new Error('--out: a directory outside the repository');
  const dir = path.resolve(out);
  const rel = path.relative(ROOT, dir);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new Error(`--out must be outside the repository (${ROOT})`);
  const items = [];
  for (const id of runIds) {
    const card = scoredNow(id);
    for (const s of card.cases) {
      const res = s.run_dir ? reviewFindings(path.join(runsDir(), id, s.run_dir)) : null;
      if (!res) continue;
      for (const f of (s.details && s.details.findings) || []) {
        if (!allFindings && f.verdict !== 'unlabelled') continue;
        const full = res.shown.find((x) => x.id === f.id);
        if (!full) continue;
        items.push({
          item: { case: s.id, ...(allFindings ? {kind:f.kind} : {}), severity: full.severity, title: full.title, asis: full.asis, tobe: full.tobe, impact: full.impact || '', evidence: (full.evidence || []).filter((e) => e.kind === 'code').map((e) => ({
            path: e.path, start_line: e.start_line, end_line: e.end_line, quote: e.quote,
            revision: e.revision === 'base' ? 'base' : 'head', commit: res.revision?.[e.revision === 'base' ? 'base' : 'head'] || null,
          })) },
          key: { run: id, case: s.id, repeat: s.repeat || 1, finding: f.id },
        });
      }
    }
  }
  const rand = stats.mulberry32(seed);
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  const width = String(items.length).length;
  const opaque = new Map();
  for (const {item} of items) {
    if (!opaque.has(item.case)) opaque.set(item.case,require('node:crypto').randomUUID());
    item.case = opaque.get(item.case);
  }
  const blind = items.map((x, i) => ({ blind_id: `B${String(i + 1).padStart(width, '0')}`, ...x }));
  ensureDir(dir);
  writeJsonAtomic(path.join(dir, 'items.json'), blind.map((x) => ({ blind_id: x.blind_id, ...x.item })));
  writeJsonAtomic(path.join(dir, 'key.json'), Object.fromEntries(blind.map((x) => [x.blind_id, x.key])));
  writeJsonAtomic(path.join(dir, 'labels.json'), Object.fromEntries(blind.map((x) => [x.blind_id, ''])));
  return { items: blind.length, dir };
}

// labels.json: { blind_id: "tp" | "fp" | "" } filled in by a person.
function blindImport({ key, labels }) {
  const k = readJson(path.resolve(key));
  const l = readJson(path.resolve(labels));
  const applied = [];
  for (const [bid, as] of Object.entries(l)) {
    if (!as) continue;
    if (!['tp', 'fp'].includes(as)) throw new Error(`${bid}: label "tp", "fp" or leave it empty`);
    const src = k[bid];
    if (!src) throw new Error(`${bid}: not in the key`);
    const label = labelFinding({ runId: src.run, caseId: src.case, repeat: src.repeat, findingId: src.finding, as });
    applied.push({ blind_id: bid, as, label: label.id, case: src.case });
  }
  return applied;
}

// ---------- building the corpus ----------
function keywordsOf(title) {
  return [...words(title)].sort((x, y) => /\d/.test(y) - /\d/.test(x) || y.length - x.length).slice(0, 3);
}

function labelFrom(f, id, extra = {}) {
  const ev = (f.evidence || []).find((e) => e.kind === 'code' && e.revision !== 'base') || (f.evidence || []).find((e) => e.kind === 'code');
  if (!ev) return null;
  return { id, path: ev.path, lines: [ev.start_line, ev.end_line], keywords: keywordsOf(f.title), ...extra, from_finding: f.id, title: f.title };
}

function writeCase(c, { force = false } = {}) {
  const file = path.join(ensureDir(casesDir()), `${c.id}.json`);
  if (fs.existsSync(file) && !force) throw new Error(`case ${c.id} exists (${file}); pass --force to replace it`);
  const { file: _f, errors: _e, ...clean } = c;
  writeJsonAtomic(file, clean);
  return file;
}

// A case from a reviewed PR: what the person kept on GitHub is expected,
// what they deleted or rejected is a known false positive.
function caseFromRun(runDir, { id, force } = {}) {
  const run = readJson(path.join(runDir, 'run.json'));
  const idn = run.identity;
  const res = reviewFindings(runDir);
  if (!res) throw new Error('the run has no validated review');
  const byId = new Map([...res.shown, ...res.withdrawn].map((f) => [f.id, f]));
  const fb = readJsonIfExists(path.join(runDir, 'feedback.json'));
  const { loadMemory } = require('./memory');
  const rejected = new Set(loadMemory().entries.filter((e) => e.run === path.basename(runDir)).map((e) => e.finding_id));
  const expected = [];
  const notExpected = [];
  for (const f of (fb && fb.findings) || []) {
    const full = byId.get(f.id);
    if (!full) continue;
    if (['kept', 'edited'].includes(f.verdict)) expected.push(labelFrom(full, `E${expected.length + 1}`, { severity_at_least: full.severity }));
  }
  for (const fid of new Set([...((fb && fb.findings) || []).filter((f) => f.verdict === 'dropped').map((f) => f.id), ...rejected])) {
    const full = byId.get(fid);
    if (full) notExpected.push(labelFrom(full, `N${notExpected.length + 1}`, { why: 'rejected by a person' }));
  }
  const c = {
    id: id || path.basename(runDir),
    repo: (idn.local && idn.local.dir) || idn.source_checkout,
    base: idn.base_sha,
    head: idn.head_sha,
    source: { repo: idn.repo, pr: idn.pr, url: idn.url || null, created_from: path.basename(runDir), at: nowIso() },
    expected: expected.filter(Boolean),
    not_expected: notExpected.filter(Boolean),
  };
  const errors = validateCase(c);
  if (errors.length) throw new Error(`cannot build a case: ${errors.join('; ')} (label findings first: arw feedback, or reject in the dashboard)`);
  return { file: writeCase(c, { force }), case: c };
}

// Label one finding of an eval run as a true (tp) or false (fp) positive in
// its case file.
function labelFinding({ runId, caseId, findingId, as, severity, linkTo, repeat = null }) {
  if (!['tp', 'fp'].includes(as)) throw new Error('--as tp|fp');
  if (linkTo && as !== 'tp') throw new Error('--label links a true positive to a prose label');
  const card = loadRun(runId);
  const s = card.cases.find((x) => x.id === caseId && (repeat == null || (x.repeat || 1) === repeat));
  if (!s || !s.run_dir) throw new Error(`case ${caseId} has no run in ${runId}`);
  const res = reviewFindings(path.join(runsDir(), runId, s.run_dir));
  const f = res && [...res.shown, ...res.withdrawn].find((x) => x.id === findingId);
  if (!f) throw new Error(`no finding ${findingId} in ${runId}/${caseId}`);
  const c = loadCases({ only: [caseId] })[0];
  if (!c) throw new Error(`no case ${caseId}`);
  if (linkTo) {
    const target = (c.expected || []).find((e) => e.id === linkTo);
    if (!target) throw new Error(`no expected label ${linkTo} in ${caseId}`);
    const anchor = labelFrom(f, linkTo);
    if (!anchor) throw new Error(`${findingId} cites no code to anchor a label on`);
    target.anchors = [...(target.anchors || []), { path: anchor.path, lines: anchor.lines, from_finding: f.id, title: f.title }];
    writeCase(c, { force: true });
    return { ...anchor, linked: linkTo };
  }
  const list = as === 'tp' ? (c.expected = c.expected || []) : (c.not_expected = c.not_expected || []);
  const label = labelFrom(f, `${as === 'tp' ? 'E' : 'N'}${list.length + 1}`, as === 'tp' ? { severity_at_least: severity || f.severity } : { why: 'labelled false positive' });
  if (!label) throw new Error(`${findingId} cites no code to anchor a label on`);
  list.push(label);
  writeCase(c, { force: true });
  return label;
}

function unitPrefixOf(findingId) {
  if (/_rehunt-/.test(String(findingId || ''))) return 'rehunt';
  const m = /^([A-Z])\d*[^-]*-([a-z]+)-F/.exec(String(findingId || ''));
  return m ? `${m[1]}-${m[2]}` : 'other';
}

// Read-only calibration audit of an eval run: surfaces near_found pairs with
// ready-to-run link commands, finding yield by unit role, red-team verdict
// distribution, and repair call overhead.
function auditEvalRun(runId) {
  const card = loadRun(runId);
  const runRoot = path.join(runsDir(), runId);
  const caseDefs = new Map(loadCases().map((c) => [c.id, c]));
  const nearMissesList = [];
  const byUnit = {};
  const redteam = { FINDING_STANDS: 0, FINDING_WITHDRAWN: 0, UNRESOLVED: 0, total: 0 };
  const repairs = { jobs: 0, total_calls: 0, repair_calls: 0 };

  for (const c of card.cases || []) {
    const def = caseDefs.get(c.id);
    const truthById = new Map(((def && def.expected) || []).map((e) => [e.id, e]));
    const findings = (c.details && c.details.findings) || [];
    const findingById = new Map(findings.map((f) => [f.id, f]));

    for (const f of findings) {
      const k = unitPrefixOf(f.id);
      if (!byUnit[k]) byUnit[k] = { total: 0, tp: 0, fp: 0, unlabelled: 0 };
      byUnit[k].total += 1;
      if (f.verdict === 'tp' || (f.labels && f.labels.length)) byUnit[k].tp += 1;
      else if (f.verdict === 'fp') byUnit[k].fp += 1;
      else byUnit[k].unlabelled += 1;
    }

    for (const e of (c.details && c.details.expected) || []) {
      if (e.found || !Array.isArray(e.near) || !e.near.length) continue;
      const t = truthById.get(e.id) || {};
      const repFlag = c.repeat && c.repeat > 1 ? ` --repeat ${c.repeat}` : '';
      nearMissesList.push({
        case_id: c.id,
        repeat: c.repeat || 1,
        label_id: e.id,
        expected_summary: String(t.prose || t.note || (t.keywords || []).join(', ') || '').slice(0, 180),
        candidates: e.near.map((fid) => {
          const f = findingById.get(fid) || { id: fid };
          return {
            id: fid,
            severity: f.severity || null,
            title: f.title || '',
            path: f.path || null,
            lines: f.lines || null,
            link_cmd: `node src/cli/arw.js eval label --run ${runId} --case ${c.id} --finding ${fid} --as tp --to ${e.id}${repFlag}`,
          };
        }),
      });
    }

    if (c.run_dir) {
      const caseRunDir = path.isAbsolute(c.run_dir) ? c.run_dir : path.join(runRoot, c.run_dir);
      const revsDir = path.join(caseRunDir, 'review', 'revisions');
      if (fs.existsSync(revsDir)) {
        for (const rev of fs.readdirSync(revsDir)) {
          const revDir = path.join(revsDir, rev);
          const rbDir = path.join(revDir, 'rebuttals');
          if (fs.existsSync(rbDir)) {
            for (const f of fs.readdirSync(rbDir).filter((x) => x.endsWith('.json'))) {
              const r = readJsonIfExists(path.join(rbDir, f));
              if (r && r.verdict && Object.prototype.hasOwnProperty.call(redteam, r.verdict)) {
                redteam[r.verdict] += 1;
                redteam.total += 1;
              }
            }
          }
          const rec = readJsonIfExists(path.join(revDir, 'receipts.json'));
          if (rec && typeof rec === 'object') {
            for (const arr of Object.values(rec)) {
              if (!Array.isArray(arr) || !arr.length) continue;
              repairs.jobs += 1;
              repairs.total_calls += arr.length;
              if (arr.length > 1) repairs.repair_calls += arr.length - 1;
            }
          }
        }
      }
    }
  }

  return {
    run_id: runId,
    totals: card.totals || {},
    near_misses: nearMissesList,
    calibration: calibrate(card),
    by_unit: byUnit,
    redteam,
    repairs: {
      ...repairs,
      repair_rate: repairs.total_calls ? Number((repairs.repair_calls / repairs.total_calls).toFixed(3)) : 0,
    },
  };
}

function diagnoseEvalRun(runId, caseId) {
  const card = loadRun(runId);
  const defs = new Map(readRawCases({ only: (card.cases || []).map(c => c.id) }).map(({ c }) => [c.id, c]));
  return diagnose(card, path.join(runsDir(), runId), caseId, defs);
}

function renderAudit(audit) {
  const t = audit.totals || {};
  const lines = [
    `Eval Audit: ${audit.run_id}`,
    `Recall: ${t.found ?? 0}/${t.expected ?? 0} (${t.recall != null ? `${(t.recall * 100).toFixed(1)}%` : '-'}) | Near: ${t.near_found ?? audit.near_misses.length} (upper ${t.recall_upper != null ? `${(t.recall_upper * 100).toFixed(1)}%` : '-'}) | Unlabelled: ${t.unlabelled ?? 0}`,
    `Red-team: ${audit.redteam.total} total — STANDS=${audit.redteam.FINDING_STANDS} (${audit.redteam.total ? `${((100 * audit.redteam.FINDING_STANDS) / audit.redteam.total).toFixed(1)}%` : '-'}), WITHDRAWN=${audit.redteam.FINDING_WITHDRAWN}, UNRESOLVED=${audit.redteam.UNRESOLVED}`,
    `Repairs: ${audit.repairs.repair_calls}/${audit.repairs.total_calls} calls (${(audit.repairs.repair_rate * 100).toFixed(1)}%) across ${audit.repairs.jobs} jobs`,
    '',
    ...renderCalibration(audit.calibration),
    '',
    'BY UNIT ROLE:',
    ...Object.entries(audit.by_unit)
      .sort((a, b) => b[1].total - a[1].total)
      .map(([k, v]) => `  ${k.padEnd(14)} total=${String(v.total).padStart(3)}  tp=${String(v.tp).padStart(3)}  fp=${String(v.fp).padStart(3)}  unlabelled=${String(v.unlabelled).padStart(3)}`),
    '',
    `NEAR MISSES (${audit.near_misses.length}):`,
  ];
  for (const nm of audit.near_misses) {
    lines.push(`- ${nm.case_id} (r${nm.repeat}) :: ${nm.label_id} — ${nm.expected_summary}`);
    for (const cand of nm.candidates.slice(0, 3)) {
      lines.push(`    -> ${cand.id} [${cand.severity || '-'}] ${cand.path || ''}:${Array.isArray(cand.lines) ? cand.lines.join('-') : ''} | ${cand.title}`);
      lines.push(`       link: ${cand.link_cmd}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function corpusHealth(cases, { minClean = 15 } = {}) {
  const list = Array.isArray(cases) ? cases : [];
  const cleanCases = list.filter((c) => Boolean(c && c.clean)).length;
  const buggyCases = list.length - cleanCases;
  const expectedLabels = list.reduce((n, c) => n + scoredLabels(c && c.expected).length, 0);
  const notExpectedLabels = list.reduce((n, c) => n + ((c && c.not_expected) || []).length, 0);
  const precisionMeasurable = cleanCases > 0 || notExpectedLabels > 0;
  const gaps = [];
  if (!precisionMeasurable) gaps.push('precision and FDR are not measurable: add clean negative-control PRs (arw eval mine-clean) or blind not_expected labels (arw eval blind)');
  else if (cleanCases < minClean) gaps.push(`only ${cleanCases}/${minClean} recommended clean negative-control PRs`);
  return {
    total: list.length,
    buggy_cases: buggyCases,
    clean_cases: cleanCases,
    expected_labels: expectedLabels,
    not_expected_labels: notExpectedLabels,
    precision_measurable: precisionMeasurable,
    recommended_min_clean: minClean,
    gaps,
  };
}

module.exports = { humanDecisions, matchConfidence, cleanOverlay, isCleanAlarm, tokenStop, configDigest, corpusDigest, labelsDigest, isScoreEligible, runMatrix, resolveConfigFlags, resolveCaseRepo, blindExport, blindImport, pairedStats, scoredNow, CONFIGS, evalDir, casesDir, writeCase, loadCases, loadCasesAsync, validateCase, preflightCase, scoreCase, aggregate, finalize, renderScorecard, precisionText, corpusHealth, runEval, resumeEval, rescore, listRuns, loadRun, compare, caseFromRun, labelFinding, auditEvalRun, renderAudit, diagnoseEvalRun, renderDiagnosis, matches, hitsLabel, labelSensitivity, nearMisses, assignProse, keywordsOf };
