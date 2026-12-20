'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'arw-p2-test-'));
process.env.ARW_RUNS_DIR=root;
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
const lib=n=>require('../src/lib/'+n);
const {names,scenario,manifest,checklist}=require('./fixtures/phase2');
const {measureCase,policies}=require('../scripts/phase2-benchmark');
const project=lib('project-policy'),sec=lib('security-coverage');
function prepare(c,opts={}){
  project.attachAssurance([c.unit],c.parsed,{scenarios:[c.plan],rules:[]},{
    head_sha:c.sources.context.source.head_sha,approved:c.spec,specDigest:c.plan.spec_digest,...opts});
  const packet=c.answer(c.unit.obligations[0].id);
  const validate=()=>lib('validate').validatePacket(packet,{sources:c.sources,unit:c.unit,role:'technical',items:[],requirements:null,expectedDependencyRefs:[]});
  return {packet,v:packet.hypothesis_verdicts[0],validate};
}
for(const family of names)test('P2 evidence and independent review for '+family,()=>{
  for(const variant of ['risk','guard','missing'])for(const spec of [true,false]){
    const r=measureCase(scenario(family,variant,spec),true,true);
    assert.ok(r.ok,JSON.stringify(r));
    assert.deepEqual(r.challengeErrors,[]);
    assert.equal(r.escalation,variant!=='missing');
    assert.ok(r.unchanged);
  }
});
for(const withSpec of [false,true])test('numbered FLOW pins tolerate a redundant identical snapshot, spec='+withSpec,()=>{
  const c=scenario('boundary','risk',withSpec),{packet,v,validate}=prepare(c);
  const expand=p=>lib('numbered-patch').expand({byKey:new Map()},p,c.sources,c.unit.obligations);
  const original=structuredClone(packet);
  for(const check of v.checks){
    const [i]=check.evidence_indices;
    v.evidence[i]={...v.evidence[i],anchor:'F1.'+check.id};
  }
  const raw=structuredClone(packet);
  assert.ok(validate().some(e=>e.includes('unknown field "anchor"')));
  assert.equal(expand(packet).length,v.checks.length);
  assert.deepEqual(packet,original);
  assert.deepEqual(validate(),[]);
  const legacy=structuredClone(raw);
  assert.deepEqual(lib('consequences').expand(legacy,c.unit.obligations,c.sources),[]);
  assert.deepEqual(legacy,raw);
  for(const mutate of [
    (e)=>{e.quote+=' ';},(e)=>{e.start_line++;},(e)=>{e.end_line++;},(e)=>{e.path='other';},
    (e)=>{e.repo='other';},(e)=>{e.revision='reviewed';},(e)=>{e.kind='artifact';},
    (e)=>{e.anchor='F1.change';},(e)=>{e.anchor='F2.invariant';},(e)=>{delete e.quote;},
    (e,row)=>{row.id='other';},(e,row)=>{row.checks[0].evidence_indices=[1];},
    (e,row)=>{row.checks[0].id='other';}
  ]){
    const altered=structuredClone(raw),row=altered.hypothesis_verdicts[0];
    mutate(row.evidence[0],row);
    const before=structuredClone(row.evidence[0]);
    expand(altered);
    assert.deepEqual(row.evidence[0],before);
    assert.ok(lib('schema').validateAgainst('review',altered,'packet').length);
  }
});

test('an unapproved, stale or conflicting SPEC cannot authorize a conclusion',()=>{
  for(const options of [{approved:false},{specDigest:'wrong'},{conflict:true}]){
    const c=scenario('boundary','guard',true);
    const {validate}=prepare(c,options);
    assert.ok(validate().length);
  }
  const c=scenario('boundary','guard',true);
  const {validate}=prepare(c);
  c.sources.context.inputs[0].kind='requirement-unapproved';
  assert.ok(validate().length);
});
test('an unknown cross-service receiver stays open without reading its repository',()=>{
  const c=scenario('retry','risk',false,{denied:true});
  const read=c.sources.code;
  c.sources.code=(p,...args)=>{assert.notEqual(p,'api/Consumer.java');return read(p,...args);};
  const r=measureCase(c,true,true);
  assert.ok(r.ok);
  assert.equal(r.status,'cannot_determine');
  assert.equal(r.escalation,false);
});
test('caller, wrapper and unchanged annotation remain explicit questions across files',()=>{
  for(const language of ['ts','java'])for(const placement of ['local','context','wrapper']){
    const c=scenario('transaction','risk',false,{language});
    if(placement==='context')c.parsed[0].hunks[0].lines.unshift({type:' ',text:'@Transactional'});
    if(placement==='wrapper'){
      const original=c.sources.code;
      const ref=c.plan.refs.caller;
      ref.path='src/Wrapper.'+language;
      c.sources.code=(p,...args)=>original(p===ref.path?c.parsed[0].path:p,...args);
      const answer=c.answer;
      c.answer=id=>{
        const packet=answer(id),v=packet.hypothesis_verdicts[0];
        const index=v.evidence.findIndex(e=>e.start_line===ref.line);
        v.evidence[index].path=ref.path;
        Object.assign(v.checks.find(x=>x.id==='caller'),{result:'supported',evidence_indices:[index]});
        return packet;
      };
    }
    const {validate,v}=prepare(c);
    assert.deepEqual(validate(),[]);
    assert.equal(v.checks.filter(x=>x.id==='caller').length,1);
    v.checks.find(x=>x.id==='caller').result='unknown';
    assert.ok(validate().length);
  }
});
test('empty consumer cannot refute write failure, sequential and protected controls can',()=>{
  for(const control of ['sequential','synchronized','no-op consumer']){
    const c=scenario('concurrency',control==='no-op consumer'?'risk':'guard',false);
    const {v,validate}=prepare(c);
    if(control==='synchronized')v.checks.find(x=>x.id==='overlap').result='supported';
    const write=v.checks.find(x=>x.id==='write_failure');
    if(control==='no-op consumer')write.result='supported';
    assert.deepEqual(validate(),[]);
    if(control==='no-op consumer'){
      v.verdict='refuted';v.finding_ids=[];
      assert.ok(validate().length);
    }
  }
});
test('parallel scheduling alone is not a consequence, and a sequential schedule cannot support a racing write',()=>{
  const c=scenario('concurrency','risk',false);
  const {v,validate}=prepare(c);
  const set=(id,result)=>{v.checks.find(x=>x.id===id).result=result;};
  set('write_failure','refuted');
  assert.ok(validate().length);
  set('overlap','refuted');
  set('write_failure','supported');
  assert.ok(validate().length);
});
test('pinning a full line excludes the normal end-slack match, and missing access cannot schedule a vote',()=>{
  const c=scenario('retry','guard',false);
  const {validate}=prepare(c);
  const read=c.sources.code;
  c.sources.code=(p,...args)=>{
    const lines=read(p,...args)?.slice();
    if(p===c.parsed[0].path)lines.splice(1,0,'shifted();');
    return lines;
  };
  assert.ok(validate().length);
  const blocked=scenario('retry','risk',false);
  blocked.plan.independent=false;
  assert.equal(measureCase(blocked,true,true).escalation,false);
});
test('a contract exemption must be explicitly bound in the owner mapping',()=>{
  const c=scenario('compatibility','guard',false);
  c.plan.excluded=['new_old'];
  const {v,validate}=prepare(c);
  assert.deepEqual(validate(),[]);
  v.checks.find(x=>x.id==='new_old').result='supported';
  v.verdict='supported';
  v.finding_ids=['T1-technical-F1'];
  assert.ok(validate().some(e=>e.includes('exclusion')));
});
test('the scripted repair must supply every field, exact anchor, and linked evidence',async()=>{
  const c=scenario('retry','risk',true);
  const {packet,validate}=prepare(c),good=structuredClone(packet);
  const executor=require('./helpers').scriptedExecutor((prompt,opts,index)=>{
    const i=index+1;
    assert.match(prompt,/same_key/);
    const out=structuredClone(good),v=out.hypothesis_verdicts[0];
    if(i===1)delete v.impact;
    if(i===2)v.checks='wrong';
    if(i===3)v.evidence[1].quote='not in this file';
    if(i===4)v.finding_ids=['foreign'];
    return JSON.stringify(out);
  });
  for(let i=1;i<=5;i++){
    const res=await executor({attemptDir:root,prompt:lib('hypotheses').prompt(c.unit,'technical')});
    Object.assign(packet,JSON.parse(res.output));
    assert.equal(validate().length===0,i===5);
  }
});
test('a split must not duplicate an owner-mapped cross-file obligation',()=>{
  const c=scenario('boundary','guard',false);
  prepare(c);
  c.unit.covers.push('file:other.java');
  assert.equal(lib('context-split').divide(c.unit,{anchors:[],edges:[]}),null);
});
test('a mandatory check cannot disappear from the approval outcome',()=>{
  const unit={id:'T1',kind:'technical',roles:['technical'],covers:[],checks:[],required_policy:[{id:'PRJ-DATA-1',security:true}]};
  const out=lib('outcome').computeOutcome({packets:[],jobs:[],clusters:[],rebuttals:new Map(),units:[unit],items:[]});
  assert.ok(out.gaps.some(g=>g.includes('PRJ-DATA-1')));
  assert.equal(out.complete,false);
  assert.equal(out.product_rules[0].verdict,'not_assigned');
});
test('review freezes the owner register and shows a missing chain without turning it into a pass',async()=>{
  const {makeRepo}=require('./helpers'),repo=makeRepo();
  process.env.ARW_PROJECTS_DIR=path.join(root,'integration');
  process.env.ARW_ASSURANCE='review';
  const dir=project.projectDir(manifest.repo),file='billing/fees.py';
  fs.mkdirSync(dir,{recursive:true});
  const rules=[{...manifest.rules[2],paths:['billing/**']}];
  const body='- PRJ-DATA-1: Review business rule.\n  - source: DEMO ORG-DATA-03\n  - paths: billing/**\n  - security: true\n';
  const hash=lib('util').sha256;
  const plan={id:'late',family:'boundary',priority:'P2',paths:['billing/**'],refs:{
    change:{path:file,line:2,hash:hash('    if days > 30:')}}};
  fs.writeFileSync(path.join(dir,'checklist.md'),body);
  fs.writeFileSync(dir+'.assurance.json',JSON.stringify({...manifest,rules,checklist_sha256:hash(body),scenarios:[plan]}));
  const {validation,report}=await lib('pr-review').reviewPr({repo:manifest.repo,pr:27,executor:require('./fixtures/fake-review-executor'),
    prepared:{info:{title:'fixture',body:'',headRefName:'feature',baseRefName:'main',url:null},checkout:repo.dir,base:repo.base,head:repo.head},skipSynthesis:true,skipRebuttals:true});
  const row=validation.hypotheses.find(r=>r.rule==='CONSEQUENCE');
  assert.equal(row?.verdict,'cannot_determine');
  assert.equal(validation.complete,false);
  assert.ok(validation.gaps.some(g=>g.includes('PRJ-DATA-1')));
  assert.equal(validation.product_rules[0].source,'DEMO ORG-DATA-03');
  assert.equal(validation.product_rules[0].verdict,'cannot_determine');
  const text=fs.readFileSync(report,'utf8');
  assert.match(text,/Request evidence.*invariant/);
  assert.match(text,/Required coverage: 0\/1/);
  assert.match(text,/Mandatory product rules/);
  const runDir=lib('runs').prDir(manifest.repo,27),freeze=lib('freeze'),context=freeze.loadContext(runDir);
  assert.ok(context.inputs.some(i=>i.id==='project-assurance'));
  fs.appendFileSync(dir+'.assurance.json','\n');
  assert.ok(freeze.verifyContext(runDir,context).some(s=>s.includes('project-assurance')));
});
test('expected product rules survive scope changes and cannot vanish with a missing checklist',()=>{
  const rows=policies(root);
  assert.deepEqual(rows.filter(r=>!r.ok),[]);
});
test('expected security failures, exemptions, gaps and classification are separate',()=>{
  const rules=manifest.rules;
  const units=['A','B','C','D'].map((id,i)=>({id,checks:i===3?['PRJ-NEW-1']:['PRJ-DATA-1'],
    required_policy:[{id:'PRJ-DATA-1',security:true}]}));
  const checks=['fail','not_applicable','pass'].map((verdict,i)=>({unit_id:units[i].id,viewpoint:'PRJ-DATA-1',verdict}));
  const r=sec.coverage({units,checks,rules,assessment:'NOT_RUN'});
  assert.equal(r.status,'INCOMPLETE');
  assert.equal(r.required.expected,4);
  assert.equal(r.required.assigned,3);
  assert.equal(r.required.open,1);
  assert.equal(r.unclassified.length,1);
  assert.equal(r.counts.not_applicable,1);
  assert.equal(r.counts.fail,1);
  const ok=sec.coverage({units:units.slice(0,3),checks,rules,assessment:'NOT_RUN'});
  assert.equal(ok.status,'COMPLETE');
  assert.equal(ok.independent,'NOT_RUN');
  assert.match(sec.summary(ok).join(' '),/Security failures: 1/);
  assert.match(sec.details(r).join(' '),/PRJ-DATA-1.*[Mm]issing/);
});
test('four security gaps remain actionable with zero failures, stale is never clear',()=>{
  const units=['T1','T3','T4','T5'].map(id=>({id,checks:['CK-SC-2']}));
  const r=sec.coverage({units,checks:[],assessment:'NOT_RUN'});
  assert.equal(r.open,4);
  assert.match(sec.summary(r).join(' '),/Resolve 4/);
  assert.equal(sec.coverage({unavailable:'STALE'}).status,'STALE');
});
test('rules and source use the trusted project location, not paths in the reviewed tree',()=>{
  process.env.ARW_PROJECTS_DIR=path.join(root,'identity');
  const dir=project.projectDir(manifest.repo);
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'checklist.md'),checklist);
  for(const edit of [{repo:'acme/other'},{owner:''},{rules:[{...manifest.rules[0],source:'wrong'}]}]){
    fs.writeFileSync(dir+'.assurance.json',JSON.stringify({...manifest,...edit}));
    assert.throws(()=>project.loadProject(manifest.repo));
  }
});
test('a mapping cannot suppress a different unresolved checklist obligation',()=>{
  const c=scenario('transaction','missing',false);
  const {packet}=prepare(c);
  c.unit.checks=['CK-SC-1'];
  packet.viewpoint_verdicts=[{viewpoint:'CK-SC-1',verdict:'cannot_determine'}];
  const target=lib('assurance').independentTarget([c.unit],[{unit_id:c.unit.id,packet}],[],c.sources);
  assert.equal(target?.reason,'CK-SC-1');
});
test('product mappings are bound to the planned register across the freeze boundary',()=>{
  const repo=require('./helpers').makeRepo();
  process.env.ARW_PROJECTS_DIR=path.join(root,'drift');
  const dir=project.projectDir(manifest.repo);
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'checklist.md'),checklist);
  fs.writeFileSync(dir+'.assurance.json',JSON.stringify(manifest));
  const context={runDir:root,project:manifest.repo,checkout:repo.dir,base:repo.base,head:repo.head,
    changed:[],reviewable:[],inputs:[],patch:'',review:{units:[]},assuranceDigest:null};
  assert.throws(()=>lib('freeze').freezeContext(context),/changed during planning/);
});
test('review with and without a permitted independent response retains the primary gap',async()=>{
  const {makeRepo,FEES_HEAD}=require('./helpers'),repo=makeRepo();
  Object.assign(process.env,{ARW_PROJECTS_DIR:path.join(root,'challenge'),ARW_ASSURANCE:'review',
    ARW_MAX_CALLS:'20',ARW_MAX_INPUT_TOKENS:'1000000',ARW_HOTSPOT_VOTE:'off'});
  const dir=project.projectDir(manifest.repo),file='billing/fees.py',hash=lib('util').sha256;
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'checklist.md'),'');
  const s=scenario('boundary','risk',false).plan;
  s.paths=['billing/**'];
  for(const [key,r] of Object.entries(s.refs)){
    r.path=file;
    r.line=key==='invariant'?1:2;
    r.hash=hash(key==='invariant'?'def late_fee(days):':FEES_HEAD.split('\n')[1]);
  }
  fs.writeFileSync(dir+'.assurance.json',JSON.stringify({...manifest,rules:[],checklist_sha256:hash(''),scenarios:[s]}));
  for(const enabled of [0,1]){
    process.env.ARW_ASSURANCE_ESCALATE=enabled?'on':'off';
    let count=0;
    const {validation:v}=await lib('pr-review').reviewPr({repo:manifest.repo,pr:31+enabled,
      executor:async opts=>{
        if(opts.prompt.includes('assigned consequence'))count++;
        return require('./fixtures/fake-review-executor')(opts);
      },
      prepared:{info:{title:'fixture',body:'',headRefName:'feature',baseRefName:'main',url:null},checkout:repo.dir,base:repo.base,head:repo.head},skipSynthesis:true,skipRebuttals:true});
    assert.equal(count,enabled);
    assert.ok(v.gaps.some(g=>g.includes('FLOW-late')||g.includes('FLOW-flow1')));
    assert.equal(v.complete,false);
    if(enabled)assert.ok(v.jobs.some(j=>j.unit_id.endsWith('_vote')&&j.status==='EXECUTED_PASS'));
  }
});
