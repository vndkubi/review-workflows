'use strict';
// Freeze-then-verify: every input a worker may cite is snapshotted and hashed
// once; any drift (source, plan, inputs, the tool itself) invalidates the run.
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, sha256, sha256Value, writeFileAtomic, writeJsonAtomic, readJson, readJsonIfExists, nowIso } = require('./util');
const git = require('./git');
const { loadProject } = require('./project-policy');

const POLICY_GLOBS = [
  ['agents', /\.md$/],
  ['config/policies', /\.md$/],
  ['config/policies/semgrep', /\.ya?ml$/],
  ['config/schemas', /\.json$/],
];

function policyFiles() {
  const out = [];
  for (const [dir, re] of POLICY_GLOBS) {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) continue;
    for (const name of fs.readdirSync(abs).sort()) if (re.test(name)) out.push(path.join(abs, name));
  }
  return out;
}

// Charters, checklists and schemas as frozen inputs, plus the reviewed
// repository's project policy (project-policy.js). Charters are read back
// from their snapshots; schemas are read live by the validator, so
// verifyContext checks the live files against the frozen hashes.
function policyInputs(project = null) {
  const shared = policyFiles().map((file) => ({
    id: `policy-${path.basename(path.dirname(file))}-${path.basename(file).replace(/\.(md|json|ya?ml)$/, '').replace(/\./g, '-')}`,
    kind: 'policy',
    content: fs.readFileSync(file, 'utf8'),
  }));
  const own = project ? loadProject(project) : null;
  return own ? [...shared, ...own.inputs] : shared;
}

const FROZEN_POLICY_KINDS = new Set(['policy', 'project']);

// Hash of the trusted runtime. Upgrading the tool changes what "valid" means,
// so a context frozen by an older tool must be refreshed.
// The code that runs a review: the runtime library and the CLI that drives
// it, subdirectories included.
function toolDigest() {
  const parts = [];
  const walk = (rel) => {
    const dir = path.join(ROOT, 'src', rel);
    for (const n of fs.readdirSync(dir).sort()) {
      const child = `${rel}/${n}`;
      if (fs.statSync(path.join(dir, n)).isDirectory()) walk(child);
      else if (n.endsWith('.js') || n.endsWith('.java')) parts.push(`${child}\0${sha256(fs.readFileSync(path.join(dir, n)))}`);
    }
  };
  for (const sub of ['lib', 'cli']) walk(sub);
  return sha256(parts.join('\n'));
}

// What else decides how the frozen review executes: the executor (a custom
// module by its content) and its settings, and the Node major version. A
// change means results from before and after would not be comparable, so it
// counts as drift.
function executionManifest() {
  const mod = process.env.ARW_EXECUTOR_MODULE;
  // A module stands in for codex; ARW_EXECUTOR=copilot swaps the CLI itself.
  const backend = mod ? null : require('./executor').backend();
  const copilot = backend && backend.name === 'copilot';
  const cfg = (backend || { executorConfig: require('./codex').executorConfig }).executorConfig();
  let modHash = 'unreadable';
  if (mod) {
    try {
      modHash = sha256(fs.readFileSync(path.resolve(mod))).slice(0, 16);
    } catch {
      /* stays unreadable */
    }
  }
  return {
    assurance:process.env.ARW_ASSURANCE || 'shadow',
    payment_data:require('./payment-data').restricted() ? 'restricted' : 'auto',
    assurance_escalate:process.env.ARW_ASSURANCE_ESCALATE==='on',
    evidence_links:process.env.ARW_EVIDENCE_LINKS||'required',
    evidence_chars:Number(process.env.ARW_EVIDENCE_CONTEXT_CHARS||6000),
    behavior:require('./behavior').settings(),
    java_features: require('./java-capabilities').settings(),
    node: process.versions.node.split('.')[0],
    executor: mod ? `module:${path.basename(mod)}@${modHash}` : backend.manifest().executor,
    ...(copilot ? { executor_sandbox: backend.manifest().executor_sandbox } : {}),
    model: cfg.model,
    judge_model: cfg.judgeModel,
    effort: cfg.effort,
    output_schema: !copilot && require('./output-policy').nativeAllowed(cfg.model),
    schema_enabled: !copilot && require('./output-policy').nativeEnabled(),
    schema_off_for: require('./output-policy').exclusions(),
    packet_completion: require('./output-policy').completionMode(),
    evidence_repair: process.env.ARW_EVIDENCE_REPAIR === 'targeted' ? 'targeted' : 'off',
    evidence_refs: process.env.ARW_EVIDENCE_REFS === 'index' ? 'index' : 'id',
    quality_stage: require('./quality').stage(),
    quality_mode: require('./quality').mode(),
    context_budget: require('./context-budget').settings(),
    context_compaction: process.env.ARW_CONTEXT_COMPACTION === 'compact' ? 'compact' : 'off',
    ...(process.env.ARW_NUMBERED_PATCH==='on'?{numbered_patch:true}:
      process.env.ARW_NUMBERED_PATCH==='context'?{numbered_patch:'context'}:{}),
    mcp_compaction: require('./mcp-compaction').mode(),
    redteam_excluded_ranges: require('./settings').redteamExcludedRangesMode(),
    redteam_strict: process.env.ARW_REDTEAM_STRICT === 'off' ? 'off' : 'on',
    evidence_contract_clarity: require('./evidence-graph').contractClarityMode(),
    json_recovery: require('./json-recovery').mode(),
    rebuttal_calibration: require('./rebuttal-calibration').calibrationMode(),
    user_config: !require('./payment-data').restricted() && process.env.CODEX_USE_USER_CONFIG === '1' ? process.env.CODEX_PROFILE || 'default' : null,
    payment_provider: sha256Value(require('./payment-provider').paymentProvider()),
  };
}

function planDigest(review) {
  return sha256Value(review.units.map(({ status, ...rest }) => rest));
}

function reviewDir(runDir) {
  return path.join(runDir, 'review');
}

function revisionDir(runDir, contextId) {
  return path.join(reviewDir(runDir), 'revisions', contextId);
}

// inputs: [{ id, kind, content }] — content is written to inputs/<id>.txt.
// project: the reviewed repository (owner/name), whose project policy is
// frozen with the shared one.
function freezeContext({ runDir, checkout, base, head, changed, reviewable, patch, review, inputs, project = null, related = [], assuranceDigest, gradingDigest }) {
  if (!git.isClean(checkout)) throw new Error(`checkout ${checkout} has uncommitted or untracked changes`);
  const actualHead = git.revParse(checkout, 'HEAD');
  if (actualHead !== head) throw new Error(`checkout HEAD ${actualHead} != frozen head ${head}`);

  const allInputs = [...inputs, ...policyInputs(project)];
  const register=allInputs.find(i=>i.id==='project-assurance');
  if(assuranceDigest!==undefined&&assuranceDigest!==(register?sha256(register.content):null))
    throw Error('Approved assurance policy changed during planning');
  const ids = new Set();
  for (const input of allInputs) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(input.id)) throw new Error(`bad input id ${input.id}`);
    if (ids.has(input.id)) throw new Error(`duplicate input id ${input.id}`);
    ids.add(input.id);
  }

  const body = {
    schema_version: '1.0',
    project,
    source: {
      checkout: path.resolve(checkout),
      base_sha: base,
      head_sha: head,
      patch_sha256: sha256(patch),
      changed_files: changed,
      reviewable,
      ...(related.length ? { related: require('./related').freezeRelated(related) } : {}),
    },
    plan_sha256: planDigest(review),
    ...(gradingDigest ? { grading_sha256: gradingDigest } : {}),
    tool_sha256: toolDigest(),
    execution: executionManifest(),
    inputs: allInputs.map((input) => ({
      id: input.id,
      kind: input.kind,
      snapshot: `inputs/${input.id}.txt`,
      sha256: sha256(input.content),
    })),
  };
  const digest = sha256Value(body);
  const contextId = digest.slice(0, 16);
  const dir = revisionDir(runDir, contextId);
  for (const input of allInputs) writeFileAtomic(path.join(dir, 'inputs', `${input.id}.txt`), input.content);
  writeFileAtomic(path.join(dir, 'review.patch'), patch);
  // The units this context was planned with (hash-checked against
  // plan_sha256 by whoever reads it), so a later push can tell which units
  // are unchanged.
  writeJsonAtomic(path.join(dir, 'units.json'), review);
  const context ={ ...body, context_id: contextId, context_digest: digest, frozen_at: nowIso() };
  writeJsonAtomic(path.join(dir, 'context.json'), context);
  writeJsonAtomic(path.join(reviewDir(runDir), 'context.json'), { context_id: contextId, context_digest: digest });
  return context;
}

function loadContext(runDir) {
  const pointer = readJsonIfExists(path.join(reviewDir(runDir), 'context.json'));
  if (!pointer) throw new Error(`no frozen context in ${runDir} (run the freeze phase first)`);
  const context = readJson(path.join(revisionDir(runDir, pointer.context_id), 'context.json'));
  const { context_id, context_digest, frozen_at, ...body } = context;
  if (sha256Value(body) !== context_digest || context_digest !== pointer.context_digest) {
    throw new Error('context.json digest mismatch: the frozen context was edited');
  }
  return context;
}

function readInput(runDir, context, id) {
  const entry = context.inputs.find((i) => i.id === id);
  if (!entry) return null;
  return fs.readFileSync(path.join(revisionDir(runDir, context.context_id), entry.snapshot), 'utf8');
}

// Returns a list of drift errors; empty means the context still holds.
function verifyContext(runDir, context, { checkTool = true } = {}) {
  const errors = [];
  const dir = revisionDir(runDir, context.context_id);
  const { checkout, head_sha, patch_sha256 } = context.source;
  try {
    const actual = git.revParse(checkout, 'HEAD');
    if (actual !== head_sha) errors.push(`checkout HEAD moved: ${actual} != ${head_sha}`);
    if (!git.isClean(checkout)) errors.push('checkout has uncommitted or untracked changes');
  } catch (err) {
    errors.push(`checkout unreadable: ${err.message}`);
  }
  for (const input of context.inputs) {
    const file = path.join(dir, input.snapshot);
    if (!fs.existsSync(file)) errors.push(`input ${input.id} snapshot missing`);
    else if (sha256(fs.readFileSync(file, 'utf8')) !== input.sha256) errors.push(`input ${input.id} snapshot changed`);
  }
  const patchFile = path.join(dir, 'review.patch');
  if (!fs.existsSync(patchFile) || sha256(fs.readFileSync(patchFile, 'utf8')) !== patch_sha256) errors.push('review.patch changed');
  const run = readJsonIfExists(path.join(runDir, 'run.json'));
  if (!run || !run.review || planDigest(run.review) !== context.plan_sha256) errors.push('run.json review plan changed since freeze');
  if (checkTool && toolDigest() !== context.tool_sha256) errors.push('tool source (src/lib, src/cli) changed since freeze; refresh the context');
  if (checkTool) {
    let live = new Map();
    try {
      live = new Map(policyInputs(context.project || null).map((p) => [p.id, sha256(p.content)]));
    } catch (err) {
      errors.push(err.message);
    }
    const frozen = new Map(context.inputs.filter((i) => FROZEN_POLICY_KINDS.has(i.kind)).map((i) => [i.id, i.sha256]));
    const drift = [...new Set([...live.keys(), ...frozen.keys()])].filter((id) => live.get(id) !== frozen.get(id)).sort();
    if (drift.length) errors.push(`policy files changed since freeze: ${drift.join(', ')}; refresh the context`);
    const now = executionManifest();
    if (!context.execution) errors.push('context frozen without an execution manifest; refresh the context');
    else {
      const changed = Object.keys(now).filter((k) => JSON.stringify(now[k]) !== JSON.stringify(context.execution[k]));
      if (changed.length) errors.push(`execution settings changed since freeze: ${changed.map((k) => `${k} ${JSON.stringify(context.execution[k])} -> ${JSON.stringify(now[k])}`).join(', ')}`);
    }
  }
  return errors;
}

// Legacy runs did not snapshot static analysis. Once a context declares an
// input, a missing or edited snapshot must never fall back to the run root.
function evidenceSnapshot(runDir, context, id) {
  const input=context.inputs?.find(i=>i.id===id);
  if(!input) return {file:path.join(runDir,id+'.json')};
  const file=path.join(revisionDir(runDir,context.context_id),input.snapshot);
  const content=fs.readFileSync(file,'utf8');
  if(sha256(content)!==input.sha256) throw Error('Invalid evidence snapshot: '+id);
  return {file,content};
}

function evidenceFile(runDir, context, id) {
  return evidenceSnapshot(runDir,context,id).file;
}

function staticEvidence(runDir, context=null) {
  if(!context&&fs.existsSync(path.join(reviewDir(runDir),'context.json'))) context=loadContext(runDir);
  const {file,content}=evidenceSnapshot(runDir,context||{},'static');
  return content === undefined ? readJsonIfExists(file,null) : JSON.parse(content);
}

module.exports = { evidenceFile, staticEvidence, freezeContext, loadContext, verifyContext, readInput, revisionDir, reviewDir, planDigest, toolDigest, executionManifest, policyFiles, policyInputs };
