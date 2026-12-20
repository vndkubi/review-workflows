'use strict';
// Offline reconstruction. A row is a request for coverage, not proof of a
// behavioural check. Only compare counterfactuals to the recorded attempt,
// with that attempt's own prior obligations.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {verify} = require('./snapshot');
const {readJson,sha256,sha256Value,parseModelJson} = require('../../src/lib/util');
const {stripNulls} = require('../../src/lib/schema');
const {validateRepositoryPacket} = require('../../src/lib/validate');
const {repositoryPrompt} = require('../../src/lib/prompts');
const {redactSecrets} = require('../../src/lib/guard');

const keyOf = f => sha256Value({title:f.title,trigger:f.trigger,impact:f.impact});
function claims(list) {
  const result = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    if (![item?.title,item?.trigger,item?.impact].every(s=>typeof s==='string' && s.trim())) continue;
    const {title,trigger,impact} = item, key = keyOf(item);
    result.set(key,{title,trigger,impact,count:1+(result.get(key)?.count||0)});
  }
  return result;
}

function check(packet,job,prior,errors=validateRepositoryPacket(packet,job)) {
  const current = claims(packet?.findings);
  for (const c of prior) if ((current.get(keyOf(c))?.count||0) < c.count) {
    errors.push('A repair lost or changed a finding. Preserve title, trigger and impact.');
  }
  return errors;
}

// Independent reference for the historical validator. Never use labels to
// decide validity and never write amended candidates back to a run.
function explain(error,packet,job) {
  const match=/^((rows|findings|assessments)\[(\d+)\](?:\.evidence\[(\d+)\])?): cite a nonempty line/.exec(error);
  if (match) {
    const [,at,group,i,j]=match, row=packet[group][i];
    const ref=j===undefined?row:row.evidence[j];
    const part=job.ranges.find(r=>r.id===ref.id);
    if (!part) return {at,code:'EVIDENCE_RANGE'};
    if (!ref.quote.trim()) return {at,code:'EVIDENCE_EMPTY'};
    const matches=part.lines.filter(s=>s===ref.quote).length;
    const code=matches===1?'LINE_UNIQUE':matches>1?'LINE_AMBIGUOUS':
      part.lines.some(s=>s.trim()===ref.quote.trim())?'QUOTE_WHITESPACE':'QUOTE_TEXT';
    return {at,code,in_range:ref.line>=part.start && ref.line<=part.end};
  }
  if(error.startsWith('A repair lost')) return {at:'findings',code:'CLAIM_LOST'};
  if(error.startsWith('Return the assigned')) return {at:'unit',code:'UNIT_ID'};
  if(error.startsWith('Missing IDs')) return {at:job.claims?'assessments':'rows',code:'MISSING_ID'};
  return {at:error.match(/^\$[\w.[\]]*/)?.[0]||'$',code:'OTHER_VALIDATION'};
}

function traceRun(base, id, units, options = {}) {
  const dir = path.join(base,'data',id);
  const json = file => readJson(path.join(dir,file));
  const report=json('report.json'), receipts=json('receipts.json'), attempts=json('attempts.json');
  const {config}=json('manifest.json');
  const {evidenceMode,lineTable,decodeSelections,relocateQuotes}=require('../../src/lib/repository-evidence');
  const mode=evidenceMode(config.evidence_mode);
  assert.equal(sha256Value(config),report.context_digest);
  assert.equal(mode,report.evidence_mode||'literal');
  assert.equal(report.id,id);
  assert.equal(sha256Value(receipts),report.receipts_sha256);
  const calls=[], answers=new Map(), seen=new Set();
  const at = new Map();
  const checkById = new Map(report.checks.map(r=>[r.id,r]));
  const final = new Map();
  for (const f of report.findings) {
    const key = f.id.split('-')[0]+'/'+keyOf(f);
    if (!final.has(key)) final.set(key,[]);
    final.get(key).push(f.id);
  }
  for (const a of attempts) {
    const {key,index,position}=a;
    const r = receipts[key][index];
    const match = /^repository\/(U\d+)(-assessment)?\.json$/.exec(key);
    assert.ok(match);
    assert.equal(calls.length,position);
    assert.equal(a.receipt_sha256,sha256Value(r));
    assert.ok(!seen.has(r.receipt_id),'Duplicate receipt');
    seen.add(r.receipt_id);
    const unit=match[1], judge=Boolean(match[2]), ranges=units.get(unit);
    const job={unit,sha:report.sha,ranges};
    if (judge) job.claims=answers.get(unit).findings.map((f,i)=>({...f,id:'F'+(i+1)}));
    const state = at.get(key)||{prior:[],index:0};
    assert.equal(index,state.index++);
    at.set(key,state);
    const prior=state.prior;
    const prompt=fs.readFileSync(path.join(dir,position+'.prompt'),'utf8');
    assert.equal(sha256(prompt),a.prompt_sha256);
    const table=mode==='id'?lineTable(job,id,report.context_digest):null;
    const expected=redactSecrets(repositoryPrompt(table?.wire||job,r.mode==='repair'?state.repair:null,prior)).text;
    // Fail closed on any extra text: only source, same-run findings, prior
    // obligations and the exact rejected candidate may enter the prompt.
    assert.equal(sha256(prompt),sha256(expected),'Unexpected prompt input at '+r.receipt_id);
    const call={run:id,unit,role:judge?'assessment':'review',receipt:r.receipt_id,
      receipt_sha256:a.receipt_sha256,prompt_sha256:a.prompt_sha256,candidate_sha256:r.candidate_sha256,
      output_sha256:r.output_sha256,mode:r.mode,prior:prior.map(c=>({claim:keyOf(c),count:c.count})),
      expected:(job.claims||ranges).map(it=>it.id),questions:null};
    calls.push(call);
    if (!r.candidate_sha256) {
      assert.ok(r.error_class);
      call.outcome='provider';
      call.failure=r.error_class;
      state.repair=null;
      continue;
    }
    const raw=fs.readFileSync(path.join(dir,position+'.raw'),'utf8');
    assert.equal(sha256(raw),r.candidate_sha256);
    let packet;
    try {
      const parsed=parseModelJson(raw);
      packet=mode==='literal'?stripNulls(parsed):parsed;
    }
    catch(err) {
      assert.equal(r.repair_reason,'syntax');
      call.outcome='syntax';
      state.repair={errors:['output is not one JSON object: '+err.message],previous:raw};
      continue;
    }
    if (mode==='quote') {
      const changes=relocateQuotes(packet,job);
      assert.deepEqual(changes,r.repository_corrections||[]);
    }
    const issues=[];
    const decoded=table?decodeSelections(packet,job,table,issues):{canonical:packet,errors:[]};
    const baseErrors=decoded.errors.length?decoded.errors:validateRepositoryPacket(decoded.canonical,job,issues);
    const oldCount=baseErrors.length;
    const errors=check(packet,job,prior,baseErrors);
    for(let i=oldCount;i<errors.length;i++) issues.push({at:'findings',code:'CLAIM_LOST'});
    if (config.evidence_version) assert.deepEqual(issues,r.repository_issues||[]);
    if (!errors.length) packet=decoded.canonical;
    assert.equal(errors.length,r.validation_errors||0,'Validator drift at '+r.receipt_id);
    assert.equal(!errors.length,Boolean(r.output_sha256));
    call.outcome=errors.length?'rejected':'accepted';
    call.validation_errors=errors.length;
    call.diagnostics=config.evidence_version ? issues : errors.map(e=>explain(e,packet,job));
    call.rows=(packet.rows||[]).map(row=>({id:row.id,verdict:row.verdict,
      report:checkById.get(row.id)?.verdict,sha256:sha256Value(row)}));
    call.findings=(packet.findings||[]).map((item,i)=>({index:i,claim:keyOf(item),sha256:sha256Value(item),
      report_ids:final.get(unit+'/'+keyOf(item))||[]}));
    call.assessments=(packet.assessments||[]).map(row=>({id:row.id,report_id:unit+'-'+row.id,
      verdict:row.verdict,sha256:sha256Value(row)}));
    if (errors.length) {
      state.repair={errors:errors.slice(0,40),previous:JSON.stringify(packet,null,1)};
      const next=new Map(prior.map(c=>[keyOf(c),c]));
      for(const [k,c] of claims(packet.findings)) if((next.get(k)?.count||0)<c.count) next.set(k,c);
      state.prior=[...next.values()];
      assert.deepEqual(state.prior,r.pending_claims||[]);
    } else {
      assert.deepEqual(packet,json(key));
      if (!judge) answers.set(unit,packet);
    }
    if (options.inspect) options.inspect({call,r,job,packet,prior,errors});
  }
  assert.equal(calls.length,Object.values(receipts).flat().length);
  const distribution={accepted:0,rejected:0,syntax:0,provider:0};
  for(const call of calls) distribution[call.outcome]++;
  const keys=new Set(calls.flatMap(c=>(c.findings||[]).map(f=>c.unit+'/'+f.claim)));
  for (const k of final.keys()) assert.ok(keys.has(k));
  return {id,report_sha256:sha256Value(report),distribution,total:calls.length,
    parsed:distribution.accepted+distribution.rejected,prompts_verified:calls.length,
    report_findings:report.findings.length,unreported_keys:[...keys].filter(k=>!final.has(k)).length,
    unknown_rows:report.checks.filter(r=>r.verdict==='cannot_determine').length,calls};
}

function replay(dir,digest,options={}) {
  verify(dir,digest);
  const source=readJson(path.join(dir,'source.json'));
  const index=readJson(path.join(dir,'index.json'));
  const units=new Map(source.units.map(u=>[u.unit,u.ranges]));
  return index.runs.map(({id})=>traceRun(dir,id,units,options));
}
if (require.main===module) {
  require('../../src/lib/util').loadEnv();
  const [dir,digest,dest]=process.argv.slice(2);
  const results=replay(dir,digest);
  fs.writeFileSync(dest,JSON.stringify(results,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify(results.map(({calls,...summary})=>summary)));
}
module.exports={check,keyOf,replay};
