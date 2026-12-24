'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const {sha256,sha256Value} = require('../../src/lib/util');
const {check} = require('./store');
const {validate,evaluate,render} = require('./measure');

function keyId(pem) {
  const key = crypto.createPublicKey(pem);
  check(key.asymmetricKeyType === 'ed25519', 'EXPECTED_ED25519');
  return sha256(key.export({format:'der',type:'spki'}));
}

function signed(key, digest, signature) {
  try {
    return crypto.verify(null, Buffer.from(digest), key, Buffer.from(signature,'base64'));
  } catch { return false; }
}

function compare(record, read) {
  const {contract,data,identity} = record;
  try {
    validate(contract);
    return evaluate(contract,data,identity,read);
  } catch (error) {
    return {decision:'INCONCLUSIVE',metrics:{},reasons:['G18_INVALID_EVIDENCE: ' + error.message]};
  }
}

function gate(state, r, git, read, reportFile) {
  const {identity:i,contract:c,budget:b} = r;
  const reasons = new Set();
  const requireThat = (ok, code) => { if (!ok) reasons.add(code); };
  requireThat(i.contractHash === sha256Value(c), 'G01_CONTRACT_CHANGED');
  requireThat(i.b0 === state.b0 && i.best === state.best && r.parent === state.head, 'G02_STALE_BASELINE');
  requireThat(!!i.candidate && i.candidate !== i.best, 'G03_NO_CANDIDATE');
  const result = compare(r,read);
  for (const reason of result.reasons) reasons.add(reason);
  requireThat(result.decision === 'KEEP', 'G12_' + result.decision);
  requireThat(state.mode === 'live' && r.data?.kind === 'live', 'G08_SIMULATION_ONLY');
  requireThat(state.required.every(x => c.obligations.includes(x)), 'G10_PLAN_REDUCED');
  requireThat(!b.reserved && b.consumed === result.consumed && b.remaining >= 0
    && b.usage === 'KNOWN', 'G15_USAGE_UNRECONCILED');
  requireThat(r.resultHash === sha256Value(result), 'G18_RESULT_CHANGED');
  let reportHash = null;
  if (!r.report || !fs.existsSync(reportFile)) reasons.add('G16_REPORT_MISSING');
  else {
    const report = fs.readFileSync(reportFile,'utf8');
    reportHash = sha256(report);
    requireThat(reportHash === r.report && report === render(r,result), 'G17_REPORT_DRIFT');
  }
  const scope = {schema_version:1,identity:i,parent:r.parent,branch:'main',remote:state.remote,
    data:r.data || null, result:sha256Value(result),reportHash, message:r.message || null};
  const review = sha256Value({role:'independent-evaluation',scope});
  const release = sha256Value({role:'release',scope});
  const independent = signed(state.reviewer,review,r.signatures?.review);
  const authorized = signed(state.approver,release,r.signatures?.release);
  requireThat(independent,'G09_INDEPENDENT_ATTESTATION_REQUIRED');
  requireThat(authorized && r.message,'G19_SCOPE_SIGNATURE_REQUIRED');
  try {
    const s = git.snapshot();
    requireThat(s.tree === i.candidate, 'G03_WORKTREE_DRIFT');
    requireThat(s.staged === i.candidate, 'G20_STAGE_SCOPE');
    requireThat(s.remote && s.remote === state.remote && s.branch === 'main','G19_TARGET_CHANGED');
    requireThat(s.head === (r.commit || r.parent),'G20_HEAD_CHANGED');
    if (r.commit) git.verifyCommit(r.commit,r.parent,i.candidate);
  } catch (err) { reasons.add('G20_GIT: ' + err.message); }
  requireThat(['REPORT_READY','COMMIT_PENDING','COMMITTED','PUSH_PENDING'].includes(r.phase),'G01_PHASE');
  const assurance = independent && result.decision === 'KEEP'
    && ![...reasons].some(x => /^G(0[1-9]|10|11|13|14|18|20)/.test(x));
  return {recommendation:result.decision,assurance,authorized,scope,sign:{review,release},
    eligibility:reasons.size ? 'BLOCKED' : 'RELEASE_ELIGIBLE',reasons:[...reasons],
    remoteVerified:r.receipt?.sha || null,promoted:r.phase === 'BASELINE_PROMOTED'};
}

module.exports = {gate,compare,keyId};
