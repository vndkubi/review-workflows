'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {compare}=require('../scripts/reviewer-stability');
function sample(id,groups,study='B7.3') {
  const findings=groups.map(([group,severity],i)=>({id:'F'+i,task:'T1.1',severity,group}));
  return {id,study,tool:'tool',snapshot:'sha',findings,complete:true};
}
test('compares by explicit claim group, never ID, and exposes P2 losses, duplicates and changes',()=>{
  const a=sample('a',[['geometry','P2'],['geometry','P2'],['old','P2']]);
  const b=sample('b',[['other','P2'],['geometry','P3']],'B7.2');
  const r=compare([a,b]);
  assert.deepEqual(r.shared,['geometry']);
  assert.deepEqual(r.runs[0].duplicates,['geometry']);
  assert.deepEqual(r.runs[1].missing,['old']);
  assert.deepEqual(r.runs[1].lostBlocking,['geometry','old']);
  assert.deepEqual(r.runs[1].added,['other']);
  assert.equal(r.kind,'cross-profile');
  assert.equal(r.quality,'UNMEASURED');
  assert.equal(compare([a,{...a,id:'c'}]).kind,'repeat');
});
test('refuses unpaired runs and unknown labels, reports partial evidence and empty samples honestly',()=>{
  const a=sample('a',[['old','P2']]);
  for(const b of [a,{...a,id:'b',snapshot:'moved'},sample('b',[[null,'P2']]),{...a,id:'b',tool:'changed'}])
    assert.throws(()=>compare([a,b]));
  assert.throws(()=>compare([a]));
  const partial={...sample('b',[]),complete:false};
  const r=compare([a,partial]);
  assert.equal(r.complete,false);
  assert.equal(r.runs[1].jaccard,null);
  assert.equal(compare([sample('c',[]),sample('d',[])]).runs[1].jaccard,null);
});

test('labels bind to run digest, reject missing IDs and cannot substitute a title',()=>{
  const {template,annotate}=require('../scripts/reviewer-stability');
  const r={...sample('a',[[null,'P2']]),digest:'before'};
  const labels=template([r]);
  labels.a.groups.F0='nested-resize';
  assert.throws(()=>annotate({...r,digest:'after'},labels));
  assert.equal(annotate(r,labels).findings[0].group,'nested-resize');
  delete labels.a.groups.F0;
  assert.throws(()=>annotate(r,labels));
});

// A CODEX_BIN fixture produced turn.completed with usage and no live session.
test('a usage-only fixture cannot be counted as a recorded Luna session',()=>{
  const {recordedSession}=require('../scripts/reviewer-stability');
  const events=['thread.started','turn.started','turn.completed'].map(type=>JSON.stringify({type})).join('\n');
  assert.equal(recordedSession(events),true);
  assert.equal(recordedSession('{"type":"turn.completed"}'),false);
  assert.equal(recordedSession('{"type":"turn.started"}'),false);
});
