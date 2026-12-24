'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {tmpDir,makeRepo,write,sh} = require('./helpers');
const git = require('../src/lib/git');
const {freezeContext} = require('../src/lib/freeze');
const {buildUnitDossier,packetPrompt,rebuttalPrompt} = require('../src/lib/prompts');

test('auto isolates a flagged graph before rendering, retaining safe refs and keeping the frozen mode', async t=>{
  const payment=require('../src/lib/payment-data');
  const previous=process.env.ARW_PAYMENT_DATA;
  t.after(()=>{if(previous===undefined)delete process.env.ARW_PAYMENT_DATA;else process.env.ARW_PAYMENT_DATA=previous;});
  process.env.ARW_PAYMENT_DATA='auto';
  const {dir,base,head}=makeRepo(),runDir=tmpDir();
  const safe={id:'EG-first'},flagged={id:'EG-second',program_id:'acb'+'1'.repeat(13)};
  const unit={id:'T1',kind:'technical',roles:['technical'],covers:['file:billing/fees.py'],depends_on:[]};
  const context=freezeContext({runDir,checkout:dir,head,base,patch:git.diffPatch(dir,base,head),
    review:{units:[unit]},changed:git.changedFiles(dir,base,head),reviewable:['billing/fees.py'],inputs:[]});
  await Promise.all([[safe,flagged],[safe]].map(refs=>payment.withPaymentJob(refs,async()=>{
    await Promise.resolve();
    const prompt=packetPrompt(runDir,context,{unit:{...unit,evidence_contract:{mode:'required',refs}},
      role:'technical',dependencyRefs:[],packetPaths:[]});
    const isolated=refs.length===2;
    assert.equal(payment.restricted(),false);
    assert.equal(prompt.includes('SOURCE ONLY'),isolated);
    assert.equal(prompt.includes('withheld by the payment filter'),isolated);
    const request=payment.paymentRequest({prompt});
    assert.match(request.prompt,/EG-first/);
    assert.doesNotMatch(request.prompt,/EG-second|1{13}/);
    assert.equal(Boolean(request.promptOnly),isolated);
    assert.equal(Boolean(payment.paymentRequest({prompt:'repair'}).promptOnly),isolated);
  })));
  assert.ok(!payment.paymentRequest({prompt:'independent'}).promptOnly);
});

test('restricted graph withholds entire flagged rows without renumbering other aliases',()=>{
  const graph=require('../src/lib/evidence-graph');
  const refs=[{id:'EG-first'},{id:'EG-blocked',program_id:'acb'+'1'.repeat(13)},
    {id:'EG-secret',path:'cvv=000'},{id:'EG-last'}];
  const before=structuredClone(refs);
  const render=(rows,opts)=>graph.prompt({evidence_contract:{mode:'required',refs:rows}},opts);
  assert.match(render(refs,{}),/EG-blocked/);
  for(const extra of [{},{compact:true},{linkReply:true},{clarity:'2a0'}]){
    const s=render(refs,{...extra,index:true,sourceOnlyReview:true});
    assert.match(s,/2 graph references withheld/);
    assert.match(s,/EG-first/);
    assert.match(s,/EG-last/);
    assert.match(s,/"@3"/);
    assert.doesNotMatch(s,/"@1"|"@2"|EG-blocked|EG-secret|cvv=000|1{13}/);
  }
  const empty=render(refs.slice(1,3),{sourceOnlyReview:true});
  assert.match(empty,/No graph IDs are available/);
  assert.match(empty,/2 graph references withheld/);
  assert.deepEqual(refs,before);
});

test('restricted review and rebuttal include filtered references and tests at frozen head', () => {
  const {dir}=makeRepo(), runDir=tmpDir();
  const source='lib/Thing.java', ref='lib/Wiring.java', check='test/ThingTest.java';
  const inputs = {
    [source]:'class Thing { int n=1; }\n// cvv=000 BASE_PRIVATE',
    [ref]:'class Wiring { Thing instance = new Thing(); }',
    [check]:'class ThingTest { void exercise() { runAssertions(); } }',
    'lib/Sensitive.java':'class Sensitive { Thing privateUse; }\n'+'// cvv=000\n'.padStart(350,'\n'),
    'lib/Other.java':'class Other { Thing unrelated; }',
    'lib/Hidden.java':'class Hidden { Thing withSecret; }\n// ghp_'+'a'.repeat(40),
    'lib/Other.txt':'Thing textOnly',
  };
  for (const [file,body] of Object.entries(inputs)) write(dir,file,body+'\n');
  sh(dir,['add','--',...Object.keys(inputs)]);
  sh(dir,['commit','-qm','Fixture base']);
  const base=sh(dir,['rev-parse','HEAD']);
  write(dir,source,'class Thing { int n=2; }\n');
  sh(dir,['commit','-qam','Fixture head']);
  const head=sh(dir,['rev-parse','HEAD']);
  const unit={id:'T1',kind:'technical',roles:['technical'],covers:['file:'+source],depends_on:[]};
  const data={source_references:[
    {name:'Thing',declared_in:[source],referenced_in:[source,ref,'lib/Sensitive.java','lib/Hidden.java','lib/Other.txt']},
    {name:'Other',declared_in:['lib/Other.java'],referenced_in:['lib/Other.java']}
  ],tests:{sources:[{source,tests:[{path:check}]}]}};
  const context=freezeContext({runDir,checkout:dir,head,base,patch:git.diffPatch(dir,base,head),
    review:{units:[unit]},changed:git.changedFiles(dir,base,head),reviewable:[source],
    inputs:[{id:'static',kind:'evidence',content:JSON.stringify(data)}]});
  write(dir,ref,'class Wiring { Thing WORKTREE_ONLY; }\n');
  const dossier=()=>buildUnitDossier(runDir,context,unit,'technical');
  process.env.ARW_PAYMENT_DATA='auto';
  assert.doesNotMatch(dossier(),/Thing instance|runAssertions/);
  const packet=(u,refs=[],mode='required')=>packetPrompt(runDir,context,{
    unit:{...u,evidence_contract:{mode,refs}},role:'technical',dependencyRefs:[],packetPaths:[]});
  const empty=/No graph IDs are available/;
  assert.doesNotMatch(packet(unit),empty);
  assert.doesNotMatch(packet(unit),/CODE AT BASE|BASE_PRIVATE|cvv=000/);
  process.env.ARW_PAYMENT_DATA='restricted';
  assert.doesNotMatch(packet(unit,[],'off'),empty);
  const linked=packet(unit,[{id:'EG-abcdef',kind:'TEST',path:check,line:1}]);
  assert.match(linked,/EG-abcdef/);
  assert.doesNotMatch(linked,empty);
  for(const u of [unit,{...unit,id:'V0',hunt:true,kind:'viewpoint'}]){
    const prompt=packet(u);
    assert.match(prompt,empty);
    assert.match(prompt,/supports and counter_evidence must both be empty arrays/);
    assert.match(prompt,/role:"counter"/);
    assert.match(prompt,/concrete limitation/);
    assert.doesNotMatch(prompt,/Use only relevant IDs below/);
  }
  const finding={id:'T1-technical-F1',title:'fixture',fix:{kind:'code_change',asis:'example'},
    evidence:[{kind:'code',path:source,start_line:1,end_line:1}]};
  for (const prompt of [
    ...[unit,{...unit,id:'V0',hunt:true,kind:'viewpoint'}].map(u=>packetPrompt(runDir,context,{unit:u,role:'technical',dependencyRefs:[],packetPaths:[]})),
    rebuttalPrompt(runDir,context,{finding,callers:[]})
  ]) {
    assert.match(prompt,/1\| class Wiring \{ Thing instance/);
    assert.match(prompt,/1\| class ThingTest .*runAssertions/);
    assert.match(prompt,/CODE AT BASE — lib\/Thing.java lines 1-2\n1\| class Thing \{ int n=1; \}/);
    assert.doesNotMatch(prompt,/BASE_PRIVATE/);
    assert.doesNotMatch(prompt,/privateUse|withSecret|WORKTREE_ONLY|unrelated;|textOnly|cvv=000/);
  }
  const full=dossier();
  const headBlocks=full.slice(full.indexOf('\n')+1,full.indexOf('\n\nCODE AT BASE'));
  assert.match(headBlocks,/Thing instance/);
  assert.match(headBlocks,/runAssertions/);
  process.env.ARW_UNIT_DOSSIER_CHARS=String(headBlocks.length);
  const limited=dossier();
  assert.doesNotMatch(limited,/^CODE AT BASE|BASE_PRIVATE/m);
  assert.ok(limited.includes(headBlocks));
  process.env.ARW_UNIT_DOSSIER_CHARS='0';
  assert.equal(dossier(),'');
});
