'use strict';
// Offline V1 and V2. A recovered packet is an observation at one historical
// attempt. Later attempts depended on the old decision and are not a forecast.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {replay,check,keyOf} = require('./replay');
const {repositoryUsage} = require('../../src/lib/repository-report');
const {lineTable,decodeSelections,relocateQuotes} = require('../../src/lib/repository-evidence');
const {readJson,sha256Value,loadEnv} = require('../../src/lib/util');
const {validateRepositoryPacket} = require('../../src/lib/validate');
const {repositoryPrompt} = require('../../src/lib/prompts');
const {redactSecrets} = require('../../src/lib/guard');

function project(packet,job,table) {
  const wire=structuredClone(packet);
  const select = entry=>{
    if (entry.verdict==='cannot_determine' && entry.line===0 && entry.quote==='') {
      entry.ref='';
    } else {
      const r=table.wire.ranges.find(it=>it.id===entry.id);
      const [ref,text]=r.lines[entry.line-r.start];
      assert.equal(text,entry.quote);
      entry.ref=ref;
    }
    delete entry.line;
    delete entry.quote;
  };
  for (const row of wire.rows || []) select(row);
  for (const item of wire.findings || wire.assessments) item.evidence.forEach(select);
  const {canonical,errors}=decodeSelections(wire,job,table,[]);
  assert.deepEqual(errors,[]);
  assert.deepEqual(canonical,packet);
}

function compare(dir,digest) {
  const byRun=new Map();
  const reports=replay(dir,digest,{inspect({call,job,packet,prior,errors}) {
    if (!byRun.has(call.run)) byRun.set(call.run,[]);
    const issues=[];
    validateRepositoryPacket(packet,job,issues);
    assert.deepEqual(issues.filter(i=>i.code!=='CONTEXT_GAP'),
      call.diagnostics.filter(i=>!['CLAIM_LOST','CONTEXT_GAP'].includes(i.code)));
    const copy=structuredClone(packet);
    const changes=relocateQuotes(copy,job);
    const after=check(copy,job,prior);
    // Reversibility and provenance are checked independently of the validator.
    const undo=structuredClone(copy);
    for (const {at,id,from,to} of changes) {
      const entry=at.match(/\w+/g).reduce((obj,k)=>obj[k],undo);
      const range=job.ranges.find(r=>r.id===id);
      assert.equal(entry.line,to);
      assert.equal(entry.id,id);
      assert.ok(from>=range.start && from<=range.end && from!==to);
      assert.ok(entry.quote.trim() && range.lines[to-range.start]===entry.quote);
      assert.equal(range.lines.filter(text=>text===entry.quote).length,1);
      entry.line=from;
    }
    assert.deepEqual(undo,packet);
    assert.equal(errors.length-after.length,changes.length);
    if (!after.length) project(copy,job,lineTable(job,call.run,digest));
    byRun.get(call.run).push({unit:call.unit,role:call.role,receipt:call.receipt,before:errors.length,after:after.length,
      changes,claims:(copy.findings||[]).map(keyOf),
      reviewed:(copy.rows||[]).filter(row=>row.verdict==='reviewed').map(row=>row.id)});
  }});
  const source=readJson(path.join(dir,'source.json'));
  const {sha}=readJson(path.join(dir,'index.json'));
  const selectors={jobs:0,ranges:0,lines:0,bytes_literal:0,bytes_id:0};
  const seen=new Set();
  for(const {unit,ranges} of source.units) {
    const job={unit,sha,ranges};
    const table=lineTable(job,'offline',digest);
    const rendered=redactSecrets(repositoryPrompt(table.wire)).text;
    assert.ok(rendered.includes('\n'+JSON.stringify(table.wire.ranges)+'\n<<<END UNTRUSTED REPOSITORY>>>'));
    selectors.bytes_literal+=Buffer.byteLength(repositoryPrompt(job));
    selectors.bytes_id+=Buffer.byteLength(rendered);
    selectors.jobs++;
    for (const [i,r] of ranges.entries()) {
      selectors.ranges++;
      for (const [j,quote] of r.lines.entries()) {
        const [ref,text]=table.wire.ranges[i].lines[j];
        assert.equal(text,quote);
        assert.deepEqual(table.byRef.get(ref),{id:r.id,line:r.start+j,quote});
        assert.ok(!seen.has(ref));
        seen.add(ref);
        selectors.lines++;
      }
    }
  }
  const results=reports.map(report=>{
    const list=byRun.get(report.id)||[];
    const orig=file=>readJson(path.join(dir,'data',report.id,file+'.json'));
    assert.equal(orig('report').evidence_mode||'literal','literal','This comparison needs a literal control');
    const usage=repositoryUsage(orig('receipts'));
    const before=orig('report').usage;
    for (const field of ['input_tokens','cached_input_tokens','output_tokens','reasoning_output_tokens','calls']) {
      assert.equal(usage[field],before[field]);
    }
    const initial=report.calls.filter((c,i,all)=>c.role==='review' && all.findIndex(x=>x.role==='review' && x.unit===c.unit)===i);
    const first=list.filter(c=>initial.some(x=>x.receipt===c.receipt));
    const earliest=new Map();
    for (const c of list) if (!c.after && c.role==='review' && !earliest.has(c.unit)) earliest.set(c.unit,c);
    // This second view deliberately uses knowledge of the future. Keep all
    // historically accepted reviews, and for each unfinished unit require
    // all claim multiplicities ever observed. Use the latest eligible packet
    // as in the original retrospective. Neither view predicts latency.
    const hindsight=new Map();
    for (const c of list) if (!c.before && c.role==='review') hindsight.set(c.unit,c);
    for (const c of [...list].reverse()) {
      if(c.after || c.role!=='review' || hindsight.has(c.unit)) continue;
      const includes=other=>{
        const rest=[...c.claims];
        for(const key of other.claims) {
          const i=rest.indexOf(key);
          if(i===-1) return false;
          rest.splice(i,1);
        }
        return true;
      };
      if(list.filter(item=>item.unit===c.unit && item.role==='review').every(includes)) hindsight.set(c.unit,c);
    }
    const covered=chosen=>{
      const ids=new Set([...chosen.values()].flatMap(c=>c.reviewed));
      const parts=source.units.flatMap(u=>u.ranges);
      const ok=parts.filter(r=>ids.has(r.id));
      const missing=new Set(parts.filter(r=>!ids.has(r.id)).map(r=>r.path));
      return {packets:chosen.size,ranges:ok.length,lines:ok.reduce((n,r)=>n+r.lines.length,0),
        files:new Set(ok.map(r=>r.path).filter(p=>!missing.has(p))).size};
    };
    const late=new Map();
    for (const c of list) {
      if (c.role!=='review' || !earliest.has(c.unit)) continue;
      const retained=[...earliest.get(c.unit).claims];
      for (const claim of c.claims) {
        const i=retained.indexOf(claim);
        if (i===-1) {
          const key=c.unit+'/'+claim;
          if (!late.has(key)) late.set(key,{unit:c.unit,claim,reported:false,first:c.receipt});
          if (!c.before) late.get(key).reported=true;
        }
        else retained.splice(i,1);
      }
    }
    return {id:report.id,verified:report.prompts_verified,usage_before:before.missing,usage,
      rejected:report.distribution.rejected,recovered:list.filter(c=>c.before && !c.after).length,
      corrections:list.reduce((n,c)=>n+c.changes.length,0),remaining:list.reduce((n,c)=>n+c.after,0),
      first_review:{jobs:initial.length,before:first.filter(c=>!c.before).length,after:first.filter(c=>!c.after).length},
      earliest:covered(earliest),hindsight:covered(hindsight),later_only:[...late.values()],
      id_round_trips:list.filter(c=>!c.after).length,attempts:list};
  });
  return {baseline_trace:sha256Value(reports),selectors,results};
}
if(require.main===module){
  loadEnv();
  const [dir,digest,dest]=process.argv.slice(2);
  const data=compare(dir,digest);
  fs.writeFileSync(dest,JSON.stringify(data,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({...data,results:data.results.map(({attempts,...r})=>r)}));
}
module.exports={compare};
