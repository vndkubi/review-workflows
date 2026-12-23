'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {integrity}=require('../src/lib/packet-completion');
const {summary,markdown}=require('../src/lib/evidence-integrity');
const unit={evidence_contract:{mode:'required',refs:[1,2,3].map(line=>({id:'EG-'+line,path:'a',line}))}};
function finding(supports=[],counter_evidence=[]){
  return {id:'T1-technical-F1',evidence:[{kind:'code',path:'a',start_line:1,end_line:2}],
    evidence_links:{sources:[{evidence_index:0}],supports,counter_evidence,graph_status:'PARTIAL',limitations:['static']}};
}
const row=(a,b)=>integrity([a],[b],unit)[0];
const codes=r=>r.diagnostics.map(d=>d.code);
test('repair reports distinguish submitted text from IDs in the graph',()=>{
  const r=row(finding(['first claim','second claim','third claim'],['counter claim']),finding());
  const original=structuredClone(r);
  const report=markdown([r]).join('\n');
  assert.match(report,/Support IDs in graph: 0 of 3 → 0 of 0/);
  assert.match(report,/Counter IDs in graph: 0 of 1 → 0 of 0/);
  assert.doesNotMatch(report,/first claim|counter claim/);
  assert.deepEqual(r,original);
  const mixed=row(finding(['EG-1','EG-2'],['bad']),finding(['EG-1','EG-2']));
  assert.match(markdown([mixed]).join('\n'),/Support IDs in graph: \? of 2 → 2 of 2/);
  const legacy={id:'F',warning:'KNOWN_REFERENCE_LOST',supports:1,candidates:0};
  assert.match(markdown([legacy]).join('\n'),/Support IDs in graph: \? → \? of 1/);
});
test('legacy and v2 reports count findings separately from diagnostics',()=>{
  const r=row(finding(['EG-1'],['EG-2']),finding());
  const legacy={id:'V0',warning:'KNOWN_REFERENCE_LOST',known_removed:2,invalid_removed:0,supports:1};
  const rows=[r,legacy,row(finding(['EG-3']),finding(['EG-2']))];
  const s=summary(rows);
  assert.equal(s.affected,2);
  assert.equal(s.issues,4);
  assert.equal(s.groups.at(-1).info,true);
  const report=markdown(rows).join('\n');
  assert.match(report,/Prior linkage unknown/);
  assert.match(report,/Known IDs removed: 2/);
  assert.match(report,/Lost linked counter evidence/);
  assert.match(report,/EG-1 .*removed/);
  const {summarize}=require('../src/lib/token-attribution');
  assert.equal(summarize([{label:'T1',attempt:1,evidence_integrity:rows}]).warnings.length,4);
});
test('Mindustry #12594: removing a known ID with no matching quote is a correction',()=>{
  const r=row(finding(['EG-1','EG-3','private junk']),finding(['EG-1']));
  assert.equal(r.unsupported_removed,1);
  assert.equal(r.invalid_removed,1);
  assert.equal(r.known_removed,1);
  assert.equal(r.warning,undefined);
  assert.ok(!JSON.stringify(r).includes('private junk'));
});
test('membership alone cannot preserve roles in either direction',()=>{
  const a=finding(['EG-1'],['EG-2']),b=finding(['EG-2'],['EG-1']);
  const r=row(a,b);
  assert.equal(r.role_changed,2);
  assert.deepEqual(codes(r),['ROLE_CHANGED']);
  assert.equal(r.kept,0);
  assert.equal(r.known_removed,0);
  assert.equal(r.warning,'ROLE_CHANGED');
});
test('losses coexist with location gaps and local status',()=>{
  const a=finding(['EG-1'],['EG-2']),b=finding();
  assert.deepEqual(codes(row(a,b)),['COUNTER_EVIDENCE_LOST','SUPPORTED_REF_LOST','UNLINKED_CANDIDATES']);
  b.evidence[0].start_line=4;
  assert.ok(codes(row(a,b)).includes('NO_MATCHING_LOCATION'));
  b.evidence_links.graph_status='NOT_APPLICABLE';
  assert.ok(codes(row(a,b)).includes('COUNTER_EVIDENCE_LOST'));
  assert.ok(!row(finding(),b).warning);
});
test('unselected quote and missing cross-service endpoint cannot establish a link',()=>{
  const a=finding(['EG-1']),b=finding(['EG-2']);
  a.evidence.push({...a.evidence[0],start_line:2});
  a.evidence_links.sources[0].evidence_index=1;
  assert.equal(row(a,b).unsupported_removed,1);
  const cross=structuredClone(unit);
  Object.assign(cross.evidence_contract.refs[0],{from:{repo:'A'},to:{repo:'B'}});
  assert.equal(integrity([finding(['EG-1'])],[b],cross)[0].unsupported_removed,1);
});
test('missing, renamed, duplicate and malformed drafts stay observable',()=>{
  const a=finding(['EG-1']),b={...a,id:'T1-technical-F2'};
  assert.equal(integrity([a],[b],unit)[0].warning,'FINDING_REMOVED');
  for(const bad of [[a,a],[null],[{id:a.id}],[{...a,evidence:null}]])
    assert.ok(integrity(bad,[a],unit).some(r=>r.warning==='UNKNOWN'));
  assert.equal(row(a,{...a,title:'changed claim'}).warning,'CLAIM_CHANGED');
});
