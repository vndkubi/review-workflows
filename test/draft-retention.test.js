'use strict';
// Seen on apache/camel#31818. V0_1 contained two findings behind a single
// extra brace. A fresh answer kept only the first one and was accepted.
const test=require('node:test');
const assert=require('node:assert/strict');
const {tmpDir,scriptedExecutor}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('arw-retain-');
const fs=require('node:fs'),path=require('node:path');
const {runModelJob}=require('../src/lib/driver');
const {scenario}=require('./fixtures/phase2');
const {validatePacket}=require('../src/lib/validate');

function job(fn,{legacy=false,recovery='on',validate=null,badBase=false,restricted=false}={}){
  const {unit,sources,answer}=scenario('boundary','risk',false);
  const context=sources.context;
  context.context_id='0000000000000001';
  context.execution={json_recovery:recovery,...(legacy?{}:{numbered_patch:'context'})};
  if(restricted)context.execution.payment_data='restricted';
  context.source.reviewable=['src/Service.java'];
  const code=sources.code;
  sources.code=(file,rev)=>file==='src/Service.java'&&rev==='base'&&!badBase
    ?code(file,rev).map((line,i)=>i===3?'return total >= 100;':line)
    :code(file,rev);
  const runDir=tmpDir('arw-retain-job-'),dir=require('../src/lib/freeze').revisionDir(runDir,context.context_id);
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'review.patch'),'diff --git a/src/Service.java b/src/Service.java\n--- a/src/Service.java\n+++ b/src/Service.java\n@@ -4 +4 @@\n-return total >= 100;\n+return total > 100;\n');
  const good=answer('F');good.hypothesis_verdicts=[];
  const second=structuredClone(good.findings[0]);second.id='T1-technical-F2';second.title='Second independent issue';
  second.impact='Unintended state saved by a different caller';
  good.findings.push(second);
  const check=p=>validatePacket(p,{unit,sources,role:'technical',items:[],requirements:null,expectedDependencyRefs:[]});
  assert.deepEqual(check(good),[]);
  const executor=scriptedExecutor((prompt,opts,i)=>fn(i,structuredClone(good),prompt));
  const env={runDir,context,executor,receipts:{},verify:()=>[],sources,flushReceipts:()=>{},log:()=>{}};
  const spec={label:'T1-technical',outRel:'t1.json',packetRole:'technical',unit,model:'local',
    validate:validate||check,buildPrompt:r=>r?'REPAIR':'REVIEW'};
  return {run:()=>runModelJob(env,spec),packet:path.join(dir,'t1.json'),good,executor,rows:()=>env.receipts['t1.json']};
}

test('unverified base withholds numbered evidence without displacing the final output template',async()=>{
  let seen;
  const j=job((i,p,prompt)=>{seen=prompt;return JSON.stringify(p);},{badBase:true});
  await j.run();
  assert.match(seen,/\[REDACTED:payment\].*coverage gap/);
  assert.match(seen,/REVIEW$/);
});

function damaged(packet) {
  const s=JSON.stringify(packet);
  const text=JSON.stringify(packet.findings[1].evidence);
  const i=s.lastIndexOf('"evidence":'+text+',');
  assert.ok(i>0);
  const k=i+'"evidence":'.length+text.length-1;
  return s.slice(0,k)+'}'+s.slice(k);
}
function truncated(packet) {
  return JSON.stringify(packet).slice(0,-3);
}
for(const [restricted,recovery] of [[true,'on'],[true,'shadow'],[true,'off'],[false,'on']]){
  test('unnumbered technical citation recovery restricted='+restricted+' mode='+recovery,async()=>{
    const j=job((i,p)=>i?JSON.stringify(p):damaged(p),{legacy:true,restricted,recovery});
    const r=await j.run();
    const row=j.rows()[0];
    // Isolation must not enable an additional parser recovery strategy.
    assert.equal(row.json_recovery?.strategy,undefined);
    assert.equal(j.executor.calls.length,2);
    assert.deepEqual(r.value.findings,j.good.findings);
  });
}
test('one extra citation brace can recover both original claims with no paid rewrite',async()=>{
  const j=job((i,p)=>{if(!i)return damaged(p);p.findings.pop();return JSON.stringify(p);});
  const r=await j.run();
  assert.equal(r.status,'EXECUTED_PASS');
  assert.deepEqual(r.value.findings,j.good.findings);
  assert.equal(j.executor.calls.length,1);
  assert.equal(j.rows()[0].json_recovery.strategy,'extra_evidence_brace');
  assert.equal(j.rows()[0].json_recovery.validation_passed,true);
});

// A complete second draft can have the same malformed evidence
// separator as a first one. A delta never enters this path.
for(const recovery of ['on','shadow','off'])test('a replacement draft uses the configured citation recovery mode '+recovery,async()=>{
  const j=job((i,p)=>{
    if(!i)return '{"coverage":[}';
    if(i!==1)return JSON.stringify(p);
    p.findings[0].evidence.push({...p.findings[0].evidence[0],start_line:3,end_line:3,quote:'dispatch(request);'});
    return JSON.stringify(p).replace('},{"kind":"code"','}},{"kind":"code"');
  },{recovery});
  const r=await j.run(),row=j.rows()[1];
  assert.equal(row.mode,'repair');
  assert.equal(row.json_recovery?.strategy,recovery==='off'?undefined:'extra_citation_separator');
  assert.equal(r.status,'EXECUTED_PASS');
  assert.equal(j.executor.calls.length,recovery==='on'?2:3);
  assert.equal(r.value.findings[0].evidence.length,recovery==='on'?2:1);
  assert.deepEqual(r.value.findings.map(f=>f.id),j.good.findings.map(f=>f.id));
});
for (const change of ['missing','renamed','trigger','impact'])test('malformed draft cannot silently lose a claim via '+change,async()=>{
  const j=job((i,p)=>{
    if(!i)return truncated(p);
    const f=p.findings[1];
    if(change==='missing')p.findings.pop();
    if(change==='renamed')f.title='Completely different defect';
    if(change==='trigger')f.trigger.when='Under an unrelated condition';
    if(change==='impact')f.impact='A different runtime outcome';
    return JSON.stringify(p);
  },{recovery:'off'});
  const r=await j.run();
  assert.equal(r.status,'INCONCLUSIVE');
  assert.equal(fs.existsSync(j.packet),false);
  const rows=j.rows();
  const blocked=rows.flatMap(x=>x.draft_retention||[]).find(x=>x.id==='T1-technical-F2'&&x.state===(change==='missing'?'MISSING':'CHANGED'));
  assert.ok(blocked);
  assert.equal(blocked.source_attempt,1);
  assert.match(blocked.source_sha256,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(blocked),/different caller|Second independent|return total/);
  assert.ok(!rows.some(row=>row.mode==='fresh'));
});

test('a closed trigger in a truncated finding cannot be replaced during retry',async()=>{
  const j=job((i,p)=>{
    const f=p.findings[1];
    if(!i){
      const {id,title,impact,trigger}=f;
      return '{"findings":['+JSON.stringify(p.findings[0])+','+
        JSON.stringify({id,title,impact,trigger}).slice(0,-1)+',"evidence":[';
    }
    f.trigger.when='A different condition starts the incident';
    return JSON.stringify(p);
  },{recovery:'off'});
  assert.equal((await j.run()).status,'INCONCLUSIVE');
  assert.equal(fs.existsSync(j.packet),false);
  const blocked=j.rows().flatMap(r=>r.draft_retention||[]).find(r=>r.state==='CHANGED');
  assert.equal(blocked.id,'T1-technical-F2');
  assert.deepEqual(blocked.changed,['trigger']);
});

test('partial identity uses only a complete direct trigger with unambiguous keys',()=>{
  const {fragments}=require('../src/lib/draft-retention');
  const f={id:'T1-technical-F1',title:'Bad outcome'};
  const trigger={given:'A "quoted" value',when:'Read {a} and ]',then:'Unexpected result'};
  const prefix='{"findings":['+JSON.stringify(f).slice(0,-1);
  const text=JSON.stringify(trigger);
  assert.deepEqual(fragments(prefix+',"other":{"trigger":'+text+'}'),[f]);
  assert.deepEqual(fragments(prefix+',"trigger":'+text.slice(0,-1)),[f]);
  assert.deepEqual(fragments(prefix+',"trigg\\u0065r":'+text+',"meta":{'),[{...f,trigger}]);
  assert.deepEqual(fragments(prefix+',"trigger":{"given":"first",'+text.slice(1)),[null]);
  assert.deepEqual(fragments(prefix+',"trigger":'+text+',"trigger":'+text),[null]);
  const end=prefix+',"trigger":'+text;
  const raw=end+',"evidence":[{"quote":"embedded { } \\"trigger\\": []"}]}]}';
  JSON.parse(raw);
  for(let n=prefix.length;n<=raw.length;n++){
    const rows=fragments(raw.slice(0,n));
    assert.equal(rows.length,1);
    assert.deepEqual(rows[0].trigger,n>=end.length?trigger:undefined,'offset '+n);
  }
});

test('a broken checklist separator before findings cannot hide loss on retry when recovery is off',async()=>{
  const j=job((i,p)=>{
    if(!i){
      const e=p.findings[0].evidence[0];
      const bad={viewpoint_verdicts:[{viewpoint:'CK-CP-5',verdict:'pass',note:'Checked.',evidence:[e,e]}],findings:p.findings};
      return JSON.stringify(bad).replace('},{"kind":"code"','}},{"kind":"code"');
    }
    p.findings.pop();
    return JSON.stringify(p);
  },{recovery:'off'});
  assert.equal((await j.run()).status,'INCONCLUSIVE');
  assert.equal(fs.existsSync(j.packet),false);
  assert.equal(j.rows()[0].json_recovery,undefined);
  assert.equal(j.rows()[0].draft_retention.length,2);
  assert.ok(j.rows().some(r=>r.draft_retention?.some(x=>x.id==='T1-technical-F2'&&x.state==='MISSING')));
});

test('a fresh retry can keep claims from damaged JSON but still needs normal validation',async()=>{
  const j=job((i,p,prompt)=>{
    if(i===0||prompt.startsWith('REPAIR'))return truncated(p);
    return JSON.stringify(p);
  },{recovery:'off'});
  const r=await j.run();
  assert.equal(r.status,'EXECUTED_PASS');
  assert.deepEqual(r.value.findings,j.good.findings);
  assert.equal(j.rows().at(-1).mode,'fresh');
  assert.match(j.executor.calls.at(-1).prompt,/UNTRUSTED/);
  assert.match(j.executor.calls.at(-1).prompt,/including articles and punctuation/);
  assert.equal(j.rows().at(-1).draft_retention.filter(x=>x.state==='RETAINED').length,2);
});

test('a fresh retry dropping a claim from unparseable JSON stays inconclusive',async()=>{
  const j=job((i,p,prompt)=>{
    if(i===0||prompt.startsWith('REPAIR'))return truncated(p);
    p.findings.pop();return JSON.stringify(p);
  },{recovery:'off'});
  const r=await j.run();
  assert.equal(r.status,'INCONCLUSIVE');
  assert.equal(fs.existsSync(j.packet),false);
  assert.equal(j.rows().at(-1).mode,'fresh');
  assert.ok(j.rows().at(-1).draft_retention.some(x=>x.state==='MISSING'));
});

test('a rejected packet cannot replace a claim under a reused ID',async()=>{
  const j=job((i,p)=>{
    if(!i)p.summary='incomplete';
    else p.findings[1].title='Different defect with identical evidence';
    return JSON.stringify(p);
  },{validate:p=>p.summary==='incomplete'?['source disambiguation required']:[]});
  const r=await j.run();
  assert.equal(r.status,'INCONCLUSIVE');
  assert.ok(j.rows().some(row=>row.draft_retention?.some(x=>x.state==='CHANGED')));
  assert.equal(fs.existsSync(j.packet),false);
});

test('legacy behavior stays separate and syntax recovery never bypasses the final validator',async()=>{
  const old=job((i,p)=>i?JSON.stringify(p):damaged(p),{legacy:true});
  assert.equal((await old.run()).status,'EXECUTED_PASS');
  assert.equal(old.executor.calls.length,2);
  const rejected=job((i,p)=>damaged(p),{validate:()=>['intentional authority error']});
  assert.notEqual((await rejected.run()).status,'EXECUTED_PASS');
  assert.equal(fs.existsSync(rejected.packet),false);
});

test('nested keys, quoted examples and escaped names never spoof draft identities',()=>{
  const {fragments}=require('../src/lib/draft-retention');
  const finding={id:'T1-technical-F1',title:'Text }], "findings": [{"id":"X"}]',impact:'First effect'};
  assert.deepEqual(fragments('{"other":'+JSON.stringify({findings:[finding]})+'}'),[]);
  assert.deepEqual(fragments(JSON.stringify({summary:JSON.stringify({findings:[finding]})})),[]);
  const raw='{"find\\u0069ngs":['+JSON.stringify(finding);
  assert.deepEqual(fragments(raw),[finding]);
  assert.deepEqual(fragments(raw.slice(0,-1)),[finding]);
  assert.deepEqual(fragments('{"findings":[{"id":"F1","id":"F2"}]}'),[null]);
  assert.deepEqual(fragments('{"findings":[],"findings":[]}'),[null]);
  assert.deepEqual(fragments('{}'+raw),[]);
});

test('a lost claim is traceable to the rejected attempt without publishing draft text',async()=>{
  const j=job((i,p)=>{if(!i)return truncated(p);p.findings.pop();return JSON.stringify(p);},{recovery:'off'});
  await j.run();
  const history=require('../src/lib/draft-retention').history({packet:j.rows()});
  const output=history.join('\n');
  assert.match(output,/T1-technical-F2 .*MISSING/);
  assert.match(output,/draft 1 .*?[0-9a-f]{12}/);
  assert.doesNotMatch(output,/Second independent|return total/);
  assert.deepEqual(require('../src/lib/draft-retention').history({legacy:[{mode:'repair'}]}),[]);
});

test('one missing opener in a viewpoint can expose a separate lead gap without changing any finding',()=>{
  const recovery=require('../src/lib/json-recovery');
  const {unit,answer,sources}=scenario('boundary','risk',false),context=sources.context;
  context.execution={numbered_patch:'context'};
  const p=answer('F');p.hypothesis_verdicts=[];
  const e=p.findings[0].evidence[0];
  p.viewpoint_verdicts=[{viewpoint:'CK-PF-1',verdict:'pass',note:'Examined both branches',evidence:[e,e]}];
  unit.checks=['CK-PF-1'];
  unit.leads=[{id:'L1',tool:'structural',path:e.path,line:4,message:'Condition changed'}];
  const bad=JSON.stringify(p).replace('},{"kind":"code"','},"kind":"code"');
  assert.throws(()=>JSON.parse(bad));
  assert.equal(recovery.citationOpeners(bad),null);
  const recovered=recovery.citationOpeners(bad,null,true);
  assert.deepEqual(recovered?.value,p);
  const completion=require('../src/lib/packet-completion');
  const spec={unit,packetRole:'technical',validate:packet=>validatePacket(packet,{unit,sources,role:'technical',
    items:[],requirements:null,expectedDependencyRefs:[]})};
  const t=completion.target(p,spec.validate(p),context,spec,sources);
  assert.equal(t?.scoped?.kind,'missing_leads');
  const patch={base_hash:t.hash,lead_verdicts:[{lead:'L1',verdict:'triaged_out',note:'Checked the local comparison',evidence:[e]}]};
  const merge=q=>completion.merge(t,q,context,spec);
  for(const invalid of [{...patch,findings:[]},{...patch,base_hash:'old'},{...patch,lead_verdicts:[]},
    {...patch,lead_verdicts:[{...patch.lead_verdicts[0],lead:'L2'}]}])assert.throws(()=>merge(invalid));
  const next=merge(patch);
  assert.deepEqual(next.findings,p.findings);
  assert.deepEqual(spec.validate(next),[]);
  next.findings[0].title='changed';assert.throws(()=>completion.scopeDelta(t,next));
  const ungrounded=merge({...patch,lead_verdicts:[{...patch.lead_verdicts[0],evidence:[]}]});
  assert.ok(spec.validate(ungrounded).length);
});
