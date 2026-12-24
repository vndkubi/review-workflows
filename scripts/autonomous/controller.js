'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {sha256,sha256Value,writeFileAtomic} = require('../../src/lib/util');
const {check,transaction,artifacts,scratch,directory} = require('./store');
const {gate,compare,keyId} = require('./gate');
const {validate,render} = require('./measure');

function clean(s) {
  check(s.branch === 'main' && s.tree === s.staged && s.tree === s.committedTree,
    'NEED_CLEAN_MAIN: use a dedicated checkout');
}
function initialize(p,s) {
  clean(s);
  check(p.schema_version === 1 && ['simulation','live'].includes(p.mode),'UNSUPPORTED_SCHEMA');
  check(Array.isArray(p.required) && p.required.length && p.required.every(x => typeof x === 'string' && x.trim()),'G10_REQUIRED_PLAN');
  check(Number.isSafeInteger(p.maxUses) && p.maxUses > 0, 'HOLDOUT_POLICY');
  if (p.mode === 'live') {
    check(s.remote && p.head === s.head && p.remote === s.remote,'VERIFY_TRUSTED_HEAD_AND_REMOTE');
    check(keyId(p.reviewer) !== keyId(p.approver),'DISTINCT_SIGNERS_REQUIRED');
  }
  return {schema_version:1,mode:p.mode,required:p.required,maxUses:p.maxUses,
    reviewer:p.reviewer || null,approver:p.approver || null,remote:s.remote,
    head:s.head,b0:s.tree,best:s.tree,records:{},history:[]};
}

// Reconciliation fills gaps in the same batch. An earlier known cost is
// immutable even if that attempt failed or a later submission omits its row.
function preservesAttempts(previous, next, read) {
  if (!previous?.measurement) return true;
  try {
    const oldRows = read(previous.measurement).rows;
    const newRows = new Map(read(next.measurement).rows.map(row => [row.run,row]));
    return oldRows.every(old => {
      const row = newRows.get(old.run);
      if (!row || row.attemptCount < old.attemptCount) return false;
      const receipts = new Map(row.receipts.map(x => [x.id,x]));
      return (old.receipts || []).every(prior => {
        const current = receipts.get(prior.id);
        return current && current.status === prior.status &&
          ['input_tokens','output_tokens'].every(key =>
            !Number.isSafeInteger(prior.usage?.[key]) || prior.usage[key] === current.usage?.[key]);
      });
    });
  } catch { return false; }
}

function run(root, git, command, id, input = {}) {
  return transaction(root,(state,save) => {
    if (command === 'init') {
      check(!state,'ALREADY_INITIALIZED');
      state = initialize(input,git.snapshot());
      save(state,'-',command);
      return state;
    }
    check(state,'INIT_REQUIRED');
    if (command === 'history') return state.history;
    if (command === 'put') return artifacts(root).put(input);
    check(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id) && !Object.hasOwn(Object.prototype,id)
      && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(id),'INVALID_ID');
    const all = Object.values(state.records);
    let r = state.records[id];
    const persist = (phase,reason=command) => {
      r.phase = phase;
      save(state,id,reason);
      return r;
    };
    if (command === 'register') {
      validate(input);
      check(!all.some(x => x.identity.id.toLowerCase() === id.toLowerCase()),'DUPLICATE_ID');
      check(state.required.every(x => input.obligations.includes(x)),'G10_PLAN_REDUCED');
      check(!all.some(x => x.contract.hypothesis.trim().toLowerCase() === input.hypothesis.trim().toLowerCase()
        && ['DISCARDED','INCONCLUSIVE'].includes(x.phase)), 'REPEATED_FAILED_HYPOTHESIS');
      const s = git.snapshot();
      clean(s);
      check(s.head === state.head && s.tree === state.best && s.remote === state.remote,'G02_STALE_BASELINE');
      const identity = {id,b0:state.b0,best:state.best,candidate:null,contractHash:sha256Value(input)};
      r = state.records[id] = {identity,contract:input,parent:s.head,
        budget:{reserved:0,consumed:0,remaining:input.budget,usage:'KNOWN'}};
      return persist('REGISTERED');
    }
    check(r,'UNKNOWN_EXPERIMENT');
    const i = r.identity, c = r.contract, b = r.budget;
    const {read} = artifacts(root);
    const file = path.join(directory(root,'reports'),id + '.md');
    const inspect = () => gate(state,r,git,read,file);
    if (command === 'status') return r;
    if (command === 'gate') return inspect();
    if (command === 'cleanup') return scratch(root,r,input.apply === true);
    const phase = (...allowed) => check(allowed.includes(r.phase),'INVALID_TRANSITION_FROM_' + r.phase);
    check(i.contractHash === sha256Value(c),'G01_CONTRACT_CHANGED');
    if (command === 'compare') {
      const result = compare(r,read);
      check(r.resultHash === sha256Value(result),'G18_RESULT_CHANGED_OR_NOT_MEASURED');
      return result;
    }
    const fresh = () => {
      check(i.best === state.best && r.parent === state.head,'G02_STALE_BASELINE');
      const s = git.snapshot();
      check(s.branch === 'main' && s.remote === state.remote && s.head === r.parent
        && (!i.candidate || i.candidate === s.tree),'G03_WORKTREE_DRIFT');
      return s;
    };
    if (command === 'freeze') {
      phase('REGISTERED');
      const s = fresh();
      check(s.tree !== i.best,'G03_NO_CHANGE');
      i.candidate = s.tree;
      return persist('CANDIDATE_FROZEN');
    }
    if (command === 'scratch') {
      phase('CANDIDATE_FROZEN');
      const dir = path.join(directory(root,'scratch'),id);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir,'owner'),sha256Value(i),{flag:'wx'});
      return {dir};
    }
    if (command === 'reserve') {
      phase('CANDIDATE_FROZEN');
      fresh();
      check(!c.obligations.includes('DEFERRED_DAYBREAK'),'DEFERRED_DAYBREAK');
      const used = all.filter(x => x.opened && (x.contract.holdout === c.holdout ||
        x.contract.cases.some(a => c.cases.some(b => a.repo === b.repo && a.revision === b.revision))));
      check(used.length < Math.min(state.maxUses,c.maxUses,...used.map(x => x.contract.maxUses)),'HOLDOUT_EXHAUSTED');
      check(Number.isSafeInteger(input.tokens) && input.tokens > 0 && input.tokens <= b.remaining,'G15_BUDGET_EXHAUSTED');
      b.remaining -= input.tokens;
      b.reserved = input.tokens;
      b.usage = 'UNKNOWN';
      r.opened = true;
      return persist('MEASUREMENT_PENDING');
    }
    if (command === 'measure') {
      phase('MEASUREMENT_PENDING');
      check(input.kind === state.mode,'G08_MODE_MISMATCH');
      if (!preservesAttempts(r.data,input,read)) {
        (r.rejectedSubmissions ||= []).push(input);
        return persist('MEASUREMENT_PENDING','G14_ATTEMPT_HISTORY_CHANGED');
      }
      if (r.data) (r.priorSubmissions ||= []).push(r.data);
      r.data = input;
      const result = compare(r,read);
      r.resultHash = sha256Value(result);
      r.decision = result.decision;
      r.reasons = result.reasons;
      if (!Number.isSafeInteger(result.consumed) || result.consumed <= 0 ||
          result.reasons.some(x => /^G(14|18.*MEASUREMENT|18_INVALID_EVIDENCE)/.test(x))) {
        return persist('MEASUREMENT_PENDING','USAGE_UNKNOWN');
      }
      const over = result.consumed > b.reserved;
      b.consumed = result.consumed;
      b.remaining = c.budget - b.consumed;
      b.reserved = 0;
      b.usage = 'KNOWN';
      if (over) return persist('INVALIDATED','G15_RESERVATION_EXCEEDED');
      try { fresh(); } catch (e) { return persist('INVALIDATED',e.message); }
      return persist(({KEEP:'EVALUATED',DISCARD:'DISCARDED'})[r.decision] || 'INCONCLUSIVE');
    }
    if (command === 'report') {
      phase('EVALUATED','REPORT_READY','DISCARDED','INCONCLUSIVE');
      fresh();
      const result = compare(r,read);
      check(sha256Value(result) === r.resultHash,'G18_RESULT_CHANGED');
      const body = render(r,result);
      writeFileAtomic(file,body);
      r.report = sha256(body);
      if (r.phase === 'EVALUATED') persist('REPORT_READY');
      else save(state,id,command);
      return {file,hash:r.report};
    }
    if (command === 'authorize') {
      phase('REPORT_READY');
      check(typeof input.message === 'string' && input.message.trim(),'COMMIT_MESSAGE_REQUIRED');
      r.message = input.message;
      r.signatures = {review:input.review || null,release:input.release || null};
      save(state,id,command);
      return inspect();
    }
    if (command === 'invalidate') {
      phase('REGISTERED','CANDIDATE_FROZEN','EVALUATED','REPORT_READY');
      return persist('INVALIDATED');
    }
    const eligible = () => {
      const g = inspect();
      check(g.eligibility === 'RELEASE_ELIGIBLE',g.reasons.join(', '));
    };
    if (command === 'commit') {
      phase('REPORT_READY');
      eligible();
      persist('COMMIT_PENDING');
      eligible();
      r.commit = git.commit(r.message,i.candidate,r.parent);
      git.verifyCommit(r.commit,r.parent,i.candidate);
      return persist('COMMITTED');
    }
    if (command === 'resume') {
      if (r.phase === 'COMMIT_PENDING') {
        const s = git.snapshot();
        if (s.head === r.parent) return persist('REPORT_READY','NO_COMMIT_OBSERVED');
        git.verifyCommit(s.head,r.parent,i.candidate);
        r.commit = s.head;
        eligible();
        return persist('COMMITTED','RECOVERED_COMMIT');
      }
      if (['REGISTERED','CANDIDATE_FROZEN','EVALUATED','REPORT_READY'].includes(r.phase)) fresh();
      return {record:r,next:({PUSH_PENDING:'verify-remote',MEASUREMENT_PENDING:'reconcile receipts with measure',
        COMMITTED:'gate',EVALUATED:'report'})[r.phase] || 'status'};
    }
    if (command === 'push') {
      phase('COMMITTED');
      eligible();
      check(git.remoteHead(state.remote) === r.parent,'REMOTE_BASE_MISMATCH');
      persist('PUSH_PENDING');
      eligible();
      git.push(r.commit,state.remote);
    }
    if (command === 'push' || command === 'verify-remote') {
      phase('PUSH_PENDING');
      eligible();
      const sha = git.remoteHead(state.remote);
      if (sha === r.parent && command === 'verify-remote') {
        return persist('COMMITTED','REMOTE_UNCHANGED_EXPLICIT_RETRY_ONLY');
      }
      check(sha === r.commit,'REMOTE_SHA_MISMATCH');
      eligible();
      r.receipt = {sha,remote:state.remote,branch:'main',at:new Date().toISOString()};
      state.best = i.candidate;
      state.head = sha;
      return persist('BASELINE_PROMOTED','PUSH_VERIFIED');
    }
    throw new Error('UNKNOWN_COMMAND');
  });
}
module.exports = {run};
