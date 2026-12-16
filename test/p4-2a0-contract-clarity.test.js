'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {tmpDir} = require('./helpers');
process.env.ARW_RUNS_DIR = tmpDir('arw-clarity-');
process.env.ARW_EVAL_DIR = tmpDir('arw-clarity-eval-');
const graph = require('../src/lib/evidence-graph');
const format = require('../src/lib/evidence-format');
const {executionManifest} = require('../src/lib/freeze');
const {configDigest,resumeEval} = require('../src/lib/eval');
const {hash} = require('../scripts/lean/artifacts');
const key = 'ARW_EVIDENCE_CONTRACT_CLARITY';
delete process.env[key];
const unit = {evidence_contract:{mode:'required',refs:[{id:'EG-1',path:'x.js',line:3}]}};

test('npm exposes the fast suite', () => {
  assert.equal(require('../package.json').scripts['test:fast'],'node scripts/test.js --fast');
});
test('off preserves pre-M2 prompt bytes for both ID formats', () => {
  const hashes = ['d318cde462a232cc4a443fa6557b80af0e2a6792dbd8c9a2f4e958d8444c78fa',
    'bd4007a10597fedb09097c2fdf83d5e15457e70cd694fe2afbc56b66b47b160c'];
  for (const index of [false,true]) for (const clarity of [undefined,'off'])
    assert.equal(hash(graph.prompt(unit,{index,clarity})),hashes[Number(index)]);
});
test('mode fails closed and separates execution, eval and resume', async t => {
  t.after(()=>{ delete process.env[key]; });
  assert.equal(graph.contractClarityMode({}),'off');
  for (const v of ['','off','2a0']) assert.equal(graph.contractClarityMode({[key]:v}),v||'off');
  assert.throws(()=>graph.contractClarityMode({[key]:'2ao'}),/ARW_EVIDENCE_CONTRACT_CLARITY/);
  const digests = ['off','2a0'].map(v=>{
    process.env[key] = v;
    assert.equal(executionManifest().evidence_contract_clarity,v);
    assert.equal(graph.prompt(unit),graph.prompt(unit,{clarity:v}));
    return configDigest(null,{},[]);
  });
  assert.notEqual(...digests);
  const dir = path.join(process.env.ARW_EVAL_DIR,'runs','prior');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'scorecard.json'),'{"evidence_contract_clarity":"off"}');
  await assert.rejects(resumeEval('prior'),/ARW_EVIDENCE_CONTRACT_CLARITY/);
});
test('2a0 separates quotes, static IDs and prose', () => {
  for (const index of [false,true]) {
    const text = graph.prompt(unit,{index,clarity:'2a0'});
    assert.match(text,/sources\[\].*role:"counter".*even when no/i);
    assert.match(text,/supports\[\].*counter_evidence\[\].*only.*overlap/i);
    assert.match(text,/never.*prose.*verification\.detail/i);
    assert.match(text,/UNAVAILABLE.*limitations/);
    assert.equal(text.includes('@0'),index);
  }
});
test('zero-candidate repair preserves counter quotes and measures against the same arm', () => {
  const p = '/findings/0/evidence_links';
  const target = {missing:[],paths:[p],evidence:[{path:p,finding_id:'F',zero_candidate:true,candidates:[]}],
    packet:{findings:[{id:'F',evidence:[{}]}]}};
  const opts = {clarity:'2a0'};
  assert.match(format.repair(target,unit,false,opts),/Preserve.*sources\[\].*role:"counter"/);
  assert.equal(opts.repairGraph.original_bytes,Buffer.byteLength(graph.prompt(unit,{clarity:'2a0'})));
});
test('full targeted repair retains counter sources even without compact formatting', t => {
  const {instructions} = require('../src/lib/packet-completion');
  const target = {paths:[],missing:[],evidence:[{zero_candidate:true}]};
  t.after(()=>{ delete process.env[key]; });
  const before = instructions(target);
  process.env[key] = 'off';
  assert.equal(instructions(target),before);
  process.env[key] = '2a0';
  assert.match(instructions(target),/Preserve.*sources\[\].*role:"counter"/);
});
test('zero candidates allow counter quotes but both validators reject prose and unknown IDs', () => {
  const {replay} = require('../scripts/quality/as10-audit');
  assert.deepEqual(replay(),{candidates:0,graph:[],packet:[]});
  for (const field of ['supports','counter_evidence']) for (const value of ['A prose sentence.','EG-404']) {
    const result = replay({[field]:[value]});
    for (const errors of [result.graph,result.packet]) assert.match(errors.join(),/UNKNOWN_EVIDENCE_ID/);
  }
});

function fixture(dir,counter,invalid) {
  function put(file,data) {
    const dest = path.join(dir,file);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.writeFileSync(dest,JSON.stringify(data));
  }
  const ctx = {context_id:'ctx',context_digest:'abc'};
  const rev = 'case/review/revisions/ctx/';
  const file = 'packets/technical/T1.json';
  const f = {id:'F',evidence:[{kind:'code',path:'x.js',start_line:1,end_line:1}],
    evidence_links:{sources:[{evidence_index:0,role:counter?'counter':'trigger'}],supports:[],counter_evidence:[],
      graph_status:'UNAVAILABLE',limitations:['No node here']}};
  const packet = {...ctx,unit_id:'T1',role:'technical',findings:[f]};
  put('scorecard.json',{id:path.basename(dir),cases:[{id:'case',run_dir:'case',details:{findings:[{id:'F'}]}}]});
  put('case/review/context.json',ctx);
  put(rev+'validation.json',{...ctx,jobs:[{unit_id:'T1',role:'technical',status:'EXECUTED_PASS'}]});
  put(rev+'units.json',{units:[{...unit,id:'T1'}]});
  put(rev+file,packet);
  const receipt = {attempt:1,attempt_dir:'attempts/a',at:'2026-01-01T00:00:01Z',elapsed_ms:100,usage:{input_tokens:20,cached_input_tokens:5},validation_errors:0};
  const rows = [receipt];
  if (invalid) {
    rows.push({...receipt,attempt:2,attempt_dir:'attempts/b'});
    f.evidence_links.supports = ['A sentence about the guard.','C1','x.js:2','?'];
    const errors = graph.validate(f,unit).map(e=>'$.findings[0].evidence_links: '+e);
    receipt.validation_errors = errors.length;
    put(rev+'attempts/a/diagnostics.json',errors);
  }
  put(rev+'attempts/a/draft.json',packet);
  put(rev+'receipts.json',{[file]:rows});
}
test('audit separates stages, counts retries once, fails closed and protects both inputs', () => {
  const {main,buildReport} = require('../scripts/quality/as10-audit');
  const root = tmpDir('arw-as10-');
  const [a,b,out,json] = ['a','b','r.md','r.json'].map(x=>path.join(root,x));
  fixture(a,true,true);
  fixture(b,false,false);
  const args = ['--b1',a,'--b2',b,'--out',out,'--json',json];
  main(args);
  const r = JSON.parse(fs.readFileSync(json));
  assert.equal(r.verdict,'GO');
  assert.deepEqual(r.b1.errors.types,{english_prose:1,file_or_symbol_ref:1,invented_id:1,other:1});
  assert.equal(r.b1.impact.affected,1);
  assert.equal(r.b1.impact.mixed,1);
  assert.equal(r.b1.impact.wall_ms,100);
  assert.deepEqual(r.b1.retention,{draftCounters:1,acceptedCounters:1,visibleCounters:1});
  assert.equal(r.b1.impact.uncached,15);
  assert.equal(r.b1.attempt1.zero.counter,1);
  assert.equal(r.b2.visible.zero.counter,0);
  assert.throws(()=>main(args),/already exists/);
  for (const dir of [a,b]) assert.throws(()=>main([...args.slice(0,4),'--out',path.join(dir,'new')]),/inside run/);
  const score = path.join(b,'scorecard.json');
  const card = JSON.parse(fs.readFileSync(score));
  card.cases[0].inputs = {head:'different'};
  fs.writeFileSync(score,JSON.stringify(card));
  assert.throws(()=>buildReport(a,b),/Different case/);
  fixture(b,false,false);
  fixture(a,true,false);
  assert.equal(buildReport(a,b).verdict,'NO-GO');
  fs.unlinkSync(path.join(a,'case/review/revisions/ctx/attempts/a/draft.json'));
  assert.throws(()=>buildReport(a,b),/draft/);
});
