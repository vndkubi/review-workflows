'use strict';
const store = require('../lib/repository-store');
const { httpError } = require('./data');

function fields(body, names) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !names.includes(k))) {
    throw httpError(400,'Unsupported repository review option');
  }
}

function getResult(id, preview = false) {
  if (!store.validId(id)) throw httpError(400,'Invalid repository review ID');
  try { return preview ? store.readPreview(id) : store.readDisplayReport(id); }
  catch (err) {
    if (err.code === 'ENOENT') throw httpError(404,'Repository result not available');
    throw httpError(409,'Repository result is invalid or has changed. Start a new preview.');
  }
}

// A continuation may have appended attempts since the displayed report.
// Never expose receipt bodies or count work beyond the verified prefix.
function groupUsage(report, all) {
  const {repositoryUsage} = require('../lib/repository-report');
  const prefix = {};
  for (const [key,n] of Object.entries(report.receipt_counts)) {
    if (!/^repository\/U\d+(-assessment)?\.json$/.test(key) || !Number.isSafeInteger(n) || n<0 ||
        !Array.isArray(all[key]) || n>all[key].length) throw Error('Invalid receipt count');
    prefix[key] = all[key].slice(0,n);
  }
  if (require('../lib/util').sha256Value(prefix)!==report.receipts_sha256) throw Error('Changed receipts');
  const groups=[];
  for (const stage of ['review','assessment']) {
    const batches={first:[],repair:[],other:[]};
    for (const [key,list] of Object.entries(prefix)) {
      if (key.endsWith('-assessment.json') !== (stage==='assessment')) continue;
      list.forEach((r,i)=>batches[i===0?'first':r.mode==='repair'?'repair':'other'].push(r));
    }
    for (const [kind,list] of Object.entries(batches)) {
      if (!list.length) continue;
      const {calls,input_tokens,output_tokens,missing}=repositoryUsage({list});
      groups.push({stage,kind,calls,input_tokens,output_tokens,missing});
    }
  }
  for (const key of ['calls','input_tokens','output_tokens']) {
    if (groups.reduce((n,g)=>n+g[key],0)!==report.usage[key]) throw Error('Usage mismatch');
  }
  return groups;
}

function usageBreakdown(id,digest) {
  try {
    const report=store.readReport(id);
    if (!/^[a-f0-9]{16}$/.test(report.context_id) || digest!==report.receipts_sha256) throw Error();
    const file=require('node:path').join(store.repositoryDir(id),'review','revisions',report.context_id,'receipts.json');
    return groupUsage(report,require('../lib/util').readJson(file));
  } catch {
    throw httpError(409,'Cannot verify usage for this report. Reload the report if the review continued.');
  }
}

function scopeArgs(repo, head, exclude, knownRepo) {
  if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
      typeof head !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,255}$/.test(head) || head.includes('..') ||
      !Array.isArray(exclude) || exclude.length > 100 ||
      exclude.some(p => typeof p !== 'string' || p.length > 512 || p.startsWith('--') || /[\\\x00-\x1f]/.test(p) ||
        p.replace(/\/$/,'').split('/').some(part => !part || part === '.' || part === '..'))) {
    throw httpError(400,'Choose a configured repository, local ref and exact relative exclusions');
  }
  return ['review','--all-source','--repo',knownRepo(repo),'--head',head,...exclude.flatMap(p => ['--exclude',p])];
}

function previewJob(body, knownRepo) {
  fields(body,['repo','head','exclude','evidenceMode']);
  const { repo, head = 'HEAD', exclude = [], evidenceMode = 'literal' } = body;
  if (!['literal','quote','id'].includes(evidenceMode)) throw httpError(400,'Invalid evidence mode');
  const id = store.newId();
  const args = [...scopeArgs(repo,head,exclude,knownRepo),'--dry-run','--preview-id',id];
  if (evidenceMode!=='literal') args.push('--repository-evidence',evidenceMode);
  return { kind:'repository-preview', title:repo+' · '+head, args, target:{type:'repository-preview',id} };
}

// Read the actual preview or previous report on the server. A start request
// cannot substitute a checkout, ref, exclusion list, digest, or executor.
function enqueueReview(body, knownRepo, queue) {
  fields(body,['previewId','continueFrom','workers','maxCalls']);
  const { previewId, continueFrom, workers = 4, maxCalls } = body;
  if ((previewId === undefined) === (continueFrom === undefined) ||
      !Number.isSafeInteger(workers) || workers < 1 || workers > 8 ||
      maxCalls !== undefined && (!Number.isSafeInteger(maxCalls) || maxCalls < 1)) {
    throw httpError(400,'Choose one preview or unfinished review, 1–8 workers and an optional positive call limit');
  }
  const isNew = previewId !== undefined;
  const from = getResult(isNew ? previewId : continueFrom,isNew);
  if (isNew ? !from.coverage.eligible : !from.checks.some(c => c.verdict === 'not_answered') && !from.findings.some(f => !f.assessment)) {
    throw httpError(409,'No pending model work in this scope');
  }
  const args = scopeArgs(from.project,from.ref,from.exclude,knownRepo);
  const mode = from.evidence_mode ?? 'literal';
  if (!['literal','quote','id'].includes(mode)) throw httpError(409,'Invalid evidence mode in saved result');
  if (mode!=='literal') args.push('--repository-evidence',mode);
  args.push('--expected-scope',from.scope_digest,'--workers',String(workers));
  if (maxCalls !== undefined) args.push('--max-calls',String(maxCalls));
  const id = isNew ? previewId : continueFrom;
  args.push(isNew ? '--request-id' : '--continue-from', id);
  const existing = queue.list().find(j => j.target?.type === 'repository' && j.target.id === id &&
    (isNew && j.args.includes('--request-id') || ['queued','running'].includes(j.status)));
  if (existing) {
    if (JSON.stringify(existing.args) !== JSON.stringify(args)) throw httpError(409,'This request already exists with different options');
    return existing;
  }
  if (queue.list().some(j => j.target?.type === 'repository' && ['queued','running'].includes(j.status) && j.args.includes(from.scope_digest))) {
    throw httpError(409,'A review of this snapshot is already queued or running');
  }
  return queue.enqueue({kind:'repository',title:from.project+' · '+from.sha.slice(0,10),args,target:{type:'repository',id}});
}

module.exports = { usageBreakdown, groupUsage, previewJob, enqueueReview, getResult, history:store.history };
