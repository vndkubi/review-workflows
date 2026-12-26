'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {contract,evidence,tree,program,product} = require('./fixtures/paired-benchmark');
const {run,configuredModel} = require('../scripts/autonomous/controller');
const {transaction,artifacts} = require('../scripts/autonomous/store');
const {sha256Value} = require('../src/lib/util');

// Independent oracle: only an exact parent/tree and observed remote update
// may move best. These ephemeral signers represent two external actors.
function setup(t,mode='live',maxUses=12) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'arw-controller-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const keys = ['review','release'].map(() => crypto.generateKeyPairSync('ed25519'));
  const pub = k => k.publicKey.export({format:'pem',type:'spki'});
  const s = {head:'initial',branch:'main',tree:tree('original'),staged:tree('original'),committedTree:tree('original'),remote:'mock'};
  const git = {
    changedPaths:()=>['src/web/public/app.js'],
    knowledge:()=>[tree('product'),tree('research')],
    snapshot:() => ({...s}), runtimeDigest:require('../src/lib/util').sha256, remote:s.head, pushes:0,
    commit(message,tree,parent) {
      this.parent = parent;
      s.committedTree = tree;
      return s.head = 'commit-' + tree;
    },
    verifyCommit(head,parent,tree) {
      assert.deepEqual([head,parent,tree],[s.head,this.parent,s.committedTree]);
    },
    push(sha) { this.pushes++; this.remote = sha; },
    remoteHead() { return this.remote; }
  };
  const call = (command,id,input) => run(root,git,command,String(id),input);
  const model=configuredModel();
  call('init','-',{schema_version:1,mode,model,program:program(),required:['correctness'],maxUses,
    reviewer:pub(keys[0]),approver:pub(keys[1]),remote:s.remote,head:s.head});
  const {put,read} = artifacts(root);
  function start(id,changes={}) {
    s.staged = s.tree = s.committedTree;
    const overrides = {model,hypothesis:'Test ' + id,maxUses,...changes};
    const base=tree('original');
    const c=contract(put,{...overrides,product:product(id,base,changes.profile?base:s.committedTree)});
    call('register',id,c);
    s.staged = s.tree = tree('candidate-' + id);
    const {identity} = call('freeze',id);
    const data=evidence(c,identity,put,mode);
    call('offline',id,data.offline);
    return data;
  }
  function approve(id) {
    call('report',id);
    const message = 'Measured change ' + id;
    const {sign} = call('authorize',id,{message});
    const sig = (index,d) => crypto.sign(null,Buffer.from(d),keys[index].privateKey).toString('base64');
    return call('authorize',id,{message,review:sig(0,sign.review),release:sig(1,sign.release)});
  }
  function ready(id) {
    const data = start(id);
    call('reserve',id,{tokens:2000});
    call('measure',id,data);
    assert.equal(approve(id).eligibility,'RELEASE_ELIGIBLE');
    return data;
  }
  const state = () => transaction(root,x=>x);
  return {root,call,s,git,put,read,start,approve,ready,state};
}

test('01 10 18 20 21 23 24 26 29 40 42 — eight consecutive rounds, one promotion', t => {
  const {call,start,approve,s,git,put,read,state} = setup(t);
  for (const id of [1,2,3,4,5,6,8,7]) {
    const d = start(id);
    if (id === 8) {
      assert.throws(()=>call('reserve',id,{tokens:10001}),/BUDGET_EXHAUSTED/);
      assert.equal(call('status',id).budget.remaining,10000);
      call('invalidate',id);
      continue;
    }
    call('reserve',id,{tokens:2000});
    if (id === 1) {
      const labels = read(d.labels);
      labels.scores[3].matches.shift();
      d.labels = put(labels);
    }
    if (id === 2) delete d.offline;
    if (id === 5) {
      for (let n=0;n<2;n++) assert.equal(call('resume',id).record.budget.reserved,2000);
      assert.throws(()=>call('reserve',id,{tokens:2000}),/INVALID_TRANSITION/);
    }
    const r = call('measure',id,d);
    assert.equal(r.phase, id===1 ? 'DISCARDED' : id===2 ? 'INCONCLUSIVE' : 'EVALUATED');
    assert.equal(r.budget.consumed,1120);
    assert.throws(()=>call('measure',id,d),/INVALID_TRANSITION/);
    if (id===1) {
      s.tree = s.staged = s.committedTree;
      assert.throws(()=>call('register','retry',r.contract),/REPEATED_FAILED/);
    }
    if (id===3) {
      const g = call('gate',id);
      assert.ok(g.reasons.includes('G16_REPORT_MISSING'));
      assert.equal(g.authorized,false);
      assert.throws(()=>call('register','second',r.contract),/ACTIVE_MVP/);
      call('invalidate',id);
    }
    if (id===4 || id===7) {
      assert.equal(approve(id).eligibility,'RELEASE_ELIGIBLE');
      call('commit',id);
      if (id===4) {
        assert.equal(call('push',id).phase,'BASELINE_PROMOTED');
        const audit=call('gate',id);
        assert.equal(audit.eligibility,'BLOCKED');
        assert.ok(Object.values(audit.historicalStages).every(Boolean));
        assert.throws(()=>call('push',id),/INVALID_TRANSITION/);
        assert.ok(call('gate',3).reasons.includes('G02_STALE_BASELINE'));
      } else {
        const old = git.remote;
        git.push = () => {git.remote = 'unconfirmed'; throw new Error('no receipt');};
        assert.throws(()=>call('push',id),/no receipt/);
        assert.equal(call('resume',id).next,'verify-remote');
        assert.throws(()=>call('verify-remote',id),/REMOTE_SHA_MISMATCH/);
        assert.throws(()=>call('push',id),/INVALID_TRANSITION/);
        // A pending push owns the only slot until reconciled. Never reset
        // the checkout underneath it to manufacture a free slot.
        git.remote=old;
        assert.equal(call('verify-remote',id).phase,'COMMITTED');
        assert.throws(()=>call('register','second',r.contract),/ACTIVE_MVP/);
      }
    }
    if (id===6) {
      s.tree = 'changed';
      assert.ok(call('gate',id).reasons.includes('G03_WORKTREE_DRIFT'));
      assert.throws(()=>call('report',id),/INVALIDATED/);
    }
    if(id===5) call('invalidate',id);
    assert.equal(state().best,tree(id<4 ? 'original' : 'candidate-4'));
    assert.equal(state().b0,tree('original'));
    assert.deepEqual(r.contract.obligations,['correctness']);
  }
  assert.equal(git.pushes,1);
  assert.equal(state().history.filter(x=>x.reason==='PUSH_VERIFIED').length,1);
});

test('12 44 reconciliation may fill missing usage but cannot erase earlier attempts',t=>{
  const {call,start,read,put} = setup(t);
  const data = start(1);
  call('reserve',1,{tokens:2000});
  const m = read(data.measurement);
  const row = m.rows[0];
  row.attemptCount++;
  row.receipts.unshift({id:'first-paid',type:'retry',model:row.task.model,costMicros:200,status:'failed',usage:{input_tokens:100}});
  const submit = () => {
    const traces=read(data.traces);
    Object.assign(traces.runs[0],row);
    traces.runs[0].capture.usage=require('../scripts/autonomous/capture').usage(row.receipts);
    return call('measure',1,{...data,measurement:put(m),traces:put(traces)});
  };
  assert.equal(submit().budget.usage,'UNKNOWN');
  assert.equal(call('measure',1,data).phase,'MEASUREMENT_PENDING');
  row.receipts[0].usage = {input_tokens:1,output_tokens:1};
  assert.equal(submit().phase,'MEASUREMENT_PENDING');
  row.receipts[0].usage.input_tokens = 100;
  const r = submit();
  assert.equal(r.phase,'EVALUATED');
  assert.equal(r.budget.consumed,1221);
  assert.equal(call('compare',1).consumed,1221);
});

test('19 40 explicit remote reconciliation after failed or unacknowledged push',t=>{
  const {ready,call,git,state} = setup(t);
  ready(1);
  call('commit',1);
  git.push = () => {throw new Error('failed');};
  assert.throws(()=>call('push',1),/failed/);
  assert.equal(call('verify-remote',1).phase,'COMMITTED');
  git.push = sha => {git.remote=sha; throw new Error('lost receipt');};
  assert.throws(()=>call('push',1),/lost receipt/);
  assert.equal(state().best,tree('original'));
  assert.equal(call('verify-remote',1).phase,'BASELINE_PROMOTED');
  assert.throws(()=>call('verify-remote',1),/INVALID_TRANSITION/);
});

test('22 28 41 43 48 stale, interrupted and concurrent writes',t=>{
  const {root,call,start,state} = setup(t);
  const file = path.join(root,'checkpoint.json');
  const old = fs.readFileSync(file);
  start(1);
  const current = fs.readFileSync(file);
  fs.writeFileSync(file,old);
  assert.throws(state,/STALE_CHECKPOINT/);
  fs.writeFileSync(file,current);
  fs.writeFileSync(file+'.tmp','{');
  assert.equal(state().best,tree('original'));
  transaction(root,()=>assert.throws(()=>call('history'),/holds/));
  const x = state();
  x.records[1].contract.minimum++;
  fs.writeFileSync(file,JSON.stringify({state:x,digest:'stale'}));
  assert.throws(state,/STALE_CHECKPOINT/);
  fs.writeFileSync(file,JSON.stringify({state:x,digest:sha256Value(x)}));
  assert.throws(()=>call('reserve',1,{tokens:10}),/G01/);
  x.schema_version++;
  fs.writeFileSync(file,JSON.stringify({state:x,digest:sha256Value(x)}));
  assert.throws(state,/UNSUPPORTED_SCHEMA/);
});

test('26 34 gate rejects a reduced plan or an unsigned release with a complete report',t=>{
  const {call,start,approve,state,put} = setup(t);
  const reduced = contract(put,{model:configuredModel(),obligations:['optional']});
  assert.throws(()=>call('register','removed',reduced),/G10_PLAN_REDUCED/);
  const data = start(1);
  call('reserve',1,{tokens:1200});
  call('measure',1,data);
  approve(1);
  const {message,signatures} = call('status',1);
  const partial = call('authorize',1,{message,review:signatures.review});
  assert.equal(partial.assurance,true);
  assert.equal(partial.authorized,false);
  assert.deepEqual(partial.reasons,['G19_SCOPE_SIGNATURE_REQUIRED']);
  assert.throws(()=>call('commit',1),/G19/);
  assert.equal(state().best,tree('original'));
});

test('18 41 concurrent promotion is refused while another writer verifies the remote',t=>{
  const {ready,call,git,state} = setup(t);
  ready(1);
  call('commit',1);
  const remoteHead = git.remoteHead.bind(git);
  git.remoteHead = () => {
    if (git.pushes) assert.throws(()=>call('verify-remote',1),/holds/);
    return remoteHead();
  };
  call('push',1);
  assert.equal(state().history.filter(x=>x.reason==='PUSH_VERIFIED').length,1);
});

test('21 lost commit receipt resumes without creating another commit',t=>{
  const {ready,call,git} = setup(t);
  ready(1);
  const commit = git.commit.bind(git);
  let count = 0;
  git.commit = (...args) => { count++; commit(...args); throw new Error('lost result'); };
  assert.throws(()=>call('commit',1),/lost result/);
  assert.equal(call('resume',1).phase,'COMMITTED');
  assert.equal(call('resume',1).record.phase,'COMMITTED');
  assert.equal(count,1);
});

test('33 37 38 39 gate rechecks report, candidate and commit',t=>{
  const {root,ready,call,s} = setup(t);
  ready(1);
  const file = path.join(root,'reports','1.md');
  const body = fs.readFileSync(file,'utf8');
  for (const bad of [body.slice(0,40),body.replace('| tokens | 5 | 4 |','| tokens | 5 | 1 |')]) {
    fs.writeFileSync(file,bad);
    assert.throws(()=>call('commit',1),/G17/);
  }
  fs.writeFileSync(file,body);
  s.tree = 'drift';
  assert.throws(()=>call('commit',1),/G03/);
  s.tree = s.staged;
  assert.throws(()=>call('commit',1),/INVALIDATED/);
  ready(2);
  call('commit',2);
  s.committedTree = 'other';
  assert.throws(()=>call('push',2),/G20/);
});

test('scope pins best, new profile starts at B0, model drift cannot register',t=>{
  const {start,call,ready,state,put}=setup(t);
  assert.throws(()=>call('register','bad',contract(put,{model:'other'})),/G06/);
  ready(1);
  call('commit',1);
  call('push',1);
  const first=call('status',1).identity;
  assert.equal(state().scopes[first.scope].tree,first.candidate);
  start(2);
  assert.equal(call('status',2).identity.best,first.candidate);
  call('invalidate',2);
  start(3,{profile:'other'});
  assert.equal(call('status',3).identity.best,first.b0);
  assert.equal(call('plan',3).schedule.rows.length,240);
});

test('36 44 45 46 50 no duplicate spend, no synthetic release or unrelated cleanup',t=>{
  const {start,call,read,put,approve,root} = setup(t,'simulation',1);
  const d = start(1);
  const {dir} = call('scratch',1);
  call('reserve',1,{tokens:1200});
  const m = read(d.measurement);
  delete m.rows[0].receipts[0].usage;
  assert.equal(call('measure',1,{...d,measurement:put(m)}).budget.usage,'UNKNOWN');
  assert.throws(()=>call('cleanup',1,{apply:true}),/ACTIVE/);
  call('measure',1,d);
  assert.ok(approve(1).reasons.includes('G08_SIMULATION_ONLY'));
  assert.throws(()=>call('commit',1),/SIMULATION/);
  call('invalidate',1);
  const retained = path.join(dir,'retained');
  fs.writeFileSync(retained,'keep');
  assert.throws(()=>call('cleanup',1,{apply:true}),/RETAINED/);
  assert.equal(fs.readFileSync(retained,'utf8'),'keep');
  fs.unlinkSync(retained);
  assert.equal(call('cleanup',1).status,'WOULD_REMOVE');
  assert.equal(call('cleanup',1,{apply:true}).status,'REMOVED');
  assert.ok(fs.existsSync(path.join(root,'objects',d.labels.file)));
  start(2,{holdout:'same-revisions-renamed'});
  assert.throws(()=>call('reserve',2,{tokens:900}),/HOLDOUT_EXHAUSTED/);
  const other = call('scratch',2).dir;
  fs.writeFileSync(path.join(other,'owner'),'unrelated');
  assert.throws(()=>call('cleanup',2,{apply:true}),/UNOWNED/);
});
