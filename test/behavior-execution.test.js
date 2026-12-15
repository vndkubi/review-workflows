'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const fs=require('node:fs'),path=require('node:path');
const {tmpDir}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir();
const {canonical,verify,ingest,records}=require('../src/lib/behavior/execution');
const {sha256}=require('../src/lib/util');
const {publicKey,privateKey}=crypto.generateKeyPairSync('ed25519');
const d=x=>sha256(String(x));
const data={context_digest:d('context'),repo:'owner/demo',base:'a'.repeat(40),head:'b'.repeat(40),
  assessments:[{id:'1'.repeat(24),observable_ids:['2'.repeat(24)],status:'POTENTIAL_IMPACT'}]};
const key={issuer:'ci',key_id:'team',repositories:[data.repo],not_before:'2020-01-01T00:00:00Z',expires_at:'2099-01-01T00:00:00Z',
 public_key:publicKey.export({format:'pem',type:'spki'}),revoked:false};
const signed=m=>crypto.sign(null,Buffer.from(canonical(m)),privateKey).toString('base64');
function bundle(patch=()=>{}){
 const meta={input_digest:d(1),scenario_digest:d(2),environment_digest:d(3),runner_digest:d(4)};
 const run=(v,i)=>({...meta,run_id:v+i,completed:true,outcome_digest:d(v)});
 const m={schema_version:'1.0',key_id:'team',issuer:'ci',repository:data.repo,context_digest:data.context_digest,
   base_sha:data.base,head_sha:data.head,assessment_id:data.assessments[0].id,observable_id:'2'.repeat(24),scenario_id:'s1',
   ...meta,issued_at:'2024-01-01T00:00:00Z',observations:{base:[1,2,3].map(i=>run('a',i)),head:[1,2,3].map(i=>run('b',i))},
   artifacts:[{id:'log',type:'text',sha256:d('ok')}]};
 patch(m);
 return {manifest:m,signature:signed(m),artifacts:[{id:'log',content:'ok'}]};
}
test('signed results bind both observations, source, scenario, issuer and environment',()=>{
 assert.equal(verify(bundle(),data,[key]).status,'OBSERVED_DIFFERENCE');
 for(const field of ['environment_digest','input_digest','scenario_digest','runner_digest'])
   assert.throws(()=>verify(bundle(m=>m.observations.head[0][field]=d('tamper')),data,[key]));
 for(const field of ['base_sha','head_sha','context_digest','repository','issuer','key_id','assessment_id','observable_id'])
   assert.throws(()=>verify(bundle(m=>m[field]='bad'),data,[key]));
 for(const k of [{revoked:true},{expires_at:'2021-01-01T00:00:00Z'},{repositories:['other/repo']}])
   assert.throws(()=>verify(bundle(),data,[{...key,...k}]));
 assert.throws(()=>verify(bundle(),data,[]));
 const wrong=bundle();wrong.manifest.scenario_id='forged';assert.throws(()=>verify(wrong,data,[key]));
 const broken=bundle();broken.artifacts[0].content='changed';assert.throws(()=>verify(broken,data,[key]));
 assert.throws(()=>verify(bundle(m=>m.observations.head=[]),data,[key]));
 assert.equal(verify(bundle(m=>m.observations.head[0].completed=false),data,[key]).status,'ENVIRONMENT_BLOCKED');
 assert.equal(verify(bundle(m=>m.observations.head[0].outcome_digest=d('x')),data,[key]).status,'CONFLICTING_EVIDENCE');
 assert.equal(verify(bundle(m=>m.observations.head.forEach(x=>x.outcome_digest=d('a'))),data,[key]).status,'OBSERVED_EQUAL');
});
test('imports are append-only and unverified payloads stay outside the snapshot',()=>{
 const dir=tmpDir(),file=path.join(dir,'input.json'),keys=path.join(dir,'keys.json');
 fs.writeFileSync(file,JSON.stringify(bundle()));fs.writeFileSync(keys,JSON.stringify([key]));
 const a=ingest(dir,file,data,keys);
 assert.equal(a.status,'OBSERVED_DIFFERENCE');
 assert.equal(ingest(dir,file,data,keys).duplicate,true);
 assert.equal(records(dir,data,keys).length,1);
 fs.writeFileSync(keys,'[]');
 assert.equal(records(dir,data,keys)[0].status,'UNVERIFIED_IMPORT');
 fs.writeFileSync(file,JSON.stringify({bad:'not-a-trusted-payload'}));
 const b=ingest(dir,file,data,keys);
 assert.equal(b.status,'UNVERIFIED_IMPORT');
 assert.ok(!JSON.stringify(records(dir,data,keys)).includes('not-a-trusted-payload'));
});

test('conflicts require the same scenario, input and observation',()=>{
 const a={...data.assessments[0],entry:'Demo#f(boolean)',inputs:[false],observable_id:'2'.repeat(24),status:'EXCLUDED_IN_SCOPE'};
 const snapshot={...data,assessments:[a]};
 const exact=bundle(m=>{
   m.input_digest=sha256(JSON.stringify(a.inputs));
   m.scenario_digest=sha256(JSON.stringify({entry:a.entry,observable_id:m.observable_id}));
   for(const r of [...m.observations.base,...m.observations.head]){
     r.input_digest=m.input_digest;r.scenario_digest=m.scenario_digest;
   }
 });
 assert.equal(verify(exact,snapshot,[key]).status,'CONFLICTING_EVIDENCE');
 assert.equal(verify(bundle(),snapshot,[key]).status,'OBSERVED_DIFFERENCE');
 const dir=tmpDir(),file=path.join(dir,'result.json'),keys=path.join(dir,'keys.json');
 fs.writeFileSync(keys,JSON.stringify([key]));
 fs.writeFileSync(file,JSON.stringify(bundle()));
 ingest(dir,file,data,keys);
 fs.writeFileSync(file,JSON.stringify(bundle(m=>m.observations.head.forEach(r=>r.outcome_digest=d('a')))));
 assert.equal(ingest(dir,file,data,keys).status,'CONFLICTING_EVIDENCE');
 assert.ok(records(dir,data,keys).every(r=>r.status==='CONFLICTING_EVIDENCE'));
});

test('a frozen review binds the snapshot and admits verified references on explicit replan only',t=>{
 const {freezeContext,revisionDir}=require('../src/lib/freeze');
 const {inspect,fingerprint,carry}=require('../src/lib/behavior/view');
 const {dir:checkout,base,head}=require('./helpers').makeRepo();
 const dir=require('../src/lib/runs').prDir(data.repo,45),file=path.join(dir,'bundle.json'),keys=path.join(dir,'keys.json');
 const a={...data.assessments[0],change_id:'change'};
 const snapshot={version:2,config:{mode:'shadow'},repo:data.repo,base,head,changes:[{id:'change'}],
   impacts:[],assessments:[a],observables:[{id:a.observable_ids[0]}],gaps:[],causal_paths:[{change_id:'change',observable_id:a.observable_ids[0]}]};
 const ctx=freezeContext({checkout,runDir:dir,base,head,project:data.repo,changed:[],reviewable:[],patch:'',review:{units:[]},
   inputs:[{id:'behavior-binding',kind:'evidence',content:fingerprint(snapshot)}]});
 const target=path.join(revisionDir(dir,ctx.context_id),'behavior.json');
 const store=b=>fs.writeFileSync(target,JSON.stringify({data:b,digest:sha256(JSON.stringify(b))}));
 const b={...snapshot,context_id:ctx.context_id,context_digest:ctx.context_digest};
 store(b);
 const result=bundle(m=>Object.assign(m,{base_sha:base,head_sha:head,context_digest:ctx.context_digest}));
 fs.writeFileSync(keys,JSON.stringify([key]));
 fs.writeFileSync(file,JSON.stringify(result));
 const prior=process.env.ARW_BEHAVIOR_TRUST_STORE;
 try{
   process.env.ARW_BEHAVIOR_TRUST_STORE=keys;
   assert.equal(inspect(dir,'import',{bundle:file}).status,'OBSERVED_DIFFERENCE');
   assert.equal(inspect(dir,'trace',{change:'change'}).assessments[0].observations.length,1);
   fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify({identity:{repo:data.repo,pr:45}}));
   fs.writeFileSync(path.join(path.dirname(target),'validation.json'),JSON.stringify({
     context_id:ctx.context_id,context_digest:ctx.context_digest,findings:[],jobs:[]}));
   const dashboard=()=>require('../src/web/data').prDetail('owner__demo__45','behavior').behavior;
   const original=fs.readFileSync;
   const reads=t.mock.method(fs,'readFileSync',function(...args){return original.apply(this,args);});
   assert.equal(dashboard().assessments[0].observations.length,1);
   assert.equal(reads.mock.calls.filter(c=>c.arguments[0]===target).length,1);
   reads.mock.restore();
   assert.throws(()=>inspect(dir,'show',{context:'stale'}));
   const next=structuredClone(snapshot);
   carry(dir,next);assert.equal(next.assessments[0].verified_imports,undefined);
   next.config.mode='review';carry(dir,next);
   assert.equal(next.assessments[0].verified_imports[0].status,'OBSERVED_DIFFERENCE');
   fs.writeFileSync(keys,JSON.stringify([{...key,revoked:true}]));
   assert.equal(inspect(dir,'verify').imports[0].status,'UNVERIFIED_IMPORT');
   assert.equal(dashboard().imports[0].status,'UNVERIFIED_IMPORT');
   store({...b,assessments:[]});
   assert.throws(()=>inspect(dir),/Unbound/);
   assert.equal(dashboard().gaps[0].reason,'INVALID_BEHAVIOR_SNAPSHOT');
   store({...b,version:1});
   assert.throws(()=>inspect(dir),/Unbound/);
   assert.equal(dashboard().gaps[0].reason,'INVALID_BEHAVIOR_SNAPSHOT');
 }finally{
   if(prior===undefined)delete process.env.ARW_BEHAVIOR_TRUST_STORE;
   else process.env.ARW_BEHAVIOR_TRUST_STORE=prior;
 }
});
