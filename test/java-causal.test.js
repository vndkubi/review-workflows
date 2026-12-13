'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ast = require('../src/lib/java-ast');
const business = require('../src/lib/java-business');
const flags = require('../src/lib/java-capabilities');
const matrix = require('../scripts/java-review-matrix');
const fast = require('../scripts/java-fast-causal');

// Seen on appsmithorg/appsmith#39971: F1 discounted the write because the hook was empty.
test('fast-write isolates the mutation failure question from causal extraction',()=>{
  const [a,b] = matrix.cells('fast-write');
  const unit = {java_review:{ids:[],links:[],causal:[{symbol:'buffer',guards:[]}]}};
  const baseline = business.prompt(unit,a.env);
  const candidate = business.prompt(unit,b.env);
  assert.match(candidate,/failure at the write itself/);
  assert.equal(baseline,business.prompt(unit,matrix.cells('fast-causal')[1].env));
  assert.equal(candidate.split('\n').filter(l=>!l.includes('failure at the write itself')).join('\n'),baseline);
  assert.match(candidate,/error propagation/);
  assert.doesNotMatch(candidate,/appsmith|newlyAddedActions|ArrayIndexOutOfBoundsException/i);
  assert.equal(business.prompt({java_review:{ids:[],links:[]}},b.env),
    business.prompt({java_review:{ids:[],links:[]}},a.env));
  assert.deepEqual(Object.keys(b.env).filter(k=>a.env[k]!==b.env[k]),['ARW_JAVA_WRITE_FAILURE']);
  assert.equal(flags.features(a.env).causal,true);
  assert.equal(flags.features(b.env).causal,true);
  assert.equal(flags.settings(b.env).ARW_JAVA_WRITE_FAILURE,'on');
  assert.throws(()=>flags.features({...b.env,ARW_JAVA_CAUSAL_TRACE:'off'}),/CAUSAL_TRACE/);
});

function score(found) {
  return {complete:true,status:'EXECUTED_PASS',verification_gaps:0,
    evidence:{final:{fabricated:0,unchecked:0}},wall_ms:1000,cost:{input_tokens:1000},
    details:{expected:[{id:'E1',found,by:found?['F']:[]}],findings:found?[{id:'F'}]:[]}};
}

test('a label match alone cannot open the clean run',()=>{
  const a = score(false), b = score(true);
  const review = {B:{F:{value:'tp',root:'E1',reason:'Verified callback write and effect'}}};
  assert.equal(fast.verdict(a,b,false),'PENDING_REVIEW');
  assert.equal(fast.verdict(a,b,false,review),'TARGET_VERIFIED');
  assert.equal(fast.verdict(a,a,false),'NO_MEASURED_GAIN');
  assert.equal(fast.verdict(b,b,false),'NO_MEASURED_GAIN');
  assert.equal(fast.verdict(b,a,false),'REGRESSION');
  assert.equal(fast.verdict(a,{...b,complete:false},false),'INCONCLUSIVE');
  assert.equal(fast.verdict(a,{...b,verification_gaps:1},false),'REGRESSION');
  assert.equal(fast.verdict(a,{...b,evidence:{final:{fabricated:1,unchecked:0}}},false),'REGRESSION');
  assert.equal(fast.verdict(a,{...b,wall_ms:1201},false),'OVER_BUDGET');
  assert.equal(fast.verdict(a,{...b,cost:{input_tokens:1151}},false),'OVER_BUDGET');
  assert.equal(fast.verdict(a,a,true),'FAST_PILOT_PASSED');
  assert.equal(fast.verdict(a,b,true),'PENDING_REVIEW');
  assert.equal(fast.verdict(a,b,true,{B:{F:{value:'fp',reason:'safe'}}}),'REGRESSION');
});

test('fast pilot rejects feature, tool, case and effort drift',()=>{
  const ev = require('../src/lib/eval');
  const cell = matrix.cells('fast-causal')[0], c = {id:'case'};
  const env = {...process.env,...cell.env};
  const java = flags.settings(env);
  const card = {label:'test-A',tool_sha256:'abc',corpus_sha256:ev.corpusDigest([c]),
    executor:'codex',config:cell.config,model:env.CODEX_MODEL,judge_model:env.CODEX_MODEL,
    effort:'max',repeat:1,planned_cases:[c.id],java_features:java,
    config_sha256:ev.configDigest(ev.resolveConfigFlags(cell.config),java,[c],env)};
  const check = patch=>fast.checkCell(ev,{...card,...patch},cell,c,'abc','test');
  check({});
  for (const patch of [{tool_sha256:'def'},{planned_cases:['other']},{effort:'low'},
    {java_features:{...java,ARW_JAVA_CAUSAL_TRACE:'on'}},{config_sha256:'changed'}])
    assert.throws(()=>check(patch),/fingerprint/);
});

test('a passing target needs an actual trace, identical patches and a judgement bound to the pair', t=>{
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'fast-report-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const ev = {evalDir:()=>dir};
  const c = {id:'example',base:'base',head:'head',expected:[{id:'E1',path:'File.java'}]};
  const labels = require('../src/lib/util').sha256(JSON.stringify([c.expected,c.not_expected,c.clean]));
  const cards = ['A','B'].map(id=>{
    const review = path.join(dir,'runs',id,'case','review');
    const rev = path.join(review,'revisions','ctx');
    fs.mkdirSync(path.join(rev,'packets','technical'),{recursive:true});
    const findings = id==='A'?[]:[{id:'F',role:'technical',unit_id:'T1'}];
    const write = (file,data)=>fs.writeFileSync(file,JSON.stringify(data));
    write(path.join(review,'context.json'),{context_id:'ctx'});
    write(path.join(rev,'validation.json'),{complete:true,status:'EXECUTED_PASS',jobs:[],findings});
    write(path.join(rev,'packets','technical','T1.json'),{findings});
    write(path.join(rev,'units.json'),{units:[]});
    return {id,finished_at:'done',cases:[{...score(id==='B'),id:c.id,run_dir:'case',
      inputs:{base:c.base,head:c.head,diff_sha256:'same',labels_sha256:labels}}]};
  });
  const report = (answers={})=>fast.report(ev,c,cards,false,answers);
  assert.equal(report().decision,'INCONCLUSIVE');
  const causal = [{file:'File.java',declaration:2,mutation:4,consumer:6}];
  fs.writeFileSync(path.join(dir,'runs','B','case','review','revisions','ctx','units.json'),
    JSON.stringify({units:[{java_review:{causal}}]}));
  const answers = {[report().key]:{B:{F:{value:'tp',root:'E1',reason:'verified'}}}};
  assert.equal(report(answers).decision,'TARGET_VERIFIED');
  cards[1].cases[0].wall_ms++;
  assert.equal(report(answers).decision,'PENDING_REVIEW');
  cards[1].cases[0].inputs.diff_sha256='other';
  assert.equal(report().decision,'INCONCLUSIVE');
  cards[1].cases[0].inputs.diff_sha256='same';
  const [a,b] = matrix.cells('fast-write');
  cards[0].java_features = flags.settings(a.env);
  cards[1].java_features = flags.settings(b.env);
  assert.ok(report().missing.includes('Causal inputs differ'));
  fs.writeFileSync(path.join(dir,'runs','A','case','review','revisions','ctx','units.json'),
    JSON.stringify({units:[{java_review:{causal}}]}));
  assert.deepEqual(report().missing,[]);
  assert.equal(report().decision,'PENDING_REVIEW');

  c.expected[0].lines=[2,2];
  const hCells=matrix.cells('fast-hypothesis');
  for (const [i,card] of cards.entries()) {
    card.java_features=flags.settings(hCells[i].env);
    card.cases[0].inputs.labels_sha256=require('../src/lib/util').sha256(JSON.stringify([c.expected,c.not_expected,c.clean]));
    const file=path.join(dir,'runs',card.id,'case','review','revisions','ctx','units.json');
    const unit={id:'T1'};
    if (i) unit.obligations=[{id:'H01-a',rule:'H01',path:'File.java',related:[['File.java',2]]}];
    fs.writeFileSync(file,JSON.stringify({units:[unit]}));
  }
  const val=path.join(dir,'runs','B','case','review','revisions','ctx','validation.json');
  const validation=JSON.parse(fs.readFileSync(val,'utf8'));
  validation.hypotheses=[{id:'H01-a',rule:'H01',verdict:'refuted',finding_ids:[]}];
  fs.writeFileSync(val,JSON.stringify(validation));
  assert.equal(report().decision,'INCONCLUSIVE','a rescue in another packet does not prove H01');
  validation.hypotheses[0]={id:'H01-a',rule:'H01',verdict:'supported',finding_ids:['F']};
  fs.writeFileSync(val,JSON.stringify(validation));
  assert.equal(report().decision,'PENDING_REVIEW');
  assert.equal(report({[report().key]:{B:{F:{value:'tp',root:'E1',reason:'verified'}}}}).decision,'TARGET_VERIFIED');
});

// Seen on appsmithorg/appsmith#39971: separate ordering hints missed the shared list.
test('javac links a captured local to its callback write, enclosing operator and consumer', t => {
  if (!ast.enabled()) return t.skip('JDK 11+ required');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'causal-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file = 'Example.java';
  fs.writeFileSync(path.join(dir,file), `import java.util.*;
class Example {
  void run() {
    List<String> names = new ArrayList<>();
    stream.flatMap(x -> other.doOnNext(names::add));
    consume(names);
  }
  void second() {
    List<String> names = Collections.synchronizedList(new ArrayList<>());
    stream.concatMap(x -> other.doOnNext(y -> names.add(y)));
    consume(names);
  }
  void third() {
    List<String> changed = new ArrayList<>();
    stream.flatMap(x -> other.doOnNext(changed::add), 1);
  }
  void unrelated() {
    List<String> a = new ArrayList<>(), b = new ArrayList<>();
    a.add("one");
    stream.flatMap(x -> other.doOnNext(b::add));
    consume(a);
  }
}`);
  const env = {...process.env, ARW_RUNS_DIR:dir, ARW_JAVA_CAPABILITIES:'on', ARW_JAVA_CAUSAL_TRACE:'on'};
  const graph = ast.javaCallGraph(dir,[file],{env});
  assert.equal(graph.error,undefined);
  assert.ok(graph.causal?.length, 'missing causal AST events');
  const trace = require('../src/lib/java-causal').trace;
  const rows = trace(graph,[file],new Set());
  assert.deepEqual(rows.map(r=>[r.symbol,r.declaration,r.operator,r.mutation,r.consumer,r.guards]),[
    ['names',4,'flatMap',5,6,[]],
    ['names',9,'concatMap',10,11,['synchronizedList','concatMap']],
    ['changed',14,'flatMap',15,null,['concurrency=1']],
    ['b',18,'flatMap',20,null,[]],
  ]);
  assert.deepEqual(trace(ast.javaCallGraph(dir,[file],{env}),[file],new Set()),rows);
  assert.equal(ast.javaCallGraph(dir,[file],{env:{...env,ARW_JAVA_CAUSAL_TRACE:'off'}}).causal,undefined);
  const gaps = new Set();
  assert.deepEqual(trace(null,[file],gaps),[]);
  assert.ok(gaps.size);
  assert.deepEqual(trace({...graph,parseErrors:[{file}]},[file],gaps),[]);
  const units = [{covers:['file:'+file]},{covers:['file:Other.java']}];
  business.attach(units,{checks:[],edges:[],causal:rows});
  assert.match(business.prompt(units[0]), /Causal candidates/);
  assert.equal(business.prompt(units[1]),'');
});

test('fast pilot varies only causal trace and requires business checks',()=>{
  assert.throws(()=>flags.features({ARW_JAVA_BUSINESS_CHECKS:'off',ARW_JAVA_CAUSAL_TRACE:'on'}),/BUSINESS/);
  const [a,b] = matrix.cells('fast-causal');
  assert.deepEqual(Object.keys(b.env).filter(k=>a.env[k]!==b.env[k]),['ARW_JAVA_CAUSAL_TRACE']);
  assert.equal(flags.features(a.env).causal,false);
  assert.equal(flags.features(b.env).causal,true);
});
