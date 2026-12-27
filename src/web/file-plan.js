'use strict';
const {planDigest,loadContext} = require('../lib/freeze');
const {validationDigest} = require('../lib/artifacts');

// A role status describes the job, never the disposition of an individual file.
// Send each path and each job once, even for viewpoints spanning the whole PR.
function filePlan(context, run, validation) {
  const review = run.review;
  if (!context || !review || context.context_id !== review.context_id ||
      !Array.isArray(review.units) || planDigest(review) !== context.plan_sha256) return null;
  const files = context.source.reviewable;
  const indices = new Map(files.map((file,i)=>[file,i]));
  if (indices.size !== files.length) return null;
  const bound = Boolean(validation && validation.context_id === context.context_id &&
    validation.context_digest === context.context_digest && validation.status !== 'INVALIDATED' &&
    validation.drift?.length === 0 && Array.isArray(validation.jobs) &&
    run.validation_sha256 && validationDigest(validation) === run.validation_sha256);
  const outcomes = new Map();
  if (bound) for (const job of validation.jobs) {
    if (!outcomes.has(job.unit_id)) outcomes.set(job.unit_id,new Map());
    const roles = outcomes.get(job.unit_id);
    roles.set(job.role,roles.has(job.role) ? null : job);
  }
  const seen = new Set(), units = [];
  for (const unit of review.units) {
    if (seen.has(unit.id) || !unit.roles?.length) return null;
    seen.add(unit.id);
    const assigned = new Set();
    for (const key of unit.covers) {
      if (!key.startsWith('file:')) continue;
      const i = indices.get(key.slice(5));
      if (i !== undefined) assigned.add(i);
    }
    if (!assigned.size) continue;
    const jobs = unit.roles.map(role=>{
      const job = outcomes.get(unit.id)?.get(role);
      return {role,status:job && job.required === unit.required && typeof job.status === 'string' ? job.status : null};
    });
    units.push({id:unit.id,required:unit.required !== false,jobs,files:[...assigned]});
  }
  return {files,units,bound,context:context.context_id};
}

function readFilePlan(dir, run, validation) {
  try { return filePlan(loadContext(dir),run,validation); }
  catch { return null; } // Keep the original Markdown available for older or damaged runs.
}

module.exports = {filePlan,readFilePlan};
