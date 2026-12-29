'use strict';
// Run directories and human gates. A gate records a person's decision bound
// to the exact artifact hash it was made on; if the artifact changes, the
// gate no longer counts.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ROOT, sha256File, sha256Value, writeJsonAtomic, readJsonIfExists, nowIso, ensureDir } = require('./util');
const { validationDigest, packetHashes } = require('./artifacts');

const RUNS = process.env.ARW_RUNS_DIR ? path.resolve(process.env.ARW_RUNS_DIR) : path.join(ROOT, 'runs');

function ticketDir(key) {
  return path.join(RUNS, 'tickets', key);
}

function prDir(repo, pr) {
  return path.join(RUNS, 'prs', `${repo.replace('/', '__')}__${pr}`);
}

// Worktrees the tool creates live here (ARW_WT_DIR overrides it, for tests).
// Always absolute: git adds the worktree while running in the SOURCE
// repository, so a relative path would land inside that repository.
function worktreeRoot() {
  return process.env.ARW_WT_DIR ? path.resolve(process.env.ARW_WT_DIR) : path.join(ROOT, 'wt');
}

function worktreeDir(repo, pr) {
  return path.join(worktreeRoot(), `${repo.replace('/', '__')}__${pr}`);
}

// What each gate is bound to, per run kind.
const GATES = {
  // spec.json embeds the requirement items it was built from, so one gate
  // covers requirements, tables and review items.
  SPEC: { kind: 'ticket', artifact: 'spec.json' },
  REVIEW: { kind: 'pr', artifact: null },
};

function gateBinding(runDir, gate) {
  const spec = GATES[gate];
  if (!spec) throw new Error(`unknown gate ${gate} (one of ${Object.keys(GATES).join(', ')})`);
  if (spec.artifact) {
    const file = path.join(runDir, spec.artifact);
    if (!fs.existsSync(file)) throw new Error(`${spec.artifact} does not exist yet in ${runDir}`);
    return { artifact: spec.artifact, sha256: sha256File(file) };
  }
  const pointer = readJsonIfExists(path.join(runDir, 'review', 'context.json'));
  if (!pointer) throw new Error('no frozen review context to bind the gate to');
  const validation = readJsonIfExists(path.join(runDir, 'review', 'revisions', pointer.context_id, 'validation.json'));
  if (!validation) throw new Error('the review has not been validated yet');
  // Bound to what the person saw: the context, the validation outcome and
  // the hashes of the accepted packets (not only their ids). Re-validating
  // without changes keeps the gate; editing validation.json or a packet, or
  // changing an outcome, voids it.
  const outcome = validation.findings.map((f) => [f.id, f.severity, f.state]).sort();
  return {
    ...(require('./review-owner').isAttempt(runDir) ? { receipt: sha256File(path.join(runDir, 'result.json')) } : {}),
    context_digest: pointer.context_digest,
    recommendation: validation.recommendation,
    findings_sha256: sha256Value(outcome),
    validation_sha256: validationDigest(validation),
    packets: packetHashes(runDir, pointer.context_id, validation.jobs || []),
  };
}

// The version travels with the rendered view. A later write must never
// silently choose a new pointer (or overwrite another reader's decision).
function reviewVersion(dir, includeDecision = true) {
  const pointer = readJsonIfExists(path.join(dir, 'review', 'context.json'));
  if (!/^[a-f0-9]{16}$/.test(pointer?.context_id || '')) return null;
  const rev = path.join(dir, 'review', 'revisions', pointer.context_id);
  if (!fs.existsSync(path.join(rev, 'validation.json'))) return null;
  if (require('./review-owner').isAttempt(dir) && !fs.existsSync(path.join(dir, 'result.json'))) return null;
  const hash = f => fs.existsSync(f) ? sha256File(f) : null;
  return sha256Value({
    pointer, bound: gateBinding(dir, 'REVIEW'),
    identity: readJsonIfExists(path.join(dir, 'run.json'))?.identity,
    files: ['judgements.json', ...(includeDecision ? ['gates/REVIEW.json'] : []), 'result.json', 'session.json'].map(f => hash(path.join(dir, f))),
    revision: ['context.json', 'report.md', 'validation.json', 'synthesis.json'].map(f => hash(path.join(rev, f))),
  });
}

function recordGate(runDir, gate, decision, options = {}) {
  const commit = () => writeGate(runDir, gate, decision, options);
  return gate === 'REVIEW' ? require('./review-owner').withOwner(runDir, 'gate', commit) : commit();
}

function writeGate(runDir, gate, decision, { by = os.userInfo().username, note = '', expected, requestId, forPr } = {}) {
  if (!['approved', 'rejected'].includes(decision)) throw new Error('decision must be approved or rejected');
  if (gate === 'REVIEW' && decision === 'approved') {
    const pointer = readJsonIfExists(path.join(runDir, 'review', 'context.json'));
    const validation = pointer ? readJsonIfExists(path.join(runDir, 'review', 'revisions', pointer.context_id, 'validation.json')) : null;
    const why = !validation ? 'the review has not been validated yet'
      : validation.status === 'INVALIDATED' ? 'the review is INVALIDATED'
        : validation.drift && validation.drift.length ? `the context drifted: ${validation.drift.join('; ')}`
          : validation.complete !== true ? 'the review is incomplete'
            : validation.status !== 'EXECUTED_PASS' ? `the review status is ${validation.status || 'unknown'}` : null;
    if (why) throw new Error(`cannot approve REVIEW: ${why}. Reject it or run the review again.`);
  }
  const file = path.join(runDir, 'gates', gate + '.json');
  let audit = {};
  if (gate === 'SPEC' && forPr) {
    if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+#[1-9]\d*$/.test(forPr)) throw Error('Expected owner/repo#number');
    audit = { for_pr: forPr };
  }
  if (gate === 'REVIEW') {
    const prior = readJsonIfExists(file);
    const history = prior ? [...(prior.history || []), { ...prior, history: undefined }] : [];
    const payload = sha256Value({ decision, note, by, expected });
    if (requestId != null) {
      if (!/^[a-zA-Z0-9_-]{8,80}$/.test(requestId)) throw Error('Invalid decision request ID');
      const saved = history.find(r => r.request_id === requestId);
      if (saved) {
        if (saved.payload !== payload) throw Error('Decision request changed');
        return { ...saved, replayed: true };
      }
    }
    const strict = require('./review-owner').isAttempt(runDir);
    if (!strict && !readJsonIfExists(path.join(runDir, 'run.json'))?.validation_sha256) {
      throw Error('Historical review is unbound and read-only. Start a new review.');
    }
    if (!expected) throw Error('Review version required. Reload the report before deciding.');
    if (expected !== reviewVersion(runDir)) {
      throw Error('Review changed since you opened it. Reload and read the current report before deciding.');
    }
    if (!strict) {
      const run = readJsonIfExists(path.join(runDir, 'run.json'));
      const pointer = readJsonIfExists(path.join(runDir, 'review', 'context.json'));
      const validation = readJsonIfExists(path.join(runDir, 'review', 'revisions', pointer.context_id, 'validation.json'));
      require('./artifacts').verifyArtifacts(runDir, validation, run);
    }
    const observed = strict ? require('./reviewer-proof').checkDecision(runDir, decision) : undefined;
    if (expected !== reviewVersion(runDir)) throw Error('Review changed while deciding. Reload.');
    audit = { history, request_id: requestId, payload, expected, observed, evidence: strict ? reviewVersion(runDir, false) : undefined };
  }
  // Compare the exact binding we save. A rebuild must never transfer an
  // approval (or feedback) from the version the reviewer saw to a new one.
  const bound = gateBinding(runDir, gate);
  if (gate === 'SPEC' && expected !== undefined && bound.sha256 !== expected) {
    throw Object.assign(Error('The SPEC changed. Read the current version before deciding.'), { code: 'SPEC_CHANGED' });
  }
  const record = { gate, decision, by, at: nowIso(), note, bound, ...audit };
  writeJsonAtomic(file, record);
  return record;
}

// { decision, valid } — valid only while the bound artifact is unchanged.
function gateState(runDir, gate) {
  const record = readJsonIfExists(path.join(runDir, 'gates', `${gate}.json`));
  if (!record) return { decision: 'NOT_RECORDED', valid: false };
  let current;
  try {
    if (gate === 'REVIEW' && require('./review-owner').isAttempt(runDir)) require('./reviewer-proof').inspect(runDir);
    if (gate === 'REVIEW' && record.evidence && record.evidence !== reviewVersion(runDir, false)) return { decision: record.decision, valid: false, record };
    current = gateBinding(runDir, gate);
  } catch {
    return { decision: record.decision, valid: false, record };
  }
  const valid = JSON.stringify(current) === JSON.stringify(record.bound);
  return { decision: record.decision, valid, record };
}

function isApproved(runDir, gate) {
  const s = gateState(runDir, gate);
  return s.decision === 'approved' && s.valid;
}

module.exports = { RUNS, ticketDir, prDir, worktreeRoot, worktreeDir, GATES, recordGate, gateState, isApproved, reviewVersion };
