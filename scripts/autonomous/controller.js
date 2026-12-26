'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {sha256,sha256Value,writeFileAtomic} = require('../../src/lib/util');
const {check,transaction,artifacts,scratch,directory} = require('./store');
const {gate,compare,keyId} = require('./gate');
const {validate,render} = require('./measure');
const benchmark = require('./benchmark');
const product = require('./product');

function clean(s) {
  check(s.branch === 'main' && s.tree === s.staged && s.tree === s.committedTree,
    'NEED_CLEAN_MAIN: use a dedicated checkout');
}
function configuredModel() {
  const settings = require('../../src/lib/settings').readEnvSettings();
  const get = name => process.env[name] ?? settings.find(x=>x.key===name)?.value;
  return get('CODEX_REVIEW_MODEL') || get('CODEX_MODEL') ||
    settings.find(x=>x.key==='CODEX_MODEL')?.default || null;
}
function initialize(p,s) {
  clean(s);
  const model = configuredModel();
  if(p.program!==undefined) product.program(p.program,model);
  check(p.schema_version === 1 && ['simulation','live'].includes(p.mode),'UNSUPPORTED_SCHEMA');
  check(Array.isArray(p.required) && p.required.length && p.required.every(x => typeof x === 'string' && x.trim()),'G10_REQUIRED_PLAN');
  check(Number.isSafeInteger(p.maxUses) && p.maxUses > 0, 'HOLDOUT_POLICY');
  if (p.mode === 'live') {
    check(p.program,'PROGRAM_BUDGET_MISSING');
    check(s.remote && p.head === s.head && p.remote === s.remote,'VERIFY_TRUSTED_HEAD_AND_REMOTE');
    check(keyId(p.reviewer) !== keyId(p.approver),'DISTINCT_SIGNERS_REQUIRED');
  }
  if (p.mode==='live') check(model==='gpt-6-luna','G06_LUNA_REQUIRED');
  if (p.model!==undefined) check(p.model===model,'G06_MODEL_NOT_ALLOWED');
  return {schema_version:1,mode:p.mode,model,program:p.program||null,scopes:{},required:p.required,maxUses:p.maxUses,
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
        return current && current.status === prior.status && current.model===prior.model && current.type===prior.type &&
          (!Number.isSafeInteger(prior.costMicros) || prior.costMicros===current.costMicros) &&
          ['input_tokens','output_tokens'].every(key =>
            !Number.isSafeInteger(prior.usage?.[key]) || prior.usage[key] === current.usage?.[key]);
      });
    });
  } catch { return false; }
}

function run(root, git, command, id, input = {}, display = () => {}) {
  return transaction(root,(state,save) => {
    if(command==='readiness') return product.readiness(state,git);
    if (command === 'init') {
      check(!state,'ALREADY_INITIALIZED');
      state = initialize(input,git.snapshot());
      if(state.mode==='live') git.knowledge(state.head);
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
      if(phase==='INVALIDATED') {
        r.previousDecision=r.decision;
        r.decision='INCONCLUSIVE';
        r.reasons=[reason];
      }
      r.phase = phase;
      save(state,id,reason);
      return r;
    };
    if (command === 'register') {
      validate(input);
      const v2 = input.schema_version===2;
      check(state.mode!=='live' || v2,'G01_V2_REQUIRED_FOR_LIVE');
      if (v2) {
        check(input.model===state.model,'G06_MODEL_NOT_ALLOWED');
        benchmark.preflight(input,artifacts(root).read);
      }
      const scope = v2 ? benchmark.scope(input) : undefined;
      check(!all.some(x => x.identity.id.toLowerCase() === id.toLowerCase()),'DUPLICATE_ID');
      check(state.required.every(x => input.obligations.includes(x)),'G10_PLAN_REDUCED');
      check(!product.active(state).length,'ACTIVE_MVP');
      if(state.mode==='live') check(input.product,'G01_PRODUCT_REQUIRED');
      check(!all.some(x => x.identity.scope===scope && x.contract.hypothesis.trim().toLowerCase() === input.hypothesis.trim().toLowerCase()
        && ['DISCARDED','INCONCLUSIVE','PARKED'].includes(x.phase)), 'REPEATED_FAILED_HYPOTHESIS');
      const s = git.snapshot();
      clean(s);
      check(s.head === state.head && s.tree === state.best && s.remote === state.remote,'G02_STALE_BASELINE');
      const identity = {id,b0:state.b0,best:state.best,candidate:null,contractHash:sha256Value(input)};
      if (v2) {
        identity.scope=scope;
        identity.best=state.scopes?.[scope]?.tree || state.b0;
      }
      if(input.product) {
        identity.policy=sha256Value(state.program||null);
        product.policy(state,input,identity);
        if(state.mode==='live') identity.knowledge=git.knowledge(s.head,input.product.opportunity);
        const available=product.balance(state);
        check(product.canFund(available,input.budget)&&available.engineeringMinutes>=input.product.engineeringMinutes,
          'G15_PROGRAM_BUDGET_EXHAUSTED');
        check(!all.some(x=>x.phase==='PARKED'&&x.contract.product?.opportunity===input.product.opportunity&&
          x.contract.product.evidence===input.product.evidence),'UNRESOLVED_MVP_BLOCKER');
      }
      r = state.records[id] = {identity,contract:input,parent:s.head,
        budget:{reserved:0,consumed:0,remaining:input.budget,usage:'KNOWN'}};
      return persist('REGISTERED');
    }
    check(r,'UNKNOWN_EXPERIMENT');
    const i = r.identity, c = r.contract, b = r.budget;
    const {read} = artifacts(root);
    const file = path.join(directory(root,'reports'),id + '.md');
    const inspect = () => {
      const g=gate(state,r,git,read,file);
      if (g.reasons.includes('G03_WORKTREE_DRIFT') &&
          ['CANDIDATE_FROZEN','EVALUATED','REPORT_READY'].includes(r.phase)) {
        persist('INVALIDATED','G03_WORKTREE_DRIFT');
      }
      return g;
    };
    if (command === 'status') return {...r,checkpoint:product.summary(r,state)};
    if (command === 'gate') return inspect();
    if (command === 'cleanup') return scratch(root,r,input.apply === true);
    const phase = (...allowed) => check(allowed.includes(r.phase),'INVALID_TRANSITION_FROM_' + r.phase);
    check(i.contractHash === sha256Value(c),'G01_CONTRACT_CHANGED');
    if(command==='park') {
      phase('REGISTERED','CANDIDATE_FROZEN','EVALUATED','REPORT_READY');
      check(!b.reserved && typeof input.reason==='string'&&input.reason.trim()&&
        typeof input.missing==='string'&&input.missing.trim()&&typeof input.next==='string'&&input.next.trim(),'PARK_REASON_REQUIRED');
      r.blocker={reason:input.reason,missing:input.missing,next:input.next};
      return persist('PARKED',input.reason);
    }
    if(state.mode==='live'&&['freeze','plan','offline','reserve'].includes(command)) check(c.product,'G01_PRODUCT_REQUIRED');
    if(c.product && ['freeze','plan','offline','reserve'].includes(command)) product.policy(state,c,i);
    if (command === 'compare') {
      const result = compare(r,read);
      check(r.resultHash === sha256Value(result),'G18_RESULT_CHANGED_OR_NOT_MEASURED');
      return result;
    }
    const fresh = () => {
      const best = i.scope ? state.scopes?.[i.scope]?.tree || state.b0 : state.best;
      check(i.best === best && r.parent === state.head,'G02_STALE_BASELINE');
      const s = git.snapshot();
      if (i.candidate && i.candidate!==s.tree && ['CANDIDATE_FROZEN','EVALUATED','REPORT_READY'].includes(r.phase))
        persist('INVALIDATED','G03_WORKTREE_DRIFT');
      check(s.branch === 'main' && s.remote === state.remote && s.head === r.parent
        && (!i.candidate || i.candidate === s.tree),'G03_WORKTREE_DRIFT');
      return s;
    };
    if (command === 'freeze') {
      phase('REGISTERED');
      const s = fresh();
      check(s.tree !== i.best && s.tree !== s.committedTree,'G03_NO_CHANGE');
      i.candidate = s.tree;
      if(c.product) product.paths(git,r);
      if (c.schema_version===2) {
        i.tools={};
        for (const arm of ['b0','best','candidate']) i.tools[arm]=git.runtimeDigest(i[arm]);
      }
      return persist('CANDIDATE_FROZEN');
    }
    if (command === 'plan') {
      phase('CANDIDATE_FROZEN','MEASUREMENT_PENDING');
      fresh();
      check(c.schema_version===2,'G01_V2_REQUIRED');
      benchmark.preflight(c,read);
      const schedule=benchmark.plan(c,i);
      return {identity:i,schedule,hash:sha256Value(schedule),dispatchAuthorized:false,
        pendingReconciliation:r.phase==='MEASUREMENT_PENDING'};
    }
    if(command==='offline') {
      phase('CANDIDATE_FROZEN');
      fresh();
      check(c.schema_version===2,'G01_V2_REQUIRED');
      const proof=read(input);
      check(proof.kind===state.mode && sha256Value(proof.identity)===sha256Value(i)&&
        benchmark.offlineValid(c,proof),'G07_FIXTURE');
      r.offline=input;
      return persist('CANDIDATE_FROZEN','OFFLINE_VERIFIED');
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
      if (c.schema_version===2) benchmark.preflight(c,read);
      if(c.product) {
        check(r.offline && benchmark.offlineValid(c,read(r.offline)),'G07_OFFLINE_REQUIRED');
        check(product.canFund(product.balance(state),input.tokens),'G15_PROGRAM_BUDGET_EXHAUSTED');
        product.paths(git,r);
      }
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
      if(c.product && input.offline) check(r.offline?.hash===input.offline.hash,'G07_OFFLINE_CHANGED');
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
      if (c.schema_version===2) b.costMicros=result.costMicros;
      b.remaining = c.budget - b.consumed;
      b.reserved = 0;
      b.usage = 'KNOWN';
      if (over) {
        r.decision='INCONCLUSIVE';
        r.reasons=[...r.reasons,'G15_RESERVATION_EXCEEDED'];
        return persist('INVALIDATED','G15_RESERVATION_EXCEEDED');
      }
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
      display(body);
      return {file,hash:r.report,body,gate:inspect().eligibility};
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
      return g;
    };
    const showReport=()=>display(fs.readFileSync(file,'utf8'));
    if (command === 'commit') {
      phase('REPORT_READY');
      eligible();
      showReport();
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
      const blockers=[];
      if (['REGISTERED','CANDIDATE_FROZEN','EVALUATED','REPORT_READY'].includes(r.phase)) fresh();
      if(r.phase==='MEASUREMENT_PENDING') {
        try { fresh(); } catch(e) { blockers.push(e.message); }
        blockers.push('USAGE_RECONCILIATION_REQUIRED');
      }
      if(['COMMITTED','PUSH_PENDING','REPORT_READY'].includes(r.phase)) blockers.push(...inspect().reasons);
      if(c.schema_version===2) {
        try {
          benchmark.preflight(c,read);
          if(r.offline) read(r.offline);
          if(r.data && r.resultHash!==sha256Value(compare(r,read))) blockers.push('G18_RESULT_CHANGED');
        } catch(e) { blockers.push(e.message); }
      }
      const summary=product.summary(r,state);
      return {...summary,record:r,next:blockers.length&&r.phase!=='MEASUREMENT_PENDING'?'resolve blockers':summary.next,
        blockers:[...summary.blockers,...blockers]};
    }
    if (command === 'push') {
      phase('COMMITTED');
      eligible();
      showReport();
      check(git.remoteHead(state.remote) === r.parent,'REMOTE_BASE_MISMATCH');
      persist('PUSH_PENDING');
      eligible();
      git.push(r.commit,state.remote);
      r.pushReturned=true;
      save(state,id,'PUSH_RETURNED');
    }
    if (command === 'push' || command === 'verify-remote') {
      phase('PUSH_PENDING');
      eligible();
      const sha = git.remoteHead(state.remote);
      if (sha === r.parent && command === 'verify-remote' && !r.receipt) {
        r.pushReturned=false;
        return persist('COMMITTED','REMOTE_UNCHANGED_EXPLICIT_RETRY_ONLY');
      }
      check(sha === r.commit,'REMOTE_SHA_MISMATCH');
      const verified=eligible();
      r.receipt = {sha,remote:state.remote,branch:'main',at:new Date().toISOString()};
      r.releaseStages={...verified.stages,PUSHED:true,REMOTE_VERIFIED:true};
      save(state,id,'REMOTE_VERIFIED');
      state.best = i.candidate;
      (state.scopes ||= {})[i.scope] = {tree:i.candidate,sha,id};
      state.head = sha;
      r.postRelease={branch:'main',sha,baseline:i.candidate,capability:c.product?.name||c.objective,
        improvement:compare(r,read).metrics.incremental,limitations:c.product?.limitations||'UNKNOWN',
        next:c.product?.next||'UNKNOWN'};
      r.releaseStages.BASELINE_UPDATED=true;
      const promoted=persist('BASELINE_PROMOTED','PUSH_VERIFIED');
      display(['Đã xác minh main tại '+sha,'Năng lực — '+r.postRelease.capability,
        'Cải thiện D so với C — '+JSON.stringify(r.postRelease.improvement),
        'B* đã cập nhật — '+i.candidate,'Giới hạn — '+r.postRelease.limitations,
        'Tiếp theo — '+r.postRelease.next].join('\n'));
      return promoted;
    }
    throw new Error('UNKNOWN_COMMAND');
  });
}
module.exports = {run,configuredModel};
