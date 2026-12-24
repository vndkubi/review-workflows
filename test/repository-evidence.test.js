'use strict';
// APScheduler all-source pilot: one wrong coordinate discarded the whole
// review. Keep the strict packet validator and only normalize authorized input.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'arw-repo-evidence-'));
process.env.ARW_RUNS_DIR=path.join(root,'runs');
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
const {write,sh,scriptedExecutor}=require('./helpers');
const {reviewRepository}=require('../src/lib/repository-review');
const {answer}=require('./fixtures/fake-repository-executor');
const {validateRepositoryPacket}=require('../src/lib/validate');
const {outputSchema}=require('../src/lib/schema');
const {readUnit,planRepository}=require('../src/lib/repository-source');
const dir=path.join(root,'repo');
const issue='\twriteTwice("Đơn hàng 😁")  ';
const block=(s,name)=>JSON.parse(s.split('<<<UNTRUSTED '+name+' ')[1].split('\n')[1]);
const opts={dir,workers:1,model:'gpt-6-luna',effort:'max'};
test('dense payment gaps preserve Git windows and reject evidence at omitted positions', async t => {
  const saved=process.env.ARW_PAYMENT_DATA;
  t.after(()=>{ if(saved===undefined) delete process.env.ARW_PAYMENT_DATA; else process.env.ARW_PAYMENT_DATA=saved; });
  process.env.ARW_PAYMENT_DATA='restricted';
  const dir=path.join(root,'dense');
  const source=Array.from({length:961},(_,i)=>i%2===0 || i===479 ? '// cvv=369' : 'item('+i+'); // π');
  write(dir,'items.js',source.join('\r\n'));
  sh(dir,['init','-q']); sh(dir,['-c','core.autocrlf=false','add','items.js']);
  sh(dir,['commit','-qm','mixed']);
  const p=planRepository({dir});
  assert.equal(p.units.length,1);
  const ranges=readUnit(p,p.units[0]);
  assert.equal(ranges.length,2);
  const seen=new Set();
  for(const r of ranges){
    assert.equal(Math.floor((r.start-1)/480),Math.floor((r.end-1)/480));
    assert.ok(!r.before && !r.after);
    r.lines.forEach((text,i)=>{
      const line=r.start+i;
      if(source[line-1].includes('cvv')){
        assert.ok(r.omitted.includes(line));
        assert.equal(text,'');
      } else {
        assert.equal(text,source[line-1]);
        assert.ok(!seen.has(line));
        seen.add(line);
      }
    });
  }
  assert.equal(seen.size,479);
  for(const evidenceMode of ['literal','quote','id']){
    const prompts=[];
    const executor=execFor((prompt,options,i)=>{
      prompts.push(prompt);
      const obj=answer(prompt),part=block(prompt,'REPOSITORY')[0];
      if(!i){
        const line=part.omitted[0];
        if(evidenceMode==='id') obj.rows[0].ref=part.lines[line-part.start][0];
        else Object.assign(obj.rows[0],{line,quote:''});
      }
      return obj;
    });
    const result=await reviewRepository({...opts,dir,evidenceMode,executor});
    assert.equal(prompts.length,2);
    assert.ok(prompts.every(p=>!p.includes('cvv=369') && p.includes('omitted')));
    assert.equal(result.status,'INCONCLUSIVE');
    assert.equal(result.coverage.reviewed,0);
    assert.equal(result.coverage.reviewed_ranges,2);
    assert.equal(result.usage.repair_calls,1);
    assert.ok(result.checks.every(c=>c.omitted.length && !c.omitted.includes(c.line)));
    assert.equal(result.gaps.reduce((n,g)=>n+g.end-g.start+1,0),482);
  }
});
const execFor=handler=>scriptedExecutor((p,o,i)=>JSON.stringify(handler(p,o,i)));

// A gap every 60 lines used to turn two byte-bounded jobs into eight.
test('interleaved protected lines keep Git windows and cite a repeated line after a gap by ID', async t=>{
  const saved=process.env.ARW_PAYMENT_DATA;
  t.after(()=>{ if(saved===undefined) delete process.env.ARW_PAYMENT_DATA; else process.env.ARW_PAYMENT_DATA=saved; });
  process.env.ARW_PAYMENT_DATA='restricted';
  const dir=path.join(root,'interleaved');
  const quote='\tact("π");  ';
  const rows=Array.from({length:3840},(_,i)=>(i+1)%60 ? quote : '// cvv=369');
  write(dir,'items.js',rows.join('\n'));
  sh(dir,['init','-q']); sh(dir,['-c','core.autocrlf=false','add','items.js']);
  sh(dir,['commit','-qm','interleaved']);
  const plan=planRepository({dir});
  assert.equal((Buffer.byteLength(JSON.stringify(quote))+1)*3776,71744);
  assert.equal(plan.units.length,2);
  assert.equal(plan.units.flatMap(u=>u.ranges).length,8);
  assert.ok(plan.units.every(u=>u.bytes<=65536));
  const refs=[];
  const executor=execFor((prompt,options,i)=>{
    assert.ok(!prompt.includes('cvv=369'));
    const range=block(prompt,'REPOSITORY')[0];
    assert.deepEqual(range.lines[59],['','']);
    const [ref,text]=range.lines[60];
    assert.equal(text,quote);
    assert.ok(ref);
    refs.push(ref);
    const obj=answer(prompt);
    if(!i) obj.rows[0].ref='';
    else if(obj.rows && range.start!==1) return obj;
    else if(obj.rows) obj.findings=[{severity:'P2',title:'Repeated action',trigger:'Run this script',
      impact:'Duplicate action',fix:'Call once',evidence:[{id:range.id,ref}]}];
    else assert.equal(obj.assessments[0].evidence[0].ref,ref);
    return obj;
  });
  const r=await reviewRepository({...opts,dir,evidenceMode:'id',executor});
  assert.equal(refs.length,4);
  assert.equal(r.coverage.reviewed_ranges,8);
  assert.equal(refs[0],refs[1]);
  assert.notEqual(refs[1],refs[2]);
  assert.equal(r.usage.repair_calls,1);
  assert.equal(r.status,'INCONCLUSIVE');
  assert.equal(r.gaps.length,64);
  for(const item of [r.findings[0],r.findings[0].assessment]){
    assert.equal(item.evidence[0].line,61);
    assert.equal(item.evidence[0].quote,quote);
  }
});
function receipts(r) {
  return JSON.parse(fs.readFileSync(path.join(r.dir,'review','revisions',r.context_id,'receipts.json')));
}
test.before(()=>{
  write(dir,'one/a.zzz',[issue,'repeat','repeat','second',''].join('\r\n'));
  write(dir,'two/a.zzz','other\nsecond\n');
  sh(dir,['init','-q']); sh(dir,['-c','core.autocrlf=false','add','--','one','two']);
  sh(dir,['commit','-qm','Text fixture']);
});

test('strict input rejects a misplaced verbatim citation, quote mode only relocates the line, including for the judge',async()=>{
  const original=execFor(p=>{
    const o=answer(p);
    if(o.rows) o.rows[0].line=4;
    (o.findings||o.assessments)[0].evidence[0].line=4;
    return o;
  });
  const old=await reviewRepository({...opts,maxCalls:1,executor:original});
  assert.equal(old.coverage.reviewed,0);
  const r=await reviewRepository({...opts,maxCalls:2,evidenceMode:'quote',executor:original});
  assert.equal(r.status,'EXECUTED_PASS');
  assert.equal(r.usage.calls,2);
  assert.equal(r.findings[0].evidence[0].quote,issue);
  assert.equal(r.findings[0].assessment.evidence[0].line,1);
  const [first,second]=Object.values(receipts(r)).map(v=>v[0]);
  assert.equal(first.repository_corrections.length,2);
  assert.equal(second.repository_corrections.length,1);
  assert.deepEqual(first.repository_corrections[0],{at:'rows[0]',id:'R1',from:4,to:1});
  assert.equal(r.evidence_mode,'quote');
  assert.equal(r.usage.relocated,3);
  assert.equal(original.calls[0].prompt,original.calls[1].prompt);
});

test('ambiguous, blank, out-of-scope, whitespace and cross-file references cannot be salvaged',()=>{
  const plan=planRepository(opts), job={unit:'U1',sha:plan.sha,ranges:readUnit(plan,plan.units[0])};
  const r={id:'R1',verdict:'reviewed',note:'Inspected',line:4,quote:issue};
  const good={unit:'U1',rows:[r,{...r,id:'R2',line:1,quote:'other'}],findings:[]};
  assert.ok(validateRepositoryPacket(good,job).length);
  const {relocateQuotes}=require('../src/lib/repository-evidence');
  // Pilot Vq2 returned a unique quote alongside the wrong unit three times.
  // An exact local match gives no authority to reassign the packet.
  const foreign={...structuredClone(good),unit:'U2'};
  assert.deepEqual(relocateQuotes(foreign,job),[]);
  assert.deepEqual(foreign.rows,good.rows);
  const issues=[];
  assert.equal(validateRepositoryPacket(foreign,job,issues).length,2);
  assert.deepEqual(issues.map(i=>i.code),['UNIT_ID','LINE_UNIQUE']);
  for(const delta of [{line:0},{line:-1},{line:5},{line:'3'},{quote:issue.trim()},{quote:'repeat'},
    {quote:'other'},{quote:''},{quote:'  '},{id:'R2',line:1},{id:'R9'}]) {
    const o=structuredClone(good);
    Object.assign(o.rows[0],delta);
    const copy=structuredClone(o);
    assert.deepEqual(relocateQuotes(o,job),[]);
    assert.deepEqual(o,copy);
    assert.ok(validateRepositoryPacket(o,job).length);
  }
  const fixed=structuredClone(good);
  relocateQuotes(fixed,job);
  assert.deepEqual(fixed,{...good,rows:[{...r,line:1},good.rows[1]]});
  assert.deepEqual(validateRepositoryPacket(fixed,job),[]);
});

test('line ID mode materializes real verbatim evidence for both roles, including repeated lines, with disjoint IDs',async()=>{
  let reviewRef;
  const executor=execFor(p=>{
    const ranges=block(p,'REPOSITORY');
    const [one,two]=ranges;
    assert.ok(Array.isArray(one.lines[0]),'expected an ID and the exact text for every line');
    assert.equal(one.lines[0][1],issue);
    assert.notEqual(one.lines[1][0],one.lines[2][0]);
    if(p.startsWith('REPOSITORY ASSESSMENT')){
      const f=block(p,'CLAIMS')[0];
      assert.equal(f.evidence[0].ref,one.lines[0][0]);
      assert.notEqual(f.evidence[0].ref,reviewRef);
      return {unit:'U1',assessments:[{id:'F1',verdict:'supported',reason:'Two writes',evidence:f.evidence}]};
    }
    reviewRef=one.lines[0][0];
    return {unit:'U1',rows:[{id:one.id,ref:one.lines[2][0],verdict:'reviewed',note:'Inspected'},
      {id:two.id,ref:two.lines[0][0],verdict:'reviewed',note:'Inspected'}],
      findings:[{severity:'P2',title:'Double write',trigger:'Saving',impact:'Repeated',fix:'Save once',
        evidence:[{id:one.id,ref:reviewRef}]}]};
  });
  const r=await reviewRepository({...opts,evidenceMode:'id',executor});
  assert.equal(r.status,'EXECUTED_PASS');
  assert.equal(r.checks[0].line,3);
  assert.equal(r.checks[0].quote,'repeat');
  assert.equal(r.findings[0].assessment.evidence[0].quote,issue);
  assert.equal(r.findings[0].evidence[0].line,1);
  assert.equal(r.evidence_mode,'id');
  assert.equal(r.usage.calls,2);
  assert.deepEqual(outputSchema('repository','reviewById').$defs.lineSelection.required,['id','ref']);
});

test('foreign, guessed and mixed selectors are rejected, original draft is retained for repair',async()=>{
  const executor=execFor((p,o,i)=>{
    const [one,two]=block(p,'REPOSITORY');
    const row={id:one.id,ref:one.lines[0][0],verdict:'reviewed',note:'checked'};
    const invalid=[{ref:'made-up'}, {ref:two.lines[0][0]}, {line:1,quote:issue}];
    if(i===1) assert.match(block(p,'REPAIR').previous,/made-up/);
    return {unit:'U1',rows:[{...row,...invalid[i]},{...row,id:two.id,ref:two.lines[0][0]}],findings:[]};
  });
  const r=await reviewRepository({...opts,evidenceMode:'id',executor});
  assert.equal(r.usage.calls,4);
  assert.equal(r.status,'EXECUTED_PASS');
  assert.equal(receipts(r)['repository/U1.json'][0].repository_issues[0].code,'LINE_ID_UNKNOWN');
});

test('evidence modes bind resume, refuse invalid configuration before dispatch and keep unresolved rows open',async()=>{
  const executor=execFor(p=>answer(p));
  await assert.rejects(reviewRepository({...opts,evidenceMode:'guess',executor}),/evidence/i);
  assert.equal(executor.calls.length,0);
  const r=await reviewRepository({...opts,evidenceMode:'id',maxCalls:1,executor:execFor(p=>({
    unit:'U1',findings:[],rows:block(p,'REPOSITORY').map(row=>({id:row.id,ref:'',verdict:'cannot_determine',note:'Caller unavailable'}))
  }))});
  assert.equal(r.status,'INCONCLUSIVE');
  assert.equal(r.coverage.reviewed,0);
  await assert.rejects(reviewRepository({...opts,continueFrom:r.id,evidenceMode:'quote',executor}),/drift|changed|match|frozen/i);
  assert.equal(executor.calls.length,0);
});

test('a line ID is local to a single run, job, revision, role and range, with stable repair prompts',()=>{
  const {lineTable,decodeSelections}=require('../src/lib/repository-evidence');
  const ranges=[{id:'R5',start:15,end:17,lines:['   ',issue,issue],before:{start:14,lines:['context']},
    after:{start:18,lines:['context']},path:'unusual.dsl'}];
  const job={unit:'U2',ranges,sha:'a'.repeat(40)}, table=lineTable(job,'run','ctx');
  const ref=table.wire.ranges[0].lines[2][0];
  assert.deepEqual(table,lineTable(job,'run','ctx'));
  assert.deepEqual(table.wire.ranges[0].before,ranges[0].before);
  assert.equal(table.byRef.size,3);
  const packet={unit:'U2',rows:[{id:'R5',verdict:'reviewed',note:'Inspected',ref}],findings:[]};
  for(const other of [lineTable(job,'other','ctx'), lineTable(job,'run','changed'),
    lineTable({...job,claims:[]},'run','ctx'),lineTable({...job,unit:'U3'},'run','ctx'),
    lineTable({...job,sha:'b'.repeat(40)},'run','ctx')]) {
    const issues=[];
    const decoded=decodeSelections(packet,job,other,issues);
    assert.equal(decoded.errors.length,1);
    assert.equal(issues[0].code,'LINE_ID_UNKNOWN');
    assert.equal(packet.rows[0].ref,ref);
  }
  const chosen=decodeSelections(packet,job,table,[]);
  assert.deepEqual(chosen.errors,[]);
  assert.equal(chosen.canonical.rows[0].line,17);
  assert.deepEqual(validateRepositoryPacket(chosen.canonical,job),[]);
  const wrong=structuredClone(packet);
  wrong.rows[0].ref=table.wire.ranges[0].lines[0][0];
  assert.ok(validateRepositoryPacket(decodeSelections(wrong,job,table,[]).canonical,job).length);
  assert.throws(()=>lineTable({...job,claims:[{evidence:[{id:'R5',line:14,quote:'context'}]}]},'run','ctx'));
});

test('strict wire schemas reject even null fields from the other citation mode',async()=>{
  for(const evidenceMode of ['id','quote']) {
    const executor=execFor(p=>{
      const o=answer(p);
      if(evidenceMode==='id') o.rows[0].quote=null;
      else o.rows[0].ref=null;
      return o;
    });
    const r=await reviewRepository({...opts,evidenceMode,maxCalls:1,executor});
    assert.equal(r.coverage.reviewed,0);
    assert.equal(receipts(r)['repository/U1.json'][0].repository_issues[0].code,'SCHEMA');
  }
});

test('partial quote corrections cannot convert a second invalid citation or dropped claim into approval',async()=>{
  const executor=execFor((p,o,i)=>{
    const obj=answer(p);
    if(i===0){
      obj.rows[0].line=4;
      obj.findings[0].evidence[0].quote='repeat';
    }else if (i===1) obj.findings=[];
    return obj;
  });
  const r=await reviewRepository({...opts,evidenceMode:'quote',maxCalls:2,executor});
  const [first,second]=receipts(r)['repository/U1.json'];
  assert.equal(r.usage.relocated,1);
  assert.equal(r.usage.accepted_relocated,0);
  assert.equal(r.coverage.reviewed,0);
  assert.equal(r.pending_claims,1);
  assert.equal(first.repository_issues[0].code,'LINE_AMBIGUOUS');
  assert.equal(second.repository_issues[0].code,'CLAIM_LOST');
});

test('a real ID selecting an empty line cannot support a finding or its independent assessment',async()=>{
  // Repository pilot Vi2. The two handles were valid but both resolved to
  // empty lines. A successful lookup is only the first half of validation.
  const app=path.join(root,'blank');
  write(app,'app.dsl','writeTwice(order)\n\nend\n');
  sh(app,['init','-q']); sh(app,['add','--','app.dsl']); sh(app,['commit','-qm','Blank primary line']);
  const executor=execFor((p,o,i)=>{
    const result=answer(p);
    const [range]=block(p,'REPOSITORY');
    const [blank,text]=range.lines[1];
    assert.equal(text,'');
    if(i===0 || i===2) (result.findings || result.assessments)[0].evidence[0].ref=blank;
    else assert.ok(block(p,'REPAIR').previous.includes(blank));
    return result;
  });
  const report=await reviewRepository({...opts,dir:app,executor,evidenceMode:'id'});
  assert.equal(report.usage.calls,4);
  assert.equal(report.status,'EXECUTED_PASS');
  const stored=receipts(report);
  for(const list of Object.values(stored)) {
    assert.equal(list.length,2);
    assert.ok(!list[0].output_sha256 && list[0].validation_errors>0);
    assert.ok(list[1].output_sha256);
  }
  assert.equal(report.findings[0].evidence[0].quote,'writeTwice(order)');
  assert.equal(report.findings[0].assessment.evidence[0].line,1);
});

test('an assessment cannot substitute the finding ID for the range ID beside a valid line selection',async()=>{
  // Vi2 used the outer F ID on each nested citation. No evidence from
  // another role or archive should be used to infer a replacement.
  const executor=execFor((p,o,i)=>{
    const result=answer(p);
    if(i===1) {
      const decision=result.assessments[0];
      decision.evidence[0].id=decision.id;
    }
    return result;
  });
  const report=await reviewRepository({...opts,executor,evidenceMode:'id'});
  const list=receipts(report)['repository/U1-assessment.json'];
  assert.equal(report.status,'EXECUTED_PASS');
  assert.equal(report.usage.calls,3);
  assert.deepEqual(list[0].repository_issues,[{at:'assessments[0].evidence[0]',code:'LINE_ID_RANGE'}]);
  assert.ok(!list[0].output_sha256 && list[1].output_sha256);
  const decision=report.findings[0].assessment;
  assert.equal(decision.id,'F1');
  assert.equal(decision.evidence[0].id,'R1');
  assert.equal(decision.evidence[0].quote,issue);
});
