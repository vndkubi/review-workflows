'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {scenario}=require('./fixtures/phase2');
const recovery=require('../src/lib/json-recovery');
// Seen on apache/camel#31818. One closing brace was omitted at the
// same trigger boundary in each of two consecutive claims.
test('repeated missing trigger closers cannot bury the next claim or change string values',()=>{
  const p=JSON.parse(raw()),second=structuredClone(p.findings[0]);
  second.id='T1-technical-F2';second.title='Another cause';p.findings.push(second);
  const bad=JSON.stringify(p).replaceAll('},"impact":',',"impact":');
  const r=recovery.findingBoundary(bad);
  assert.equal(r?.inserted_chars,2);
  assert.deepEqual(r.value,p);
  for(const other of [bad+'{}',bad.replace('"given":','"then":"x","given":'),
     bad.replace('"impact":','"unrelated":'),bad.replace('"trigger":','"unknown":'),
     bad.replace('},"items":',',"items":')])assert.equal(recovery.findingBoundary(other),null);
});
test('a single surplus brace between citations must be in one evidence array and preserve every item',()=>{
  const p=JSON.parse(raw()),f=p.findings[0];
  f.evidence.push({...f.evidence[0],path:'src/Other.java'});
  const bad=JSON.stringify(p).replace('},{"kind":"code"','}},{"kind":"code"');
  const r=recovery.reviewerEvidence(bad,{allowMiddle:true});
  assert.equal(r?.removed_chars,1);
  assert.deepEqual(r.value,p);
  assert.equal(recovery.reviewerEvidence(bad),null);
  for(const other of [bad+'{}',bad.replace('"evidence":','"names":'),bad.replaceAll('"quote":','"fake":'),
    bad.replace('"summary":','"summary":"a","summary":')])
    assert.equal(recovery.reviewerEvidence(other,{allowMiddle:true}),null);
});
test('an extra brace between check citations cannot hide following findings',()=>{
  const {fragments}=require('../src/lib/draft-retention');
  const f=JSON.parse(raw()).findings[0],e=f.evidence[0];
  const row={viewpoint:'CK-CP-1',verdict:'pass',note:'Guarded.',evidence:[e,{...e,path:'other.py'}]};
  const p={viewpoint_verdicts:[row],findings:[f,{...f,id:'T1-technical-F2'}]};
  const bad=data=>JSON.stringify(data).replace('},{"kind":"code"','}},{"kind":"code"');
  const repair=text=>recovery.reviewerEvidence(text,{allowMiddle:true});
  assert.equal(recovery.reviewerEvidence(bad(p)),null);
  const fixed=repair(bad(p));
  assert.equal(fixed?.removed_chars,1);
  assert.deepEqual(fixed.value,p);
  assert.deepEqual(fragments(bad(p)).map(x=>x.id),p.findings.map(x=>x.id));
  for(const x of [bad(p)+'{}',bad(p).replace('"viewpoint_verdicts":','"other":'),
    bad(p).replace('"evidence":','"other":'),bad(p).replace('"viewpoint":','"viewpoint":"x","viewpoint":'),
    bad(p).replace('"kind":"code"','"kind":"input"'),bad(p).replace('"quote":','"other":'),
    bad({viewpoint_verdicts:[row,row],findings:[f]}).replace('},{"kind":"code"','}},{"kind":"code"')]){
    assert.equal(repair(x),null);
  }
});

test('missing code object openers are recoverable only at consecutive evidence slots on one finding',()=>{
  const p=JSON.parse(raw()),f=p.findings[0],e=f.evidence[0];
  assert.equal(e.kind,'code');
  const sequence=[e,e,e].map(x=>({kind:x.kind,...x}));
  f.verification.evidence=sequence;
  const bad=xs=>JSON.stringify(xs).replaceAll('},{"kind":"code"','}, "kind":"code"');
  const broken=bad(p),r=recovery.citationOpeners(broken);
  assert.equal(r?.inserted_chars,2);
  assert.deepEqual(r?.value,p);
  for(const invalid of [JSON.stringify(p),broken+'{}',broken.replace('"summary":','"summary":"","summary":'),
    bad({findings:[{other:sequence}]}),bad({evidence:sequence}),bad({findings:[f,f]}),
    bad({findings:[{verification:{evidence:[e,e,e,e]}}]}),broken.replaceAll('"quote":','"fake":')])
    assert.equal(recovery.citationOpeners(invalid),null);
});
for(const field of ['items','impact'])test('a surplus finding delimiter before '+field+' cannot create a phantom claim',()=>{
  const p=JSON.parse(raw()),f=p.findings[0];
  f.title='A quoted sequence }},"items":[] is just data';
  const input=JSON.stringify(p),key=',"'+field+'":';
  const broken=input.replace('}'+key,'}}'+key);
  assert.throws(()=>JSON.parse(broken));
  const fixed=recovery.findingBoundary(broken);
  assert.equal(fixed?.removed_chars,1);
  assert.deepEqual(fixed.value,p);
  assert.equal(broken.slice(0,fixed.offset)+broken.slice(fixed.offset+1),input);
  for(const other of [input,broken+'{}',broken.replace('}}'+key,'}}}'+key),
    broken.replace('"summary":','"summary":"","summary":'),broken.replace('"trigger":','"other":'),
    broken.replace('"given":','"then":"x","given":'),broken.replace('"title":','"title":null,"title":'),
    broken.replace('"findings":[','"unrelated":['),broken.replace('"findings":[','"findings":[{},')+'[]',
    broken.replace('}}'+key,'}},"different":')])assert.equal(recovery.findingBoundary(other),null);
});

test('boundary probe resolves draft citations on a copy, never adopts the probe or an invalid selection',()=>{
  const p=JSON.parse(raw()),f=p.findings[0];
  f.verification.evidence=['E0'];
  const broken=JSON.stringify(p).replace('},"impact":',',"impact":');
  const expand=q=>{const g=q.findings[0];if(g.verification.evidence[0]==='E0')g.verification.evidence=[g.evidence[0]];};
  assert.equal(recovery.findingBoundary(broken),null);
  assert.deepEqual(recovery.findingBoundary(broken,expand)?.value,p);
  assert.equal(recovery.findingBoundary(broken.replace('"E0"','"E10"'),expand),null);
});
test('one missing citation closer before a numbered source keeps both slots and every quoted byte',()=>{
  const p=JSON.parse(raw()),f=p.findings[0],e=f.evidence[0];
  const {quote,...fields}=e;
  f.evidence=[{...fields,quote:quote+' "quoted","D5:1" }'},'D3:7-8'];
  const expand=q=>{for(const g of q.findings)if(g.evidence?.[1]==='D3:7-8')g.evidence[1]={...e};};
  const input=JSON.stringify(p),broken=input.replace('},"D3:7-8"',',"D3:7-8"');
  assert.throws(()=>JSON.parse(broken));
  const fixed=recovery.citationCloser(broken,expand);
  assert.equal(fixed?.inserted_chars,1);
  assert.deepEqual(fixed.value,p);
  assert.equal(broken.slice(0,fixed.offset)+'}'+broken.slice(fixed.offset),input);
  for(const invalid of [input,broken+'{}',broken.replace('"summary":','"summary":0,"summary":'),
    broken.replaceAll('"quote":','"other":'),broken.replaceAll('"kind":"code"','"kind":"input"'),
    broken.replace('"D3:7-8"','"D4:1"'),broken.replace('"findings":','"coverage":'),
    broken.replace('"evidence":','"other":'),broken.replace('"trigger":','"other":'),
    broken.replace('"quote":','"qu\\u006fte":"a","quote":'),
    JSON.stringify({findings:[f,f]}).replaceAll('},"D3:7-8"',',"D3:7-8"')])
    assert.equal(recovery.citationCloser(invalid,expand),null);
  assert.equal(recovery.citationCloser(broken),null);
});
test('a missing final quote needs the entire literal at its frozen location',()=>{
  const p=JSON.parse(raw()),f=p.findings[0],e=f.evidence[0],{sources}=scenario('boundary','risk',false);
  const literal='throw new Error("bad name: " + value);';
  const lines=['','','open {',literal];
  sources.code=(path,rev)=>path===e.path&&(!rev||rev==='reviewed')?lines:null;
  f.evidence=[{...e,start_line:3,end_line:4,quote:lines.slice(2).join('\n')},'D3:7-8'];
  const expand=q=>{const xs=q.findings[0].evidence;if(xs[1]==='D3:7-8')xs[1]={...e};};
  const input=JSON.stringify(p),bad=input.replace('"},"D3:7-8"','},"D3:7-8"');
  assert.throws(()=>JSON.parse(bad));
  const fixed=recovery.citationCloser(bad,expand,sources);
  assert.equal(fixed?.strategy,'close_code_quote');
  assert.deepEqual(fixed.value,p);
  assert.equal(bad.slice(0,fixed.offset)+'"'+bad.slice(fixed.offset),input);
  assert.equal(recovery.citationCloser(bad,expand),null);
  const named=bad.replace('D3:7-8','D@Unit.java:7-8');
  const resolve=q=>{const xs=q.findings[0].evidence;if(xs[1]==='D@Unit.java:7-8')xs[1]={...e};};
  assert.equal(recovery.citationCloser(named,resolve,sources)?.strategy,'close_code_quote');
  assert.equal(recovery.citationCloser(named,expand,sources),null);
  for(const other of [input,bad+'{}',bad.replace('bad name','bad  name'),bad.replace('open {','open'),
    bad.replace('"end_line":4,"quote":"open','"end_line":3,"quote":"open'),
    bad.replace('"D3:7-8"','"D3:7-9"'),bad.replace('"summary":','"summary":0,"summary":'),
    bad.replaceAll('"kind":"code"','"kind":"code","revision":"base"')])
    assert.equal(recovery.citationCloser(other,expand,sources),null);
  lines[3]+='}';
  assert.equal(recovery.citationCloser(bad,expand,sources),null);
});
const raw=()=>{const p=scenario('boundary','risk',false).answer('x');
  const f=p.findings[0],v=f.verification;delete f.verification;delete f.items; f.verification=v; f.items=[];
  f.trigger.then='Braces }} and escaped ","impact":" are content';
  return JSON.stringify({findings:p.findings,summary:p.summary,recommendation:p.recommendation});
};
for(const key of ['impact','items'])test('one missing delimiter before finding '+key+' restores the literal object only',()=>{
  const input=raw(),broken=input.replace('},"'+key+'":',',"'+key+'":');
  assert.throws(()=>JSON.parse(broken));
  const fixed=recovery.findingBoundary(broken);
  assert.deepEqual(fixed.value,JSON.parse(input));
  assert.equal(fixed.inserted_chars,1);
  for(const invalid of [input,broken+'{}',broken+'}',broken.slice(0,-1),broken.replace('"summary":','"summary":"","summary":'),
    broken.replace('"trigger":','"other":'),broken.replace('"given":','"then":"x","given":'),broken.replace('},"verification":',',"verification":'),
    '{"elsewhere":'+broken+'}',broken.replace('"findings":[','"other":[')])assert.equal(recovery.findingBoundary(invalid),null);
});
