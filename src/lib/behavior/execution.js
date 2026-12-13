'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {sha256}=require('../util');
const MiB=1024*1024;
const digest=/^[a-f0-9]{64}$/,identifier=/^[a-zA-Z0-9_-]{1,100}$/;
const common=['input_digest','scenario_digest','environment_digest','runner_digest'];
function check(ok,code){if(!ok)throw Error(code);}
function shape(value,keys){
  check(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k)),'INVALID_SCHEMA');
}
// RFC 8785 subset. Manifests contain only strings, booleans, arrays and
// records. Reject lone surrogates before UTF-8 conversion.
function canonical(value){
  if(typeof value==='string'){
    check(!/[\uD800-\uDFFF]/u.test(value),'INVALID_UNICODE');
    return JSON.stringify(value);
  }
  if(typeof value==='boolean')return String(value);
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  check(value&&typeof value==='object','UNSUPPORTED_VALUE');
  return '{'+Object.keys(value).sort().map(k=>canonical(k)+':'+canonical(value[k])).join(',')+'}';
}
function verify(bundle,data,keys,stored=false){
  shape(bundle,['manifest','signature','artifacts']);
  const m=bundle.manifest;
  shape(m,['schema_version','issuer','key_id','repository','context_digest','base_sha','head_sha',
    'assessment_id','observable_id','scenario_id',...common,'issued_at','observations','artifacts']);
  check(m.schema_version==='1.0'&&['issuer','key_id','scenario_id','assessment_id','observable_id'].every(k=>typeof m[k]==='string'&&identifier.test(m[k])),'INVALID_HEADER');
  const bytes=Buffer.from(canonical(m));
  check(bytes.length<=2*MiB,'MANIFEST_LIMIT');
  const matches=keys.filter(k=>k.issuer===m.issuer&&k.key_id===m.key_id);
  check(matches.length===1,'UNKNOWN_KEY');
  const key=matches[0],now=Date.now(),issued=Date.parse(m.issued_at);
  check(key.revoked===false&&Array.isArray(key.repositories)&&key.repositories.includes(data.repo),'UNTRUSTED_SCOPE');
  check(typeof m.issued_at==='string'&&m.issued_at.endsWith('Z')&&Date.parse(key.not_before)<=issued&&issued<=now&&now<Date.parse(key.expires_at),'EXPIRED_OR_FUTURE');
  check(typeof key.public_key==='string'&&key.public_key.startsWith('-----BEGIN PUBLIC KEY-----'),'PUBLIC_KEY_REQUIRED');
  const pub=crypto.createPublicKey(key.public_key);
  check(pub.asymmetricKeyType==='ed25519'&&typeof bundle.signature==='string'&&/^[A-Za-z0-9+/]{86}==$/.test(bundle.signature)&&
    crypto.verify(null,bytes,pub,Buffer.from(bundle.signature,'base64')),'INVALID_SIGNATURE');
  check(m.repository===data.repo&&m.base_sha===data.base&&m.head_sha===data.head&&m.context_digest===data.context_digest,'STALE_CONTEXT');
  const a=data.assessments?.find(x=>x.id===m.assessment_id);
  check(a?.observable_ids?.includes(m.observable_id),'UNKNOWN_OBSERVABLE');
  check(Array.isArray(m.artifacts)&&Array.isArray(bundle.artifacts)&&m.artifacts.length<=100&&(stored||m.artifacts.length===bundle.artifacts.length),'INVALID_ARTIFACTS');
  const ids=new Set();
  m.artifacts.forEach((f,i)=>{
    const body=bundle.artifacts[i];
    shape(f,['id','type','sha256']);if(!stored)shape(body,['id','content']);
    check(typeof f.id==='string'&&identifier.test(f.id)&&!ids.has(f.id)&&(stored||f.id===body.id)&&digest.test(f.sha256)&&['json','text'].includes(f.type),'INVALID_ARTIFACT_ID');
    ids.add(f.id);if(stored)return;
    check(typeof body.content==='string'&&!body.content.includes('\0')&&sha256(body.content)===f.sha256,'ARTIFACT_MISMATCH');
    if(f.type==='json')JSON.parse(body.content);
  });
  shape(m.observations,['base','head']);
  const runs=new Set();
  let blocked=false,unstable=false;
  const values=['base','head'].map(side=>{
    const rows=m.observations[side];
    check(Array.isArray(rows)&&rows.length>=3&&rows.length<=100,'MISSING_RUNS');
    for(const r of rows){
      shape(r,[...common,'completed','outcome_digest','run_id']);
      check(typeof r.completed==='boolean'&&typeof r.run_id==='string'&&identifier.test(r.run_id)&&!runs.has(r.run_id),'INVALID_RUN');
      runs.add(r.run_id);
      check(common.every(k=>typeof m[k]==='string'&&digest.test(m[k])&&r[k]===m[k])&&typeof r.outcome_digest==='string'&&digest.test(r.outcome_digest),'INCOMPARABLE_RUNS');
      if(!r.completed)blocked=true;
    }
    if(new Set(rows.map(r=>r.outcome_digest)).size>1)unstable=true;
    return rows[0].outcome_digest;
  });
  const different=values[0]!==values[1];
  const sameScenario=a.entry&&a.observable_id===m.observable_id&&
    m.scenario_digest===sha256(JSON.stringify({entry:a.entry,observable_id:m.observable_id}))&&
    m.input_digest===sha256(JSON.stringify(a.inputs));
  const conflict=sameScenario&&(different?a.status==='EXCLUDED_IN_SCOPE':
    ['STATIC_DIFFERENCE','CONDITIONAL_IMPACT'].includes(a.status));
  return {assessment_id:a.id,observable_id:m.observable_id,scenario_id:m.scenario_id,issuer:m.issuer,
    pair:sha256(JSON.stringify([m.observable_id,...common.map(k=>m[k])])),outcomes:values,
    status:blocked?'ENVIRONMENT_BLOCKED':unstable||conflict?'CONFLICTING_EVIDENCE':different?'OBSERVED_DIFFERENCE':'OBSERVED_EQUAL',
    attribution:'UNATTRIBUTED'};
}
function fileText(file,max){
  const stat=fs.lstatSync(file);
  check(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<=max,'INVALID_LOCAL_FILE');
  const raw=fs.readFileSync(file);
  check(raw.length<=max,'FILE_LIMIT');
  return new TextDecoder('utf-8',{fatal:true}).decode(raw);
}
function trust(file,checkout){
  if(!file)return [];
  check(path.isAbsolute(file),'ABSOLUTE_TRUST_PATH_REQUIRED');
  if(checkout){
    const rel=path.relative(fs.realpathSync(checkout),fs.realpathSync(file));
    check(path.isAbsolute(rel)||rel.startsWith('..'+path.sep),'TRUST_STORE_INSIDE_CHECKOUT');
  }
  const keys=JSON.parse(fileText(file,MiB));
  check(Array.isArray(keys),'INVALID_TRUST_STORE');
  return keys;
}
function directory(dir,create){
  const target=path.join(dir,'observations');
  if(create&&!fs.existsSync(target))fs.mkdirSync(target,{mode:0o700});
  if(fs.existsSync(target))check(fs.lstatSync(target).isDirectory()&&!fs.lstatSync(target).isSymbolicLink(),'INVALID_STORAGE');
  return target;
}
function reject(err){
  return {status:'UNVERIFIED_IMPORT',reason:/^[A-Z_]{1,64}$/.test(err.message)?err.message:'INVALID_BUNDLE'};
}
function ingest(dir,file,data,keys=process.env.ARW_BEHAVIOR_TRUST_STORE,checkout){
  const text=fileText(file,20*MiB);
  let result,body;
  try{
    const bundle=JSON.parse(text);
    result=verify(bundle,data,trust(keys,checkout));
    // No payloads, keys or logs enter the review graph. Retain only signed
    // metadata and verified hashes. The original artifacts stay with the issuer.
    body={manifest:bundle.manifest,signature:bundle.signature};
  }catch(err){result=reject(err);body={...result,source_hash:sha256(text)};}
  const raw=JSON.stringify(body),id=sha256(raw);
  function current(){
    return result.status==='UNVERIFIED_IMPORT'?{...result,id}:
      records(dir,data,keys,checkout).find(r=>r.id===id);
  }
  const dest=path.join(directory(dir,true),id+'.json');
  try{fs.writeFileSync(dest,raw,{flag:'wx',mode:0o600});}
  catch(e){if(e.code!=='EEXIST'||fileText(dest,3*MiB)!==raw)throw e;return {...current(),duplicate:true};}
  return current();
}
function records(dir,data,keys=process.env.ARW_BEHAVIOR_TRUST_STORE,checkout){
  const target=directory(dir,false);
  if(!fs.existsSync(target))return [];
  const results=[];
  for(const name of fs.readdirSync(target).sort()){
    if(!/^[a-f0-9]{64}\.json$/.test(name))continue;
    const id=name.slice(0,-5);
    try{
      const text=fileText(path.join(target,name),3*MiB);
      check(sha256(text)===id,'IMPORT_DRIFT');
      const b=JSON.parse(text);
      if(!b.manifest)throw Error(b.reason||'UNVERIFIED_IMPORT');
      results.push({id,...verify({...b,artifacts:[]},data,trust(keys,checkout),true)});
    }catch(err){results.push({id,...reject(err)});}
  }
  const groups=new Map();
  for(const r of results)if(r.pair&&r.status!=='ENVIRONMENT_BLOCKED'){
    if(!groups.has(r.pair))groups.set(r.pair,new Set());
    groups.get(r.pair).add(JSON.stringify(r.outcomes));
  }
  for(const r of results)if(groups.get(r.pair)?.size>1&&r.status!=='ENVIRONMENT_BLOCKED')r.status='CONFLICTING_EVIDENCE';
  return results;
}
module.exports={canonical,verify,ingest,records};
