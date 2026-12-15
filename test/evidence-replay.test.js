'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {tmpDir}=require('./helpers');
const {replay,score}=require('../scripts/evidence-integrity-replay');
const {sha256}=require('../src/lib/util');

test('offline integrity replay binds the last rejection to a hash-matched packet',()=>{
  const dir=tmpDir('arw-replay-');
  function save(name,data){
    const file=path.join(dir,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,JSON.stringify(data));
    return sha256(fs.readFileSync(file));
  }
  const packet='packets/technical/T1.json';
  const finding={id:'T1-technical-F1',evidence:[{kind:'code',path:'a',start_line:1,end_line:1}],
    evidence_links:{graph_status:'PARTIAL',limitations:['static'],sources:[{evidence_index:0}],supports:[],counter_evidence:[]}};
  save('context.json',{context_id:'offline'});
  save('units.json',{units:[{id:'T1',evidence_contract:{mode:'required',refs:[{id:'EG-1',path:'a',line:1}]}}]});
  const hash=save(packet,{findings:[finding]});
  save('validation.json',{artifacts:{packets:[{path:packet,unit_id:'T1',role:'technical',sha256:hash}]}});
  finding.evidence_links.counter_evidence=['EG-1'];
  save('attempts/T1-2/draft.json',{findings:[finding]});
  save('receipts.json',{[packet]:[{attempt:1,validation_errors:1},{attempt:2,validation_errors:1,attempt_dir:'attempts/T1-2'},
    {attempt:3,output_sha256:hash},{attempt:4,output_sha256:'other'}]});
  const run=replay(dir);
  assert.equal(run.pairs[0].from,2);
  assert.equal(run.pairs[0].to,3);
  assert.equal(score([run]).full_repair.counter_removed,1);
  assert.equal(score([run]).comparable.counter_evidence.rate,0);
  assert.equal(score([run]).comparable.supports.rate,null);
  save(packet,{findings:[]});
  assert.equal(replay(dir).pairs.length,0);
});

test('compaction keeps every matching reference at 1x and 10x, skips unrelated findings',()=>{
  const format=require('../src/lib/evidence-format');
  const completion=require('../src/lib/packet-completion');
  const graph=require('../src/lib/evidence-graph');
  for(const count of [1,10,100])for(const affected of [1,8]){
    const unit={id:'T1',evidence_contract:{mode:'required',refs:Array.from({length:count},(_,i)=>({id:'EG-'+i,path:'a',line:1}))}};
    const packet={findings:Array.from({length:10},(_,i)=>({id:'T1-technical-F'+(i+1),
      evidence:[{kind:'code',path:'a',start_line:1,end_line:1}],
      evidence_links:{graph_status:'PARTIAL',limitations:['static'],sources:[{evidence_index:0}],
        supports:[i<affected?'invalid':'EG-0'],counter_evidence:[]}}))};
    const errors=packet.findings.flatMap((f,i)=>graph.validate(f,unit).map(e=>'$.findings['+i+'].evidence_links: '+e));
    const t=completion.target(packet,errors,{context_digest:'digest',execution:{evidence_repair:'targeted'}},{unit,packetRole:'technical'});
    assert.equal(t.evidence.length,affected);
    const text=format.repair(t,unit,false);
    for(const ref of unit.evidence_contract.refs)assert.ok(text.includes(JSON.stringify(ref.id)));
    assert.ok(!text.includes('T1-technical-F10'));
    assert.equal(format.prepare('short',t,unit,{compact:true}).stats.fallback,'no_savings');
    for(const f of packet.findings)f.evidence[0].path='b';
    assert.equal(completion.target(packet,errors,{execution:{evidence_repair:'targeted'}},{unit,packetRole:'technical'}),null);
  }
});
