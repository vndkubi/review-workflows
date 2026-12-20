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

module.exports = { previewJob, enqueueReview, getResult, history:store.history };
