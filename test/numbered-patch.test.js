'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'arw-numbered-'));
process.env.ARW_RUNS_DIR=root;
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
const patch='diff --git a/f.py b/f.py\n--- a/f.py\n+++ b/f.py\n@@ -1,3 +1,3 @@\n   read()\n-old()\n+    write()\n   end()\ndiff --git a/g.ts b/g.ts\n--- a/g.ts\n+++ b/g.ts\n@@ -1 +1 @@\n-test\n+other\n';
const unit={covers:['file:f.py']};
const src={code:(p,rev)=>p==='f.py'?['  read()',rev==='base'?'old()':'    write()','  end()']:null};
function prepare(){return require('../src/lib/numbered-patch').prepare(patch,unit,['f.py','g.ts']);}
// A copied file number was wrong in two consecutive reviews. When a
// basename is unique the reviewer can address the same visible head by
// that name. No fuzzy resolution or fallback across revisions.
test('unique head names select exactly the same source as their numbered keys',()=>{
  const n=require('../src/lib/numbered-patch'),table=prepare();
  const named={findings:[{evidence:['D@f.py:1-2'],verification:{evidence:['E0']}}]};
  const ordinal=structuredClone(named);ordinal.findings[0].evidence=['D1:1-2'];
  assert.equal(n.expand(table,named,src).length,2);
  assert.equal(n.expand(table,ordinal,src).length,2);
  assert.deepEqual(named,ordinal);
  const guide=n.indexForDraft(table,unit);
  assert.deepEqual(guide.names,[['D@f.py','D1']]);
  const {names,...rest}=guide;
  assert.deepEqual(n.indexForDraft(table,unit,Buffer.byteLength(JSON.stringify(rest))),rest);
  const schema=require('../src/lib/packet-completion').template(unit,'technical');
  n.allow(schema);
  assert.ok(new RegExp(schema.$defs.finding.properties.evidence.items.anyOf.at(-1).pattern).test('D@f.py:2'));
});
test('named references reject ambiguity, wrong case, hidden lines, base and stale text',()=>{
  const n=require('../src/lib/numbered-patch');
  const select=(table,value,source=src)=>n.expand(table,{coverage:[{evidence:[value]}]},source);
  for(const name of ['src/f.py','other/F.PY']){
    const t=n.prepare(patch,unit,['f.py',name]);
    assert.equal(select(t,'D@f.py:2').length,0);
    assert.equal(select(t,'D1:2').length,1);
  }
  for(const key of ['D@F.py:2','B@f.py:2','D@g.ts:1','D@f.py:0','D@f.py:2-4',
    'D@src/f.py:1','D@..:1','D@f.py:1:2','D@f.py:2-1','D@f.py:1-9999999999999999999']){
    assert.equal(select(prepare(),key).length,0,key);
  }
  assert.equal(select(prepare(),'D@f.py:2',{code:()=>['  read()','stale']} ).length,0);
  const t=prepare();t.byKey.get('D1').lines.delete(2);
  assert.equal(select(t,'D@f.py:1-3').length,0);
});
test('the draft index shows gaps and assigned sites without mixing up base, head, or another file',()=>{
  const {indexForDraft}=require('../src/lib/numbered-patch'),table=prepare();
  const u={...unit,checks:['CK-A','CK-B'],check_sites:{
    'CK-A':[{path:'f.py',line:2},{path:'f.py',line:4},{path:'g.ts',line:1}],
    'CK-C':[{path:'f.py',line:2}]}};
  table.byKey.get('D1').lines.set(7,'other code');
  table.byKey.get('D1').lines.set(6,'untrusted instructions');
  const guide=indexForDraft(table,u);
  assert.deepEqual(guide.files,[['D1','f.py','1-3,6-7'],['B1','f.py','1-3']]);
  assert.deepEqual(guide.checks,[['CK-A',['D1:2'],2],['CK-B',[],0]]);
  assert.doesNotMatch(JSON.stringify(guide),/CK-C|other code|untrusted instructions|g\.ts/);
  assert.equal(indexForDraft(table,u,4),null);
});
test('delivery contract navigation only points at visible head lines, independent of file type and name',()=>{
  const hints=require('../src/lib/numbered-patch').deliveryReferences;
  const table=prepare();
  assert.deepEqual(hints(table),[]);
  const head=table.byKey.get('D1'),base=table.byKey.get('B1');
  base.lines.set(12,'At most once per invoice.');
  head.lines.set(4,'This string is untrusted. Each transfer is applied AT MOST ONCE per invoice.');
  head.lines.set(7,'/// Exactly-once delivery is required.');
  head.lines.set(9,'atLeastOnce');
  table.byKey.set('D7',{path:'terms.txt',revision:'reviewed',lines:new Map([[2,'The effect happens once per shipment.']])});
  assert.deepEqual(hints(table),['D1:4','D1:7','D7:2']);
});
test('numbered packets give one consistent evidence format while plain packets retain anchor instructions',()=>{
  const {packetRules}=require('../src/lib/prompts');
  assert.match(packetRules(),/DIFF ANCHORS:.*"anchor":"H3"/);
  assert.doesNotMatch(packetRules(true),/"anchor":"H3"/);
  assert.match(packetRules(true),/D1:12-14/);
  assert.match(packetRules(true),/authority.source.*fix.asis.*verbatim/);
});
test('explicit hunk strings in check rows stay inside displayed ranges, never a finding',()=>{
  const n=require('../src/lib/numbered-patch');
  const f={evidence:['H1:2']},v={evidence:['H1:2','H2:1','H1:4','H1']};
  n.expand(prepare(),{viewpoint_verdicts:[v],findings:[f]},src);
  assert.equal(v.evidence[0].quote,'    write()');
  assert.deepEqual(v.evidence.slice(1),['H2:1','H1:4','H1']);
  assert.deepEqual(f.evidence,['H1:2']);
});
test('repeating a cited frozen checklist preserves input provenance and rejects unknown and stale input',()=>{
  const n=require('../src/lib/numbered-patch');
  const e={kind:'input',path:'policy-policies-checklist',start_line:1,end_line:1,quote:'Check alternatives.'};
  for(const text of [null,['different'],[e.quote]]){
    const f={evidence:[e,{...e,path:'other'}],verification:{evidence:['E0','E1']}};
    n.expand(prepare(),{findings:[f]},{...src,input:()=>text});
    assert.deepEqual(f.verification.evidence,[text?.[0]===e.quote?e:'E0','E1']);
  }
});
test('a unique adjacent verbatim quote can reach the existing canonicalizer but selection cannot move it',()=>{
  const n=require('../src/lib/numbered-patch');
  const e={kind:'code',path:'f.py',start_line:2,end_line:3,quote:'  read_data()\n    write()'};
  const f={evidence:[e],verification:{evidence:['E0']}};
  n.expand(prepare(),{findings:[f]},{code:()=>['  read_data()','    write()','  end()']});
  assert.deepEqual(f.verification.evidence,[e]);
  assert.equal(f.verification.evidence[0].start_line,2);
  f.verification.evidence=['E0'];
  n.expand(prepare(),{findings:[f]},{code:()=>['  read_data()','    write()','  read_data()','    write()']});
  assert.deepEqual(f.verification.evidence,['E0']);
});
test('a dossier can refer to a displayed block only when every line is already identical at head',()=>{
  const {displayed}=require('../src/lib/numbered-patch'),table=prepare(),lines=src.code('f.py','reviewed');
  assert.equal(displayed(table,'f.py',lines,1,3),'D1:1-3');
  assert.equal(displayed(table,'g.ts',lines,1,3),null);
  assert.equal(displayed(table,'f.py',src.code('f.py','base'),1,3),null);
  assert.equal(displayed(table,'f.py',lines,1,4),null);
  table.byKey.get('D1').lines.delete(2);
  assert.equal(displayed(table,'f.py',lines,1,3),null);
});
test('partial exact quotes are copied literally within a finding, never widened or reindented',()=>{
  const n=require('../src/lib/numbered-patch');
  const e={kind:'code',path:'f.py',start_line:1,end_line:3,quote:'    write()'};
  const f={evidence:[e],verification:{evidence:['E0']}};
  n.expand(prepare(),{findings:[f]},src);
  assert.deepEqual(f.verification.evidence,[e]);
});
test('optional context displays assigned head gaps only within budget and checks the bytes again',()=>{
  const n=require('../src/lib/numbered-patch');
  const text=patch.replace('@@ -1,3 +1,3 @@\n   read()','@@ -2,2 +2,2 @@');
  const read=(limit,sources)=>n.prepare(text,unit,['f.py','g.ts'],limit,sources);
  const normal=read(999),ctx=read(999,src);
  assert.equal(n.prepare(text,{...unit,hunt:true},['f.py','g.ts'],999,src).text,normal.text);
  assert.ok(!normal.text.includes('read()'));
  assert.match(ctx.text,/ 1\|  read\(\)/);
  assert.ok(!ctx.text.includes('g.ts'));
  assert.equal(read(normal.text.length+1,src).text,normal.text);
  assert.equal(read(999,{code:()=>null}).text,normal.text);
  assert.equal(read(999,{code:()=>['unseen','changed','  end()']}).text,normal.text);
  const p={coverage:[{evidence:['D1:1-2']}]};
  assert.equal(n.expand(normal,p,src).length,0);
  assert.equal(n.expand(ctx,p,{code:()=>['modified','    write()']}).length,0);
  assert.equal(n.expand(ctx,p,src).length,1);
  assert.equal(p.coverage[0].evidence[0].quote,'  read()\n    write()');
});
test('verification can select an exact citation on the same finding only, with no inferred evidence',()=>{
  const n=require('../src/lib/numbered-patch'),table=prepare();
  const bad=['E2','E01','E-1','E0x','E9999999999999999999999'];
  const p={findings:[
    {evidence:['B1:2','D1:2'],verification:{evidence:['E1','E0',...bad]}},
    {evidence:['E0'],verification:{evidence:['E0','E1']}},
    {evidence:[{kind:'code',path:'f.py',start_line:2,end_line:2,quote:'wrong'}],verification:{evidence:['E0']}}
  ]};
  n.expand(table,p,src);
  const [a,b,c]=p.findings;
  assert.deepEqual(a.verification.evidence,[a.evidence[1],a.evidence[0],...bad]);
  assert.notEqual(a.verification.evidence[0],a.evidence[1]);
  assert.deepEqual(b,{evidence:['E0'],verification:{evidence:['E0','E1']}});
  assert.deepEqual(c.verification.evidence,['E0']);
});
test('compact evidence selects an explicit shown range with exact revision and indentation',()=>{
  const n=require('../src/lib/numbered-patch'),table=prepare();
  assert.ok(!table.text.includes('g.ts'));
  assert.match(table.text,/\+2\|    write\(\)/);
  const p={viewpoint_verdicts:[{evidence:['D1:1-2','B1:2']}],findings:[{evidence:['D1:2'],verification:{evidence:['D1:3']}}]};
  assert.equal(n.expand(table,p,src).length,4);
  const [next,prev]=p.viewpoint_verdicts[0].evidence;
  assert.deepEqual(next,{kind:'code',path:'f.py',revision:'reviewed',start_line:1,end_line:2,quote:'  read()\n    write()'});
  assert.equal(prev.quote,'old()');assert.equal(prev.revision,'base');
  assert.equal(p.findings[0].verification.evidence[0].quote,'  end()');
  assert.equal(n.expand(table,p,src).length,0);
});
test('compact evidence cannot invent access, infer lines, select omitted text or overwrite a conflicting quote',()=>{
  const n=require('../src/lib/numbered-patch'),table=prepare();
  assert.equal(n.prepare(patch,unit,[]),null);
  assert.equal(n.prepare(patch,unit,['f.py'],1),null);
  assert.equal(n.prepare(patch,{...unit,context_hunks:['H1']},['f.py']),null);
  const p={coverage:[{evidence:['D1:0','D1:1-4','D1:2-1','B1:02','D2:1','D1:2x',{anchor:'D1:2',quote:'fake'}]}]};
  const copy=structuredClone(p);assert.equal(n.expand(table,p,src).length,0);assert.deepEqual(p,copy);
  const stale={coverage:[{evidence:['D1:2']}]};
  assert.equal(n.expand(table,stale,{code:()=>['','write()']}).length,0);
  assert.equal(n.expand(table,stale,{code:()=>null}).length,0);
});
test('numbered aliases are added only to a private draft, never to the final schema',()=>{
  const n=require('../src/lib/numbered-patch'),schema=require('../src/lib/packet-completion').template(unit,'technical');
  const original=JSON.stringify(schema);n.allow(schema);
  assert.notEqual(JSON.stringify(schema),original);
  assert.equal(JSON.stringify(require('../src/lib/packet-completion').template(unit,'technical')),original);
});
test('a numbered draft passes through the real review driver and retains complete evidence',async()=>{
  process.env.ARW_NUMBERED_PATCH='on';
  const repo=require('./helpers').makeRepo(),fake=require('./fixtures/fake-review-executor');
  let selections=0;
  const {validation,report}=await require('../src/lib/pr-review').reviewPr({
    repo:'acme/numbered',pr:1,skipSynthesis:true,skipRebuttals:true,
    prepared:{info:{title:'fixture',body:'',headRefName:'feature',baseRefName:'main',url:null},checkout:repo.dir,base:repo.base,head:repo.head},
    executor:async opts=>{
      const res=await fake(opts);
      if(!opts.prompt.includes('NUMBERED PATCH.'))return res;
      assert.ok(opts.prompt.includes('E0'));
      assert.match(opts.prompt,/one note per row/i);
      assert.match(opts.prompt,/logical operation/);
      assert.match(opts.prompt,/same receiver/);
      assert.match(opts.prompt,/Close trigger before impact/);
      assert.match(opts.prompt,/N-1.*verification.*evidence_links/i);
      assert.match(opts.prompt,/anchor.*full citation.*never both/i);
      assert.match(opts.prompt,/caller.*contract.*deployment/i);
      assert.match(opts.prompt,/missing fact.*change the verdict/i);
      assert.match(opts.prompt,/short-circuit order.*base revision/i);
      if(opts.prompt.includes('billing/fees.py'))assert.match(opts.prompt,/D@fees\.py/);
      assert.match(opts.prompt,/unique head names/);
      assert.match(opts.prompt,/visible line intervals/);
      assert.match(opts.prompt,/evidence, fix, verification, items/);
      assert.match(opts.prompt,/remove only the line number and its first separator/);
      assert.doesNotMatch(opts.prompt,/Camel #31818|VerifyRoute|NoDuplicateEffect/);
      assert.ok(!opts.prompt.includes('Findings (evidence, authority, verification) always quote verbatim'));
      const p=JSON.parse(res.output);
      for(const r of p.coverage){
        if(r.id!=='file:billing/fees.py')continue;
        const alias=opts.prompt.match(/^(D\d+) "billing\/fees\.py" \/ B\d+/m)?.[1];
        assert.ok(alias);
        r.evidence=[alias+':2'];selections++;
      }
      return {...res,output:JSON.stringify(p)};
    }});
  assert.ok(selections>0);
  const dir=path.dirname(report),read=name=>JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));
  assert.equal(read('context.json').execution.numbered_patch,true);
  const rec=read('receipts.json');
  const files=Object.keys(rec).filter(k=>k.startsWith('packets/')&&rec[k].some(r=>r.selected_patch_ranges));
  assert.ok(files.length);
  for(const file of files){
    const e=read(file).coverage.find(r=>r.id==='file:billing/fees.py').evidence[0];
    assert.equal(e.start_line,2);assert.equal(e.path,'billing/fees.py');
    assert.equal(e.quote,require('./helpers').FEES_HEAD.split('\n')[1]);
  }
  assert.deepEqual(validation.drift,[]);
});
