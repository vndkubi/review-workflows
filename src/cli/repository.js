'use strict';
const path = require('node:path');
const { loadEnv, log, envInt } = require('../lib/util');

// No permissive fall-through to a paid run for a malformed preview or PR flag.
function parse(argv) {
  const values = new Map(), exclude = [];
  const flags = ['--all-source','--dry-run','--json'];
  const options = ['--local','--repo','--head','--exclude','--max-calls','--workers',
    '--continue-from','--request-id','--expected-scope','--preview-id','--repository-evidence'];
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (values.has(key)) throw Error('Repeated option ' + key);
    if (flags.includes(key)) { values.set(key,true); continue; }
    if (!options.includes(key)) throw Error('Unsupported repository option ' + key);
    const value = argv[++i];
    if (!value || value.startsWith('--') || /[\x00-\x1f]/.test(value)) throw Error('Missing or invalid value for ' + key);
    if (key === '--exclude') exclude.push(value);
    else values.set(key,value);
  }
  if (!values.has('--all-source') || values.has('--local') === values.has('--repo')) {
    throw Error('Use review --all-source with either --local <repository root> or --repo owner/name');
  }
  const project = values.get('--repo') || null;
  if (project && !/^[\w.-]+\/[\w.-]+$/.test(project)) throw Error('Invalid repository name');
  const dry = values.has('--dry-run');
  if (dry && [...values.keys()].some(k => ['--max-calls','--workers','--continue-from','--request-id','--expected-scope'].includes(k))) {
    throw Error('Use --dry-run only with scope options and --json');
  }
  if (values.has('--preview-id') && (!dry || !project)) throw Error('A preview ID requires --dry-run and --repo');
  for (const key of ['--request-id','--continue-from','--preview-id']) {
    if (values.has(key) && !/^[0-9a-f]{32}$/.test(values.get(key))) throw Error('Invalid ' + key);
  }
  if (values.has('--continue-from') && values.has('--request-id')) throw Error('Choose a new review or a continuation');
  const expectedScope = values.get('--expected-scope');
  if (expectedScope && !/^[0-9a-f]{64}$/.test(expectedScope)) throw Error('Invalid expected scope');
  function number(key,max = Number.MAX_SAFE_INTEGER) {
    if (!values.has(key)) return undefined;
    const s = values.get(key);
    if (!/^[1-9]\d*$/.test(s) || Number(s) > max) throw Error('Invalid ' + key);
    return Number(s);
  }
  return { dry, project, exclude, json:values.has('--json'), local:values.get('--local'), head:values.get('--head') || 'HEAD',
    evidenceMode:require('../lib/repository-evidence').evidenceMode(values.get('--repository-evidence')),
    expectedScope, workers:number('--workers',8), maxCalls:number('--max-calls'), continueFrom:values.get('--continue-from'),
    previewId:values.get('--preview-id'), requestId:values.get('--request-id') };
}

function format(p) {
  const c = p.coverage;
  const lines = [p.status + ' · ' + p.sha,
    'Evidence mode · ' + p.evidence_mode,
    `${c.tracked} tracked · ${c.eligible} eligible · ${c.excluded} excluded · ${c.withheld} withheld · ${c.warnings} instruction-like lines`,
    `${c.ranges} ranges in ${c.units} units · ${c.source_bytes} source bytes`];
  if (p.status === 'PLANNED') {
    lines.push(`0 model calls. Full coverage requires at least ${p.minimum_calls} initial calls plus any assessments and retries.`,
      'Only committed files are in scope. Live review sends eligible source to the configured model.',
      'Scope digest for --expected-scope ' + p.scope_digest);
    for (const file of p.files) if (file.reason || file.warnings) {
      lines.push('  ' + (file.reason || 'instruction-like text') + ' · ' + file.path);
    }
  } else {
    lines.push(`${c.reviewed}/${c.eligible} files reviewed · ${p.finding_count} findings · ${p.gap_count} gaps · human decision pending`,
      `${p.pending_claims} unvalidated claims in unfinished units`,
      ...(p.evidence_mode==='quote' ? [`${p.usage.relocated} line corrections across attempts, ${p.usage.accepted_relocated} in accepted packets`] : []),
      `${p.usage.calls} calls, ${p.usage.input_tokens} input and ${p.usage.output_tokens} output tokens recorded, ${p.usage.missing} calls with missing usage`,
      ...(p.usage.by_status ? [`${p.usage.by_status.no_turn} calls without a completed turn, ${p.usage.not_dispatched} jobs not dispatched`] : []),
      ...(p.usage.missing ? ['Recorded token totals are a lower bound.'] : []),
      'Review ID ' + p.id, 'Report ' + p.report);
  }
  return lines.join('\n');
}

async function runRepositoryCli(argv) {
  const args = parse(argv);
  if (!args.dry) loadEnv();
  const store = require('../lib/repository-store');
  const dir = args.project ? require('../lib/github').sourceCheckoutFor(args.project).checkout : args.local;
  const scope = { dir, project:args.project, head:args.head, exclude:args.exclude };
  let result;
  if (args.dry) {
    const plan = require('../lib/repository-source').planRepository(scope);
    result = require('../lib/repository-report').preview(plan, args.project, args.evidenceMode);
    if (args.previewId) store.savePreview(args.previewId,result);
  } else {
    const backend = require('../lib/executor').backend();
    const mod = process.env.ARW_EXECUTOR_MODULE;
    if (!mod && (backend.name !== 'codex' || (process.env.CODEX_USE_USER_CONFIG === '1' && !require('../lib/payment-data').restricted()))) {
      throw Error('Repository review requires Codex with user configuration disabled');
    }
    const executor = mod ? require(path.resolve(mod)) : backend.run;
    const cfg = backend.executorConfig();
    const report = await require('../lib/repository-review').reviewRepository({
      ...scope, executor, model:process.env.CODEX_REVIEW_MODEL || cfg.model, judge:cfg.judgeModel, effort:cfg.effort,
      workers:args.workers || envInt('ARW_WORKERS',4), maxCalls:args.maxCalls, continueFrom:args.continueFrom,
      requestId:args.requestId, expectedScope:args.expectedScope, log,
      evidenceMode:args.evidenceMode,
    });
    result = { ...store.describe(report), report:path.join(report.dir,'report.md') };
  }
  console.log(args.json ? JSON.stringify(result) : format(result));
  return args.dry || result.status === 'EXECUTED_PASS' ? 0 : 1;
}

module.exports = { runRepositoryCli };
