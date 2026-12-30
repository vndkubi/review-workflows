#!/usr/bin/env node
'use strict';
// Early isolated dispatch for zero-model/sandboxed commands (`check`, `demo`)
// BEFORE loadEnv(), executor backend resolution, ARW_EXECUTOR_MODULE, or runs.js.
if (require.main === module) {
  const earlyCmd = process.argv[2];
  if ((earlyCmd === 'setup' || earlyCmd === 'doctor') && !require('../lib/node-support').supportsNode()) {
    console.error(`Unsupported Node.js ${process.versions.node}. ${require('../lib/setup-hints').fixHint('node LTS')}`);
    process.exitCode = 1;
    return;
  }
  // Planning a complete tree must never fall through to a live PR review.
  if (earlyCmd === 'review' && process.argv.slice(3).some(a => /^--(?:all-source|dry-run|preview-id|expected-scope|repository-evidence)(?:=|$)/.test(a))) {
    require('./repository').runRepositoryCli(process.argv.slice(3)).then(
      code => { process.exitCode = code; },
      err => { console.error('error: ' + err.message); process.exitCode = 2; },
    );
    return;
  }
  if (earlyCmd === 'check-stage') {
    process.exitCode = require('../lib/stage-check').run(process.argv.slice(3));
    return;
  }
  if (earlyCmd === 'check') {
    try {
      const code = require('../lib/offline-check').runCheckCli(process.argv.slice(3));
      process.exit(code || 0);
    } catch (err) {
      console.error(`error: ${err.message}`);
      process.exit(2);
    }
  }
  if (earlyCmd === 'demo') {
    require('../lib/demo').runDemoCli(process.argv.slice(3)).then(
      (code) => process.exit(code || 0),
      (err) => {
        console.error(`error: ${err.message}`);
        process.exit(2);
      },
    );
    return;
  }
}

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ROOT, loadEnv, parseArgs, log, envInt, readJsonIfExists } = require('../lib/util');

loadEnv();
const { resolveCodex } = require('../lib/codex');
// ARW_EXECUTOR=copilot: GitHub Copilot CLI runs the jobs instead of codex.
const backend = require('../lib/executor').backend();
const { preflight, executorConfig } = backend;
const { advanceTicket } = require('../lib/ticket-pipeline');
const { reviewPr, revalidate } = require('../lib/pr-review');
const { recordGate, gateState, ticketDir, prDir, RUNS, GATES } = require('../lib/runs');
const { publish } = require('../lib/publish');
const github = require('../lib/github');

const USAGE = `arw — evidence-first ticket analysis and PR review (codex CLI workers)

Offline project policy (read-only, no model):
  arw check-stage <stage> --repo owner/name --artifact file.json [--expected plan.json] [--revision sha] [--json]

Ticket pipeline (understand the requirement; stops at each human gate):
  arw ticket <KEY> [--from-file ticket.md] [--extra notes.md ...] [--image screen.png ...] [--repo owner/name | --repo-dir <path>] [--redo intake|research|requirements|spec|analysis]
  arw ticket [KEY] --from-pr owner/name#N      no ticket: the intent the PR author describes (description,
                                               linked issues, commits; never the diff), confirmed at the SPEC gate

Repository review (committed files in a local checkout, one revision, no PR):
  arw review --all-source (--local <repo dir> | --repo owner/name) [--head HEAD] [--exclude path ...] [--json]
             --dry-run                     list scope, exclusions and minimum calls, no model
             [--expected-scope DIGEST] [--workers 1..8] [--max-calls N] [--continue-from ID]
             [--repository-evidence literal|quote|id]   default literal, keep the same mode on resume
                                           omitting --dry-run sends eligible source to the configured model

PR review (plan -> freeze -> waves -> validate -> report):
  arw check --offline --local [<repo dir>] [--base <ref>] [--head <sha>] [--mode branch|staged] [--format summary|agent-json|github-summary]
                                               zero-model, zero-network preflight leads (secrets, structural, disabled tests, test impact)
  arw behavior show|trace|observables|gaps|verify --repo owner/name --pr N [--change ID] [--json]
  arw behavior import --repo owner/name --pr N --bundle result.json [--json]
  arw evidence show|trace|gaps --repo owner/name --pr N [--finding ID]
  arw explore index|symbol|flow|impact|path|source|diff --repo owner/name (--sha SHA | --pr N) [--symbol ID] [--json]
  arw review --local [<repo dir>] [--base main] [--mode branch|staged|worktree | --head <commit>]
                                               self-review before a PR (--head: one commit range)
  arw review --repo owner/name --pr <n>[,<n>...] [--ticket KEY] [--workers 4] [--single-role]
                                               several PRs: reviewed one after another
             [--skip-seams] [--skip-rebuttals] [--skip-synthesis] [--refresh] [--no-pr-intent] [--code-only]
             [--single-agent]   baseline: one reviewer over the whole diff, no planner/seams/red team/synthesis
             [--free-review]    baseline: only the free reviews (ARW_HUNT_LENSES) and the plain review, no planned units
  arw review --reviewer --repo owner/name --pr <n> [--ticket KEY] [--max-calls 32] [--minutes 30] [--input-budget N]
             [--study A1|B1|B2|B3|B4|B5|B6|B7|B7.1|B7.2|B7.3|B7.4|B7.5|B7.5.1] [--unbounded] (explicit separate experiment)
             [--continue-from ID] requires explicit --max-calls and --minutes for a new grant
             Input budget checks observed tokens and in-flight estimates before dispatch.
             One manual PR. Local decision only. Use gate status --run <session-dir> --gate REVIEW.
  arw validate --repo owner/name --pr <n>      re-validate on disk, no model calls
  arw publish  --repo owner/name --pr <n> [--min-severity P3] [--dry-run]
                                               creates a PENDING GitHub review you submit yourself

What people did with the findings:
  arw reject   --repo owner/name --pr <n> --finding <id> --reason "..."   remember a rejected finding
  arw feedback record|list --repo owner/name --pr <n> [--finding <id> --label valid --reason "..."]
  arw feedback propose [--min-runs 2] | approve <id> --text "..." [--global] | hints | disable <id>
  arw feedback --repo owner/name --pr <n>      read the submitted review back: kept / edited / dropped
  arw acceptance                               acceptance rate by severity, label and role
  arw memory [--repo owner/name] [--forget RJ-...]

Measuring the reviewer:
  arw eval cases | run | list | show | rescore | compare | audit | diagnose | label | add   (arw eval for details)
  arw retro [--since 30] [--save]              where calls go, what the validator rejects, suggestions
  arw checklist propose | accept <id> [--text "..."] [--category BZ]
                                               checklist items mined from kept and rejected findings
  arw project init | check <owner/name>        one repository's own viewpoints and profile
                                               (config/projects/<owner>/<name>/)
  arw project onboard <dir | owner/name> [--name owner/name] [--dry-run] [--yes-run] [--skip-verify] [--force]
                    interactive: reads the repository (no model), asks what the code cannot say (upstream
                    sources, downstream clients), proves a build and one test on this host (you agree to each
                    command; --yes-run does not ask), drafts profile.md and checklist.md, writes only after you approve

Human gates (the runtime never approves):
  arw gate approve|reject|status (--ticket KEY | --repo owner/name --pr <n>) --gate ${Object.keys(GATES).join('|')} [--note "..."] [--expected VERSION] [--request-id ID] [--for-pr owner/repo#number]
  REVIEW: pass the version printed by gate status for the reviewed report.

Automation:
  arw watch [--once] [--interval 300]   review new PRs and new pushes of repos with "watch": true
  (notifications: ARW_SLACK_WEBHOOK / ARW_NOTIFY_WEBHOOK, sent when a review finishes)

Other:
  arw demo [--port 8787] [--no-open] [--no-serve] [--dir <parent>]
                    explore a synthetic read-only review in an isolated local dashboard (no model, no GitHub)
  arw ui [--port 8787] [--no-open]   local dashboard (loopback only)
  arw archive owner/name PR [--include-spec] [--apply]
                    keep finding excerpts and optionally SPEC code before removing a PR worktree (preview by default)
  arw clean [--older-than 14] [--runs] [--no-worktrees] [--no-attempts] [--apply]
                    disk usage and cleanup of old runs (preview unless --apply)
  arw status        list runs
  arw setup [--preset fast|thorough] [--force] [--check]
                    what this machine has (and how to fix what is missing), the project files,
                    and a preset for the settings that matter; --check changes nothing
  arw doctor [--provider]  check git, gh, codex, config; --provider probes each model (tools, structured output, effort)`;

function models() {
  const cfg = executorConfig();
  return {
    plan: process.env.CODEX_PLAN_MODEL || cfg.model,
    review: process.env.CODEX_REVIEW_MODEL || cfg.model,
    hunt: process.env.CODEX_HUNT_MODEL || null,
    judge: cfg.judgeModel,
    requirements: process.env.CODEX_REQUIREMENTS_MODEL || cfg.model,
    audit: process.env.CODEX_AUDIT_MODEL || cfg.judgeModel,
    analysis: cfg.model,
    effort: cfg.effort,
  };
}

// ARW_EXECUTOR_MODULE swaps codex for a module exporting the same executor
// function (evals of the harness itself, tests). Preflight is skipped then.
const customExecutor = process.env.ARW_EXECUTOR_MODULE ? require(path.resolve(process.env.ARW_EXECUTOR_MODULE)) : null;
const executor = customExecutor || ((opts) => backend.run({ ...opts, effort: opts.effort || executorConfig().effort }));

function runDirFrom(args) {
  if (args.ticket) return ticketDir(args.ticket);
  if (args.repo && args.pr) return prDir(args.repo, Number(args.pr));
  if (args.run) return path.resolve(args.run);
  throw new Error('need --ticket KEY, or --repo owner/name --pr <n>');
}

function multi(argv, flag) {
  const out = [];
  argv.forEach((a, i) => {
    if (a === `--${flag}` && argv[i + 1]) out.push(argv[i + 1]);
  });
  return out;
}

async function cmdTicket(argv) {
  const args = parseArgs(argv, ['formalSpec']);
  // --from-pr owner/name#N: no ticket; the intent its author describes.
  let fromPr = null;
  if (args.fromPr) {
    const m = String(args.fromPr).match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
    if (!m) throw new Error('usage: arw ticket [KEY] --from-pr owner/name#N');
    const intent = require('../lib/pr-intent');
    const patch = execFileSync('gh', ['pr', 'diff', m[2], '--repo', m[1]], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    fromPr = { repo: m[1], pr: Number(m[2]), info: github.prView(m[1], Number(m[2])), commits: intent.ghCommits(m[1], Number(m[2])), patch };
    if (!args._[0]) args._[0] = intent.resolvePrTicketKey(m[1], m[2]);
    if (!args.repo && !args.repoDir && github.reposConfig().repos[m[1]]) args.repo = m[1];
  }
  const key = args._[0];
  if (!key || !/^[A-Z][A-Z0-9]+-\d+$/.test(key)) throw new Error('usage: arw ticket <KEY>');
  let repoDir = args.repoDir ? path.resolve(args.repoDir) : null;
  if (!repoDir && args.repo) repoDir = github.sourceCheckoutFor(args.repo).checkout;
  const images = multi(argv, 'image').map((f) => path.resolve(f));
  for (const f of images) if (!fs.existsSync(f) || !/\.(png|jpe?g|gif|webp)$/i.test(f)) throw new Error(`--image ${f}: not a png, jpg, gif or webp file`);
  const specMode = args.formalSpec ? 'formal' : args.specMode || null;
  const res = await advanceTicket({ key, fromFile: args.fromFile, fromPr, extras: multi(argv, 'extra'), images, repoDir, executor, models: models(), log, redo: args.redo, specMode });
  console.log(`${res.state}: ${res.message}\nrun: ${res.dir}`);
  return res.state === 'FAILED' ? 1 : 0;
}

async function cmdReview(argv) {
  const args = parseArgs(argv, ['reviewer', 'unbounded', 'singleRole', 'singleAgent', 'freeReview', 'skipSeams', 'skipRebuttals', 'skipSynthesis', 'refresh', 'noPrIntent', 'formalSpec', 'codeOnly']);
  if ('pastedSpec' in args && (typeof args.pastedSpec !== 'string' || !args.pastedSpec || args.ticket || args.local || args.codeOnly || args.freeReview))
    throw Error('A pasted SPEC requires a deep PR review without a separate ticket');
  if (args.codeOnly && (args.ticket || args.local || args.formalSpec)) throw Error('--code-only requires a PR without --ticket or --formal-spec');
  if ('allSource' in args || 'dryRun' in args) throw Error('Use review --all-source with the exact option names');
  if (!args.reviewer && (args.unbounded || args.study)) throw Error('Study requires --reviewer');
  if (args.reviewer) {
    const allowed = new Set(['_', 'reviewer', 'repo', 'pr', 'workers', 'ticket', 'requestId', 'maxCalls', 'minutes', 'inputBudget', 'continueFrom', 'study', 'unbounded']);
    if (args._.length || Object.keys(args).some(k => !allowed.has(k))) throw Error('Reviewer mode takes one PR and no review overrides');
    const reviewer = require('../lib/reviewer-session');
    const result = await reviewer.start({ ...args, requestId: args.requestId || reviewer.newId() }, models());
    console.log([result.status, result.reason, result.outcome, result.calls + ' calls', result.dir].join(' · '));
    return result.status === 'completed' ? 0 : result.status === 'no_changes' ? 2 : result.status === 'blocked' ? 3 : 1;
  }
  let local = null;
  if (args.local) {
    const { prepareLocal } = require('../lib/local-review');
    local = prepareLocal({ dir: args.local === true ? process.cwd() : args.local, base: args.base || 'main', mode: args.mode || 'branch', head: args.head || null });
    args.repo = local.repo;
    args.pr = local.pr;
    console.error(`local review of ${local.prepared.info.title}: run ${local.repo.replace('/', '__')}__${local.pr}`);
  }
  if (!args.repo || !args.pr) throw new Error('usage: arw review --repo owner/name --pr <n>[,<n>...]  |  arw review --local [dir]');
  // --pr 12,15,20 reviews them one after another; one failing does not stop the rest.
  const prs = local ? [Number(args.pr)] : github.parsePrList(args.pr);
  if (prs.length > 1 && (args.ticket || args.pastedSpec)) throw new Error('--ticket names the ticket of one PR; leave it out when reviewing several PRs');
  // Exit codes are not ordered by number: 3 (AWAITING_INTENT) is only a wait,
  // so a failure (1) or an error/drift (2) of another PR outranks it.
  const RANK = { 0: 0, 3: 1, 1: 2, 2: 3 };
  let worst = 0;
  const note = (code) => {
    if ((RANK[code] ?? 3) > RANK[worst]) worst = code;
  };
  for (const [i, pr] of prs.entries()) {
    if (prs.length > 1) console.log(`
== ${args.repo}#${pr} (${i + 1}/${prs.length})`);
    try {
      note(await reviewOne(args, local, pr));
    } catch (err) {
      if (prs.length === 1) throw err;
      console.error(`error: ${args.repo}#${pr}: ${err.message}`);
      if (process.env.ARW_DEBUG) console.error(err.stack);
      note(2);
    }
  }
  return worst;
}

async function reviewOne(args, local, pr) {
  const pfDir = path.join(RUNS, '.preflight');
  // ARW_REVIEW_MODE (a preset) unless a flag says so.
  const defaults = require('../lib/setup').reviewDefaults(args);
  const res = await reviewPr({
    repo: args.repo,
    pr,
    ticket: args.ticket,
    pastedSpec: args.pastedSpec,
    codeOnly: args.codeOnly,
    prIntent: !args.noPrIntent,
    specMode: args.formalSpec ? 'formal' : args.specMode || null,
    executor,
    preflight: customExecutor ? undefined : () => preflight({ cwd: ROOT, attemptDir: pfDir, model: executorConfig().model }),
    models: models(),
    workers: Number(args.workers) || envInt('ARW_WORKERS', 4),
    singleRole: args.singleRole,
    singleAgent: defaults.singleAgent,
    freeReview: args.pastedSpec ? false : defaults.freeReview,
    skipSeams: args.skipSeams,
    skipRebuttals: args.skipRebuttals,
    skipSynthesis: args.skipSynthesis,
    refresh: args.refresh,
    prepared: local ? local.prepared : undefined,
    log,
  });
  if (res.awaiting === 'intent') {
    console.log(`AWAITING_INTENT · no ticket: the intent was derived from the PR as ${res.ticket}.\nConfirm it first: read ${path.join(RUNS, 'tickets', res.ticket, 'spec.md')}, then\n  arw gate approve --ticket ${res.ticket} --gate SPEC   (or reject with --note to rebuild it)\nand run this review again.`);
    return 3;
  }
  const v = res.validation;
  const identity = readJsonIfExists(path.join(res.runDir, 'run.json'), {}).identity || {};
  const base = (process.env.ARW_DASHBOARD_URL || '').replace(/\/+$/, '');
  await require('../lib/notify').notifyReview({ identity, validation: v, link: base ? `${base}/#/pr/${path.basename(res.runDir)}` : null, log });
  console.log(`${v.status} · recommendation ${v.recommendation}${v.complete ? '' : ' (incomplete)'} · ${v.findings.length} finding(s) · ${v.usage.calls} model calls`);
  console.log(`report: ${res.report}`);
  return v.status === 'EXECUTED_PASS' ? 0 : 1;
}

function cmdValidate(argv) {
  const args = parseArgs(argv);
  const res = revalidate(runDirFrom(args));
  console.log(`${res.validation.status} · ${res.validation.recommendation}\nreport: ${res.report}`);
  if (res.validation.drift.length) {
    console.log(`drift: ${res.validation.drift.join('; ')}`);
    return 2;
  }
  return res.validation.status === 'EXECUTED_PASS' ? 0 : 1;
}

function cmdPublish(argv) {
  const args = parseArgs(argv, ['dryRun']);
  const runDir = runDirFrom(args);
  const { record, review } = publish(runDir, { minSeverity: args.minSeverity || 'P3', dryRun: args.dryRun, createPendingReview: github.createPendingReview });
  if (args.dryRun) {
    console.log(review.body);
    for (const c of [...review.comments, ...review.refactorComments]) console.log(`\n--- ${c.path}:${c.start_line ? `${c.start_line}-` : ''}${c.line}\n${c.body}`);
  }
  if (record.refactor.length) console.log(`\n${record.refactor.filter((x) => x.inline).length} refactor suggestion(s) inline (verified by tests) + ${record.refactor.filter((x) => !x.inline).length} listed in the body; none is part of the verdict`);
  if (record.omitted.length) console.log(`\n${record.omitted.length} finding(s) left out: rejected before (${record.omitted.map((o) => `${o.finding_id} ~ ${o.entry_id}`).join(', ')}); see arw memory`);
  console.log(`\n${record.inline.length} inline + ${record.summary_only.length} summary finding(s)${record.html_url ? ` · pending review: ${record.html_url} — open it, edit, then submit with your verdict` : ''}`);
  return 0;
}

function cmdReject(argv) {
  const args = parseArgs(argv);
  if (!args.finding || !args.reason) throw new Error('usage: arw reject --repo owner/name --pr <n> --finding <id> --reason "why" [--kind false_positive|wontfix_style|out_of_scope|duplicate]');
  const entry = require('../lib/feedback').rejectFinding(runDirFrom(args), String(args.finding), { reason: args.reason, kind: args.kind ? String(args.kind) : undefined, source: 'cli' });
  console.log(`remembered ${entry.id} (${entry.kind}; ${entry.scope}${entry.path ? `, ${entry.path}` : ''}): similar findings will be marked, and minor ones left out of published drafts`);
  return 0;
}

function cmdFeedback(argv) {
  const args = parseArgs(argv,['global']);
  if (args._.length) {
    console.log(JSON.stringify(require('../lib/judgements').command(args,runDirFrom),null,2));
    return 0;
  }
  const { record, remembered } = require('../lib/feedback').readBack(runDirFrom(args), { api: github.apiGet, graphql: github.graphql });
  console.log(`review ${record.review_id}: ${record.state}${record.submitted_at ? ` at ${record.submitted_at}` : ''}`);
  for (const f of record.findings) {
    console.log(`  ${f.verdict.padEnd(9)} ${f.id}  [${f.severity}] ${f.title}`);
    const t = f.thread;
    if (t && (t.replies || t.resolved)) console.log(`            thread: ${t.replies} repl${t.replies === 1 ? 'y' : 'ies'}${t.signal ? ` (${t.signal})` : ''}${t.resolved ? ' · resolved' : ''}${t.last_reply ? ` · last by ${t.last_reply.user}: ${t.last_reply.text.replace(/\s+/g, ' ').slice(0, 100)}` : ''}`);
  }
  for (const x of record.refactor || []) console.log(`  ${x.verdict.padEnd(9)} ${x.id}  [refactor] ${x.title}`);
  const c = record.counts;
  console.log(`kept ${c.kept} · edited ${c.edited} · dropped ${c.dropped}${c.pending ? ` · pending ${c.pending} (submit the review on GitHub first)` : ''}${remembered.length ? ` · ${remembered.length} dropped finding(s) remembered` : ''}`);
  return 0;
}

function cmdMemory(argv) {
  const args = parseArgs(argv);
  const memory = require('../lib/memory');
  if (args.forget) {
    if (!memory.forget(String(args.forget))) throw new Error(`no memory entry ${args.forget}`);
    console.log(`forgot ${args.forget}`);
    return 0;
  }
  const entries = memory.loadMemory().entries.filter((e) => !args.repo || e.scope === args.repo);
  for (const e of entries) console.log(`${e.id}  ${e.scope.padEnd(28)} [${e.severity}] ${e.title}${e.path ? `  (${e.path})` : ''}\n${' '.repeat(15)}${e.source} ${e.at.slice(0, 10)}: ${e.reason}`);
  console.log(`${entries.length} rejected finding(s) remembered${args.repo ? ` for ${args.repo}` : ''}`);
  return 0;
}

function cmdAcceptance() {
  const s = require('../lib/feedback').acceptanceStats();
  const line = (name, c) => `${name.padEnd(12)} kept ${c.kept} · edited ${c.edited} · dropped ${c.dropped} · acceptance ${c.rate == null ? '-' : `${c.rate}%`}`;
  console.log(line('all', s.total));
  for (const [group, buckets] of Object.entries(s.groups)) {
    console.log(`\nby ${group}`);
    for (const [k, c] of Object.entries(buckets).sort()) console.log(`  ${line(k, c)}`);
  }
  console.log(`\n${s.runs.length} run(s) with feedback (arw feedback --repo ... --pr ... after submitting a review)`);
  return 0;
}

// Polls watched repositories and reviews new PRs and new pushes, one at a
// time, each in its own process (like a dashboard job).
async function cmdWatch(argv) {
  const args = parseArgs(argv, ['once']);
  const { pollOnce, watchedRepos } = require('../lib/watch');
  const { spawnSync } = require('node:child_process');
  const intervalMs = Math.max(60, Number(args.interval) || envInt('ARW_WATCH_INTERVAL', 300)) * 1000;
  const repos = watchedRepos();
  if (!repos.length) throw new Error('no watched repositories: set "watch": true on entries in config/repos.json (or tick Watch in Settings)');
  console.error(`watching ${repos.map((r) => r.name).join(', ')} every ${intervalMs / 1000}s`);
  for (;;) {
    const queued = [];
    const res = pollOnce({ enqueue: (j) => queued.push(j), log });
    for (const e of res.errors) log(`watch: ${e}`);
    for (const j of queued) {
      log(`review ${j.repo}#${j.pr}`);
      spawnSync(process.execPath, [__filename, 'review', '--repo', j.repo, '--pr', String(j.pr)], { stdio: 'inherit', env: process.env });
    }
    if (args.once) return 0;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function cmdChecklist(argv) {
  const [sub, ...rest] = argv;
  const args = parseArgs(rest);
  const mining = require('../lib/checklist-mining');
  if (sub === 'propose' || !sub) {
    const { proposals, decided } = mining.mineChecklist({ minRuns: Number(args.minRuns) || 2 });
    for (const p of proposals) {
      console.log(`${p.id}  [${p.kind}]${p.ck ? ` ${p.ck}` : ''} ${p.text}\n    ${p.evidence}`);
      for (const e of p.examples) console.log(`    - ${e.run} ${e.finding} [${e.severity}] ${e.title}`);
    }
    console.log(`${proposals.length} proposal(s) from ${decided} finding(s) people decided on. Accept: arw checklist accept <id> [--text "..."] [--category BZ]`);
    return 0;
  }
  if (sub === 'accept') {
    const res = mining.acceptProposal(String(args._[0] || ''), { text: args.text, category: args.category });
    console.log(`added ${res.line}\nto ${res.file}. Reviews frozen from now on cite it; older contexts are refreshed on their next run.`);
    return 0;
  }
  throw new Error('usage: arw checklist propose [--min-runs 2] | accept <id> [--text "..."] [--category BZ]');
}

async function cmdProjectOnboard(argv) {
  const args = parseArgs(argv, ['dryRun', 'yesRun', 'skipVerify', 'force']);
  const target = args._[0];
  if (!target) throw new Error('usage: arw project onboard <dir | owner/name> [--name owner/name] [--dry-run] [--yes-run] [--skip-verify] [--force]');
  if (!process.stdin.isTTY) console.error('note: stdin is not a terminal; answers are read from it line by line');
  const { onboardProject } = require('../lib/onboard');
  const io = require('../lib/terminal-io').terminalIo();
  try {
    const res = await onboardProject({ target, name: typeof args.name === 'string' ? args.name : null, dryRun: Boolean(args.dryRun), yesRun: Boolean(args.yesRun), skipVerify: Boolean(args.skipVerify), force: Boolean(args.force), io, executor, models: models(), log: (m) => console.error(`  ${m}`) });
    return res.status === 'DECLINED' ? 1 : 0;
  } catch (err) {
    if (err.code === 'ONBOARD_ABORTED') {
      console.error(`stopped: ${err.message}. Nothing was written.`);
      return 1;
    }
    throw err;
  } finally {
    io.close();
  }
}

async function cmdProject(argv) {
  const [sub, repo] = argv;
  if (sub === 'onboard') return cmdProjectOnboard(argv.slice(1));
  const project = require('../lib/project-policy');
  if (sub === 'init' && repo) {
    const dir = project.initProject(repo);
    console.log(`wrote ${dir}/checklist.md and profile.md. Replace the example, then: arw project check ${repo}`);
    return 0;
  }
  if (sub === 'check' && repo) {
    const entry = github.reposConfig().repos[repo];
    const checkout = entry && entry.checkout && fs.existsSync(entry.checkout) ? entry.checkout : null;
    const r = project.checkProject(repo, { checkout });
    for (const item of r.items) console.log(`${item.id}  ${item.text}\n    source: ${item.source}\n    asked when: ${item.paths.length ? `paths ${item.paths.join(', ')}` : 'any non-test source file'}${item.lines ? `, lines ${item.lines}` : ''}`);
    for (const w of r.warnings) console.log(`warning: ${w}`);
    for (const e of r.errors) console.log(`error: ${e}`);
    if (!checkout) console.log(`(sources not checked: no checkout for ${repo} in config/repos.json)`);
    console.log(`${r.items.length} viewpoint(s) in ${r.dir}`);
    return r.errors.length ? 1 : 0;
  }
  throw new Error('usage: arw project init <owner/name> | check <owner/name> | onboard <dir | owner/name> [--name owner/name] [--dry-run] [--yes-run] [--skip-verify] [--force]');
}

function cmdRetro(argv) {
  const args = parseArgs(argv, ['save']);
  const { retrospective, renderRetro } = require('../lib/retro');
  const r = retrospective({ sinceDays: args.since ? Number(args.since) : undefined });
  const text = renderRetro(r);
  console.log(text);
  if (args.save) {
    const file = path.join(RUNS, 'retro', `${r.at.slice(0, 10)}${r.since_days ? `-last${r.since_days}d` : ''}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    console.log(`saved ${file}`);
  }
  return 0;
}

async function cmdEval(argv) {
  const evals = require('../lib/eval');
  const [sub, ...rest] = argv;
  const args = parseArgs(rest, ['force', 'allowToolDiff', 'allowSameFamily']);
  const pct = (x) => (x == null ? '-' : `${Math.round(x * 1000) / 10}%`);
  if (sub === 'cases') {
    const cases = evals.loadCases();
    for (const c of cases) console.log(`${c.errors.length ? 'INVALID' : 'ok     '} ${c.id.padEnd(30)} ${c.clean ? 'clean (0 expected)' : `${(c.expected || []).filter((l) => l.excluded === undefined).length} expected`} · ${(c.not_expected || []).length} not expected${(c.expected || []).some((l) => l.excluded !== undefined) ? ` · ${(c.expected || []).filter((l) => l.excluded !== undefined).length} excluded` : ''}${c.errors.length ? `\n        ${c.errors.join('\n        ')}` : ''}`);
    const health = evals.corpusHealth(cases);
    console.log(`${cases.length} case(s) in ${path.join(evals.evalDir(), 'cases')} (${health.buggy_cases} buggy, ${health.clean_cases} clean · ${health.expected_labels} expected, ${health.not_expected_labels} not_expected · precision ${health.precision_measurable ? 'measurable' : 'NOT measurable'})`);
    for (const g of health.gaps) console.log(`  gap: ${g}`);
    return cases.some((c) => c.errors.length) ? 1 : 0;
  }
  if (sub === 'run') {
    const { outDir, card } = await evals.runEval({ only: args.case ? String(args.case).split(',') : undefined, label: args.label || args.config, config: args.config, repeat: args.repeat ? Number(args.repeat) : 1, log });
    const t = card.totals;
    console.log(`recall ${pct(t.recall)} (${t.found}/${t.expected}) · precision ${evals.precisionText(t)} (${t.tp} TP, ${t.fp} FP) · ${t.calls} calls\nscorecard: ${path.join(outDir, 'scorecard.md')}`);
    return t.completed === t.cases ? 0 : 1;
  }
  if (sub === 'resume') {
    const id = String(args._[0] || '');
    if (!id) throw new Error('usage: arw eval resume <run> [--case a,b] [--timeout-ms N]');
    const timeoutMs = args.timeoutMs ? Number(args.timeoutMs) : undefined;
    const { outDir, card, resumed } = await evals.resumeEval(id, {
      only: args.case ? String(args.case).split(',') : undefined,
      timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined,
      log,
    });
    const t = card.totals;
    console.log(`resumed ${resumed} case(s) · recall ${pct(t.recall)} (${t.found}/${t.expected}) · precision ${evals.precisionText(t)} (${t.tp} TP, ${t.fp} FP) · ${t.calls} calls\nscorecard: ${path.join(outDir, 'scorecard.md')}`);
    return t.completed === t.cases ? 0 : 1;
  }
  if (sub === 'list') {
    for (const r of evals.listRuns()) console.log(`${r.id.padEnd(40)} recall ${pct(r.totals.recall).padStart(6)} · precision ${evals.precisionText(r.totals)} · ${r.totals.calls} calls · ${r.model || 'default'}`);
    return 0;
  }
  if (sub === 'show') {
    evals.loadRun(String(args._[0] || ''));
    console.log(fs.readFileSync(path.join(evals.evalDir(), 'runs', args._[0], 'scorecard.md'), 'utf8'));
    return 0;
  }
  if (sub === 'yield') {
    const ids = args._.map(String);
    if (!ids.length) throw new Error('usage: arw eval yield <run>... [--json]');
    const { stageYield, renderYield } = require('../lib/eval-yield');
    const res = stageYield(ids.map((id) => ({ card: evals.scoredNow(id), dir: path.join(evals.evalDir(), 'runs', id) })));
    console.log(args.json ? JSON.stringify(res, null, 2) : renderYield(res, ids));
    return 0;
  }
  if (sub === 'judge') {
    const id = String(args._[0] || '');
    const judgeModel = args.model ? String(args.model) : process.env.CODEX_JUDGE_MODEL || '';
    if (!id || !judgeModel) throw new Error('usage: arw eval judge <run> --model <cross-family-model> [--allow-same-family]');
    const { judgeRun } = require('../lib/eval-judge');
    const report = await judgeRun(id, { executor, judgeModel, allowSameFamily: Boolean(args.allowSameFamily), log });
    console.log(`judged ${report.augmented.judged} unlabelled finding(s): +${report.augmented.added_tp} TP, +${report.augmented.added_fp} FP · augmented precision ${pct(report.augmented.precision)}`);
    return 0;
  }
  if (sub === 'rescore') {
    const card = evals.rescore(String(args._[0] || ''));
    console.log(`recall ${pct(card.totals.recall)} · precision ${evals.precisionText(card.totals)}`);
    return 0;
  }
  if (sub === 'compare') {
    const c = evals.compare(String(args._[0] || ''), String(args._[1] || ''), { allowToolDiff: Boolean(args.allowToolDiff) });
    console.log(`${c.a.id} -> ${c.b.id}\nrecall ${pct(c.a.totals.recall)} -> ${pct(c.b.totals.recall)} · precision ${evals.precisionText(c.a.totals)} -> ${evals.precisionText(c.b.totals)} · calls ${c.a.totals.calls} -> ${c.b.totals.calls}`);
    const st = c.stats;
    for (const r of c.rows.filter(r => r.excluded)) console.log(`  excluded ${r.id} r${r.repeat}: ${r.excluded}`);
    c.rows = c.rows.filter(r => !r.excluded);
    const ci = (d, f = pct) => (d && d.est != null ? `${f(d.est)} [${f(d.lo)}, ${f(d.hi)}]` : '-');
    if (st.tool_mismatch) console.log(`no paired statistics: ${st.tool_mismatch}`);
    else {
      if (st.tool_changed) console.log(`tool_changed: ${st.tool_changed}; paired statistics are descriptive across tool versions`);
      console.log(`paired on ${st.cases} case(s): McNemar b=${st.mcnemar.b} (only A) c=${st.mcnemar.c} (only B) p=${st.mcnemar.p}`);
      console.log(`B - A, 95% bootstrap CI: recall ${ci(st.recall_diff)} · precision ${ci(st.precision_diff)} · USD per TP ${ci(st.usd_per_tp_diff, (x) => (x == null ? '-' : `${x}`))} · wall ${ci(st.wall_ms_diff, (x) => (x == null ? '-' : `${Math.round(x / 1000)}s`))}`);
    }
    for (const r of c.rows) console.log(`  ${r.id.padEnd(30)} recall ${pct(r.recall[0])} -> ${pct(r.recall[1])} · FP ${r.fp[0]} -> ${r.fp[1]}${r.newly_missed.length ? ` · NEWLY MISSED ${r.newly_missed.join(', ')}` : ''}${r.newly_found.length ? ` · newly found ${r.newly_found.join(', ')}` : ''}`);
    return c.rows.some((r) => r.newly_missed.length) ? 1 : 0;
  }
  if (sub === 'matrix') {
    if (!args.file) throw new Error('usage: arw eval matrix --file cells.json [--label name] [--repeat k] [--case a,b] [--budget-usd x] [--budget-calls n] [--budget-hours h] [--budget-input-tokens n] [--budget-output-tokens n]');
    const cells = JSON.parse(fs.readFileSync(path.resolve(String(args.file)), 'utf8'));
    const tokens = value => value == null ? null : typeof value==='boolean' ? NaN : Number(value);
    const budget = { input:tokens(args.budgetInputTokens), output:tokens(args.budgetOutputTokens), usd: args.budgetUsd ? Number(args.budgetUsd) : null, calls: args.budgetCalls ? Number(args.budgetCalls) : null, hours: args.budgetHours ? Number(args.budgetHours) : null };
    const res = await evals.runMatrix({ cells, label: args.label || 'matrix', budget, repeat: args.repeat ? Number(args.repeat) : 1, only: args.case ? String(args.case).split(',') : undefined, log });
    for (const c of res.cells) console.log(`${c.name.padEnd(28)} ${c.card.id} · recall ${pct(c.card.totals.recall)} · precision ${evals.precisionText(c.card.totals)} · ${c.card.totals.calls} calls · ${c.card.totals.usd == null ? 'USD ?' : `${c.card.totals.usd}`}`);
    if (res.stopped) console.log(`stopped: ${res.stopped}`);
    return res.stopped ? 2 : 0;
  }
  if (sub === 'blind') {
    const res = evals.blindExport(args._.map(String), { out: args.out ? String(args.out) : null, seed: args.seed ? Number(args.seed) : 1 });
    console.log(`${res.items} unlabelled finding(s) in ${res.dir}: label items.json in labels.json (tp / fp / empty), then: arw eval blind-import --key ${path.join(res.dir, 'key.json')} --labels ${path.join(res.dir, 'labels.json')}`);
    return 0;
  }
  if (sub === 'blind-import') {
    if (!args.key || !args.labels) throw new Error('usage: arw eval blind-import --key key.json --labels labels.json');
    const applied = evals.blindImport({ key: String(args.key), labels: String(args.labels) });
    for (const a of applied) console.log(`${a.blind_id} -> ${a.as} (${a.case} ${a.label})`);
    console.log(`${applied.length} label(s) applied; re-score each run with: arw eval rescore <run>`);
    return 0;
  }
  if (sub === 'diagnose') {
    const id = args._[0];
    if (!id || args.case === true) throw new Error('usage: arw eval diagnose <run> [--case <id>] [--json]');
    const report = evals.diagnoseEvalRun(String(id), args.case ? String(args.case) : undefined);
    console.log(args.json ? JSON.stringify(report, null, 2) : evals.renderDiagnosis(report));
    return 0;
  }
  if (sub === 'audit') {
    const id = args._[0];
    if (!id) throw new Error('usage: arw eval audit <eval run> [--json]');
    const audit = evals.auditEvalRun(String(id));
    console.log(args.json ? JSON.stringify(audit, null, 2) : evals.renderAudit(audit));
    return 0;
  }
  if (sub === 'label') {
    if (!args.run || !args.case || !args.finding || !args.as) throw new Error('usage: arw eval label --run <eval run> --case <id> --finding <id> --as tp|fp [--severity P2] [--to <label>] [--repeat n]');
    const label = evals.labelFinding({ runId: String(args.run), caseId: String(args.case), findingId: String(args.finding), as: String(args.as), severity: args.severity, linkTo: args.to ? String(args.to) : undefined, repeat: args.repeat ? Number(args.repeat) : null });
    if (label.linked) {
      console.log(`linked ${args.finding} to ${label.linked}: anchor ${label.path}:${label.lines.join('-')} — re-score with: arw eval rescore ${args.run}`);
      return 0;
    }
    console.log(`added ${label.id}: ${label.path}:${label.lines.join('-')} keywords ${label.keywords.join(', ')} — re-score with: arw eval rescore ${args.run}`);
    return 0;
  }
  if (sub === 'mine' || sub === 'mine-clean' || sub === 'candidates' || sub === 'confirm' || sub === 'reject' || sub === 'import-martian') {
    const corpus = require('../lib/eval-corpus');
    if (sub === 'mine-clean') {
      if (!args.repo) throw new Error('usage: arw eval mine-clean --repo <local clone> [--prefix name] [--limit 15] [--min-age-days 180] [--min-lines 10] [--max-lines 400]');
      const res = corpus.mineCleanPrs({
        repo: path.resolve(String(args.repo)),
        prefix: args.prefix,
        limit: args.limit ? Number(args.limit) : undefined,
        minAgeDays: args.minAgeDays ? Number(args.minAgeDays) : undefined,
        minLines: args.minLines ? Number(args.minLines) : undefined,
        maxLines: args.maxLines ? Number(args.maxLines) : undefined,
      });
      for (const c of res.candidates) console.log(`candidate ${c.id.padEnd(32)} clean ${c.source.range} ${c.base.slice(0, 8)}..${c.head.slice(0, 8)} (${c.evidence.source_lines} lines) — ${c.evidence.subject}`);
      console.log(`${res.candidates.length} clean candidate(s) (${res.skipped.length} skipped); confirm each with: arw eval confirm <id> [--note "..."]`);
      return 0;
    }
    if (sub === 'mine') {
      if (!args.repo) throw new Error('usage: arw eval mine --repo <local clone> [--prefix name] [--limit 20] [--max-lines 4000]');
      const res = corpus.mineFixes({ repo: path.resolve(String(args.repo)), prefix: args.prefix, limit: args.limit ? Number(args.limit) : undefined, maxLines: args['max-lines'] ? Number(args['max-lines']) : undefined });
      for (const c of res.candidates) console.log(`candidate ${c.id.padEnd(30)} ${c.source.range} ${c.base.slice(0, 8)}..${c.head.slice(0, 8)} · ${c.expected.map((e) => `${e.path}:${e.lines.join('-')}`).join(', ')}\n          fix: ${c.evidence.fix.subject}`);
      for (const s of res.skipped) console.log(`skipped   ${s.sha.slice(0, 8)} ${s.subject.slice(0, 60)} — ${s.reason}`);
      console.log(`${res.candidates.length} new candidate(s); confirm each with: arw eval confirm <id> [--note "..."]`);
      return 0;
    }
    if (sub === 'candidates') {
      for (const c of corpus.listCandidates()) console.log(`${c.status.padEnd(9)} ${c.id.padEnd(30)} ${(c.evidence && ((c.evidence.fix && c.evidence.fix.subject) || c.evidence.subject)) || ''}`);
      return 0;
    }
    if (sub === 'confirm' || sub === 'reject') {
      const by = (require('../lib/git').git(ROOT, ['config', 'user.name'], { allowFail: true }) || '').trim() || process.env.USERNAME || process.env.USER;
      const res = corpus.decideCandidate(String(args._[0] || ''), { decision: sub, by, note: args.note ? String(args.note) : '' });
      console.log(sub === 'confirm' ? `confirmed: ${res.file}` : `rejected: ${args._[0]}`);
      return 0;
    }
    if (!args.file || !args.repo) throw new Error('usage: arw eval import-martian --file <golden_comments/x.json> --repo <local clone> [--name x] [--force]');
    const res = corpus.importMartian({ file: path.resolve(String(args.file)), repoDir: path.resolve(String(args.repo)), name: args.name, force: args.force });
    for (const c of res.cases) console.log(`case ${c.id.padEnd(28)} ${c.expected.length} label(s) · ${c.source.title || ''}`);
    for (const s of res.skipped) console.log(`skipped ${s.url}: ${s.reason}`);
    for (const u of res.unanchored) console.log(`unanchored (${u.case}): ${u.comment.slice(0, 100)}`);
    console.log(`${res.cases.length} case(s), ${res.unanchored.length} comment(s) without an anchor`);
    return 0;
  }
  if (sub === 'add') {
    const { file, case: c } = evals.caseFromRun(runDirFrom(args), { id: args.id, force: args.force });
    console.log(`wrote ${file}: ${c.expected.length} expected, ${c.not_expected.length} not expected`);
    return 0;
  }
  console.log(`usage:
  arw eval cases                                  list and check the labelled cases
  arw eval run [--case a,b] [--label name] [--config raw-prompt|single-agent|free-review|multi-agent] [--repeat k]
                                                  review every case (one process and runs dir each), then score
  arw eval resume <run> [--case a,b] [--timeout-ms N]
                                                  re-run NO_RESULT and unrun cases in the same case dir, reusing accepted packets
  arw eval list | show <run> | rescore <run> | compare <run A> <run B> | audit <run> [--json]
                                                  compare: McNemar and bootstrap 95% CIs; audit: matching overlap, near misses, unit yield, red-team & repairs
  arw eval diagnose <run> [--case <id>] [--json]   trace missed labels and recorded job gaps without rescoring
  arw eval yield <run>... [--json]                per stage: calls, tokens, reads per job, findings, TP, labels only it found
  arw eval matrix --file cells.json [--repeat k] [--budget-usd x] [--budget-calls n] [--budget-hours h] [--budget-input-tokens n] [--budget-output-tokens n]
                                                  cells [{name, config, env}] one after another; stops cleanly at the budget
  arw eval blind <run>... --out <dir outside the repo> | blind-import --key key.json --labels labels.json
                                                  unlabelled findings shuffled, source hidden; labels applied back
  arw eval label --run <run> --case <id> --finding <id> --as tp|fp [--severity P2] [--to <prose label id>]
                                                  --to: the finding says what a prose label says, in other words
  arw eval add (--repo owner/name --pr <n> | --run <run dir>) [--id name] [--force]
                                                  a case from a reviewed PR: kept findings expected, dropped/rejected not
  arw eval mine --repo <clone> [--prefix x] [--limit 20]
                                                  fix commits blamed back to the PR that introduced them: candidates
  arw eval mine-clean --repo <clone> [--prefix x] [--limit 15] [--min-age-days 180]
                                                  reverse-SZZ clean negative-control PR candidates (expected: [])
  arw eval candidates | confirm <id> [--note ..] | reject <id> [--note ..]
                                                  a person decides each candidate; confirmed ones become cases
  arw eval import-martian --file <golden.json> --repo <clone> [--name x] [--force]
                                                  Martian offline golden comments as keyword labels`);
  return sub ? 1 : 0;
}

function cmdGate(argv) {
  const args = parseArgs(argv);
  const action = args._[0];
  const runDir = runDirFrom(args);
  const gate = String(args.gate || '').toUpperCase();
  if (action === 'status') {
    for (const g of gate ? [gate] : Object.keys(GATES)) {
      try {
        const s = gateState(runDir, g);
        if (g === 'REVIEW') {
          if (require('../lib/review-owner').isAttempt(runDir)) console.log(JSON.stringify(require('../lib/reviewer-proof').view(runDir, true)));
          console.log('Review version: ' + (require('../lib/runs').reviewVersion(runDir) || 'unavailable'));
        }
        console.log(`${g}: ${s.decision}${s.decision !== 'NOT_RECORDED' ? (s.valid ? ' (bound to current artifact)' : ' (STALE: artifact changed)') : ''}`);
      } catch (err) {
        console.log(`${g}: ${err.message}`);
      }
    }
    return 0;
  }
  if (!['approve', 'reject'].includes(action) || !gate) throw new Error('usage: arw gate approve|reject ... --gate NAME');
  if (!process.stdin.isTTY && !args.yes) throw new Error('gates are for people: run this in an interactive terminal (or pass --yes if you are scripting your own decision)');
  if (action === 'reject' && gate === 'SPEC' && !args.note) throw new Error('a SPEC rejection needs --note "what is wrong": it is fed back to the next spec attempt');
  const record = recordGate(runDir, gate, action === 'approve' ? 'approved' : 'rejected', { note: args.note || '', expected: args.expected, requestId: args.requestId, forPr: args.forPr });
  console.log(`${gate} ${record.decision} by ${record.by} at ${record.at}; bound to ${JSON.stringify(record.bound)}`);
  return 0;
}

function cmdStatus() {
  for (const kind of ['tickets', 'prs']) {
    const dir = path.join(RUNS, kind);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).sort()) {
      const run = readJsonIfExists(path.join(dir, name, 'run.json'));
      if (!run) continue;
      const stages = run.stages || run.phases || {};
      const last = Object.entries(stages).pop();
      console.log(`${kind.slice(0, -1).padEnd(6)} ${name.padEnd(40)} ${last ? `${last[0]}=${last[1].status}` : '-'}`);
    }
  }
  return 0;
}

// First run: the same core as the dashboard's setup wizard and the scripts.
function cmdSetup(argv) {
  const args = parseArgs(argv, ['check', 'force']);
  const setup = require('../lib/setup');
  const env = setup.checkEnvironment();
  console.log('Environment');
  for (const i of env.items) {
    console.log(`  ${i.ok ? 'ok  ' : i.required ? 'MISS' : '--  '} ${i.label.padEnd(32)} ${i.detail}`);
    if (i.fix) console.log(`       ${''.padEnd(32)} fix: ${i.fix}`);
  }
  if (!args.check) {
    const { created } = setup.init();
    if (created.length) console.log(`\nCreated ${created.join(' and ')}.`);
    if (args.preset) {
      const r = setup.applyPreset(String(args.preset), { force: args.force });
      console.log(`\nApplied preset ${r.preset}: ${r.updated.join(', ')}`);
    }
  }
  const state = setup.projectState();
  console.log('\nChoose how to start');
  console.log('  demo         arw demo                                 explore a synthetic read-only review locally');
  console.log('  offline      arw check --offline --local <repo>       inspect local changes without a model');
  console.log('  fast         arw setup --preset fast                  model-assisted single-agent review (20-call cap)');
  console.log('  thorough     arw setup --preset thorough              full multi-agent review (units, seams, red team, synthesis)');
  console.log(`\nReadiness`);
  console.log(`  Offline checks   ${env.offline_ready ? 'READY' : 'NOT READY — supported Node LTS and git required'}`);
  console.log(`  Model review     ${env.ready ? 'READY' : 'NOT READY — Codex CLI sign-in (or BYOK) required'}`);
  console.log('\nPresets (arw setup --preset <id>, or Settings in the dashboard)');
  for (const p of setup.PRESETS) {
    console.log(`  ${p.id.padEnd(12)} ${p.name}${state.preset === p.id ? ' (current)' : ''}: ${p.summary}`);
    if (p.needs.length) console.log(`  ${''.padEnd(12)} needs: ${p.needs.join(', ')}`);
  }
  console.log(`\nRepositories: ${state.repos || 'none yet'}${state.repos ? '' : ' (add one: node src/cli/arw.js project onboard <folder>, or Settings > Repositories)'}`);
  console.log('Dashboard: npm start');
  return env.ready ? 0 : 1;
}

async function cmdDoctor(argv) {
  const checks = [];
  const tryRun = (name, fn) => {
    try {
      checks.push([name, 'ok', fn()]);
    } catch (err) {
      checks.push([name, 'FAIL', err.message.split('\n')[0]]);
    }
  };
  tryRun('node LTS', () => {
    if (!require('../lib/node-support').supportsNode()) throw new Error(process.version);
    return process.version;
  });
  tryRun('git', () => execFileSync('git', ['--version'], { encoding: 'utf8' }).trim());
  tryRun('gh auth', () => `logged in as ${github.currentLogin()}`);
  if (backend.name === 'copilot') {
    tryRun('copilot', () => {
      const v = require('../lib/copilot').copilotVersion();
      if (v === 'unknown') throw new Error('copilot not found or not runnable (COPILOT_BIN)');
      return `${v} (${process.env.COPILOT_SANDBOX === '1' ? 'OS sandbox' : 'read-command allowlist + checkout integrity check'})`;
    });
  } else {
    tryRun('codex', () => {
      const { cmd, pre } = resolveCodex();
      return execFileSync(cmd, [...pre, '--version'], { encoding: 'utf8' }).trim();
    });
  }
  const repos = github.reposConfig().repos;
  // The JDK behind Java impact analysis: present, 11+, a real JDK, and at
  // least as new as the Java the configured repositories build with.
  const javaAst = require('../lib/java-ast');
  const ji = javaAst.javaInfo();
  const jdkName = 'JDK for Java impact (javac)';
  if (process.env.ARW_JAVA_AST === 'off') checks.push([jdkName, 'ok', 'off (ARW_JAVA_AST=off): structural index only']);
  else if (javaAst.javaVersion()) {
    const levels = Object.entries(repos).map(([n, r]) => [n, r && r.checkout ? javaAst.projectJavaLevel(r.checkout) : null]).filter(([, l]) => l);
    const low = levels.filter(([, l]) => l > ji.version);
    checks.push([jdkName, low.length ? 'WARN' : 'ok', `JDK ${ji.version} (${ji.bin})${low.length ? `; older than ${low.map(([n, l]) => `${n} (Java ${l})`).join(', ')}: set ARW_JAVA_HOME to a newer JDK` : levels.length ? `; reads ${levels.map(([n, l]) => `${n} (Java ${l})`).join(', ')}` : ''}`]);
  } else {
    checks.push([jdkName, 'WARN', ji.error ? `${ji.error}: Java impact uses the structural index (install a JDK 11+ or set ARW_JAVA_HOME)` : ji.version && ji.version < 11 ? `${ji.bin} is Java ${ji.version}; a JDK 11+ is needed (ARW_JAVA_HOME)` : `${ji.bin} (Java ${ji.version}) has no javac — a JRE? A JDK is needed`]);
  }
  checks.push(['config/repos.json', Object.keys(repos).length ? 'ok' : 'WARN', Object.keys(repos).length ? Object.keys(repos).join(', ') : 'no repos mapped; copy config/repos.example.json']);
  const { checkMcp } = require('../lib/ticket-mcp');
  const mcp = await checkMcp();
  if (mcp.configured) {
    const detail = mcp.ok ? `${(mcp.server && mcp.server.name) || 'server'} ok, ${mcp.tools} tools` : mcp.error || `mapped tools missing on the server: ${mcp.missing.join(', ')}`;
    checks.push(['Jira/Confluence via MCP', mcp.ok ? 'ok' : 'FAIL', detail]);
  } else {
    checks.push(['Jira (REST)', process.env.JIRA_URL ? 'ok' : 'WARN', process.env.JIRA_URL ? process.env.JIRA_URL : 'not configured; set up config/mcp.json or use arw ticket --from-file']);
  }
  const pf = await preflight({ cwd: ROOT, attemptDir: path.join(RUNS, '.preflight'), model: executorConfig().model });
  checks.push([`${backend.name} preflight (model ${executorConfig().model || 'default'})`, pf.ok ? 'ok' : 'FAIL', pf.ok ? `${pf.elapsed_ms} ms, ${pf.usage.input_tokens} input tokens` : `${pf.error_class}: ${pf.error_message}`]);
  // --provider: what each configured model's provider supports (a few tiny
  // calls per model), for self-hosted models behind codex.
  let recommend = {};
  if ((argv || []).includes('--provider')) {
    const { probeProvider } = require('../lib/provider');
    const m = models();
    const all = [m.review, m.judge, m.hunt, ...String(process.env.ARW_HUNT_MODELS || '').split(',').map((s) => s.trim())];
    const probe = await probeProvider({ run: (o) => backend.run(o), models: all, dir: path.join(RUNS, '.preflight', 'provider'), effort: process.env.CODEX_EFFORT || null });
    checks.push(...probe.checks);
    recommend = probe.recommend;
  }
  const { fixHint } = require('../lib/setup-hints');
  for (const [name, status, detail] of checks) {
    console.log(`${status.padEnd(4)} ${name.padEnd(36)} ${detail}`);
    const hint = status === 'ok' ? null : fixHint(name);
    if (hint) console.log(`     ${''.padEnd(36)} fix: ${hint}`);
  }
  if (Object.keys(recommend).length) console.log(`\nsuggested .env for this provider: ${Object.entries(recommend).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  return checks.some((c) => c[1] === 'FAIL') ? 1 : 0;
}

function cmdClean(argv) {
  const args = parseArgs(argv, ['runs', 'noWorktrees', 'noAttempts', 'apply']);
  const { clean } = require('../lib/cleanup');
  const mb = (b) => `${(b / 1048576).toFixed(1)} MB`;
  const days = args.olderThan === undefined ? 14 : Number(args.olderThan);
  const res = clean({ olderThanDays: Number.isFinite(days) ? days : 14, runs: Boolean(args.runs), worktrees: !args.noWorktrees, attempts: !args.noAttempts, apply: Boolean(args.apply) });
  for (const a of res.actions) console.log(`${res.applied ? 'removed' : 'would remove'}  ${mb(a.bytes).padStart(9)}  ${a.action}: ${a.target}`);
  console.log(`${res.actions.length} item(s), ${mb(res.bytes)}${res.applied ? ' freed' : ' (preview; add --apply to remove)'} — runs untouched since ${res.cutoff.slice(0, 10)}`);
  return 0;
}

// The traditional baseline for evals: one prompt, one call (raw-review.js).
async function cmdRawReview(argv) {
  const args = parseArgs(argv);
  if (!args.repo || !args.base || !args.head || !args.out) throw new Error('usage: arw raw-review --repo <clone> --base <rev> --head <rev> --out <dir> [--prompt <file>]');
  const raw = require('../lib/raw-review');
  const cfg = executorConfig();
  const res = await raw.runRawReview({
    repo: path.resolve(String(args.repo)),
    base: String(args.base),
    head: String(args.head),
    outDir: path.resolve(String(args.out)),
    executor,
    model: process.env.CODEX_REVIEW_MODEL || cfg.model,
    effort: cfg.effort,
    baseline: args.prompt ? fs.readFileSync(path.resolve(String(args.prompt)), 'utf8') : null,
    wtDir: process.env.ARW_WT_DIR || null,
    log,
  });
  console.log(`${res.status} · ${res.findings.length} finding(s) · ${res.receipts.length} call(s)`);
  return res.status === 'EXECUTED_PASS' ? 0 : 1;
}

async function cmdUi(argv) {
  const args = parseArgs(argv, ['noOpen']);
  const { startDashboard } = require('../web/server');
  await startDashboard({ port: Number(args.port) || 8787, open: !args.noOpen });
  return new Promise(() => {}); // serve until interrupted
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'behavior': {
      const [action,...options]=rest,args=parseArgs(options,['json']);
      if(!['show','trace','observables','gaps','import','verify'].includes(action)||!/^([\w.-]+\/[\w.-]+)$/.test(args.repo)||!(/^[1-9]\d*$/.test(args.pr)))throw Error('Expected behavior command --repo owner/name --pr N');
      const result=require('../lib/behavior/view').inspect(prDir(args.repo,args.pr),action,args);
      console.log(JSON.stringify(result,null,args.json?0:2));
      if((action==='import'?[result]:action==='verify'?result.imports||[]:[]).some(r=>!['OBSERVED_DIFFERENCE','OBSERVED_EQUAL'].includes(r.status)))process.exitCode=1;
      return;
    }
    case 'evidence': {
      const [action,...options]=rest,args=parseArgs(options,['json']);
      if(!['show','trace','gaps'].includes(action)||!/^([\w.-]+)\/([\w.-]+)$/.test(args.repo)||!(/^[1-9]\d*$/.test(args.pr)))throw Error('Expected evidence show|trace|gaps --repo owner/name --pr N');
      console.log(JSON.stringify(require('../lib/evidence-graph').inspect(prDir(args.repo,args.pr),action,args.finding),null,args.json?0:2));
      return;
    }
    case 'explore': {
      const [action,...options]=rest;
      const args=parseArgs(options,['json']);
      const output=require('../lib/graph/explorer').execute(action,args);
      console.log(JSON.stringify(output,null,args.json?0:2));
      return;
    }
    case 'ticket':
      return cmdTicket(rest);
    case 'benchmark-tasks': {
      process.env.ARW_MAX_CALLS=process.env.ARW_MAX_INPUT_TOKENS='0';
      const opts=parseArgs(rest,['unbounded']);
      if(opts._.length||Object.keys(opts).some(k=>!['_','repo','pr','source','requestId','workers','tasks','unbounded','study'].includes(k)))
        throw Error('Invalid task benchmark arguments');
      const result=await require('../lib/reviewer-benchmark').run({...opts,tasks:String(opts.tasks).split(',')},models());
      return result.status==='finished'?0:1;
    }
    case 'review':
      return cmdReview(rest);
    case 'validate':
      return cmdValidate(rest);
    case 'publish':
      return cmdPublish(rest);
    case 'gate':
      return cmdGate(rest);
    case 'reject':
      return cmdReject(rest);
    case 'feedback':
      return cmdFeedback(rest);
    case 'memory':
      return cmdMemory(rest);
    case 'acceptance':
      return cmdAcceptance();
    case 'eval':
      return cmdEval(rest);
    case 'raw-review':
      return cmdRawReview(rest);
    case 'retro':
      return cmdRetro(rest);
    case 'checklist':
      return cmdChecklist(rest);
    case 'project':
      return cmdProject(rest);
    case 'watch':
      return cmdWatch(rest);
    case 'status':
      return cmdStatus();
    case 'setup':
      return cmdSetup(rest);
    case 'doctor':
      return cmdDoctor(rest);
    case 'ui':
      return cmdUi(rest);
    case 'archive': {
      const flags = rest.slice(2);
      if (rest.length < 2 || !/^[1-9]\d*$/.test(rest[1]) || new Set(flags).size !== flags.length ||
          flags.some(f => f !== '--apply' && f !== '--include-spec')) {
        throw Error('Usage: arw archive owner/name PR [--include-spec] [--apply]');
      }
      const includeSpec = flags.includes('--include-spec');
      const result = require('../lib/finding-archive').archive(rest[0], Number(rest[1]), flags.includes('--apply'), { includeSpec });
      const scope = includeSpec ? 'finding and SPEC' : 'finding';
      if (result.applied) console.log('Saved ' + scope + ' excerpts and removed worktree');
      else if (includeSpec) console.log('Preview only. To save these excerpts and remove the worktree, run arw archive ' +
        rest[0] + ' ' + rest[1] + ' --include-spec --apply');
      else console.log('Preview only. Use --apply to save excerpts and remove worktree');
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    case 'clean':
      return cmdClean(rest);
    default:
      if (!cmd || ['--help', '-h', 'help'].includes(cmd)) {
        console.log(USAGE);
        return 0;
      }
      console.error(USAGE);
      return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code || 0),
  (err) => {
    console.error(`error: ${err.message}`);
    if (process.env.ARW_DEBUG) console.error(err.stack);
    process.exit(2);
  },
);
