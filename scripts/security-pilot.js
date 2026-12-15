'use strict';
// Explicit, one-shot local benchmark. Only "run --live" can start model work.
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, sha256Value, sha256, readJson, writeJsonAtomic, loadEnv } = require('../src/lib/util');
const { verify } = require('./security-benchmark');
const { runEval, loadRun, loadCases, evalDir, tokenStop } = require('../src/lib/eval');
const { receiptsOf } = require('../src/lib/eval-measure');
const { loadContext, revisionDir, toolDigest, planDigest } = require('../src/lib/freeze');
const { verifyArtifacts } = require('../src/lib/artifacts');
const { git } = require('../src/lib/git');
const { report } = require('./security-pilot-report');

const MODEL = 'gpt-6-luna';
const LIMIT = { calls: 12, input: 600000, output: 30000 };
const FINGERPRINT = '65577472511b20739759d23edcf465c9d0cfe0a403e83bdacb5ed8d0c4d919e6';
const STUDY = path.join(ROOT, '_study', 'arw-m4');

function prepare() {
  const manifest = verify(evalDir());
  if (manifest.fingerprint !== FINGERPRINT) throw Error('Unexpected M3 corpus fingerprint');
  const cases = loadCases();
  if (cases.length !== 12 || cases.some(c => c.errors.length)) throw Error('Invalid M3 cases');
  const order = [1, 3, 5, 2, 4, 6].flatMap((n, i) => [i % 2 === 1, i % 2 === 0].map(clean => {
    const row = manifest.cases.find(r => r.pair_id === 'pair-' + n && r.clean === clean);
    const c = cases.find(x => x.id === row.id);
    if (!c || c.repo !== path.join(evalDir(), 'repos', row.id)) throw Error('Unexpected repository mapping');
    return { ...row, labels: sha256(JSON.stringify([c.expected, c.not_expected, c.clean])) };
  }));
  return { fingerprint: FINGERPRINT, commit: git(ROOT, ['rev-parse', 'HEAD']).trim(), tool: toolDigest(),
    model: MODEL, effort: 'max', limits: LIMIT, order };
}

function acceptedScore(c, score) {
  if (score.id !== c.id || score.clean !== c.clean || score.inputs?.base !== c.base ||
      score.inputs?.head !== c.head || score.inputs?.labels_sha256 !== c.labels) throw Error('Case or label drift');
  if (score.exit_code !== 0 || score.status !== 'EXECUTED_PASS' || !score.complete) throw Error('Invalid review: ' + score.status);
  if (!score.usage_complete || !score.cost || !Number.isSafeInteger(score.cost.calls) || score.cost.calls < 1 ||
      score.cost.calls > LIMIT.calls || ['input_tokens','output_tokens','cached_input_tokens'].some(k =>
        !Number.isSafeInteger(score.cost[k]) || score.cost[k] < 0)) throw Error('Incomplete usage or invalid call count');
}

function evidence(c, card, dir, plan) {
  if (card.stopped) throw Error(card.stopped);
  const score = card.cases[0];
  if (card.cases.length !== 1 || !score?.run_dir) throw Error('Missing review result');
  acceptedScore(c, score);
  const run = path.join(dir, score.run_dir);
  const ctx = loadContext(run);
  const rev = revisionDir(run, ctx.context_id);
  const v = readJson(path.join(rev, 'validation.json'));
  const units = readJson(path.join(rev, 'units.json'));
  verifyArtifacts(run, v);
  if (card.tool_sha256 !== plan.tool || ctx.tool_sha256 !== plan.tool || card.arw_commit !== plan.commit ||
      v.context_digest !== ctx.context_digest || v.context_id !== ctx.context_id || v.drift?.length ||
      ctx.plan_sha256 !== planDigest(units) || ctx.source.base_sha !== c.base || ctx.source.head_sha !== c.head ||
      ctx.source.patch_sha256 !== score.inputs.diff_sha256) throw Error('Frozen evidence drift');
  const receipts = receiptsOf(run);
  verifyReceipts(ctx.execution, receipts, score);
  const assigned = units.units.filter(u => u.checks?.includes(c.check));
  const checks = assigned.map(u => {
    const cell = v.checks?.find(x => x.unit_id === u.id && x.viewpoint === c.check);
    return { unit: u.id, verdict: cell?.verdict || 'not_answered' };
  });
  return { checks, context: ctx.context_id, calls: receipts.map(r => r.label) };
}

function verifyReceipts(execution, receipts, score) {
  // recordPreflight stores model:null. The CLI uses executorConfig().model
  // for this canary. Its usage counts but it is not a priced model receipt.
  if (execution.executor !== 'codex' || execution.model !== MODEL || execution.judge_model !== MODEL ||
      execution.effort !== 'max' || receipts.some(r => r.model !== MODEL &&
        !(r.label === 'preflight' && r.model === null))) throw Error('Unexpected executor or model');
  if (receipts.length !== score.cost.calls || receipts.some(r => r.missing_usage ||
      ['input_tokens','output_tokens','cached_input_tokens'].some(k => !Number.isSafeInteger(r.usage?.[k]) || r.usage[k] < 0))) {
    throw Error('Incomplete receipts');
  }
  for (const key of ['input_tokens','output_tokens','cached_input_tokens']) {
    if (receipts.reduce((sum, r) => sum + r.usage[key], 0) !== score.cost[key]) throw Error('Receipt total mismatch: ' + key);
  }
}

// runCase and save are injected in offline tests. A score is admitted only
// after validating the pinned review and its receipts. Never retry a stop.
async function pilot(plan, runCase, save, previous = null) {
  const rows = previous ? previous.rows.map(row => ({ ...row })) : [];
  if (previous) {
    const { commit, ...original } = previous.plan;
    const { commit: current, ...next } = plan;
    if (previous.status !== 'STOPPED' || !(/^budget: \d+ (input|output) tokens/.test(previous.reason) || previous.dashboardOnly) ||
        !rows.length || rows.length >= plan.order.length || sha256Value(original) !== sha256Value(next) ||
        rows.some((r, i) => !r.valid || r.id !== plan.order[i].id)) throw Error('Not a matching token stop');
    rows.forEach((r, i) => acceptedScore(plan.order[i], r.score));
  }
  const state = { plan, status: 'RUNNING', rows, started: new Date().toISOString() };
  if (previous) state.continuation = { from: previous.id, prior_commit: previous.plan.commit,
    reused: rows.length, token_limits: 'advisory' };
  save(state);
  for (const c of plan.order.slice(rows.length)) {
    const pair = state.rows.filter(r => r.pair_id === c.pair_id);
    const remaining = previous ? 0 : LIMIT.input - pair.reduce((n, r) => n + r.score.cost.input_tokens, 0);
    const row = { ...c, input_limit: remaining, valid: false };
    state.rows.push(row);
    save(state);
    try {
      await runCase(c, remaining, row);
      acceptedScore(c, row.score);
      row.valid = true;
      const stop = tokenStop([{ cases: [...pair, row].map(r => r.score) }], LIMIT);
      if (stop && previous) row.token_warning = stop;
      else if (stop) throw Error(stop);
    } catch (err) {
      state.status = 'STOPPED';
      state.reason = err.message;
      break;
    }
    save(state);
  }
  if (state.status === 'RUNNING') state.status = 'COMPLETED';
  state.finished = new Date().toISOString();
  save(state);
  return state;
}

function configure() {
  loadEnv();
  if (process.env.ARW_EXECUTOR_MODULE || (process.env.ARW_EXECUTOR && process.env.ARW_EXECUTOR !== 'codex')) {
    throw Error('The security pilot requires the Codex executor');
  }
  Object.assign(process.env, {
    CODEX_MODEL: MODEL, CODEX_JUDGE_MODEL: MODEL, CODEX_HUNT_MODEL: MODEL, CODEX_EFFORT: 'max',
    ARW_HUNT_MODELS: MODEL, ARW_EXECUTOR: 'codex', ARW_MAX_CALLS: String(LIMIT.calls),
    ARW_WORKERS: '1', ARW_REVIEW_MODE: 'multi-agent', ARW_SMALL_PR: 'on', ARW_PLAIN_REVIEW: 'off',
    ARW_ASSURANCE: 'shadow', ARW_ASSURANCE_ESCALATE: 'off', ARW_FEEDBACK_HINTS: 'off',
    ARW_EVAL_DIR: process.env.ARW_EVAL_DIR || path.join(ROOT, 'evals', 'security-study'),
    ARW_EVAL_QUOTA_WAIT_HOURS: '0', ARW_ALLOW_HOST_CODE: '0', CODEX_USE_USER_CONFIG: '0',
  });
}

function checkpoint(id, study = STUDY) {
  if (!/^m4-[0-9TZ-]+$/.test(id)) throw Error('Invalid pilot id');
  const dir = path.join(study, id);
  const { state, digest } = readJson(path.join(dir, 'checkpoint.json'));
  if (sha256Value(state) !== digest) throw Error('Checkpoint changed');
  return state;
}

function replay(id, study = STUDY) {
  const state = checkpoint(id, study);
  return report(path.join(study, id), state);
}

function dashboardOnly(files) {
  return files.length > 0 && files.every(f => f.startsWith('src/web/') || /^test\/web[^/]*\.test\.js$/.test(f));
}

function priorPilot(id) {
  const state = checkpoint(id);
  // A dashboard commit can land while an eval is running. A preflight
  // placeholder has no calls to replay. Never retry an attempted review.
  if (state.reason === 'Preflight drift' && state.continuation && /^[a-f0-9]{40}$/.test(state.plan.commit)) {
    const pending = state.rows.at(-1);
    const files = git(ROOT, ['diff', '--name-only', state.plan.commit, 'HEAD']).trim().split('\n');
    if (pending && !pending.valid && !pending.run && !pending.score && dashboardOnly(files)) {
      state.rows.pop();
      state.dashboardOnly = true;
    }
  }
  for (const [i, row] of state.rows.entries()) {
    if (!/^[\w.-]+$/.test(row.run) || row.run.startsWith('.')) throw Error('Invalid run reference');
    const card = loadRun(row.run);
    const commit = row.commit || (i < state.continuation?.reused ? state.continuation.prior_commit : state.plan.commit);
    const actual = evidence(row, card, path.join(evalDir(), 'runs', row.run), { ...state.plan, commit });
    if (sha256Value(actual) !== sha256Value(row.evidence) || sha256Value(card.cases[0]) !== sha256Value(row.score)) {
      throw Error('Prior evidence changed');
    }
    row.commit = commit;
  }
  return { ...state, id };
}

async function main(args) {
  if (args.length === 3 && args[0] === 'report' && args[1] === '--pilot') return replay(args[2]);
  const resume = args.length === 5 && args[0] === 'resume' && args[1] === '--live' &&
    args[2] === '--allow-token-overrun' && args[3] === '--pilot';
  const live = resume || (args.length === 2 && args[0] === 'run' && args[1] === '--live');
  if (!live && !(args.length === 1 && args[0] === 'prepare')) throw Error('Usage: security-pilot.js prepare | run --live | report --pilot <id>');
  configure();
  const plan = prepare();
  if (!live) return plan;
  const previous = resume ? priorPilot(args[4]) : null;
  const id = 'm4-' + new Date().toISOString().replace(/[:.]/g, '');
  const dir = path.join(STUDY, id);
  fs.mkdirSync(STUDY, { recursive: true });
  fs.mkdirSync(dir);
  console.log('Pilot ' + id);
  const result = await pilot(plan, async (c, remaining, row) => {
    if (verify(evalDir()).fingerprint !== plan.fingerprint || toolDigest() !== plan.tool ||
        git(ROOT, ['rev-parse', 'HEAD']).trim() !== plan.commit) throw Error('Preflight drift');
    process.env.ARW_MAX_INPUT_TOKENS = String(remaining);
    const { card, outDir } = await runEval({ only: [c.id], config: 'multi-agent', repeat: 1,
      label: id + '-' + c.id, stopOnQuota: true, timeoutMs: 3600000, log: console.log });
    row.run = card.id;
    row.score = card.cases[0] || null;
    row.evidence = evidence(c, card, outDir, plan);
  }, state => writeJsonAtomic(path.join(dir, 'checkpoint.json'), { state, digest: sha256Value(state) }), previous);
  if (result.status !== 'COMPLETED') process.exitCode = 1;
  return replay(id);
}

if (require.main === module) main(process.argv.slice(2)).then(x => console.log(JSON.stringify(x, null, 2)))
  .catch(err => { console.error(err.message); process.exitCode = 1; });

module.exports = { pilot, acceptedScore, evidence, verifyReceipts, prepare, configure, replay, dashboardOnly, LIMIT };
