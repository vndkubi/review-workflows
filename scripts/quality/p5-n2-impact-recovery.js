'use strict';
// Offline planning only. Use --baseline for a pre-N2 Appsmith comparison
// against the checked-in runtime at HEAD before committing N2.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const root = path.resolve(__dirname, '../..');
const cases = {
  'martian-keycloak-36880': [7490,83,120,1405,6464],
  'keycloak-clean-3e1b06e1': [7459,1,8,159,6432],
  'appsmith-4f8e9918': null,
};
function arg(key, fallback) {
  const index = process.argv.indexOf(key);
  return index < 0 ? fallback : process.argv[index + 1];
}
const id = arg('--case');
const repeat = Number(arg('--repeat', 1));
const baseline = process.argv.includes('--baseline');
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const git = (cwd, ...args) => execFileSync('git',args,{cwd,encoding:'utf8',windowsHide:true}).trim();

// Shallow fixture repositories may have detached commits. Borrow objects
// read-only, copying the shallow boundary into an independent private index.
function checkoutAt(c, dir) {
  assert(path.isAbsolute(c.repo));
  for (const sha of [c.base,c.head]) assert.match(sha,/^[a-f0-9]{40}$/);
  const common = git(c.repo,'rev-parse','--path-format=absolute','--git-common-dir');
  git(root,'init','-q',dir);
  fs.writeFileSync(path.join(dir,'.git/objects/info/alternates'),path.join(common,'objects').replace(/\\/g,'/')+'\n');
  const shallow = path.join(common,'shallow');
  if (fs.existsSync(shallow)) fs.copyFileSync(shallow,path.join(dir,'.git/shallow'));
  git(dir,'cat-file','-e',c.base+'^{commit}');
  git(dir,'-c','core.longpaths=true','checkout','-q','--detach',c.head);
  assert.equal(git(dir,'rev-parse','HEAD'),c.head);
}

async function measure(runtime,c,checkout,n) {
  const { prepare, planPhase, freezePhase } = require(path.join(runtime,'src/lib/pr-review'));
  const executor = require('../../test/fixtures/fake-review-executor');
  const input = prepare({repo:'local/'+id,pr:n,prepared:{
    checkout,base:c.base,head:c.head,local:{dir:checkout},info:{title:id,body:''},
  }});
  const tickets = {approved:false};
  const start = Date.now();
  const planned = await planPhase({...input,tickets,executor,models:{},log:()=>{}});
  const { pack, evidenceGraph, staticRecord } = planned;
  const context = freezePhase({...input,tickets,planned});
  const frozen = JSON.parse(require(path.join(runtime,'src/lib/freeze')).readInput(input.runDir,context,'static'));
  assert.deepEqual(frozen.capabilities,staticRecord.capabilities);
  const i = pack.impact, units = input.run.review.units;
  const refs = units.map(u=>[u.id,(u.evidence_contract?.refs || []).map(r=>r.id)]);
  const identity = {
    edges:digest(i.edges), nodes:digest(evidenceGraph.nodes), links:digest(evidenceGraph.edges),
    flows:digest(pack.flows?.flows), refs:digest(refs),
  };
  const result = {id,declared_base:c.declared_base,base:c.base,head:c.head,repeat:n,baseline:runtime!==root,
    node:process.version,jdk:i.javac_jdk_version,elapsed_ms:Date.now()-start,
    node_peak_rss_kib:process.resourceUsage().maxRSS,heap_used:process.memoryUsage().heapUsed,
    scanned:i.scanned,changed:i.changed.length,edges:i.edges.length,scope:i.javac_scope_mode,
    selected:i.javac_scoped_files,cached:i.javac_cached,ast_error:i.ast_error || null,
    nodes:evidenceGraph.nodes.length,links:evidenceGraph.edges.length,flows:pack.flows?.flows?.length,
    units:refs.map(([unit,items])=>[unit,items.length]),identity,capabilities:frozen.capabilities,
    capability_gaps:frozen.capability_gaps};
  console.log(JSON.stringify(result));
  assert(!i.error && !i.ast_error && i.javac_jdk_version >= 11, 'Java analysis did not recover');
  assert(pack.flows && evidenceGraph.nodes.length > 0);
  assert(refs.some(([,items])=>items.length), 'No evidence references');
  if (runtime===root) {
    assert.equal(Object.keys(frozen.capabilities).length,4);
    assert(!i.javac_attempts.some(a=>a.warnings?.includes('TEMP_CLEANUP_FAILED')));
    assert(!fs.readdirSync(os.tmpdir()).some(x=>x.startsWith('arw-javaidx-')));
  }
  if (cases[id]) {
    assert.equal(i.javac_scope_mode,'scoped');
    assert.deepEqual([i.scanned,i.changed.length,i.edges.length,i.javac_scoped_files,i.javac_total],cases[id]);
    const forced = process.env.ARW_JAVA_AST_SCOPE==='all';
    assert.deepEqual(i.javac_attempts.map(a=>a.scope),forced?['all','scoped']:['scoped']);
    assert.equal(frozen.capabilities.javac_ast.status,'PARTIAL');
  } else {
    assert.equal(i.javac_scope_mode,'all');
    assert(units.some(u=>u.id==='F1'),'Missing Appsmith F1');
  }
  return identity;
}

async function main() {
  assert(Object.hasOwn(cases,id),'Use --case with an N2 case ID');
  assert(Number.isSafeInteger(repeat) && repeat>0);
  assert(!baseline || !cases[id],'Only Appsmith has a pre-N2 full graph');
  const c = JSON.parse(fs.readFileSync(path.join(root,'evals/cases',id+'.json'),'utf8'));
  assert.equal(c.id,id);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(),'n2-'));
  let failure;
  try {
    Object.assign(process.env,{ARW_RUNS_DIR:path.join(scratch,'runs'),ARW_WT_DIR:path.join(scratch,'wt'),
      ARW_ENV_FILE:path.join(scratch,'env'),ARW_REPOS_FILE:path.join(scratch,'repos.json'),
      ARW_STATIC:'off',ARW_ALLOW_HOST_CODE:'0',ARW_JAVA_AST:'on',ARW_JAVA_ANALYSIS_LEVEL:'diff',
      // HotSpot otherwise creates an ACL-protected hsperfdata directory
      // inside the private TEMP on Windows.
      JAVA_TOOL_OPTIONS: ((process.env.JAVA_TOOL_OPTIONS || '') + ' -XX:-UsePerfData').trim(),
      GIT_TERMINAL_PROMPT:'0',GIT_LFS_SKIP_SMUDGE:'1',TMP:scratch,TEMP:scratch,TMPDIR:scratch});
    const checkout = path.join(scratch,'wt1');
    checkoutAt(c,checkout);
    // Match eval's merge-base resolution, including shallow/disjoint cases.
    const preflight = require('../../src/lib/eval').preflightCase({...c,repo:checkout});
    assert(preflight.ok,preflight.errors.join('; '));
    c.declared_base = c.base;
    c.base = preflight.effective_base;
    let previous;
    if (baseline) {
      const old = path.join(scratch,'old'), archive = path.join(scratch,'old.tar');
      fs.mkdirSync(old);
      git(root,'archive','--format=tar','-o',archive,'HEAD','src','agents','config','package.json');
      execFileSync('tar',['-xf',archive,'-C',old]);
      previous = await measure(old,c,checkout,repeat+1);
    }
    for (let n=1;n<=repeat;n++) {
      const current = await measure(root,c,checkout,n);
      if (previous) assert.deepEqual(current,previous,'Graph or evidence identity changed');
      previous = current;
    }
  } catch (e) {
    failure = e;
    throw e;
  } finally {
    // A locked JVM diagnostic file must never prevent checkout removal.
    const failures = [];
    for (const name of fs.readdirSync(scratch)) {
      try { fs.rmSync(path.join(scratch,name),{recursive:true,force:true,maxRetries:5,retryDelay:100}); }
      catch (e) { failures.push(e); }
    }
    if (failures.length) throw new AggregateError(failures,'N2 scratch cleanup failed', {cause:failure});
    fs.rmdirSync(scratch);
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
