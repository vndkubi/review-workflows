'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {tmpDir, makeRepo, write, evidenceAt, coverageIdsOf, scriptedExecutor} = require('./helpers');
const root = tmpDir('arw-n4-');
Object.assign(process.env, {
  ARW_RUNS_DIR:root, ARW_EVAL_DIR:path.join(root,'eval'), ARW_WT_DIR:path.join(root,'wt'),
  ARW_ENV_FILE:path.join(root,'.env'), ARW_GRAPH_MCP:'off', ARW_QUALITY_MODE:'standard', ARW_OUTPUT_LANGUAGE:'English',
  ARW_STREAM_W3:'on', ARW_SMART_W3:'off', ARW_REDTEAM_STRICT:'on', ARW_HOTSPOT_VOTE:'off',
  ARW_EXECUTOR_MODULE:path.join(__dirname,'fixtures','fake-review-executor.js'),
});
const {freezeContext,executionManifest} = require('../src/lib/freeze');
const settings = require('../src/lib/settings');
const evals = require('../src/lib/eval');
const prompts = require('../src/lib/prompts');
const key = 'ARW_REDTEAM_EXCLUDED_RANGES';
delete process.env[key];
const code = (path, start_line, end_line = start_line) => ({kind:'code', path, start_line, end_line, quote:'Q'});
const finding = {id:'A', title:'Example', fix:{kind:'code_change', asis:'line'}, evidence:[code('z.js',3),code('a.js',10,12)]};
function render(repair, inlineSchema, f = finding) {
  return prompts.rebuttalPrompt('.', {inputs:[], source:{head_sha:'head',base_sha:'base'}, context_digest:'digest',execution:{quality_mode:'standard'}},
    {finding:f, inlineSchema, repair:repair ? {errors:['test'],previous:'{}'} : null});
}
function golden() {
  const bytes = [];
  for (const diet of ['off','on']) {
    process.env.ARW_PROMPT_DIET = diet;
    for (const repair of [false,true]) for (const inline of [false,true]) bytes.push(render(repair,inline));
  }
  return require('node:crypto').createHash('sha256').update(JSON.stringify(bytes)).digest('hex');
}

test('pre-N4 prompt bytes across diet, repair and schema modes', () => {
  const expected = 'fd51dc6ac343fd67066bf5b15e875dcc0dd51587b9403a2d951f7ebfd3abb8f3';
  assert.equal(golden(), expected);
  process.env[key] = 'off';
  assert.equal(golden(), expected);
});

test('blind range list stays separate from claim and quotes', t => {
  t.after(() => { delete process.env[key]; process.env.ARW_REDTEAM_STRICT = 'on'; });
  const ev = {...code('a.js',2),quote:'SECRET_QUOTE'};
  const f = {...finding, severity:'SECRET_LEVEL', reviewer:'SECRET_NAME', votes:'SECRET_COUNT',
    cluster_id:'SECRET_CLUSTER', verdict:'SECRET_VERDICT', evidence:[
      {...code('base',1),revision:'base'}, {...code('other',1),repo:'x'}, {kind:'input'}, ev, ev, ...finding.evidence]};
  const before = render(false,false,f);
  process.env[key] = 'on';
  const after = render(false,false,f);
  assert.match(after,/EXCLUDED FINDING RANGES .*: a.js:2-2, a.js:10-12, z.js:3-3\n/);
  assert.match(after,/15 lines or fewer/);
  assert.doesNotMatch(after,/SECRET_/);
  assert.equal(after.replace(/EXCLUDED FINDING RANGES .*\n.*\n.*\n/,''),before);
  assert.equal(prompts.excludedFindingRanges({evidence:[null,ev,ev,code('a.js',1,2)]}).length,2);
  for (const evidence of [[], f.evidence.slice(0,3)]) assert.doesNotMatch(render(false,false,{...f,evidence}),/EXCLUDED FINDING/);
  for (const evidence of [[ev],[...f.evidence.slice(0,3),ev]])
    assert.match(render(true,true,{...f,evidence}),/EXCLUDED FINDING RANGES .*: a.js:2-2\n/);
  assert.doesNotMatch(render(false,false,{...f,evidence:[ev,code('a\r\nFAKE',3)]}),/\nFAKE/);
  process.env.ARW_REDTEAM_STRICT = 'off';
  assert.equal(render(false,false,f),before);
});

test('mode rejects invalid inputs, separates manifests and prevents mixed resumes', async t => {
  t.after(() => { delete process.env[key]; });
  const setting = settings.ENV_SETTINGS.find(s=>s.key===key);
  assert.deepEqual(setting.options,['off','on']);
  assert.equal(setting.default,'off');
  assert.equal(settings.redteamExcludedRangesMode({}),'off');
  for (const value of ['', ' ', ' on ', 'ON','1','of',null,false])
    assert.throws(()=>settings.redteamExcludedRangesMode({[key]:value}),/ARW_REDTEAM_EXCLUDED_RANGES/);
  for (const value of ['', ' ', 'ON']) assert.throws(()=>settings.writeEnvSettings({[key]:value}),/ARW_REDTEAM_EXCLUDED_RANGES/);
  for (const [old,now] of [[undefined,'on'],['off','on'],['on','off'],['','off']]) {
    process.env[key] = now;
    assert.equal(executionManifest().redteam_excluded_ranges,now);
    write(process.env.ARW_EVAL_DIR,'runs/prior/scorecard.json',JSON.stringify({redteam_excluded_ranges:old}));
    await assert.rejects(evals.resumeEval('prior'),/ARW_REDTEAM_EXCLUDED_RANGES/);
  }
});

test('replay distinguishes hidden ranges and mixed inclusive overlaps', () => {
  const {classifyOverlap} = require('../scripts/quality/w3-replay');
  for (const [ranges,expected] of [
    [[code('z.js',3)],'A_ONLY'], [[code('a.js',12,14)],'B_ONLY'],
    [finding.evidence,'MIXED'], [[code('other',3)],'UNKNOWN'], [[], 'UNKNOWN'],
  ]) assert.equal(classifyOverlap(finding,{evidence:ranges},render(false,false)).classification,expected);
});

const {findingClusters} = require('../src/lib/cluster');
const git = require('../src/lib/git');
const {runBatch} = require('../src/lib/driver');
const order = 'src/main/java/com/acme/OrderService.java';
const caller = 'src/main/java/com/acme/CheckoutController.java';

function gate() {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  return {wait,release};
}

// Seen on appsmith-4f8e9918, W1-2a0. Distinct titles join through T1 only.
async function bridgeRun(first, vote, fallback) {
  const repo = makeRepo();
  const historyRoot = tmpDir('arw-n4-bridge-');
  const runDir = path.join(historyRoot,'cases/bridge/runs/prs/shop');
  const ev = evidenceAt(repo.dir,repo.head,order,'total.compareTo(THRESHOLD) > 0');
  const independent = evidenceAt(repo.dir,repo.head,caller,'orders.discount(member, total)');
  const fees = evidenceAt(repo.dir,repo.head,'billing/fees.py','if days > 30:');
  const titles = {F1:'discount threshold pricing', V0:'pricing member eligibility',
    T1:'discount threshold pricing member eligibility', T1_vote:'discount threshold pricing'};
  const units = ['F1','V0','T1'].map(id=>({id,kind:'technical',roles:['technical'],required:true,
    desc:id,depends_on:[],checks:[],impacts:[],leads:[],risk:100,covers:['file:'+order]}));
  units[1].covers = ['file:billing/fees.py'];
  units[2].covers.push('file:billing/fees.py');
  units[2].effort_boost = vote;
  process.env.ARW_HOTSPOT_VOTE = vote ? 'on' : 'off';
  const review = {mode:'multi-agent',units,required_coverage:units[2].covers};
  write(runDir,'run.json',JSON.stringify({schema_version:'1.0',kind:'pr-review',phases:{},review,
    identity:{repo:'acme/shop',pr:1,title:'discount',head_sha:repo.head,base_sha:repo.base,checkout:repo.dir}}));
  const context = freezeContext({runDir,checkout:repo.dir,base:repo.base,head:repo.head,review,
    changed:git.changedFiles(repo.dir,repo.base,repo.head),reviewable:[order,'billing/fees.py'],
    patch:git.diffPatch(repo.dir,repo.base,repo.head),inputs:[{id:'evidence-pack',kind:'evidence',content:'# pack\n'}]});
  const entries = Object.entries(titles).map(([unit,title])=>({voter:unit+'/technical',finding:{
    id:unit+'-technical-F1',title,severity:'P2',category:'defect',confidence:'LIKELY',asis:title,tobe:'inclusive',
    impact:'wrong discount',items:[],evidence:[ev],authority:{kind:'inferred',id:'engineering-judgement',source:ev},
    trigger:{given:'total=1000000',when:'discount()',then:'returns 0'},
    verification:{method:'inspected',detail:'checked line 9',evidence:[]},
    fix:{kind:'code_change',asis:ev.quote,tobe:'if (member && total.compareTo(THRESHOLD) >= 0) {',reason:'inclusive threshold'},
  }}));
  const v0 = entries[1].finding;
  v0.evidence = [fees];
  v0.authority.source = fees;
  v0.fix = {...v0.fix,asis:fees.quote,tobe:'if days >= 30:'};
  entries[2].finding.evidence = [ev,fees];
  assert.equal(findingClusters(entries.slice(0,2)).length,2);
  assert.equal(findingClusters(entries.slice(0,vote?4:3)).length,1);
  const started = new Set(), completed = [], both = gate(), firstDone = gate(), secondDone = gate();
  const executor = scriptedExecutor(async p => {
    const target = p.match(/JOB: red-team rebuttal of finding (\w+)-technical/);
    if (target) {
      const id = target[1];
      started.add(id);
      if (started.has('F1') && started.has('V0')) both.release();
      await both.wait;
      if (id !== first) await firstDone.wait;
      completed.push(id);
      if (id === first) firstDone.release();
      else secondDone.release();
      const verdict = fallback && id !== 'T1' ? (id === 'V0' ? 'UNRESOLVED' : 'FINDING_WITHDRAWN') : 'FINDING_STANDS';
      return JSON.stringify({verdict,defense_attempted:'checked upstream caller',reason:'checked the enclosing caller and its reachable branch',evidence:[independent]});
    }
    const unit = p.match(/first-pass packet for unit (\w+)/)[1];
    if (unit === 'T1') await secondDone.wait;
    if (unit === 'T1_vote') await both.wait;
    const f = entries.find(x=>x.voter===unit+'/technical').finding;
    return JSON.stringify({unit_id:unit,role:'technical',summary:'discount',dependency_refs:[],
      coverage:coverageIdsOf(p).map(id=>({id,disposition:'reviewed',note:'checked',evidence:[
        id.includes('fees.py') ? fees : ev]})),
      item_verdicts:[],viewpoint_verdicts:[],impact_verdicts:[],lead_verdicts:[],findings:[f],recommendation:'findings'});
  });
  const val = await runBatch({runDir,executor,workers:4,skipSynthesis:true,maxRebuttalRounds:4});
  assert.equal(val.status,'EXECUTED_PASS',JSON.stringify(val.gaps));
  assert.deepEqual(completed,[first,first==='F1'?'V0':'F1',...(fallback?['T1']:[])]);
  assert.equal(val.clusters.length,1);
  assert.equal(val.clusters[0].members.length,vote?4:3);
  const dir = path.join(runDir,'review','revisions',context.context_id);
  assert.equal(fs.readdirSync(path.join(dir,'rebuttals')).length,completed.length);
  const replay = require('../scripts/quality/w3-replay').replay([historyRoot]);
  assert.deepEqual(replay.evidence_gaps,[]);
  assert.equal(replay.summary.clusters.redundant_started_jobs,1);
  assert.equal(replay.summary.clusters.late_merges,1);
  assert.equal(replay.late_merge_events[0].bridge,'T1-technical');
  assert.equal(replay.jobs.filter(j=>!j.streamed).length,Number(fallback));
  assert.equal(replay.summary.post_w2_fallback,Number(fallback));
  const states = {};
  for (const f of val.findings) {
    states[f.id] = [f.state,f.rebuttal_from];
    assert.equal(f.rebuttal_from, fallback || ['F1','V0'].includes(f.unit_id) ? f.id : 'F1-technical-F1');
    if (!fallback || f.unit_id==='T1') assert.equal(f.state,'stands');
  }
  assert.equal(Object.keys(states).length,vote?4:3);
  return states;
}

test('C3 streaming keeps both answers and stable donor regardless of completion order', {timeout:120000}, async () => {
  assert.deepEqual(await bridgeRun('F1',false,false),await bridgeRun('V0',false,false));
  await bridgeRun('F1',true,false);
});
test('C3 fallback still challenges T1 after withdrawal and unresolved', {timeout:60000}, async () => {
  await bridgeRun('V0',false,true);
});

test('eval cards hash the effective mode before dispatch', async t => {
  t.after(()=>{ delete process.env[key]; });
  const {dir,base,head} = makeRepo();
  write(process.env.ARW_EVAL_DIR,'cases/n4.json',JSON.stringify({id:'n4',repo:dir,base,head,expected:[{id:'E1',path:order,keywords:['threshold']}]}));
  const hashes = [];
  for (const mode of [undefined,'off','on']) {
    if (mode) process.env[key] = mode;
    else delete process.env[key];
    const {card} = await evals.runEval({label:'n4',shouldStop:()=> 'offline',arw:()=>assert.fail('unexpected dispatch')});
    assert.equal(card.redteam_excluded_ranges,mode || 'off');
    hashes.push(card.assurance_controls);
  }
  assert.equal(hashes[0],hashes[1]);
  assert.notEqual(hashes[1],hashes[2]);
});

test('strict validator still exempts tiny files and rejects hidden overlap in mixed files', () => {
  const {validateRebuttal} = require('../src/lib/validate');
  const {sha256Value} = require('../src/lib/util');
  const sources = {context:{context_digest:'a'.repeat(64)},code:p=>Array(p==='tiny'?15:16).fill('Q')};
  const tiny = code('tiny',2), big = code('big',1);
  for (const [ranges,answer,rejected] of [
    [[tiny],[tiny],false], [[big,tiny],[tiny],true], [[big,tiny],[tiny,code('big',3)],false],
    [[tiny,{...big,revision:'base'},{...big,repo:'related'}],[tiny],false],
  ]) {
    const f = {...finding,id:'F1-technical-F1',evidence:ranges};
    const errors = validateRebuttal({schema_version:'1.0',context_digest:sources.context.context_digest,
      role:'red-team',finding_id:f.id,finding_sha256:sha256Value(f),verdict:'FINDING_STANDS',
      reason:'checked caller',defense_attempted:'checked caller',evidence:answer},{sources,finding:f});
    assert.equal(errors.length,Number(rejected),errors.join('\n'));
    if (rejected) {
      const expected = prompts.excludedFindingRanges(f).map(e=>e.path+':'+e.start_line+'-'+e.end_line);
      for (const range of expected) assert.ok(errors[0].includes(range),errors[0]);
    }
  }
});

function history() {
  const run = tmpDir('arw-n4-history-'), review = path.join(run,'cases/c/runs/prs/pr/review');
  const dir = path.join(review,'revisions/one');
  const put = (name,data)=>write(dir,name,JSON.stringify(data));
  put('units.json',{units:[{id:'T1',kind:'technical',roles:['technical']}]});
  put('packets/technical/T1.json',{findings:[{...finding,severity:'P2'}]});
  put('validation.json',{jobs:[{unit_id:'T1',role:'technical',status:'EXECUTED_PASS'}],clusters:[{members:['A']}]});
  put('rebuttals/A.json',{finding_id:'A'});
  const rows = [1,2,3].map(attempt=>({attempt,label:'rebuttal-A',receipt_id:'r'+attempt,
    attempt_dir:'attempts/rebuttal-A-'+attempt,elapsed_ms:100,usage:{input_tokens:50,cached_input_tokens:10}}));
  rows[0].errors = ['invalid JSON'];
  rows[1].errors = ['FINDING_STANDS cannot rely solely','quote not found'];
  rows[2].json_recovery = {validation_passed:true};
  write(dir,rows[2].attempt_dir+'/prompt.txt',render(true,true));
  write(dir,rows[0].attempt_dir+'/prompt.txt',render(false,false));
  write(dir,rows[1].attempt_dir+'/prompt.txt',render(true,true));
  put(rows[1].attempt_dir+'/raw-candidate.txt',{evidence:[code('a.js',10)]});
  write(dir,rows[1].attempt_dir+'/canonicalized.txt','not JSON');
  const save = ()=>put('receipts.json',{'rebuttals/A.json':rows});
  save();
  write(review,'driver.log',['batch start context=one','accepted T1-technical','W3 stream queued rebuttal-A',
    'start rebuttal-A attempt=1','invalid JSON rebuttal-A','start rebuttal-A attempt=2','rejected rebuttal-A:',
    'start rebuttal-A attempt=3','accepted rebuttal-A'].map((line,i)=>new Date(i*1000).toISOString()+' '+line).join('\n'));
  return {run,dir,review,rows,save,put};
}

test('three attempts, recovered answer, missing usage and independent generations', () => {
  const {replay,parseArgs,reason} = require('../scripts/quality/w3-replay');
  const {run,rows,save,put} = history();
  const second = history().run;
  const args = parseArgs(['--strict','--run',run,'--format','json','--run',second]);
  assert.equal(args.strict,true);
  assert.equal(args.format,'json');
  assert.equal(parseArgs([]).runs.length,3);
  assert.throws(()=>parseArgs(['--format','csv']));
  assert.throws(()=>replay([run,run]));
  assert.equal(replay(args.runs).summary.attempts,6);
  const report = replay([run]);
  assert.deepEqual(report.evidence_gaps,[]);
  assert.deepEqual(report.summary.reasons,{INVALID_JSON:1,STANDS_OVERLAP:1});
  assert.equal(report.summary.retry_uncached_input,80);
  assert.equal(report.summary.retry_wall_ms,2000);
  assert.equal(report.summary.successful_recoveries,1);
  assert.equal(report.summary.overlap.hidden_only,1);
  assert.equal(reason('FINDING_WITHDRAWN requires substantive counter-evidence'),'WITHDRAWN_COUNTER_EVIDENCE');
  assert.equal(reason('GATES mismatch'),'GATES_MISMATCH');
  delete rows[1].usage;
  save();
  const missing = replay([run]);
  assert.equal(missing.summary.retry_uncached_input,null);
  assert.equal(missing.summary.retries_with_usage,1);
  assert.match(missing.evidence_gaps[0].reason,/usage/);
  rows[2].execution_generation = 2;
  save();
  assert.equal(replay([run]).summary.retries,1);
  put('validation.json',{jobs:[],clusters:[{members:['wrong']}]});
  assert.ok(replay([run]).evidence_gaps.some(g=>g.reason.includes('mismatch')));
});

test('reports are exclusive and never modify input, including junctions and traversal', t => {
  const {replay,writeReports} = require('../scripts/quality/w3-replay');
  const {run,dir,rows,save} = history();
  const out = tmpDir('arw-n4-output-');
  const snapshot = ()=>fs.readdirSync(run,{recursive:true}).sort().map(name=>{
    const file = path.join(run,name);
    return [name,fs.statSync(file).isFile()?fs.readFileSync(file,'hex'):null];
  });
  const before = snapshot();
  const report = replay([run]);
  for (const target of [run,dir,path.join(run,'new'),path.join(out,'..',path.basename(run),'deep')])
    assert.throws(()=>writeReports(target,[run],report),/Protected/);
  writeReports(out,[run],report);
  assert.throws(()=>writeReports(out,[run],report),/overwrite/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out,'w3-replay.json'))).summary,report.summary);
  assert.match(fs.readFileSync(path.join(out,'w3-replay.md'),'utf8'),/B_ONLY/);
  const link = path.join(out,'junction');
  try { fs.symlinkSync(run,link,process.platform==='win32'?'junction':'dir'); }
  catch (err) { if (err.code!=='EPERM') throw err; t.diagnostic('Junction creation denied'); }
  if (fs.existsSync(link)) assert.throws(()=>writeReports(path.join(link,'new'),[run],report),/Protected/);
  assert.deepEqual(snapshot(),before);
  rows[1].attempt_dir = 'attempts/rebuttal-A-2/../../../escape';
  save();
  assert.ok(replay([run]).evidence_gaps.some(g=>g.reason.includes('outside input')));
});

test('S4-A boundaries: inclusive edges, 15 vs 16 lines, base/related, WITHDRAWN and END_SLACK bypass', () => {
  const {validateRebuttal, canonicalizeCandidate} = require('../src/lib/validate');
  const {sha256Value} = require('../src/lib/util');
  const lines16 = Array.from({length: 16}, (_, i) => `const line_${i + 1} = value_${i + 1};`);
  const lines15 = lines16.slice(0, 15);
  const sources = {
    context: {context_digest: 'b'.repeat(64)},
    relatedNames: () => ['related'],
    code: (p, rev, repo) => {
      if (repo === 'related') return lines16;
      if (repo) return null;
      if (rev === 'base') return lines16;
      if (p === 'f15.js') return lines15;
      if (p === 'f16.js') return lines16;
      return null;
    },
  };
  const evAt = (p, s, e = s, extra = {}) => ({kind: 'code', path: p, start_line: s, end_line: e, quote: lines16.slice(s - 1, e).join('\n'), ...extra});
  const check = (f, verdict, evidence, reason = 'verified caller path and checked surrounding guard') => {
    const cand = {
      schema_version: '1.0', context_digest: sources.context.context_digest,
      role: 'red-team', finding_id: f.id, finding_sha256: sha256Value(f),
      verdict, reason, defense_attempted: 'checked caller', evidence,
    };
    canonicalizeCandidate(cand, sources, 'rebuttal');
    return validateRebuttal(cand, {sources, finding: f});
  };

  // Inclusive edges (12-15, 8-10 rejected) vs adjacent non-overlap (13-15, 7-9 accepted) on 16-line file.
  const f16 = {...finding, id: 'F1-technical-F1', evidence: [evAt('f16.js', 10, 12)]};
  assert.ok(check(f16, 'FINDING_STANDS', [evAt('f16.js', 12, 15)]).some((e) => /excluded range/.test(e)));
  assert.ok(check(f16, 'FINDING_STANDS', [evAt('f16.js', 8, 10)]).some((e) => /excluded range/.test(e)));
  assert.deepEqual(check(f16, 'FINDING_STANDS', [evAt('f16.js', 13, 15)]), []);
  assert.deepEqual(check(f16, 'FINDING_STANDS', [evAt('f16.js', 7, 9)]), []);

  // Isolated 15-line vs 16-line boundary pair.
  const f15 = {...finding, id: 'F1-technical-F1', evidence: [evAt('f15.js', 10, 12)]};
  assert.deepEqual(check(f15, 'FINDING_STANDS', [evAt('f15.js', 10, 12)]), []);
  assert.ok(check(f16, 'FINDING_STANDS', [evAt('f16.js', 10, 12)]).some((e) => /excluded range/.test(e)));

  // END_SLACK bypass regression: quote joined across excluded lines 10-11 declared at 9-9 MUST be rejected.
  const slackBypass = {kind: 'code', path: 'f16.js', start_line: 9, end_line: 9, quote: `${lines16[9]} ${lines16[10]}`};
  assert.ok(check(f16, 'FINDING_STANDS', [slackBypass]).some((e) => /excluded range/.test(e)),
    'END_SLACK quote matching inside excluded lines 10-11 must not count as independent');
  // Legitimate END_SLACK quote wholly outside 10-12 (declared 4-4 matching lines 4-5) stays accepted.
  const slackLegit = {kind: 'code', path: 'f16.js', start_line: 4, end_line: 4, quote: `${lines16[3]} ${lines16[4]}`};
  assert.deepEqual(check(f16, 'FINDING_STANDS', [slackLegit]), []);
  // Symmetric finding-side END_SLACK bypass: finding declares 9-9 with quote spanning 10-11, rebuttal cites 10-11 -> MUST be rejected.
  const fSlackFinding = {...finding, id: 'F1-technical-F1', evidence: [slackBypass]};
  assert.ok(check(fSlackFinding, 'FINDING_STANDS', [evAt('f16.js', 10, 11)]).some((e) => /excluded range/.test(e)),
    'finding-side END_SLACK span must also exclude its effective lines 10-11');

  // Valid base / related-repo quotes satisfy independence; invalid related-repo quote is rejected and cannot mask overlap.
  assert.deepEqual(check(f16, 'FINDING_STANDS', [evAt('f16.js', 10, 12), evAt('f16.js', 10, 12, {revision: 'base'})]), []);
  assert.deepEqual(check(f16, 'FINDING_STANDS', [evAt('f16.js', 10, 12), evAt('f16.js', 10, 12, {repo: 'related'})]), []);
  const badRepoErrs = check(f16, 'FINDING_STANDS', [evAt('f16.js', 10, 12), evAt('other-svc.js', 10, 12, {repo: 'unknown'})]);
  assert.ok(badRepoErrs.some((e) => /not a related repository/.test(e)));
  assert.ok(badRepoErrs.some((e) => /excluded range/.test(e)), 'invalid related-repo quote must not mask overlap');

  // WITHDRAWN boundaries: 19 vs 20 non-whitespace chars, overlap without guard vs guard vs independent, invalid guard quote.
  const f16Guard = {...f16};
  const guardLine = {kind: 'code', path: 'f16.js', start_line: 10, end_line: 10, quote: lines16[9]};
  assert.ok(check(f16Guard, 'FINDING_WITHDRAWN', [guardLine], 'a'.repeat(20)).some((e) => /substantive counter-evidence/.test(e)));
  assert.ok(check(f16Guard, 'FINDING_WITHDRAWN', [evAt('f16.js', 13, 13)], '   ' + 'a'.repeat(19) + '   ').some((e) => /substantive counter-evidence/.test(e)));
  assert.deepEqual(check(f16Guard, 'FINDING_WITHDRAWN', [evAt('f16.js', 13, 13)], ' ' + 'a'.repeat(20) + ' '), []);
  const invalidGuard = {kind: 'code', path: 'f16.js', start_line: 10, end_line: 10, quote: 'if (fabricatedGuard) return;'};
  assert.ok(check(f16Guard, 'FINDING_WITHDRAWN', [invalidGuard], 'a'.repeat(25)).some((e) => /substantive counter-evidence/.test(e)));

  // Deterministic canonical dedup/sort for duplicate, unsorted and nested ranges.
  const messy = {evidence: [code('b.js', 5, 9), code('a.js', 10, 15), code('a.js', 10, 12), code('a.js', 10, 15), code('a.js', 2, 4)]};
  assert.deepEqual(
    prompts.excludedFindingRanges(messy).map((r) => `${r.path}:${r.start_line}-${r.end_line}`),
    ['a.js:2-4', 'a.js:10-12', 'a.js:10-15', 'b.js:5-9']
  );
});

test('S4-A freeze detects drift on both ARW_REDTEAM_STRICT and ARW_REDTEAM_EXCLUDED_RANGES', (t) => {
  const {verifyContext} = require('../src/lib/freeze');
  const oldStrict = process.env.ARW_REDTEAM_STRICT;
  const oldExcl = process.env.ARW_REDTEAM_EXCLUDED_RANGES;
  t.after(() => {
    if (oldStrict === undefined) delete process.env.ARW_REDTEAM_STRICT; else process.env.ARW_REDTEAM_STRICT = oldStrict;
    if (oldExcl === undefined) delete process.env.ARW_REDTEAM_EXCLUDED_RANGES; else process.env.ARW_REDTEAM_EXCLUDED_RANGES = oldExcl;
  });
  const repo = makeRepo();
  const runDir = tmpDir('arw-s4a-drift-');
  const review = {mode: 'multi-agent', units: [], required_coverage: []};
  write(runDir, 'run.json', JSON.stringify({schema_version: '1.0', kind: 'pr-review', review}));
  process.env.ARW_REDTEAM_STRICT = 'on';
  process.env.ARW_REDTEAM_EXCLUDED_RANGES = 'on';
  const ctx = freezeContext({
    runDir, checkout: repo.dir, base: repo.base, head: repo.head, review,
    changed: git.changedFiles(repo.dir, repo.base, repo.head), reviewable: [order],
    patch: git.diffPatch(repo.dir, repo.base, repo.head), inputs: [],
  });
  assert.deepEqual(verifyContext(runDir, ctx), []);

  // Toggling ARW_REDTEAM_STRICT after freeze must trigger drift.
  process.env.ARW_REDTEAM_STRICT = 'off';
  assert.ok(verifyContext(runDir, ctx).some((d) => /execution/i.test(d)), 'toggling ARW_REDTEAM_STRICT must trigger drift');

  // Restoring strict and toggling ARW_REDTEAM_EXCLUDED_RANGES must also trigger drift.
  process.env.ARW_REDTEAM_STRICT = 'on';
  process.env.ARW_REDTEAM_EXCLUDED_RANGES = 'off';
  assert.ok(verifyContext(runDir, ctx).some((d) => /execution/i.test(d)), 'toggling ARW_REDTEAM_EXCLUDED_RANGES must trigger drift');

  // Eval resume must also refuse mixed ARW_REDTEAM_STRICT modes.
  process.env.ARW_REDTEAM_EXCLUDED_RANGES = 'off';
  process.env.ARW_REDTEAM_STRICT = 'off';
  write(process.env.ARW_EVAL_DIR, 'runs/prior-strict/scorecard.json', JSON.stringify({redteam_excluded_ranges: 'off', redteam_strict: 'on'}));
  return assert.rejects(evals.resumeEval('prior-strict'), /ARW_REDTEAM_STRICT/);
});
