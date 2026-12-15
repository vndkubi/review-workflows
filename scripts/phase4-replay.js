'use strict';
// Offline only. Stored answers are observations, converted answers are fixtures.
// Replay at the graph section boundary so unrelated prompt bytes stay exact.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {makeSources,validatePacket} = require('../src/lib/validate');
const {sha256,parseModelJson} = require('../src/lib/util');
const format = require('../src/lib/evidence-format');
const graph = require('../src/lib/evidence-graph');
const completion = require('../src/lib/packet-completion');
const name = process.argv[2] || 'phase4-d1-d2';
assert.match(name,/^[A-Za-z0-9_-]+$/);
const out = path.join('_study',name)+'/';
const isolation = [];
const read = file => fs.readFileSync(file,'utf8');
const json = file => JSON.parse(read(file));
const write = (name,data) => fs.writeFileSync(out+name+'.json',JSON.stringify(data,null,2)+'\n');
const profiles = ['evidence-ab-a1','evidence-ab-a2','evidence-ab-b2','live-camel-31818','evidence-ab-p3'];
const variants = ['Control','D1','D2','D1+D2'];
const packets = [], attempts = [], sizes = [], skipped = [];
fs.mkdirSync(out,{recursive:true});
Object.assign(process.env,{ARW_GRAPH_MCP:'on',ARW_EXECUTOR:'codex'});

function encode(links,refs) {
  if (!links) return;
  for (const k of ['supports','counter_evidence']) {
    links[k] = links[k].map(id => {
      const n = refs.findIndex(r=>r.id===id);
      assert.ok(n>=0,'unknown reference in a saved packet');
      return '@'+n;
    });
  }
}

for (const profile of profiles) {
  const root = 'runs/'+profile+'/prs/';
  const d = root+(profile.startsWith('live')?'apache__camel__31818':'local__mind12594__476844');
  const r = d+'/review/revisions/'+json(d+'/review/context.json').context_id;
  const context = json(r+'/context.json');
  const sources = makeSources(d,context);
  const units = json(r+'/units.json').units;
  const receipts = json(r+'/receipts.json');
  const phase3 = profile==='evidence-ab-p3';
  if (phase3) assert.equal(context.context_id,'ddd346045c484ce4');
  for (const ref of json(r+'/validation.json').artifacts.packets) {
    const original = json(r+'/'+ref.path);
    // A shuffled vote is a derived viewpoint. Recreate the same frozen
    // parent reference order and coverage as driver.voteUnitFor.
    const parent = units.find(u=>u.id+'_vote'===ref.unit_id);
    const unit = parent ? {
      id:ref.unit_id, kind:'viewpoint', hunt:true, vote:true, vote_of:parent.id,
      evidence_contract:parent.evidence_contract, required:false, roles:['technical'],
      covers:['viewpoint:'+ref.unit_id,...parent.covers.filter(c=>c.startsWith('file:'))],
      depends_on:[], checks:[], impacts:[], leads:[],
    } : units.find(u=>u.id===ref.unit_id);
    if (!unit) {
      skipped.push({profile,path:ref.path,reason:'no frozen unit'});
      continue;
    }
    assert.equal(sha256(fs.readFileSync(r+'/'+ref.path)),ref.sha256);
    const spec = {unit,packetRole:ref.role};
    const validate = value => validatePacket(value,{sources,unit,role:ref.role,items:[],requirements:[],expectedDependencyRefs:original.dependency_refs});
    const control = validate(original);
    const refs = unit.evidence_contract?.refs || [];
    const transformed = structuredClone(original);
    const stats = {};
    if (refs.length) {
      for (const f of transformed.findings) encode(f.evidence_links,refs);
      format.decode(transformed,unit,stats);
    }
    assert.deepEqual(transformed,original);
    assert.deepEqual(validate(transformed),control);
    packets.push({profile,path:ref.path,findings:original.findings.length,mapped:stats.mapped||0,control_errors:control,identical:true});
    for (const receipt of receipts[ref.path]||[]) {
      const dir = r+'/'+(receipt.attempt_dir||'attempts/'+receipt.label+'-'+receipt.attempt);
      if (!fs.existsSync(dir+'/draft.json')) {
        skipped.push({profile,path:dir,reason:'missing draft'});
        continue;
      }
      const draft = json(dir+'/draft.json');
      const errors = validate(draft);
      const decoded = structuredClone(draft);
      const observed = {};
      if (refs.length) format.decode(decoded,unit,observed);
      assert.deepEqual(decoded,draft);
      assert.deepEqual(validate(decoded),errors);
      attempts.push({profile,attempt:path.basename(dir),invalid:observed.invalid||0,errors,source:'saved draft'});
      if (!phase3) continue;
      if (receipt.mode === 'full') {
        const answer = parseModelJson(read(dir+'/raw-candidate.txt'));
        const actual = structuredClone(answer), counts = {};
        format.decode(actual,unit,counts);
        assert.deepEqual(actual,answer);
        if (ref.unit_id==='T1') {
          assert.equal(counts.invalid,5);
          assert.equal(errors.length,6);
          assert.ok(errors.some(e=>e.includes('UNKNOWN_EVIDENCE_ID')));
        }
      }
      const full = read(dir+'/prompt.txt');
      const oldGraph = graph.prompt(unit);
      assert.equal(receipt.prompt_bytes, Buffer.byteLength(full));
      assert.ok(oldGraph && full.split(oldGraph).length===2);
      let target;
      if (receipt.mode==='repair') {
        const first = r+'/attempts/'+receipt.label+'-1';
        const rejected = json(first+'/draft.json');
        target = completion.target(rejected,validate(rejected),context,spec);
        assert.ok(target?.evidence);
        // Same initial prompt and rejected draft. A is a reconstructed full
        // repair. B is observed. C and D vary formatting and scope separately.
        const {repairBlock}=require('../src/lib/prompts');
        const A=read(first+'/prompt.txt')+'\n\n'+repairBlock({
          errors:validate(rejected).slice(0,40),previous:JSON.stringify(rejected,null,1)
        });
        const B=full;
        const C=full.replace(oldGraph,()=>graph.prompt(unit,{compact:true}));
        const scoped=format.prepare(C,target,unit,{index:false,compact:true});
        const D=scoped.prompt;
        assert.ok(scoped.stats.isolated_repair);
        for(const item of target.evidence)for(const c of item.candidates)assert.ok(D.includes(c.reference));
        isolation.push({attempt:path.basename(dir),A:Buffer.byteLength(A),B:Buffer.byteLength(B),
          C:Buffer.byteLength(C),D:Buffer.byteLength(D),fallback:scoped.stats.fallback||null});
        const patch = parseModelJson(read(dir+'/raw-candidate.txt'));
        for (const indexed of [false,true]) {
          const answer = structuredClone(patch);
          if (indexed) {
            for (const change of answer.changes) encode(change.value,refs);
            format.decode(answer,unit,{},target);
          }
          const result = completion.merge(target,answer,context,spec);
          assert.deepEqual(validate(result),[]);
          assert.deepEqual(result,original);
        }
      }
      for (const variant of variants) {
        const options = {index:variant.includes('D1'),compact:variant.includes('D2')};
        const next = graph.prompt(unit,options);
        options.graph = format.measure(oldGraph,next);
        const prepared = format.prepare(full.replace(oldGraph,()=>next),target,unit,options);
        assert.equal(prepared.stats.original_bytes,Buffer.byteLength(full));
        if (variant==='Control') assert.equal(prepared.prompt,full);
        if (target && options.compact) {
          assert.ok(prepared.stats.isolated_repair);
          assert.ok(prepared.prompt.includes('HARD RULES'));
          for (const e of target.evidence) assert.ok(prepared.prompt.includes(e.path));
        }
        sizes.push({variant,attempt:path.basename(dir),...prepared.stats});
      }
    }
  }
}
const matrix = variants.map(variant=>{
  const rows = sizes.filter(s=>s.variant===variant);
  const total = rows.reduce((sum,r)=>sum+r.sent_bytes,0);
  assert.equal(rows.length,3);
  return {variant,...Object.fromEntries(rows.map(s=>[s.attempt,s.sent_bytes])),total,reduction:1-total/219089};
});
write('isolation',isolation);
console.table(isolation);
write('prompt-breakdown',sizes);
write('packets',packets);
write('validation',attempts);
write('skipped',skipped);
write('matrix',matrix);
console.table(matrix);
console.log({packets:packets.length,findings:packets.reduce((s,p)=>s+p.findings,0),attempts:attempts.length,
  missing:skipped.length,invalidControls:packets.filter(p=>p.control_errors.length).length});
assert.equal(matrix[0].total,219089);
assert.ok(matrix.at(-1).total<=175271);
assert.equal(skipped.length,0);
assert.ok(packets.length>0 && packets.every(p=>!p.control_errors.length));
assert.ok(profiles.every(profile=>packets.some(p=>p.profile===profile)));
